/*
 * Comprehensive AArch64 Vulkan 1.1/1.2 Compute & Headless verification suite.
 * Links against standard libvulkan.so.1 (Vulkan Loader) and exercises libvulkan_h5box.so -> WebGPU.
 *
 * Modes:
 *   (default)           Runs all compute tests (vecadd, matmul, push+spec+ubo+aliasing+dynamic, transfers+indirect,
 *                       q4_0 aliased 16/8-bit + atomic stores, timeline semaphore, error recovery).
 *   --expect-no-device  Verifies clean degradation when no WebGPU / /dev/gpu is present (0 devices, no hang/crash).
 *   --hold              Allocates GPU buffers, runs a compute pass, prints READY and sleeps for SIGKILL cleanup tests.
 *
 * SPDX-License-Identifier: Apache-2.0 OR MIT
 */
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <vulkan/vulkan.h>

#include "shaders_gen.h"

#define CHECK(cond, msg) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL [%s:%d]: %s\n", __FILE__, __LINE__, (msg)); \
        exit(1); \
    } \
} while (0)

#define VK_CHECK(expr) do { \
    VkResult _r = (expr); \
    if (_r != VK_SUCCESS) { \
        fprintf(stderr, "VK_FAIL [%s:%d]: %s returned %d\n", __FILE__, __LINE__, #expr, (int)_r); \
        exit(1); \
    } \
} while (0)

typedef struct VkCtx {
    VkInstance inst;
    VkPhysicalDevice phys;
    VkDevice dev;
    VkQueue queue;
    VkCommandPool cmd_pool;
    uint32_t dev_mem_type;
    uint32_t host_mem_type;
    VkPhysicalDeviceProperties props;
} VkCtx;

static uint32_t find_mem_type(const VkPhysicalDeviceMemoryProperties *mp, uint32_t type_bits, VkMemoryPropertyFlags req) {
    for (uint32_t i = 0; i < mp->memoryTypeCount; i++) {
        if ((type_bits & (1u << i)) && ((mp->memoryTypes[i].propertyFlags & req) == req)) return i;
    }
    fprintf(stderr, "FAIL: no matching memory type for flags 0x%x\n", req);
    exit(1);
}

static void create_buf_mem(VkCtx *c, VkDeviceSize sz, VkBufferUsageFlags usage, uint32_t mem_type,
                           VkBuffer *out_buf, VkDeviceMemory *out_mem) {
    VkBufferCreateInfo bci = { .sType = VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO, .size = sz, .usage = usage };
    VK_CHECK(vkCreateBuffer(c->dev, &bci, NULL, out_buf));
    VkMemoryRequirements req;
    vkGetBufferMemoryRequirements(c->dev, *out_buf, &req);
    VkMemoryAllocateInfo mai = {
        .sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO,
        .allocationSize = req.size,
        .memoryTypeIndex = mem_type,
    };
    VK_CHECK(vkAllocateMemory(c->dev, &mai, NULL, out_mem));
    VK_CHECK(vkBindBufferMemory(c->dev, *out_buf, *out_mem, 0));
}

static VkCommandBuffer begin_cmd(VkCtx *c) {
    VkCommandBufferAllocateInfo ai = {
        .sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO,
        .commandPool = c->cmd_pool,
        .level = VK_COMMAND_BUFFER_LEVEL_PRIMARY,
        .commandBufferCount = 1,
    };
    VkCommandBuffer cb = VK_NULL_HANDLE;
    VK_CHECK(vkAllocateCommandBuffers(c->dev, &ai, &cb));
    VkCommandBufferBeginInfo bi = { .sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO };
    VK_CHECK(vkBeginCommandBuffer(cb, &bi));
    return cb;
}

static void end_submit_wait(VkCtx *c, VkCommandBuffer cb) {
    VK_CHECK(vkEndCommandBuffer(cb));
    VkFenceCreateInfo fci = { .sType = VK_STRUCTURE_TYPE_FENCE_CREATE_INFO };
    VkFence fence = VK_NULL_HANDLE;
    VK_CHECK(vkCreateFence(c->dev, &fci, NULL, &fence));
    VkSubmitInfo si = { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &cb };
    VK_CHECK(vkQueueSubmit(c->queue, 1, &si, fence));
    VK_CHECK(vkWaitForFences(c->dev, 1, &fence, VK_TRUE, UINT64_MAX));
    CHECK(vkGetFenceStatus(c->dev, fence) == VK_SUCCESS, "fence should be signaled");
    VK_CHECK(vkResetFences(c->dev, 1, &fence));
    CHECK(vkGetFenceStatus(c->dev, fence) == VK_NOT_READY, "reset fence should be NOT_READY");
    vkDestroyFence(c->dev, fence, NULL);
    vkFreeCommandBuffers(c->dev, c->cmd_pool, 1, &cb);
}

static uint16_t f32_to_f16(float f) {
    uint32_t u;
    memcpy(&u, &f, 4);
    uint32_t sign = (u >> 16) & 0x8000u;
    int32_t exp = (int32_t)((u >> 23) & 0xffu) - 127 + 15;
    uint32_t mant = (u >> 13) & 0x3ffu;
    if (exp <= 0) return (uint16_t)sign;
    if (exp >= 31) return (uint16_t)(sign | 0x7c00u);
    return (uint16_t)(sign | ((uint32_t)exp << 10) | mant);
}

static float f16_to_f32(uint16_t h) {
    uint32_t sign = ((uint32_t)h & 0x8000u) << 16;
    uint32_t exp = (h >> 10) & 0x1fu;
    uint32_t mant = h & 0x3ffu;
    uint32_t u;
    if (exp == 0) {
        u = sign;
    } else if (exp == 31) {
        u = sign | 0x7f800000u | (mant << 13);
    } else {
        u = sign | ((exp + 127 - 15) << 23) | (mant << 13);
    }
    float f;
    memcpy(&f, &u, 4);
    return f;
}

/* Test 1: Vector Addition (DEVICE_LOCAL + staging copy) */
static void test_vecadd(VkCtx *c) {
    const uint32_t N = 4096;
    const VkDeviceSize bytes = N * sizeof(float);

    VkBuffer bA, bB, bC, bStg;
    VkDeviceMemory mA, mB, mC, mStg;
    create_buf_mem(c, bytes, VK_BUFFER_USAGE_STORAGE_BUFFER_BIT | VK_BUFFER_USAGE_TRANSFER_DST_BIT, c->dev_mem_type, &bA, &mA);
    create_buf_mem(c, bytes, VK_BUFFER_USAGE_STORAGE_BUFFER_BIT | VK_BUFFER_USAGE_TRANSFER_DST_BIT, c->dev_mem_type, &bB, &mB);
    create_buf_mem(c, bytes, VK_BUFFER_USAGE_STORAGE_BUFFER_BIT | VK_BUFFER_USAGE_TRANSFER_SRC_BIT, c->dev_mem_type, &bC, &mC);
    create_buf_mem(c, bytes * 2, VK_BUFFER_USAGE_TRANSFER_SRC_BIT | VK_BUFFER_USAGE_TRANSFER_DST_BIT, c->host_mem_type, &bStg, &mStg);

    float *stg = NULL;
    VK_CHECK(vkMapMemory(c->dev, mStg, 0, VK_WHOLE_SIZE, 0, (void **)&stg));
    for (uint32_t i = 0; i < N; i++) {
        stg[i] = (float)i * 1.25f - 10.0f;
        stg[N + i] = (float)(N - i) * 0.5f + 3.0f;
    }

    VkShaderModuleCreateInfo smci = { .sType = VK_STRUCTURE_TYPE_SHADER_MODULE_CREATE_INFO, .codeSize = sizeof(SPV_VECADD), .pCode = SPV_VECADD };
    VkShaderModule mod;
    VK_CHECK(vkCreateShaderModule(c->dev, &smci, NULL, &mod));

    VkDescriptorSetLayoutBinding bindings[3] = {
        { 0, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1, VK_SHADER_STAGE_COMPUTE_BIT, NULL },
        { 1, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1, VK_SHADER_STAGE_COMPUTE_BIT, NULL },
        { 2, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1, VK_SHADER_STAGE_COMPUTE_BIT, NULL },
    };
    VkDescriptorSetLayoutCreateInfo dslci = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO, .bindingCount = 3, .pBindings = bindings };
    VkDescriptorSetLayout dsl;
    VK_CHECK(vkCreateDescriptorSetLayout(c->dev, &dslci, NULL, &dsl));
    VkPipelineLayoutCreateInfo plci = { .sType = VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO, .setLayoutCount = 1, .pSetLayouts = &dsl };
    VkPipelineLayout pl;
    VK_CHECK(vkCreatePipelineLayout(c->dev, &plci, NULL, &pl));

    VkComputePipelineCreateInfo cpci = {
        .sType = VK_STRUCTURE_TYPE_COMPUTE_PIPELINE_CREATE_INFO,
        .stage = { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_COMPUTE_BIT, .module = mod, .pName = "main" },
        .layout = pl,
    };
    VkPipeline pipe;
    VK_CHECK(vkCreateComputePipelines(c->dev, VK_NULL_HANDLE, 1, &cpci, NULL, &pipe));

    VkDescriptorPoolSize dps = { VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 3 };
    VkDescriptorPoolCreateInfo dpci = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO, .maxSets = 1, .poolSizeCount = 1, .pPoolSizes = &dps };
    VkDescriptorPool dp;
    VK_CHECK(vkCreateDescriptorPool(c->dev, &dpci, NULL, &dp));
    VkDescriptorSetAllocateInfo dsai = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO, .descriptorPool = dp, .descriptorSetCount = 1, .pSetLayouts = &dsl };
    VkDescriptorSet ds;
    VK_CHECK(vkAllocateDescriptorSets(c->dev, &dsai, &ds));

    VkDescriptorBufferInfo bi[3] = { { bA, 0, bytes }, { bB, 0, bytes }, { bC, 0, bytes } };
    VkWriteDescriptorSet writes[3] = {
        { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = ds, .dstBinding = 0, .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .pBufferInfo = &bi[0] },
        { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = ds, .dstBinding = 1, .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .pBufferInfo = &bi[1] },
        { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = ds, .dstBinding = 2, .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .pBufferInfo = &bi[2] },
    };
    vkUpdateDescriptorSets(c->dev, 3, writes, 0, NULL);

    VkCommandBuffer cb = begin_cmd(c);
    VkBufferCopy cpA = { 0, 0, bytes }, cpB = { bytes, 0, bytes }, cpOut = { 0, 0, bytes };
    vkCmdCopyBuffer(cb, bStg, bA, 1, &cpA);
    vkCmdCopyBuffer(cb, bStg, bB, 1, &cpB);
    vkCmdPipelineBarrier(cb, VK_PIPELINE_STAGE_TRANSFER_BIT, VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT, 0, 0, NULL, 0, NULL, 0, NULL);
    vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_COMPUTE, pipe);
    vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_COMPUTE, pl, 0, 1, &ds, 0, NULL);
    vkCmdDispatch(cb, N / 64, 1, 1);
    vkCmdPipelineBarrier(cb, VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT, VK_PIPELINE_STAGE_TRANSFER_BIT, 0, 0, NULL, 0, NULL, 0, NULL);
    vkCmdCopyBuffer(cb, bC, bStg, 1, &cpOut);
    end_submit_wait(c, cb);

    for (uint32_t i = 0; i < N; i++) {
        float expected = ((float)i * 1.25f - 10.0f) + ((float)(N - i) * 0.5f + 3.0f);
        uint32_t got_bits, exp_bits;
        memcpy(&got_bits, &stg[i], 4);
        memcpy(&exp_bits, &expected, 4);
        CHECK(got_bits == exp_bits, "vecadd bit-exact mismatch");
    }

    vkUnmapMemory(c->dev, mStg);
    vkDestroyDescriptorPool(c->dev, dp, NULL);
    vkDestroyPipeline(c->dev, pipe, NULL);
    vkDestroyPipelineLayout(c->dev, pl, NULL);
    vkDestroyDescriptorSetLayout(c->dev, dsl, NULL);
    vkDestroyShaderModule(c->dev, mod, NULL);
    vkDestroyBuffer(c->dev, bA, NULL); vkFreeMemory(c->dev, mA, NULL);
    vkDestroyBuffer(c->dev, bB, NULL); vkFreeMemory(c->dev, mB, NULL);
    vkDestroyBuffer(c->dev, bC, NULL); vkFreeMemory(c->dev, mC, NULL);
    vkDestroyBuffer(c->dev, bStg, NULL); vkFreeMemory(c->dev, mStg, NULL);
    printf("PASS vecadd (%u floats bit-exact)\n", N);
}

/* Test 2: Matrix Multiply (16x24 * 24x16) with Push Constants */
static void test_matmul(VkCtx *c) {
    const uint32_t M = 16, K = 24, N = 16;
    VkBuffer bA, bB, bC;
    VkDeviceMemory mA, mB, mC;
    create_buf_mem(c, M * K * 4, VK_BUFFER_USAGE_STORAGE_BUFFER_BIT, c->host_mem_type, &bA, &mA);
    create_buf_mem(c, K * N * 4, VK_BUFFER_USAGE_STORAGE_BUFFER_BIT, c->host_mem_type, &bB, &mB);
    create_buf_mem(c, M * N * 4, VK_BUFFER_USAGE_STORAGE_BUFFER_BIT, c->host_mem_type, &bC, &mC);

    float *pA, *pB, *pC;
    VK_CHECK(vkMapMemory(c->dev, mA, 0, VK_WHOLE_SIZE, 0, (void **)&pA));
    VK_CHECK(vkMapMemory(c->dev, mB, 0, VK_WHOLE_SIZE, 0, (void **)&pB));
    VK_CHECK(vkMapMemory(c->dev, mC, 0, VK_WHOLE_SIZE, 0, (void **)&pC));
    for (uint32_t i = 0; i < M * K; i++) pA[i] = (float)((int)(i % 7) - 3) * 0.5f;
    for (uint32_t i = 0; i < K * N; i++) pB[i] = (float)((int)(i % 5) - 2) * 0.25f;

    VkShaderModuleCreateInfo smci = { .sType = VK_STRUCTURE_TYPE_SHADER_MODULE_CREATE_INFO, .codeSize = sizeof(SPV_MATMUL), .pCode = SPV_MATMUL };
    VkShaderModule mod;
    VK_CHECK(vkCreateShaderModule(c->dev, &smci, NULL, &mod));

    VkDescriptorSetLayoutBinding bindings[3] = {
        { 0, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1, VK_SHADER_STAGE_COMPUTE_BIT, NULL },
        { 1, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1, VK_SHADER_STAGE_COMPUTE_BIT, NULL },
        { 2, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1, VK_SHADER_STAGE_COMPUTE_BIT, NULL },
    };
    VkDescriptorSetLayoutCreateInfo dslci = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO, .bindingCount = 3, .pBindings = bindings };
    VkDescriptorSetLayout dsl;
    VK_CHECK(vkCreateDescriptorSetLayout(c->dev, &dslci, NULL, &dsl));
    VkPushConstantRange pcr = { VK_SHADER_STAGE_COMPUTE_BIT, 0, 12 };
    VkPipelineLayoutCreateInfo plci = {
        .sType = VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO,
        .setLayoutCount = 1, .pSetLayouts = &dsl,
        .pushConstantRangeCount = 1, .pPushConstantRanges = &pcr,
    };
    VkPipelineLayout pl;
    VK_CHECK(vkCreatePipelineLayout(c->dev, &plci, NULL, &pl));
    VkComputePipelineCreateInfo cpci = {
        .sType = VK_STRUCTURE_TYPE_COMPUTE_PIPELINE_CREATE_INFO,
        .stage = { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_COMPUTE_BIT, .module = mod, .pName = "main" },
        .layout = pl,
    };
    VkPipeline pipe;
    VK_CHECK(vkCreateComputePipelines(c->dev, VK_NULL_HANDLE, 1, &cpci, NULL, &pipe));

    VkDescriptorPoolSize dps = { VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 3 };
    VkDescriptorPoolCreateInfo dpci = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO, .maxSets = 1, .poolSizeCount = 1, .pPoolSizes = &dps };
    VkDescriptorPool dp;
    VK_CHECK(vkCreateDescriptorPool(c->dev, &dpci, NULL, &dp));
    VkDescriptorSetAllocateInfo dsai = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO, .descriptorPool = dp, .descriptorSetCount = 1, .pSetLayouts = &dsl };
    VkDescriptorSet ds;
    VK_CHECK(vkAllocateDescriptorSets(c->dev, &dsai, &ds));

    VkDescriptorBufferInfo bi[3] = { { bA, 0, VK_WHOLE_SIZE }, { bB, 0, VK_WHOLE_SIZE }, { bC, 0, VK_WHOLE_SIZE } };
    VkWriteDescriptorSet writes[3] = {
        { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = ds, .dstBinding = 0, .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .pBufferInfo = &bi[0] },
        { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = ds, .dstBinding = 1, .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .pBufferInfo = &bi[1] },
        { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = ds, .dstBinding = 2, .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .pBufferInfo = &bi[2] },
    };
    vkUpdateDescriptorSets(c->dev, 3, writes, 0, NULL);

    uint32_t pc_vals[3] = { M, N, K };
    VkCommandBuffer cb = begin_cmd(c);
    vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_COMPUTE, pipe);
    vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_COMPUTE, pl, 0, 1, &ds, 0, NULL);
    vkCmdPushConstants(cb, pl, VK_SHADER_STAGE_COMPUTE_BIT, 0, 12, pc_vals);
    vkCmdDispatch(cb, (N + 7) / 8, (M + 7) / 8, 1);
    end_submit_wait(c, cb);

    for (uint32_t r = 0; r < M; r++) {
        for (uint32_t col = 0; col < N; col++) {
            float ref = 0.0f;
            for (uint32_t k = 0; k < K; k++) ref += pA[r * K + k] * pB[k * N + col];
            CHECK(fabsf(pC[r * N + col] - ref) < 1e-5f, "matmul result mismatch");
        }
    }

    vkUnmapMemory(c->dev, mA); vkUnmapMemory(c->dev, mB); vkUnmapMemory(c->dev, mC);
    vkDestroyDescriptorPool(c->dev, dp, NULL);
    vkDestroyPipeline(c->dev, pipe, NULL);
    vkDestroyPipelineLayout(c->dev, pl, NULL);
    vkDestroyDescriptorSetLayout(c->dev, dsl, NULL);
    vkDestroyShaderModule(c->dev, mod, NULL);
    vkDestroyBuffer(c->dev, bA, NULL); vkFreeMemory(c->dev, mA, NULL);
    vkDestroyBuffer(c->dev, bB, NULL); vkFreeMemory(c->dev, mB, NULL);
    vkDestroyBuffer(c->dev, bC, NULL); vkFreeMemory(c->dev, mC, NULL);
    printf("PASS matmul (%ux%ux%u)\n", M, K, N);
}

/* Test 3: Push constants (2 updates in 1 CB) + Specialization Constants + std140 UBO + Dynamic Offset + Same-VkDeviceMemory Aliasing */
static void test_push_spec_ubo_alias(VkCtx *c) {
    /* Sub-allocate UBO (offset 0), Input (offset 256), Output0 (offset 1024), Output1 (offset 1280), Indirect (offset 1536) in ONE VkDeviceMemory! */
    VkDeviceMemory shared_mem;
    VkMemoryAllocateInfo mai = { .sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO, .allocationSize = 4096, .memoryTypeIndex = c->host_mem_type };
    VK_CHECK(vkAllocateMemory(c->dev, &mai, NULL, &shared_mem));

    VkBuffer bUbo, bIn, bOut, bInd;
    VkBufferCreateInfo bci_u = { .sType = VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO, .size = 256, .usage = VK_BUFFER_USAGE_UNIFORM_BUFFER_BIT };
    VkBufferCreateInfo bci_i = { .sType = VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO, .size = 256, .usage = VK_BUFFER_USAGE_STORAGE_BUFFER_BIT };
    VkBufferCreateInfo bci_o = { .sType = VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO, .size = 512, .usage = VK_BUFFER_USAGE_STORAGE_BUFFER_BIT };
    VkBufferCreateInfo bci_d = { .sType = VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO, .size = 16, .usage = VK_BUFFER_USAGE_INDIRECT_BUFFER_BIT };
    VK_CHECK(vkCreateBuffer(c->dev, &bci_u, NULL, &bUbo));
    VK_CHECK(vkCreateBuffer(c->dev, &bci_i, NULL, &bIn));
    VK_CHECK(vkCreateBuffer(c->dev, &bci_o, NULL, &bOut));
    VK_CHECK(vkCreateBuffer(c->dev, &bci_d, NULL, &bInd));
    VK_CHECK(vkBindBufferMemory(c->dev, bUbo, shared_mem, 0));
    VK_CHECK(vkBindBufferMemory(c->dev, bIn, shared_mem, 256));
    VK_CHECK(vkBindBufferMemory(c->dev, bOut, shared_mem, 1024));
    VK_CHECK(vkBindBufferMemory(c->dev, bInd, shared_mem, 1536));

    uint8_t *base = NULL;
    VK_CHECK(vkMapMemory(c->dev, shared_mem, 0, VK_WHOLE_SIZE, 0, (void **)&base));
    memset(base, 0, 4096);
    /* std140 float weights[8]: stride = 16 bytes! Put weights 1.0, 2.0, 3.0 in slots 0, 1, 2. */
    float w0 = 1.0f, w1 = 2.0f, w2 = 3.0f;
    memcpy(base + 0, &w0, 4);
    memcpy(base + 16, &w1, 4);
    memcpy(base + 32, &w2, 4);
    float *in_f = (float *)(base + 256);
    for (uint32_t i = 0; i < 64; i++) in_f[i] = (float)(i + 1);
    /* Indirect dispatch: (2, 1, 1) workgroups (with local_size_x specialized to 32 -> 64 threads). */
    uint32_t *ind = (uint32_t *)(base + 1536);
    ind[0] = 2; ind[1] = 1; ind[2] = 1;

    VkShaderModuleCreateInfo smci = { .sType = VK_STRUCTURE_TYPE_SHADER_MODULE_CREATE_INFO, .codeSize = sizeof(SPV_PUSH_SPEC_UBO), .pCode = SPV_PUSH_SPEC_UBO };
    VkShaderModule mod;
    VK_CHECK(vkCreateShaderModule(c->dev, &smci, NULL, &mod));

    VkDescriptorSetLayoutBinding bindings[3] = {
        { 0, VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER, 1, VK_SHADER_STAGE_COMPUTE_BIT, NULL },
        { 1, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1, VK_SHADER_STAGE_COMPUTE_BIT, NULL },
        { 2, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER_DYNAMIC, 1, VK_SHADER_STAGE_COMPUTE_BIT, NULL },
    };
    VkDescriptorSetLayoutCreateInfo dslci = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO, .bindingCount = 3, .pBindings = bindings };
    VkDescriptorSetLayout dsl;
    VK_CHECK(vkCreateDescriptorSetLayout(c->dev, &dslci, NULL, &dsl));
    VkPushConstantRange pcr = { VK_SHADER_STAGE_COMPUTE_BIT, 0, 8 };
    VkPipelineLayoutCreateInfo plci = {
        .sType = VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO,
        .setLayoutCount = 1, .pSetLayouts = &dsl,
        .pushConstantRangeCount = 1, .pPushConstantRanges = &pcr,
    };
    VkPipelineLayout pl;
    VK_CHECK(vkCreatePipelineLayout(c->dev, &plci, NULL, &pl));

    struct { uint32_t wg_x; uint32_t taps; float bias; } spec_data = { 32u, 3u, 7.5f };
    VkSpecializationMapEntry spec_entries[3] = {
        { 0, 0, 4 }, { 1, 4, 4 }, { 2, 8, 4 },
    };
    VkSpecializationInfo spec_info = { 3, spec_entries, sizeof(spec_data), &spec_data };
    VkComputePipelineCreateInfo cpci = {
        .sType = VK_STRUCTURE_TYPE_COMPUTE_PIPELINE_CREATE_INFO,
        .stage = {
            .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO,
            .stage = VK_SHADER_STAGE_COMPUTE_BIT, .module = mod, .pName = "main",
            .pSpecializationInfo = &spec_info,
        },
        .layout = pl,
    };
    VkPipeline pipe;
    VK_CHECK(vkCreateComputePipelines(c->dev, VK_NULL_HANDLE, 1, &cpci, NULL, &pipe));

    VkDescriptorPoolSize dps[3] = {
        { VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER, 1 },
        { VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1 },
        { VK_DESCRIPTOR_TYPE_STORAGE_BUFFER_DYNAMIC, 1 },
    };
    VkDescriptorPoolCreateInfo dpci = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO, .maxSets = 1, .poolSizeCount = 3, .pPoolSizes = dps };
    VkDescriptorPool dp;
    VK_CHECK(vkCreateDescriptorPool(c->dev, &dpci, NULL, &dp));
    VkDescriptorSetAllocateInfo dsai = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO, .descriptorPool = dp, .descriptorSetCount = 1, .pSetLayouts = &dsl };
    VkDescriptorSet ds;
    VK_CHECK(vkAllocateDescriptorSets(c->dev, &dsai, &ds));

    VkDescriptorBufferInfo bi[3] = { { bUbo, 0, 256 }, { bIn, 0, 256 }, { bOut, 0, 256 } };
    VkWriteDescriptorSet writes[3] = {
        { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = ds, .dstBinding = 0, .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER, .pBufferInfo = &bi[0] },
        { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = ds, .dstBinding = 1, .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .pBufferInfo = &bi[1] },
        { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = ds, .dstBinding = 2, .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER_DYNAMIC, .pBufferInfo = &bi[2] },
    };
    vkUpdateDescriptorSets(c->dev, 3, writes, 0, NULL);

    /* Record TWO dispatches with DIFFERENT push constants and DIFFERENT dynamic offsets in ONE command buffer! */
    struct { uint32_t count; float scale; } pc1 = { 64u, 2.0f }, pc2 = { 64u, 0.5f };
    uint32_t dyn0 = 0, dyn1 = 256;
    VkCommandBuffer cb = begin_cmd(c);
    vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_COMPUTE, pipe);
    vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_COMPUTE, pl, 0, 1, &ds, 1, &dyn0);
    vkCmdPushConstants(cb, pl, VK_SHADER_STAGE_COMPUTE_BIT, 0, 8, &pc1);
    vkCmdDispatch(cb, 2, 1, 1);

    vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_COMPUTE, pl, 0, 1, &ds, 1, &dyn1);
    vkCmdPushConstants(cb, pl, VK_SHADER_STAGE_COMPUTE_BIT, 0, 8, &pc2);
    vkCmdDispatchIndirect(cb, bInd, 0);
    end_submit_wait(c, cb);

    float *out0 = (float *)(base + 1024);
    float *out1 = (float *)(base + 1280);
    for (uint32_t i = 0; i < 64; i++) {
        float x = (float)(i + 1);
        float wsum = x * (1.0f + 2.0f + 3.0f);
        float exp0 = wsum * 2.0f + 7.5f;
        float exp1 = wsum * 0.5f + 7.5f;
        CHECK(fabsf(out0[i] - exp0) < 1e-4f, "push+spec+ubo dispatch 0 mismatch");
        CHECK(fabsf(out1[i] - exp1) < 1e-4f, "push+spec+ubo+indirect+dynOffset dispatch 1 mismatch");
    }

    vkUnmapMemory(c->dev, shared_mem);
    vkDestroyDescriptorPool(c->dev, dp, NULL);
    vkDestroyPipeline(c->dev, pipe, NULL);
    vkDestroyPipelineLayout(c->dev, pl, NULL);
    vkDestroyDescriptorSetLayout(c->dev, dsl, NULL);
    vkDestroyShaderModule(c->dev, mod, NULL);
    vkDestroyBuffer(c->dev, bUbo, NULL); vkDestroyBuffer(c->dev, bIn, NULL);
    vkDestroyBuffer(c->dev, bOut, NULL); vkDestroyBuffer(c->dev, bInd, NULL);
    vkFreeMemory(c->dev, shared_mem, NULL);
    printf("PASS push_spec_ubo_alias_indirect_dynOffset\n");
}

/* Test 4: Transfers (FillBuffer zero & non-zero, UpdateBuffer, aligned & unaligned 18-byte CopyBuffer) + Timeline Semaphore */
static void test_transfers_and_timeline(VkCtx *c) {
    VkBuffer bSrc, bDst;
    VkDeviceMemory mSrc, mDst;
    create_buf_mem(c, 512, VK_BUFFER_USAGE_TRANSFER_SRC_BIT | VK_BUFFER_USAGE_TRANSFER_DST_BIT, c->host_mem_type, &bSrc, &mSrc);
    create_buf_mem(c, 512, VK_BUFFER_USAGE_TRANSFER_SRC_BIT | VK_BUFFER_USAGE_TRANSFER_DST_BIT, c->host_mem_type, &bDst, &mDst);

    uint8_t *src, *dst;
    VK_CHECK(vkMapMemory(c->dev, mSrc, 0, VK_WHOLE_SIZE, 0, (void **)&src));
    VK_CHECK(vkMapMemory(c->dev, mDst, 0, VK_WHOLE_SIZE, 0, (void **)&dst));
    for (uint32_t i = 0; i < 512; i++) src[i] = (uint8_t)((i * 37 + 13) & 0xffu);
    memset(dst, 0xaa, 512);

    /* Create Vulkan 1.2 timeline semaphore */
    VkSemaphoreTypeCreateInfo stci = { .sType = VK_STRUCTURE_TYPE_SEMAPHORE_TYPE_CREATE_INFO, .semaphoreType = VK_SEMAPHORE_TYPE_TIMELINE, .initialValue = 1 };
    VkSemaphoreCreateInfo sci = { .sType = VK_STRUCTURE_TYPE_SEMAPHORE_CREATE_INFO, .pNext = &stci };
    VkSemaphore tsem;
    VK_CHECK(vkCreateSemaphore(c->dev, &sci, NULL, &tsem));

    uint32_t upd_words[4] = { 0x11223344u, 0x55667788u, 0x99aabbccu, 0xddeeff00u };
    VkCommandBuffer cb = begin_cmd(c);
    vkCmdFillBuffer(cb, bDst, 0, 128, 0u);
    vkCmdFillBuffer(cb, bDst, 128, 64, 0xCAFEBABEu);
    vkCmdUpdateBuffer(cb, bDst, 256, 16, upd_words);
    /* Unaligned 18-byte copy from src[3..21] -> dst[301..319] */
    VkBufferCopy unaligned = { 3, 301, 18 };
    vkCmdCopyBuffer(cb, bSrc, bDst, 1, &unaligned);
    VK_CHECK(vkEndCommandBuffer(cb));

    uint64_t sig_val = 2;
    VkTimelineSemaphoreSubmitInfo tssi = {
        .sType = VK_STRUCTURE_TYPE_TIMELINE_SEMAPHORE_SUBMIT_INFO,
        .signalSemaphoreValueCount = 1, .pSignalSemaphoreValues = &sig_val,
    };
    VkSubmitInfo si = {
        .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .pNext = &tssi,
        .commandBufferCount = 1, .pCommandBuffers = &cb,
        .signalSemaphoreCount = 1, .pSignalSemaphores = &tsem,
    };
    VK_CHECK(vkQueueSubmit(c->queue, 1, &si, VK_NULL_HANDLE));

    VkSemaphoreWaitInfo swi = {
        .sType = VK_STRUCTURE_TYPE_SEMAPHORE_WAIT_INFO,
        .semaphoreCount = 1, .pSemaphores = &tsem, .pValues = &sig_val,
    };
    VK_CHECK(vkWaitSemaphores(c->dev, &swi, UINT64_MAX));
    uint64_t cur_val = 0;
    VK_CHECK(vkGetSemaphoreCounterValue(c->dev, tsem, &cur_val));
    CHECK(cur_val == 2, "timeline semaphore counter != 2");

    uint32_t *dst32 = (uint32_t *)dst;
    for (uint32_t i = 0; i < 32; i++) CHECK(dst32[i] == 0u, "fillBuffer zero mismatch");
    for (uint32_t i = 32; i < 48; i++) CHECK(dst32[i] == 0xCAFEBABEu, "fillBuffer non-zero mismatch");
    for (uint32_t i = 0; i < 4; i++) CHECK(dst32[64 + i] == upd_words[i], "updateBuffer mismatch");
    for (uint32_t i = 0; i < 18; i++) CHECK(dst[301 + i] == src[3 + i], "unaligned 18-byte copyBuffer mismatch");

    vkFreeCommandBuffers(c->dev, c->cmd_pool, 1, &cb);
    vkDestroySemaphore(c->dev, tsem, NULL);
    vkUnmapMemory(c->dev, mSrc); vkUnmapMemory(c->dev, mDst);
    vkDestroyBuffer(c->dev, bSrc, NULL); vkFreeMemory(c->dev, mSrc, NULL);
    vkDestroyBuffer(c->dev, bDst, NULL); vkFreeMemory(c->dev, mDst, NULL);
    printf("PASS transfers_and_timeline (fill0 + fillConst + update + unaligned18B + timelineSem)\n");
}

/* Test 5: Quantized block_q4_0 (stride 18, aliased bindings) + 8-bit/16-bit atomic CAS stores */
static void test_q4_sub32(VkCtx *c) {
    const uint32_t N = 64;
    VkBuffer bBlocks, bF32, bU8, bF16;
    VkDeviceMemory mBlocks, mF32, mU8, mF16;
    create_buf_mem(c, N * 18, VK_BUFFER_USAGE_STORAGE_BUFFER_BIT, c->host_mem_type, &bBlocks, &mBlocks);
    create_buf_mem(c, N * 4, VK_BUFFER_USAGE_STORAGE_BUFFER_BIT, c->host_mem_type, &bF32, &mF32);
    create_buf_mem(c, N * 1, VK_BUFFER_USAGE_STORAGE_BUFFER_BIT, c->host_mem_type, &bU8, &mU8);
    create_buf_mem(c, N * 2, VK_BUFFER_USAGE_STORAGE_BUFFER_BIT, c->host_mem_type, &bF16, &mF16);

    uint8_t *pBlk, *pU8;
    float *pF32;
    uint16_t *pF16;
    VK_CHECK(vkMapMemory(c->dev, mBlocks, 0, VK_WHOLE_SIZE, 0, (void **)&pBlk));
    VK_CHECK(vkMapMemory(c->dev, mF32, 0, VK_WHOLE_SIZE, 0, (void **)&pF32));
    VK_CHECK(vkMapMemory(c->dev, mU8, 0, VK_WHOLE_SIZE, 0, (void **)&pU8));
    VK_CHECK(vkMapMemory(c->dev, mF16, 0, VK_WHOLE_SIZE, 0, (void **)&pF16));

    for (uint32_t i = 0; i < N; i++) {
        uint8_t *blk = pBlk + i * 18;
        uint16_t d16 = f32_to_f16((float)(i % 8 + 1) * 0.25f);
        memcpy(blk, &d16, 2);
        for (uint32_t j = 0; j < 16; j++) blk[2 + j] = (uint8_t)((i + j * 3) & 0x1fu);
    }

    VkShaderModuleCreateInfo smci = { .sType = VK_STRUCTURE_TYPE_SHADER_MODULE_CREATE_INFO, .codeSize = sizeof(SPV_Q4_SUB32), .pCode = SPV_Q4_SUB32 };
    VkShaderModule mod;
    VK_CHECK(vkCreateShaderModule(c->dev, &smci, NULL, &mod));

    VkDescriptorSetLayoutBinding bindings[4] = {
        { 0, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1, VK_SHADER_STAGE_COMPUTE_BIT, NULL },
        { 1, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1, VK_SHADER_STAGE_COMPUTE_BIT, NULL },
        { 2, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1, VK_SHADER_STAGE_COMPUTE_BIT, NULL },
        { 3, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1, VK_SHADER_STAGE_COMPUTE_BIT, NULL },
    };
    VkDescriptorSetLayoutCreateInfo dslci = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO, .bindingCount = 4, .pBindings = bindings };
    VkDescriptorSetLayout dsl;
    VK_CHECK(vkCreateDescriptorSetLayout(c->dev, &dslci, NULL, &dsl));
    VkPipelineLayoutCreateInfo plci = { .sType = VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO, .setLayoutCount = 1, .pSetLayouts = &dsl };
    VkPipelineLayout pl;
    VK_CHECK(vkCreatePipelineLayout(c->dev, &plci, NULL, &pl));
    VkComputePipelineCreateInfo cpci = {
        .sType = VK_STRUCTURE_TYPE_COMPUTE_PIPELINE_CREATE_INFO,
        .stage = { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_COMPUTE_BIT, .module = mod, .pName = "main" },
        .layout = pl,
    };
    VkPipeline pipe;
    VK_CHECK(vkCreateComputePipelines(c->dev, VK_NULL_HANDLE, 1, &cpci, NULL, &pipe));

    VkDescriptorPoolSize dps = { VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 4 };
    VkDescriptorPoolCreateInfo dpci = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO, .maxSets = 1, .poolSizeCount = 1, .pPoolSizes = &dps };
    VkDescriptorPool dp;
    VK_CHECK(vkCreateDescriptorPool(c->dev, &dpci, NULL, &dp));
    VkDescriptorSetAllocateInfo dsai = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO, .descriptorPool = dp, .descriptorSetCount = 1, .pSetLayouts = &dsl };
    VkDescriptorSet ds;
    VK_CHECK(vkAllocateDescriptorSets(c->dev, &dsai, &ds));

    VkDescriptorBufferInfo bi[4] = {
        { bBlocks, 0, VK_WHOLE_SIZE }, { bF32, 0, VK_WHOLE_SIZE },
        { bU8, 0, VK_WHOLE_SIZE }, { bF16, 0, VK_WHOLE_SIZE },
    };
    VkWriteDescriptorSet writes[4];
    for (uint32_t k = 0; k < 4; k++) {
        writes[k] = (VkWriteDescriptorSet){
            .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = ds, .dstBinding = k,
            .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .pBufferInfo = &bi[k],
        };
    }
    vkUpdateDescriptorSets(c->dev, 4, writes, 0, NULL);

    VkCommandBuffer cb = begin_cmd(c);
    vkCmdBindPipeline(cb, VK_PIPELINE_BIND_POINT_COMPUTE, pipe);
    vkCmdBindDescriptorSets(cb, VK_PIPELINE_BIND_POINT_COMPUTE, pl, 0, 1, &ds, 0, NULL);
    vkCmdDispatch(cb, 1, 1, 1);
    end_submit_wait(c, cb);

    for (uint32_t i = 0; i < N; i++) {
        float d = (float)(i % 8 + 1) * 0.25f;
        uint32_t sum = 0;
        for (uint32_t j = 0; j < 16; j++) sum += ((i + j * 3) & 0x1fu);
        uint32_t p16_lo = (i & 0x1fu);
        float exp_f32 = d * (float)sum + (float)p16_lo;
        uint8_t exp_u8 = (uint8_t)((sum + i) & 0xffu);
        float exp_f16 = d * 2.0f;
        CHECK(fabsf(pF32[i] - exp_f32) < 1e-4f, "q4_0 aliased read mismatch");
        CHECK(pU8[i] == exp_u8, "uint8_t atomic store mismatch");
        CHECK(fabsf(f16_to_f32(pF16[i]) - exp_f16) < 1e-3f, "float16_t atomic store mismatch");
    }

    vkUnmapMemory(c->dev, mBlocks); vkUnmapMemory(c->dev, mF32);
    vkUnmapMemory(c->dev, mU8); vkUnmapMemory(c->dev, mF16);
    vkDestroyDescriptorPool(c->dev, dp, NULL);
    vkDestroyPipeline(c->dev, pipe, NULL);
    vkDestroyPipelineLayout(c->dev, pl, NULL);
    vkDestroyDescriptorSetLayout(c->dev, dsl, NULL);
    vkDestroyShaderModule(c->dev, mod, NULL);
    vkDestroyBuffer(c->dev, bBlocks, NULL); vkFreeMemory(c->dev, mBlocks, NULL);
    vkDestroyBuffer(c->dev, bF32, NULL); vkFreeMemory(c->dev, mF32, NULL);
    vkDestroyBuffer(c->dev, bU8, NULL); vkFreeMemory(c->dev, mU8, NULL);
    vkDestroyBuffer(c->dev, bF16, NULL); vkFreeMemory(c->dev, mF16, NULL);
    printf("PASS q4_sub32 (stride18 aliased + uint8/float16 atomic CAS stores)\n");
}

/* Test 6: Malformed SPIR-V, unsupported Float64, unsupported feature/extension, then valid recovery */
static void test_error_recovery(VkCtx *c) {
    /* 1. Malformed SPIR-V magic */
    uint32_t bogus[6] = { 0xdeadbeefu, 0, 0, 0, 0, 0 };
    VkShaderModuleCreateInfo bad1 = { .sType = VK_STRUCTURE_TYPE_SHADER_MODULE_CREATE_INFO, .codeSize = sizeof(bogus), .pCode = bogus };
    VkShaderModule mod = VK_NULL_HANDLE;
    VkResult r1 = vkCreateShaderModule(c->dev, &bad1, NULL, &mod);
    CHECK(r1 != VK_SUCCESS && mod == VK_NULL_HANDLE, "malformed SPIR-V must be rejected");

    /* 2. Unsupported Float64 SPIR-V */
    VkShaderModuleCreateInfo bad2 = { .sType = VK_STRUCTURE_TYPE_SHADER_MODULE_CREATE_INFO, .codeSize = sizeof(SPV_BAD_F64), .pCode = SPV_BAD_F64 };
    VkResult r2 = vkCreateShaderModule(c->dev, &bad2, NULL, &mod);
    CHECK(r2 != VK_SUCCESS && mod == VK_NULL_HANDLE, "Float64 SPIR-V must be rejected");

    /* 3. Unsupported device extension & unsupported feature */
    float prio = 1.0f;
    VkDeviceQueueCreateInfo qci = { .sType = VK_STRUCTURE_TYPE_DEVICE_QUEUE_CREATE_INFO, .queueFamilyIndex = 0, .queueCount = 1, .pQueuePriorities = &prio };
    const char *bad_ext = "VK_KHR_ray_tracing_pipeline";
    VkDeviceCreateInfo dci_ext = {
        .sType = VK_STRUCTURE_TYPE_DEVICE_CREATE_INFO,
        .queueCreateInfoCount = 1, .pQueueCreateInfos = &qci,
        .enabledExtensionCount = 1, .ppEnabledExtensionNames = &bad_ext,
    };
    VkDevice bad_dev = VK_NULL_HANDLE;
    VkResult r3 = vkCreateDevice(c->phys, &dci_ext, NULL, &bad_dev);
    CHECK(r3 == VK_ERROR_EXTENSION_NOT_PRESENT, "unsupported device extension must return VK_ERROR_EXTENSION_NOT_PRESENT");

    VkPhysicalDeviceFeatures bad_feats = { .shaderFloat64 = VK_TRUE };
    VkDeviceCreateInfo dci_feat = {
        .sType = VK_STRUCTURE_TYPE_DEVICE_CREATE_INFO,
        .queueCreateInfoCount = 1, .pQueueCreateInfos = &qci,
        .pEnabledFeatures = &bad_feats,
    };
    VkResult r4 = vkCreateDevice(c->phys, &dci_feat, NULL, &bad_dev);
    CHECK(r4 == VK_ERROR_FEATURE_NOT_PRESENT, "unsupported shaderFloat64 feature must return VK_ERROR_FEATURE_NOT_PRESENT");

    /* 4. Mapping DEVICE_LOCAL memory must fail cleanly */
    VkBuffer tmp_buf;
    VkDeviceMemory tmp_mem;
    create_buf_mem(c, 256, VK_BUFFER_USAGE_STORAGE_BUFFER_BIT, c->dev_mem_type, &tmp_buf, &tmp_mem);
    void *ptr = NULL;
    CHECK(vkMapMemory(c->dev, tmp_mem, 0, VK_WHOLE_SIZE, 0, &ptr) == VK_ERROR_MEMORY_MAP_FAILED,
          "vkMapMemory on DEVICE_LOCAL must fail");
    vkDestroyBuffer(c->dev, tmp_buf, NULL);
    vkFreeMemory(c->dev, tmp_mem, NULL);

    /* 5. Subsequent valid compute submit on the SAME device must succeed cleanly! */
    test_vecadd(c);
    printf("PASS error_recovery (malformed/f64/ext/feat rejected + valid submit succeeded)\n");
}

/* Test 7: Transfer optimization hazards (P0-1, P0-2, P1-1, B30 post-action copy, lazy stale sync, 10x persistent loop) */
static void test_transfer_hazards(VkCtx *c) {
    /* 1. P0-1: in-flight appended_rbs must not be overwritten by old shadow on Submit 2 read */
    VkBuffer bM, bDevA, bDevB, bOut;
    VkDeviceMemory mM, mDevA, mDevB, mOut;
    create_buf_mem(c, 4096, VK_BUFFER_USAGE_TRANSFER_SRC_BIT | VK_BUFFER_USAGE_TRANSFER_DST_BIT | VK_BUFFER_USAGE_STORAGE_BUFFER_BIT, c->host_mem_type, &bM, &mM);
    create_buf_mem(c, 4096, VK_BUFFER_USAGE_TRANSFER_SRC_BIT | VK_BUFFER_USAGE_TRANSFER_DST_BIT | VK_BUFFER_USAGE_STORAGE_BUFFER_BIT, c->dev_mem_type, &bDevA, &mDevA);
    create_buf_mem(c, 4096, VK_BUFFER_USAGE_TRANSFER_SRC_BIT | VK_BUFFER_USAGE_TRANSFER_DST_BIT | VK_BUFFER_USAGE_STORAGE_BUFFER_BIT, c->dev_mem_type, &bDevB, &mDevB);
    create_buf_mem(c, 4096, VK_BUFFER_USAGE_TRANSFER_SRC_BIT | VK_BUFFER_USAGE_TRANSFER_DST_BIT, c->host_mem_type, &bOut, &mOut);

    uint32_t *pM = NULL, *pOut = NULL;
    VK_CHECK(vkMapMemory(c->dev, mM, 0, VK_WHOLE_SIZE, 0, (void **)&pM));
    VK_CHECK(vkMapMemory(c->dev, mOut, 0, VK_WHOLE_SIZE, 0, (void **)&pOut));
    for (uint32_t i = 0; i < 1024; i++) {
        pM[i] = 0xDEADBEEFu;
        pOut[i] = 0u;
    }

    VkFenceCreateInfo fci = { .sType = VK_STRUCTURE_TYPE_FENCE_CREATE_INFO };
    VkFence f1, f2;
    VK_CHECK(vkCreateFence(c->dev, &fci, NULL, &f1));
    VK_CHECK(vkCreateFence(c->dev, &fci, NULL, &f2));

    VkCommandBuffer cb1 = begin_cmd(c);
    vkCmdFillBuffer(cb1, bM, 0, 1024, 0xCAFEBABEu);
    VK_CHECK(vkEndCommandBuffer(cb1));
    VkSubmitInfo si1 = { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &cb1 };
    VK_CHECK(vkQueueSubmit(c->queue, 1, &si1, f1));

    /* Submit 2 immediately (no wait on f1!) reading bM -> bDevA -> bOut */
    VkCommandBuffer cb2 = begin_cmd(c);
    VkBufferCopy cp1024 = { 0, 0, 1024 };
    vkCmdCopyBuffer(cb2, bM, bDevA, 1, &cp1024);
    vkCmdCopyBuffer(cb2, bDevA, bOut, 1, &cp1024);
    VK_CHECK(vkEndCommandBuffer(cb2));
    VkSubmitInfo si2 = { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &cb2 };
    VK_CHECK(vkQueueSubmit(c->queue, 1, &si2, f2));

    VkFence pair[2] = { f1, f2 };
    VK_CHECK(vkWaitForFences(c->dev, 2, pair, VK_TRUE, UINT64_MAX));
    for (uint32_t i = 0; i < 256; i++) {
        CHECK(pOut[i] == 0xCAFEBABEu, "P0-1 E2E: Submit 2 read stale shadow instead of Submit 1 GPU result");
        CHECK(pM[i] == 0xCAFEBABEu, "P0-1 E2E: mapped shadow mismatch");
    }
    vkFreeCommandBuffers(c->dev, c->cmd_pool, 1, &cb1);
    vkFreeCommandBuffers(c->dev, c->cmd_pool, 1, &cb2);

    /* 2. P0-1 overlapping cross-submit fused readbacks into the same mapped memory */
    VK_CHECK(vkResetFences(c->dev, 2, pair));
    VkCommandBuffer cbSeed = begin_cmd(c);
    vkCmdFillBuffer(cbSeed, bDevA, 0, 1024, 0x11111111u);
    vkCmdFillBuffer(cbSeed, bDevB, 0, 1024, 0x22222222u);
    end_submit_wait(c, cbSeed);

    cb1 = begin_cmd(c);
    vkCmdCopyBuffer(cb1, bDevA, bOut, 1, &cp1024);
    VK_CHECK(vkEndCommandBuffer(cb1));
    cb2 = begin_cmd(c);
    vkCmdCopyBuffer(cb2, bDevB, bOut, 1, &cp1024);
    VK_CHECK(vkEndCommandBuffer(cb2));
    si1.pCommandBuffers = &cb1;
    si2.pCommandBuffers = &cb2;
    VK_CHECK(vkQueueSubmit(c->queue, 1, &si1, f1));
    VK_CHECK(vkQueueSubmit(c->queue, 1, &si2, f2));
    VK_CHECK(vkWaitForFences(c->dev, 2, pair, VK_TRUE, UINT64_MAX));
    for (uint32_t i = 0; i < 256; i++) {
        CHECK(pOut[i] == 0x22222222u, "P0-1 E2E: later overlapping fused readback must win");
    }
    vkFreeCommandBuffers(c->dev, c->cmd_pool, 1, &cb1);
    vkFreeCommandBuffers(c->dev, c->cmd_pool, 1, &cb2);

    /* 3. P0-2: waitAll=VK_FALSE with mixed fused readback + DIRECT_UPLOAD + fence status check + freeing in-flight memory */
    VK_CHECK(vkResetFences(c->dev, 2, pair));
    for (uint32_t i = 0; i < 256; i++) pM[i] = 0x66660000u + i;
    VkBuffer bTmp; VkDeviceMemory mTmp;
    create_buf_mem(c, 4096, VK_BUFFER_USAGE_TRANSFER_DST_BIT, c->host_mem_type, &bTmp, &mTmp);
    void *pTmp = NULL;
    VK_CHECK(vkMapMemory(c->dev, mTmp, 0, VK_WHOLE_SIZE, 0, &pTmp));
    cb1 = begin_cmd(c);
    vkCmdCopyBuffer(cb1, bDevA, bTmp, 1, &cp1024);
    VK_CHECK(vkEndCommandBuffer(cb1));
    cb2 = begin_cmd(c);
    vkCmdCopyBuffer(cb2, bM, bDevB, 1, &cp1024);
    VK_CHECK(vkEndCommandBuffer(cb2));
    si1.pCommandBuffers = &cb1;
    si2.pCommandBuffers = &cb2;
    VK_CHECK(vkQueueSubmit(c->queue, 1, &si1, f1));
    VK_CHECK(vkQueueSubmit(c->queue, 1, &si2, f2));
    VK_CHECK(vkWaitForFences(c->dev, 2, pair, VK_FALSE, UINT64_MAX));
    VkResult st1 = vkGetFenceStatus(c->dev, f1);
    VkResult st2 = vkGetFenceStatus(c->dev, f2);
    CHECK((st1 == VK_SUCCESS || st1 == VK_NOT_READY) && (st2 == VK_SUCCESS || st2 == VK_NOT_READY),
          "P0-2 E2E: fence status after waitAll=VK_FALSE must be SUCCESS or NOT_READY");
    CHECK(st1 == VK_SUCCESS || st2 == VK_SUCCESS,
          "P0-2 E2E: at least one fence must be signaled after waitAll=VK_FALSE returned VK_SUCCESS");
    /* Free mTmp even if f1 is still in flight (must sync=1 cleanly without UAF) */
    vkDestroyBuffer(c->dev, bTmp, NULL);
    vkFreeMemory(c->dev, mTmp, NULL);
    VK_CHECK(vkWaitForFences(c->dev, 2, pair, VK_TRUE, UINT64_MAX));
    CHECK(vkGetFenceStatus(c->dev, f1) == VK_SUCCESS && vkGetFenceStatus(c->dev, f2) == VK_SUCCESS,
          "P0-2 E2E: both fences must be signaled after waitAll=VK_TRUE");
    VkCommandBuffer cbVerifyB = begin_cmd(c);
    vkCmdCopyBuffer(cbVerifyB, bDevB, bOut, 1, &cp1024);
    end_submit_wait(c, cbVerifyB);
    for (uint32_t i = 0; i < 256; i++) {
        CHECK(pOut[i] == 0x66660000u + i, "P0-2 E2E: Submit 2 DIRECT_UPLOAD data mismatch");
    }
    vkFreeCommandBuffers(c->dev, c->cmd_pool, 1, &cb1);
    vkFreeCommandBuffers(c->dev, c->cmd_pool, 1, &cb2);

    /* 4. P1-1: vkUnmapMemory with in-flight fused readback must preserve disjoint CPU writes */
    VK_CHECK(vkResetFences(c->dev, 2, pair));
    VkBuffer bU; VkDeviceMemory mU;
    create_buf_mem(c, 1024, VK_BUFFER_USAGE_TRANSFER_SRC_BIT | VK_BUFFER_USAGE_TRANSFER_DST_BIT, c->host_mem_type, &bU, &mU);
    uint32_t *pU = NULL;
    VK_CHECK(vkMapMemory(c->dev, mU, 0, VK_WHOLE_SIZE, 0, (void **)&pU));
    memset(pU, 0, 1024);
    cb1 = begin_cmd(c);
    vkCmdFillBuffer(cb1, bU, 0, 512, 0x44444444u);
    VK_CHECK(vkEndCommandBuffer(cb1));
    si1.pCommandBuffers = &cb1;
    VK_CHECK(vkQueueSubmit(c->queue, 1, &si1, f1));
    for (uint32_t i = 128; i < 256; i++) pU[i] = 0x77777777u;
    vkUnmapMemory(c->dev, mU);
    cb2 = begin_cmd(c);
    vkCmdCopyBuffer(cb2, bU, bOut, 1, &cp1024);
    end_submit_wait(c, cb2);
    VK_CHECK(vkWaitForFences(c->dev, 1, &f1, VK_TRUE, UINT64_MAX));
    for (uint32_t i = 0; i < 128; i++) CHECK(pOut[i] == 0x44444444u, "P1-1 E2E: GPU half mismatch");
    for (uint32_t i = 128; i < 256; i++) CHECK(pOut[i] == 0x77777777u, "P1-1 E2E: disjoint CPU half lost on unmap");
    vkFreeCommandBuffers(c->dev, c->cmd_pool, 1, &cb1);
    vkDestroyBuffer(c->dev, bU, NULL); vkFreeMemory(c->dev, mU, NULL);

    /* 5. B30 / P1-10: post-action CopyBuffer(host->dev) (no prefix DIRECT_UPLOAD) + lazy stale sync + 10x persistent loop */
    for (uint32_t i = 0; i < 256; i++) pM[i] = 0x33330000u + i;
    VkCommandBuffer cbPost = begin_cmd(c);
    vkCmdFillBuffer(cbPost, bDevA, 0, 1024, 0x99999999u);
    vkCmdCopyBuffer(cbPost, bM, bDevA, 1, &cp1024); /* after FillBuffer -> must NOT hoist ahead of FillBuffer! */
    vkCmdCopyBuffer(cbPost, bDevA, bOut, 1, &cp1024);
    end_submit_wait(c, cbPost);
    for (uint32_t i = 0; i < 256; i++) {
        CHECK(pOut[i] == 0x33330000u + i, "B30 E2E: post-action CopyBuffer was erroneously hoisted ahead of FillBuffer");
    }

    /* 5b. True lazy stale sync (sync_stale_gpu_buf): partial map [0..256), prefix DIRECT_UPLOAD [0..256) + unmapped-overlapping
           FillBuffer [128..384) -> fallback_rbs sets has_gpu_dirty=[128..384) while mark_direct_upload_stale marks [0..128) stale.
           Immediately submitting cbLazy reading [0..512) without unmapping or waiting skips normal mapped upload (overlaps gpu_dirty),
           so [0..128) reaches bOut ONLY if mark_direct_upload_stale + sync_stale_gpu_buf ran! */
    vkUnmapMemory(c->dev, mM);
    VkCommandBuffer cbInitM = begin_cmd(c);
    vkCmdFillBuffer(cbInitM, bM, 0, 1024, 0x11111111u);
    end_submit_wait(c, cbInitM);
    VK_CHECK(vkMapMemory(c->dev, mM, 0, 256, 0, (void **)&pM));
    for (uint32_t i = 0; i < 64; i++) pM[i] = 0x55550000u + i;
    VK_CHECK(vkResetFences(c->dev, 2, pair));
    VkCommandBuffer cbDu = begin_cmd(c);
    VkBufferCopy cp256 = { 0, 0, 256 };
    vkCmdCopyBuffer(cbDu, bM, bDevA, 1, &cp256);         /* prefix DIRECT_UPLOAD [0..256) -> mM->buf still 0x11111111 */
    vkCmdFillBuffer(cbDu, bM, 128, 256, 0x88888888u);    /* [128..384) exceeds map_size=256 -> fallback_rbs & gpu_dirty */
    VK_CHECK(vkEndCommandBuffer(cbDu));
    si1.pCommandBuffers = &cbDu;
    VK_CHECK(vkQueueSubmit(c->queue, 1, &si1, f1));

    VkCommandBuffer cbLazy = begin_cmd(c);
    VkBufferCopy cp512 = { 0, 0, 512 };
    vkCmdCopyBuffer(cbLazy, bM, bOut, 1, &cp512);        /* immediately reads bM while has_gpu_dirty overlaps [0..256) */
    VK_CHECK(vkEndCommandBuffer(cbLazy));
    si2.pCommandBuffers = &cbLazy;
    VK_CHECK(vkQueueSubmit(c->queue, 1, &si2, f2));
    VK_CHECK(vkWaitForFences(c->dev, 2, pair, VK_TRUE, UINT64_MAX));
    for (uint32_t i = 0; i < 32; i++) {
        CHECK(pOut[i] == 0x55550000u + i, "B73 P1-4 E2E: lazy stale sync [0..128) missing (got stale 0x11111111)");
    }
    for (uint32_t i = 32; i < 96; i++) {
        CHECK(pOut[i] == 0x88888888u, "B73 P1-4 E2E: GPU FillBuffer [128..384) corrupted");
    }
    for (uint32_t i = 96; i < 128; i++) {
        CHECK(pOut[i] == 0x11111111u, "B73 P1-4 E2E: unmapped [384..512) corrupted");
    }
    vkFreeCommandBuffers(c->dev, c->cmd_pool, 1, &cbDu);
    vkFreeCommandBuffers(c->dev, c->cmd_pool, 1, &cbLazy);
    vkUnmapMemory(c->dev, mM);

    /* 5c. B73 P0-1 E2E: pipelined multi-submit timeline semaphore (Submit 1 fused rb -> tsem=1, Submit 2 DIRECT_UPLOAD -> tsem=2) */
    VK_CHECK(vkMapMemory(c->dev, mM, 0, VK_WHOLE_SIZE, 0, (void **)&pM));
    for (uint32_t i = 0; i < 256; i++) pM[i] = 0xDEADBEEFu;
    VkBuffer bUp; VkDeviceMemory mUp;
    create_buf_mem(c, 1024, VK_BUFFER_USAGE_TRANSFER_SRC_BIT, c->host_mem_type, &bUp, &mUp);
    uint32_t *pUp = NULL;
    VK_CHECK(vkMapMemory(c->dev, mUp, 0, VK_WHOLE_SIZE, 0, (void **)&pUp));
    for (uint32_t i = 0; i < 256; i++) pUp[i] = 0xABCD0000u + i;
    VkSemaphoreTypeCreateInfo stci = {
        .sType = VK_STRUCTURE_TYPE_SEMAPHORE_TYPE_CREATE_INFO,
        .semaphoreType = VK_SEMAPHORE_TYPE_TIMELINE,
        .initialValue = 0,
    };
    VkSemaphoreCreateInfo sci = { .sType = VK_STRUCTURE_TYPE_SEMAPHORE_CREATE_INFO, .pNext = &stci };
    VkSemaphore tsem = VK_NULL_HANDLE;
    VK_CHECK(vkCreateSemaphore(c->dev, &sci, NULL, &tsem));
    uint64_t tv1 = 1, tv2 = 2;
    VkTimelineSemaphoreSubmitInfo tsi1 = {
        .sType = VK_STRUCTURE_TYPE_TIMELINE_SEMAPHORE_SUBMIT_INFO,
        .signalSemaphoreValueCount = 1, .pSignalSemaphoreValues = &tv1,
    };
    VkTimelineSemaphoreSubmitInfo tsi2 = {
        .sType = VK_STRUCTURE_TYPE_TIMELINE_SEMAPHORE_SUBMIT_INFO,
        .signalSemaphoreValueCount = 1, .pSignalSemaphoreValues = &tv2,
    };
    cb1 = begin_cmd(c);
    vkCmdFillBuffer(cb1, bM, 0, 1024, 0xCAFEBABEu);
    VK_CHECK(vkEndCommandBuffer(cb1));
    cb2 = begin_cmd(c);
    vkCmdCopyBuffer(cb2, bUp, bDevB, 1, &cp1024);
    VK_CHECK(vkEndCommandBuffer(cb2));
    VkSubmitInfo tsi_s1 = {
        .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .pNext = &tsi1,
        .commandBufferCount = 1, .pCommandBuffers = &cb1,
        .signalSemaphoreCount = 1, .pSignalSemaphores = &tsem,
    };
    VkSubmitInfo tsi_s2 = {
        .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .pNext = &tsi2,
        .commandBufferCount = 1, .pCommandBuffers = &cb2,
        .signalSemaphoreCount = 1, .pSignalSemaphores = &tsem,
    };
    VK_CHECK(vkQueueSubmit(c->queue, 1, &tsi_s1, VK_NULL_HANDLE));
    VK_CHECK(vkQueueSubmit(c->queue, 1, &tsi_s2, VK_NULL_HANDLE));
    VkSemaphoreWaitInfo swi = {
        .sType = VK_STRUCTURE_TYPE_SEMAPHORE_WAIT_INFO,
        .semaphoreCount = 1, .pSemaphores = &tsem, .pValues = &tv2,
    };
    VK_CHECK(vkWaitSemaphores(c->dev, &swi, UINT64_MAX));
    uint64_t tcur = 0;
    VK_CHECK(vkGetSemaphoreCounterValue(c->dev, tsem, &tcur));
    CHECK(tcur == 2, "B73 P0-1 E2E: pipelined timeline semaphore counter must reach 2");
    for (uint32_t i = 0; i < 256; i++) {
        CHECK(pM[i] == 0xCAFEBABEu, "B73 P0-1 E2E: Submit 1 fused readback must complete before timeline wait(2) returns");
    }
    vkDestroySemaphore(c->dev, tsem, NULL);
    vkFreeCommandBuffers(c->dev, c->cmd_pool, 1, &cb1);
    vkFreeCommandBuffers(c->dev, c->cmd_pool, 1, &cb2);
    vkUnmapMemory(c->dev, mUp);
    vkDestroyBuffer(c->dev, bUp, NULL); vkFreeMemory(c->dev, mUp, NULL);
    vkUnmapMemory(c->dev, mM);

    /* 10 consecutive persistent-map DIRECT_UPLOAD + vecadd + fused readback iterations reusing fence & CB */
    const uint32_t N = 256;
    const VkDeviceSize vbytes = N * sizeof(float);
    VkShaderModuleCreateInfo smci = { .sType = VK_STRUCTURE_TYPE_SHADER_MODULE_CREATE_INFO, .codeSize = sizeof(SPV_VECADD), .pCode = SPV_VECADD };
    VkShaderModule mod; VK_CHECK(vkCreateShaderModule(c->dev, &smci, NULL, &mod));
    VkDescriptorSetLayoutBinding bnds[3] = {
        { 0, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1, VK_SHADER_STAGE_COMPUTE_BIT, NULL },
        { 1, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1, VK_SHADER_STAGE_COMPUTE_BIT, NULL },
        { 2, VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 1, VK_SHADER_STAGE_COMPUTE_BIT, NULL },
    };
    VkDescriptorSetLayout dsl;
    VkDescriptorSetLayoutCreateInfo dslci = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO, .bindingCount = 3, .pBindings = bnds };
    VK_CHECK(vkCreateDescriptorSetLayout(c->dev, &dslci, NULL, &dsl));
    VkPipelineLayout pl;
    VkPipelineLayoutCreateInfo plci = { .sType = VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO, .setLayoutCount = 1, .pSetLayouts = &dsl };
    VK_CHECK(vkCreatePipelineLayout(c->dev, &plci, NULL, &pl));
    VkPipeline pipe;
    VkComputePipelineCreateInfo cpci = {
        .sType = VK_STRUCTURE_TYPE_COMPUTE_PIPELINE_CREATE_INFO,
        .stage = { .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_COMPUTE_BIT, .module = mod, .pName = "main" },
        .layout = pl,
    };
    VK_CHECK(vkCreateComputePipelines(c->dev, VK_NULL_HANDLE, 1, &cpci, NULL, &pipe));
    VkDescriptorPoolSize dps = { VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 3 };
    VkDescriptorPool dp;
    VkDescriptorPoolCreateInfo dpci = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO, .maxSets = 1, .poolSizeCount = 1, .pPoolSizes = &dps };
    VK_CHECK(vkCreateDescriptorPool(c->dev, &dpci, NULL, &dp));
    VkDescriptorSet ds;
    VkDescriptorSetAllocateInfo dsai = { .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO, .descriptorPool = dp, .descriptorSetCount = 1, .pSetLayouts = &dsl };
    VK_CHECK(vkAllocateDescriptorSets(c->dev, &dsai, &ds));
    VkBuffer bC; VkDeviceMemory mC;
    create_buf_mem(c, vbytes, VK_BUFFER_USAGE_STORAGE_BUFFER_BIT | VK_BUFFER_USAGE_TRANSFER_SRC_BIT, c->dev_mem_type, &bC, &mC);
    VkDescriptorBufferInfo bi[3] = { { bDevA, 0, vbytes }, { bDevB, 0, vbytes }, { bC, 0, vbytes } };
    VkWriteDescriptorSet writes[3] = {
        { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = ds, .dstBinding = 0, .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .pBufferInfo = &bi[0] },
        { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = ds, .dstBinding = 1, .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .pBufferInfo = &bi[1] },
        { .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = ds, .dstBinding = 2, .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, .pBufferInfo = &bi[2] },
    };
    vkUpdateDescriptorSets(c->dev, 3, writes, 0, NULL);

    float *fM = NULL;
    VK_CHECK(vkMapMemory(c->dev, mM, 0, VK_WHOLE_SIZE, 0, (void **)&fM));
    VkCommandBuffer cbLoop = begin_cmd(c);
    VkBufferCopy cpA = { 0, 0, vbytes }, cpB = { vbytes, 0, vbytes }, cpC = { 0, 0, vbytes };
    vkCmdCopyBuffer(cbLoop, bM, bDevA, 1, &cpA);
    vkCmdCopyBuffer(cbLoop, bM, bDevB, 1, &cpB);
    vkCmdPipelineBarrier(cbLoop, VK_PIPELINE_STAGE_TRANSFER_BIT, VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT, 0, 0, NULL, 0, NULL, 0, NULL);
    vkCmdBindPipeline(cbLoop, VK_PIPELINE_BIND_POINT_COMPUTE, pipe);
    vkCmdBindDescriptorSets(cbLoop, VK_PIPELINE_BIND_POINT_COMPUTE, pl, 0, 1, &ds, 0, NULL);
    vkCmdDispatch(cbLoop, N / 64, 1, 1);
    vkCmdPipelineBarrier(cbLoop, VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT, VK_PIPELINE_STAGE_TRANSFER_BIT, 0, 0, NULL, 0, NULL, 0, NULL);
    vkCmdCopyBuffer(cbLoop, bC, bM, 1, &cpC);
    VK_CHECK(vkEndCommandBuffer(cbLoop));
    for (uint32_t iter = 0; iter < 10; iter++) {
        for (uint32_t i = 0; i < N; i++) {
            fM[i] = (float)(iter + 1) + (float)i * 0.5f;
            fM[N + i] = (float)(iter * 2) - (float)i * 0.25f;
        }
        VK_CHECK(vkResetFences(c->dev, 1, &f1));
        VkSubmitInfo siL = { .sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &cbLoop };
        VK_CHECK(vkQueueSubmit(c->queue, 1, &siL, f1));
        VK_CHECK(vkWaitForFences(c->dev, 1, &f1, VK_TRUE, UINT64_MAX));
        for (uint32_t i = 0; i < N; i++) {
            float exp = ((float)(iter + 1) + (float)i * 0.5f) + ((float)(iter * 2) - (float)i * 0.25f);
            CHECK(fabsf(fM[i] - exp) < 1e-5f, "10x persistent submit+readback mismatch");
        }
    }

    vkFreeCommandBuffers(c->dev, c->cmd_pool, 1, &cbLoop);
    vkDestroyBuffer(c->dev, bC, NULL); vkFreeMemory(c->dev, mC, NULL);
    vkDestroyDescriptorPool(c->dev, dp, NULL);
    vkDestroyPipeline(c->dev, pipe, NULL);
    vkDestroyPipelineLayout(c->dev, pl, NULL);
    vkDestroyDescriptorSetLayout(c->dev, dsl, NULL);
    vkDestroyShaderModule(c->dev, mod, NULL);
    vkDestroyFence(c->dev, f1, NULL);
    vkDestroyFence(c->dev, f2, NULL);
    vkUnmapMemory(c->dev, mM);
    vkUnmapMemory(c->dev, mOut);
    vkDestroyBuffer(c->dev, bM, NULL); vkFreeMemory(c->dev, mM, NULL);
    vkDestroyBuffer(c->dev, bDevA, NULL); vkFreeMemory(c->dev, mDevA, NULL);
    vkDestroyBuffer(c->dev, bDevB, NULL); vkFreeMemory(c->dev, mDevB, NULL);
    vkDestroyBuffer(c->dev, bOut, NULL); vkFreeMemory(c->dev, mOut, NULL);
    printf("PASS transfer_hazards (P0-1 + P0-2 + P1-1 + postActionCopy + lazyStale + pipelinedTimeline + 10xPersistent)\n");
}

int main(int argc, char **argv) {
    int expect_no_dev = (argc > 1 && strcmp(argv[1], "--expect-no-device") == 0);
    int hold_mode = (argc > 1 && strcmp(argv[1], "--hold") == 0);

    uint32_t inst_ver = 0;
    VK_CHECK(vkEnumerateInstanceVersion(&inst_ver));
    printf("Vulkan instance version: %u.%u.%u\n",
           VK_API_VERSION_MAJOR(inst_ver), VK_API_VERSION_MINOR(inst_ver), VK_API_VERSION_PATCH(inst_ver));

    VkApplicationInfo app = {
        .sType = VK_STRUCTURE_TYPE_APPLICATION_INFO,
        .pApplicationName = "vk-compute-test",
        .apiVersion = VK_API_VERSION_1_2,
    };
    VkInstanceCreateInfo ici = { .sType = VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO, .pApplicationInfo = &app };
    VkCtx c = { 0 };
    VK_CHECK(vkCreateInstance(&ici, NULL, &c.inst));

    uint32_t pd_count = 0;
    VkResult enum_rc = vkEnumeratePhysicalDevices(c.inst, &pd_count, NULL);
    if (expect_no_dev) {
        printf("NO_WEBGPU_CHECK rc=%d count=%u\n", (int)enum_rc, pd_count);
        CHECK((enum_rc == VK_SUCCESS && pd_count == 0) ||
              enum_rc == VK_ERROR_INCOMPATIBLE_DRIVER ||
              enum_rc == VK_ERROR_INITIALIZATION_FAILED,
              "expected 0 physical devices or driver-unavailable error without WebGPU");
        vkDestroyInstance(c.inst, NULL);
        printf("PASS no_webgpu_degradation\n");
        return 0;
    }

    CHECK(enum_rc == VK_SUCCESS && pd_count >= 1, "expected at least 1 Vulkan physical device");
    pd_count = 1;
    VK_CHECK(vkEnumeratePhysicalDevices(c.inst, &pd_count, &c.phys));
    vkGetPhysicalDeviceProperties(c.phys, &c.props);
    printf("PhysicalDevice: %s (api %u.%u.%u, maxBuf=%llu MiB, maxWgX=%u)\n",
           c.props.deviceName,
           VK_API_VERSION_MAJOR(c.props.apiVersion), VK_API_VERSION_MINOR(c.props.apiVersion), VK_API_VERSION_PATCH(c.props.apiVersion),
           (unsigned long long)(c.props.limits.maxStorageBufferRange >> 20),
           c.props.limits.maxComputeWorkGroupSize[0]);
    CHECK(strstr(c.props.deviceName, "h5box") != NULL, "device name should contain h5box");

    VkPhysicalDeviceMemoryProperties mp;
    vkGetPhysicalDeviceMemoryProperties(c.phys, &mp);
    c.dev_mem_type = find_mem_type(&mp, 0xffffffffu, VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT);
    c.host_mem_type = find_mem_type(&mp, 0xffffffffu, VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT);

    float prio = 1.0f;
    VkDeviceQueueCreateInfo qci = { .sType = VK_STRUCTURE_TYPE_DEVICE_QUEUE_CREATE_INFO, .queueFamilyIndex = 0, .queueCount = 1, .pQueuePriorities = &prio };
    VkPhysicalDeviceVulkan12Features v12 = { .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_VULKAN_1_2_FEATURES, .timelineSemaphore = VK_TRUE };
    VkDeviceCreateInfo dci = {
        .sType = VK_STRUCTURE_TYPE_DEVICE_CREATE_INFO, .pNext = &v12,
        .queueCreateInfoCount = 1, .pQueueCreateInfos = &qci,
    };
    VK_CHECK(vkCreateDevice(c.phys, &dci, NULL, &c.dev));
    vkGetDeviceQueue(c.dev, 0, 0, &c.queue);

    VkCommandPoolCreateInfo cpci = { .sType = VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO, .queueFamilyIndex = 0 };
    VK_CHECK(vkCreateCommandPool(c.dev, &cpci, NULL, &c.cmd_pool));

    if (hold_mode) {
        /* Allocate buffers and run one compute pass, then hold open until SIGKILL. */
        VkBuffer bufs[4];
        VkDeviceMemory mems[4];
        for (int i = 0; i < 4; i++) {
            create_buf_mem(&c, 1u << 20, VK_BUFFER_USAGE_STORAGE_BUFFER_BIT, c.dev_mem_type, &bufs[i], &mems[i]);
        }
        test_vecadd(&c);
        printf("HOLD_READY\n");
        fflush(stdout);
        for (;;) sleep(60);
    }

    test_vecadd(&c);
    test_matmul(&c);
    test_push_spec_ubo_alias(&c);
    test_transfers_and_timeline(&c);
    test_q4_sub32(&c);
    test_error_recovery(&c);
    test_transfer_hazards(&c);

    VK_CHECK(vkDeviceWaitIdle(c.dev));
    vkDestroyCommandPool(c.dev, c.cmd_pool, NULL);
    vkDestroyDevice(c.dev, NULL);
    vkDestroyInstance(c.inst, NULL);
    printf("ALL_TESTS_PASSED\n");
    return 0;
}
