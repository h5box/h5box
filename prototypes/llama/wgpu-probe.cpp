// WebGPU capability & throughput probe using Dawn's upstream C++ header (webgpu_cpp.h)
// linked against h5box's libwebgpu.a.
// Verifies item 2 of the llama.cpp probe:
//   - dawn-headers ABI compatibility (AdapterInfo subgroup sizes, Limits, Features, WGSL language features)
//   - wgpuInstanceGetWGSLLanguageFeatures / HasWGSLLanguageFeature (Packed4x8IntegerDotProduct)
//   - shader-f16 & subgroups feature discovery and forwarding to requestDevice
//   - full adapter limits (maxBufferSize, maxStorageBufferBindingSize) forwarded to device
//   - large queue.WriteBuffer (weight upload) and buffer.MapAsync (readback) throughput,
//     including unaligned host source pointer test
//   - compute shader dispatch using subgroups and/or packed_4x8_integer_dot_product
//
// h5box prototype (SPDX-License-Identifier: Apache-2.0 OR MIT).

#include <webgpu/webgpu_cpp.h>

#include <chrono>
#include <cinttypes>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>

static double now_ms() {
    using clock = std::chrono::steady_clock;
    return std::chrono::duration<double, std::milli>(clock::now().time_since_epoch()).count();
}

static bool wait_work_done(wgpu::Instance & inst, wgpu::Queue & queue) {
    wgpu::QueueWorkDoneStatus st = wgpu::QueueWorkDoneStatus::Error;
    wgpu::Future f = queue.OnSubmittedWorkDone(
        wgpu::CallbackMode::AllowSpontaneous,
        [&st](wgpu::QueueWorkDoneStatus s, wgpu::StringView) { st = s; });
    wgpu::WaitStatus ws = inst.WaitAny(f, UINT64_MAX);
    return ws == wgpu::WaitStatus::Success && st == wgpu::QueueWorkDoneStatus::Success;
}

static bool map_read(wgpu::Instance & inst, wgpu::Buffer & buf, size_t offset, size_t size) {
    wgpu::MapAsyncStatus st = wgpu::MapAsyncStatus::Error;
    wgpu::Future f = buf.MapAsync(
        wgpu::MapMode::Read, offset, size, wgpu::CallbackMode::AllowSpontaneous,
        [&st](wgpu::MapAsyncStatus s, wgpu::StringView msg) {
            st = s;
            if (s != wgpu::MapAsyncStatus::Success) {
                std::fprintf(stderr, "mapAsync failed (%d): %.*s\n", (int)s, (int)msg.length, msg.data ? msg.data : "");
            }
        });
    wgpu::WaitStatus ws = inst.WaitAny(f, UINT64_MAX);
    return ws == wgpu::WaitStatus::Success && st == wgpu::MapAsyncStatus::Success;
}

int main(int argc, char ** argv) {
    bool test_unaligned = false;
    size_t max_mb = 64;
    for (int i = 1; i < argc; i++) {
        if (std::strcmp(argv[i], "--unaligned") == 0) test_unaligned = true;
        else if (std::strcmp(argv[i], "--max-mb") == 0 && i + 1 < argc) max_mb = (size_t)std::atoi(argv[++i]);
    }

    std::vector<wgpu::InstanceFeatureName> inst_feats = { wgpu::InstanceFeatureName::TimedWaitAny };
    wgpu::InstanceDescriptor inst_desc{};
    inst_desc.requiredFeatureCount = inst_feats.size();
    inst_desc.requiredFeatures = inst_feats.data();

    wgpu::Instance inst = wgpu::CreateInstance(&inst_desc);
    if (!inst) {
        std::fprintf(stderr, "FAIL: CreateInstance returned null\n");
        return 1;
    }

    // 1. WGSL language features
    wgpu::SupportedWGSLLanguageFeatures wgsl_feats{};
    inst.GetWGSLLanguageFeatures(&wgsl_feats);
    bool has_dp4a = inst.HasWGSLLanguageFeature(wgpu::WGSLLanguageFeatureName::Packed4x8IntegerDotProduct);
    std::printf("wgsl_language_features: count=%zu has_packed_4x8_integer_dot_product=%d [",
                wgsl_feats.featureCount, has_dp4a ? 1 : 0);
    for (size_t i = 0; i < wgsl_feats.featureCount; i++) {
        std::printf("%s%u", i ? "," : "", (unsigned)wgsl_feats.features[i]);
    }
    std::printf("]\n");

    // 2. RequestAdapter
    wgpu::Adapter adapter;
    wgpu::RequestAdapterStatus a_status = wgpu::RequestAdapterStatus::Error;
    std::string a_msg;
    wgpu::RequestAdapterOptions a_opts{};
    double t0 = now_ms();
    inst.WaitAny(
        inst.RequestAdapter(&a_opts, wgpu::CallbackMode::AllowSpontaneous,
            [&](wgpu::RequestAdapterStatus st, wgpu::Adapter a, wgpu::StringView m) {
                a_status = st;
                adapter = std::move(a);
                if (m.data && m.length) a_msg.assign(m.data, m.length);
            }),
        UINT64_MAX);
    double t_adapter = now_ms() - t0;
    if (a_status != wgpu::RequestAdapterStatus::Success || !adapter) {
        std::printf("no_adapter: status=%d msg=%s (%.2f ms)\n", (int)a_status, a_msg.c_str(), t_adapter);
        return 3;
    }

    wgpu::AdapterInfo info{};
    adapter.GetInfo(&info);
    std::printf("adapter_info: vendor='%.*s' arch='%.*s' device='%.*s' desc='%.*s' type=%d subgroup=[%u,%u] (%.2f ms)\n",
                (int)info.vendor.length, info.vendor.data ? info.vendor.data : "",
                (int)info.architecture.length, info.architecture.data ? info.architecture.data : "",
                (int)info.device.length, info.device.data ? info.device.data : "",
                (int)info.description.length, info.description.data ? info.description.data : "",
                (int)info.adapterType, info.subgroupMinSize, info.subgroupMaxSize, t_adapter);

    bool has_f16 = adapter.HasFeature(wgpu::FeatureName::ShaderF16);
    bool has_subgroups = adapter.HasFeature(wgpu::FeatureName::Subgroups);
    bool has_ts = adapter.HasFeature(wgpu::FeatureName::TimestampQuery);
    wgpu::SupportedFeatures a_feats{};
    adapter.GetFeatures(&a_feats);
    std::printf("adapter_features: count=%zu shader_f16=%d subgroups=%d timestamp_query=%d\n",
                a_feats.featureCount, has_f16 ? 1 : 0, has_subgroups ? 1 : 0, has_ts ? 1 : 0);

    wgpu::Limits a_limits{};
    adapter.GetLimits(&a_limits);
    std::printf("adapter_limits: maxBufferSize=%llu maxStorageBufferBindingSize=%llu"
                " maxComputeWorkgroupStorageSize=%u maxComputeInvocationsPerWorkgroup=%u"
                " maxStorageBuffersPerShaderStage=%u maxComputeWorkgroupsPerDimension=%u\n",
                (unsigned long long)a_limits.maxBufferSize, (unsigned long long)a_limits.maxStorageBufferBindingSize,
                a_limits.maxComputeWorkgroupStorageSize, a_limits.maxComputeInvocationsPerWorkgroup,
                a_limits.maxStorageBuffersPerShaderStage, a_limits.maxComputeWorkgroupsPerDimension);

    // 3. RequestDevice with full adapter limits + supported features
    std::vector<wgpu::FeatureName> req_feats;
    if (has_f16) req_feats.push_back(wgpu::FeatureName::ShaderF16);
    if (has_subgroups) req_feats.push_back(wgpu::FeatureName::Subgroups);

    wgpu::DeviceDescriptor dev_desc{};
    dev_desc.requiredLimits = &a_limits;
    dev_desc.requiredFeatureCount = req_feats.size();
    dev_desc.requiredFeatures = req_feats.data();
    static int uncaptured_errors = 0;
    uncaptured_errors = 0;
    dev_desc.SetUncapturedErrorCallback([](const wgpu::Device &, wgpu::ErrorType type, wgpu::StringView msg) {
        uncaptured_errors++;
        std::fprintf(stderr, "UNCAPTURED_ERROR (%d): %.*s\n", (int)type, (int)msg.length, msg.data ? msg.data : "");
    });

    wgpu::Device device;
    wgpu::RequestDeviceStatus d_status = wgpu::RequestDeviceStatus::Error;
    std::string d_msg;
    t0 = now_ms();
    inst.WaitAny(
        adapter.RequestDevice(&dev_desc, wgpu::CallbackMode::AllowSpontaneous,
            [&](wgpu::RequestDeviceStatus st, wgpu::Device d, wgpu::StringView m) {
                d_status = st;
                device = std::move(d);
                if (m.data && m.length) d_msg.assign(m.data, m.length);
            }),
        UINT64_MAX);
    double t_device = now_ms() - t0;
    if (d_status != wgpu::RequestDeviceStatus::Success || !device) {
        std::fprintf(stderr, "FAIL: RequestDevice status=%d msg=%s\n", (int)d_status, d_msg.c_str());
        return 2;
    }

    wgpu::Limits d_limits{};
    device.GetLimits(&d_limits);
    std::printf("device_ok: (%.2f ms) shader_f16=%d subgroups=%d maxBufferSize=%llu maxStorageBufferBindingSize=%llu\n",
                t_device,
                device.HasFeature(wgpu::FeatureName::ShaderF16) ? 1 : 0,
                device.HasFeature(wgpu::FeatureName::Subgroups) ? 1 : 0,
                (unsigned long long)d_limits.maxBufferSize, (unsigned long long)d_limits.maxStorageBufferBindingSize);

    wgpu::Queue queue = device.GetQueue();

    // 4. WriteBuffer & MapAsync throughput (1, 4, 16, 64 MiB up to max_mb)
    const size_t sizes_mb[] = { 1, 4, 16, 64, 128 };
    for (size_t mb : sizes_mb) {
        if (mb > max_mb) break;
        size_t bytes = mb * 1024 * 1024;
        if (bytes > d_limits.maxBufferSize) break;

        std::vector<uint8_t> host(bytes + 16);
        uint8_t * src = host.data() + (test_unaligned ? 1 : 0);
        for (size_t i = 0; i < bytes; i += 4096) {
            src[i] = (uint8_t)((i >> 12) ^ 0x5a);
        }
        src[bytes - 1] = 0xA5;

        wgpu::BufferDescriptor bd{};
        bd.size = bytes;
        bd.usage = wgpu::BufferUsage::CopyDst | wgpu::BufferUsage::CopySrc | wgpu::BufferUsage::Storage;
        wgpu::Buffer gpu_buf = device.CreateBuffer(&bd);

        wgpu::BufferDescriptor sd{};
        sd.size = bytes;
        sd.usage = wgpu::BufferUsage::CopyDst | wgpu::BufferUsage::MapRead;
        wgpu::Buffer stage_buf = device.CreateBuffer(&sd);

        // Warmup sync
        wait_work_done(inst, queue);

        double tw0 = now_ms();
        queue.WriteBuffer(gpu_buf, 0, src, bytes);
        bool ok_w = wait_work_done(inst, queue);
        double tw_ms = now_ms() - tw0;

        double tr0 = now_ms();
        wgpu::CommandEncoder enc = device.CreateCommandEncoder();
        enc.CopyBufferToBuffer(gpu_buf, 0, stage_buf, 0, bytes);
        wgpu::CommandBuffer cmd = enc.Finish();
        queue.Submit(1, &cmd);
        bool ok_m = map_read(inst, stage_buf, 0, bytes);
        double tr_ms = now_ms() - tr0;

        bool match = false;
        if (ok_m) {
            const uint8_t * mapped = (const uint8_t *)stage_buf.GetConstMappedRange(0, bytes);
            match = mapped && mapped[0] == src[0] && mapped[bytes - 1] == src[bytes - 1] &&
                    mapped[bytes / 2] == src[bytes / 2];
            stage_buf.Unmap();
        }
        gpu_buf.Destroy();
        stage_buf.Destroy();

        double w_mbs = ok_w ? (double)mb / (tw_ms / 1000.0) : 0.0;
        double r_mbs = ok_m ? (double)mb / (tr_ms / 1000.0) : 0.0;
        std::printf("xfer_%zuMiB%s: write=%.2f ms (%.1f MiB/s) readback=%.2f ms (%.1f MiB/s) match=%d\n",
                    mb, test_unaligned ? "_unaligned" : "", tw_ms, w_mbs, tr_ms, r_mbs, match ? 1 : 0);
        if (!ok_w || !ok_m || !match) {
            std::fprintf(stderr, "FAIL: transfer verification failed at %zu MiB\n", mb);
            return 4;
        }
    }

    // 4b. Zero-byte MapAsync: verify GetConstMappedRange(0, 0) is non-NULL and Unmap succeeds
    {
        wgpu::BufferDescriptor zd{};
        zd.size = 16;
        zd.usage = wgpu::BufferUsage::MapRead | wgpu::BufferUsage::CopyDst;
        wgpu::Buffer zbuf = device.CreateBuffer(&zd);
        bool ok_z = map_read(inst, zbuf, 0, 0);
        const void * zptr = ok_z ? zbuf.GetConstMappedRange(0, 0) : nullptr;
        std::printf("map_zero_bytes: ok=%d ptr_non_null=%d\n", ok_z ? 1 : 0, zptr != nullptr ? 1 : 0);
        if (ok_z) zbuf.Unmap();
        zbuf.Destroy();
        if (!ok_z || zptr == nullptr) {
            std::fprintf(stderr, "FAIL: 0-byte mapAsync returned NULL range (ok=%d ptr=%p)\n", ok_z ? 1 : 0, zptr);
            return 7;
        }
    }

    // 5. Compute shader using subgroups + dot4I8Packed (when available)
    std::string wgsl;
    if (has_subgroups) wgsl += "enable subgroups;\n";
    wgsl +=
        "@group(0) @binding(0) var<storage, read> a: array<u32>;\n"
        "@group(0) @binding(1) var<storage, read> b: array<u32>;\n"
        "@group(0) @binding(2) var<storage, read_write> out: array<i32>;\n"
        "override wg_size: u32 = 64u;\n"
        "@compute @workgroup_size(wg_size)\n"
        "fn main(@builtin(global_invocation_id) gid: vec3<u32>) {\n"
        "  let i = gid.x;\n";
    if (has_dp4a) {
        wgsl += "  var acc: i32 = dot4I8Packed(a[i], b[i]);\n";
    } else {
        wgsl += "  var acc: i32 = i32(a[i] + b[i]);\n";
    }
    if (has_subgroups) {
        wgsl += "  acc = subgroupAdd(acc);\n";
    }
    wgsl += "  out[i] = acc;\n}\n";

    wgpu::ShaderSourceWGSL wgsl_src{};
    wgsl_src.code = wgsl.c_str();
    wgpu::ShaderModuleDescriptor sm_desc{};
    sm_desc.nextInChain = &wgsl_src;
    wgpu::ShaderModule mod = device.CreateShaderModule(&sm_desc);

    wgpu::ConstantEntry ce{};
    ce.key = "wg_size";
    ce.value = 64.0;
    wgpu::ComputePipelineDescriptor cp_desc{};
    cp_desc.compute.module = mod;
    cp_desc.compute.entryPoint = "main";
    cp_desc.compute.constantCount = 1;
    cp_desc.compute.constants = &ce;
    wgpu::ComputePipeline pipe = device.CreateComputePipeline(&cp_desc);

    const uint32_t N = 256;
    std::vector<uint32_t> va(N, 0x01020304u); // packed i8: 4, 3, 2, 1
    std::vector<uint32_t> vb(N, 0x02020202u); // packed i8: 2, 2, 2, 2 -> dot = (4+3+2+1)*2 = 20

    auto mkbuf = [&](size_t sz, wgpu::BufferUsage u) {
        wgpu::BufferDescriptor d{};
        d.size = sz;
        d.usage = u;
        return device.CreateBuffer(&d);
    };
    wgpu::Buffer ba = mkbuf(N * 4, wgpu::BufferUsage::Storage | wgpu::BufferUsage::CopyDst);
    wgpu::Buffer bb = mkbuf(N * 4, wgpu::BufferUsage::Storage | wgpu::BufferUsage::CopyDst);
    wgpu::Buffer bo = mkbuf(N * 4, wgpu::BufferUsage::Storage | wgpu::BufferUsage::CopySrc);
    wgpu::Buffer bs = mkbuf(N * 4, wgpu::BufferUsage::CopyDst | wgpu::BufferUsage::MapRead);
    queue.WriteBuffer(ba, 0, va.data(), N * 4);
    queue.WriteBuffer(bb, 0, vb.data(), N * 4);

    wgpu::BindGroupEntry entries[3]{};
    entries[0].binding = 0; entries[0].buffer = ba; entries[0].size = N * 4;
    entries[1].binding = 1; entries[1].buffer = bb; entries[1].size = N * 4;
    entries[2].binding = 2; entries[2].buffer = bo; entries[2].size = N * 4;
    wgpu::BindGroupDescriptor bg_desc{};
    bg_desc.layout = pipe.GetBindGroupLayout(0);
    bg_desc.entryCount = 3;
    bg_desc.entries = entries;
    wgpu::BindGroup bg = device.CreateBindGroup(&bg_desc);

    wgpu::CommandEncoder enc = device.CreateCommandEncoder();
    wgpu::ComputePassEncoder pass = enc.BeginComputePass();
    pass.SetPipeline(pipe);
    pass.SetBindGroup(0, bg);
    pass.DispatchWorkgroups(N / 64);
    pass.End();
    enc.CopyBufferToBuffer(bo, 0, bs, 0, N * 4);
    wgpu::CommandBuffer cmd = enc.Finish();
    queue.Submit(1, &cmd);

    if (!map_read(inst, bs, 0, N * 4)) {
        std::fprintf(stderr, "FAIL: compute readback failed\n");
        return 5;
    }
    const int32_t * res = (const int32_t *)bs.GetConstMappedRange(0, N * 4);
    int32_t single = has_dp4a ? 20 : (int32_t)(0x01020304u + 0x02020202u);
    int32_t expected = has_subgroups ? single * (int32_t)info.subgroupMinSize : single;
    std::printf("compute_shader: dp4a=%d subgroups=%d out[0]=%d expected=%d uncaptured_errors=%d\n",
                has_dp4a ? 1 : 0, has_subgroups ? 1 : 0, res[0], expected, uncaptured_errors);
    bs.Unmap();
    device.Destroy();
    return (uncaptured_errors == 0 && res[0] == expected) ? 0 : 6;
}
