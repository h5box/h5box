// h5box-naga-wasm: SPIR-V → WebGPU WGSL translator running inside h5box's GPU worker (dist/gpu.naga.wasm).
// SPDX-License-Identifier: Apache-2.0

mod ir_lower;
mod spv_prep;
mod wg_fold;

use std::alloc::{alloc, dealloc, Layout};
use std::collections::HashMap;
use std::slice;

static mut OUT_PTR: *mut u8 = std::ptr::null_mut();
static mut OUT_LEN: usize = 0;
static mut META_PTR: *mut u8 = std::ptr::null_mut();
static mut META_LEN: usize = 0;

unsafe fn set_buf(slot_ptr: *mut *mut u8, slot_len: *mut usize, bytes: Vec<u8>) {
    if !(*slot_ptr).is_null() && *slot_len > 0 {
        let _ = Vec::from_raw_parts(*slot_ptr, *slot_len, *slot_len);
    }
    let mut boxed = bytes.into_boxed_slice();
    *slot_ptr = boxed.as_mut_ptr();
    *slot_len = boxed.len();
    std::mem::forget(boxed);
}

fn set_out(bytes: Vec<u8>) {
    unsafe {
        set_buf(&raw mut OUT_PTR, &raw mut OUT_LEN, bytes);
    }
}

fn set_meta(bytes: Vec<u8>) {
    unsafe {
        set_buf(&raw mut META_PTR, &raw mut META_LEN, bytes);
    }
}

#[no_mangle]
pub extern "C" fn naga_alloc(size: usize) -> *mut u8 {
    if size == 0 {
        return 4 as *mut u8;
    }
    let Ok(layout) = Layout::from_size_align(size, 4) else {
        return std::ptr::null_mut();
    };
    unsafe { alloc(layout) }
}

#[no_mangle]
pub extern "C" fn naga_free(ptr: *mut u8, size: usize) {
    if size == 0 || ptr.is_null() || ptr as usize == 4 {
        return;
    }
    if let Ok(layout) = Layout::from_size_align(size, 4) {
        unsafe { dealloc(ptr, layout) }
    }
}

#[no_mangle]
pub extern "C" fn naga_out_ptr() -> *const u8 {
    unsafe { OUT_PTR }
}

#[no_mangle]
pub extern "C" fn naga_out_len() -> usize {
    unsafe { OUT_LEN }
}

#[no_mangle]
pub extern "C" fn naga_meta_ptr() -> *const u8 {
    unsafe { META_PTR }
}

#[no_mangle]
pub extern "C" fn naga_meta_len() -> usize {
    unsafe { META_LEN }
}

/// Fast SPIR-V module validation at `vkCreateShaderModule` time.
/// Returns 0 on valid SPIR-V, < 0 on malformed or hard-unsupported SPIR-V (diagnostic in `naga_out_*`).
#[no_mangle]
pub extern "C" fn spv_validate(spv_ptr: *const u8, spv_len: usize, flags: u32) -> i32 {
    set_meta(Vec::new());
    if spv_ptr.is_null() || spv_len == 0 {
        set_out(b"empty SPIR-V module".to_vec());
        return -1;
    }
    let bytes = unsafe { slice::from_raw_parts(spv_ptr, spv_len) };
    let empty_spec = HashMap::new();
    let prepped = match spv_prep::prepare_spirv(bytes, None, &empty_spec, flags) {
        Ok(p) => p,
        Err(e) => {
            set_out(e.into_bytes());
            return -2;
        }
    };
    let opts = naga::front::spv::Options {
        adjust_coordinate_space: false,
        strict_capabilities: false,
        block_ctx_dump_prefix: None,
    };
    let mut raw_bytes = Vec::with_capacity(prepped.words.len() * 4);
    for w in &prepped.words {
        raw_bytes.extend_from_slice(&w.to_le_bytes());
    }
    if let Err(e) = naga::front::spv::parse_u8_slice(&raw_bytes, &opts) {
        set_out(format!("SPIR-V parse error: {e}").into_bytes());
        return -3;
    }
    set_out(Vec::new());
    0
}

/// Full SPIR-V → WGSL translation at `vkCreateComputePipelines` time.
/// Returns 0 on success (`naga_out_*` = WGSL, `naga_meta_*` = JSON reflection metadata),
/// or < 0 on error (`naga_out_*` = diagnostic message).
#[no_mangle]
pub extern "C" fn spv_to_wgsl(
    spv_ptr: *const u8,
    spv_len: usize,
    entry_ptr: *const u8,
    entry_len: usize,
    spec_ptr: *const u8,
    spec_len: usize,
    flags: u32,
    pc_group: u32,
    max_wg_x: u32,
    max_wg_inv: u32,
    max_bind_groups: u32,
) -> i32 {
    set_meta(Vec::new());
    if spv_ptr.is_null() || spv_len == 0 {
        set_out(b"empty SPIR-V module".to_vec());
        return -1;
    }
    let spv_bytes = unsafe { slice::from_raw_parts(spv_ptr, spv_len) };
    let entry_name = if entry_ptr.is_null() || entry_len == 0 {
        "main"
    } else {
        let eb = unsafe { slice::from_raw_parts(entry_ptr, entry_len) };
        match std::str::from_utf8(eb) {
            Ok(s) => s,
            Err(_) => {
                set_out(b"entry point name is not valid UTF-8".to_vec());
                return -1;
            }
        }
    };
    let spec_bytes = if spec_ptr.is_null() || spec_len == 0 {
        &[][..]
    } else {
        unsafe { slice::from_raw_parts(spec_ptr, spec_len) }
    };
    let spec_map = match spv_prep::parse_spec_constants(spec_bytes) {
        Ok(m) => m,
        Err(e) => {
            set_out(e.into_bytes());
            return -2;
        }
    };
    let prepped = match spv_prep::prepare_spirv(spv_bytes, Some(entry_name), &spec_map, flags) {
        Ok(p) => p,
        Err(e) => {
            set_out(e.into_bytes());
            return -2;
        }
    };
    let mut prepped_bytes = Vec::with_capacity(prepped.words.len() * 4);
    for w in &prepped.words {
        prepped_bytes.extend_from_slice(&w.to_le_bytes());
    }
    let opts = naga::front::spv::Options {
        adjust_coordinate_space: false,
        strict_capabilities: false,
        block_ctx_dump_prefix: None,
    };
    let module = match naga::front::spv::parse_u8_slice(&prepped_bytes, &opts) {
        Ok(m) => m,
        Err(e) => {
            set_out(format!("SPIR-V parse error: {e}").into_bytes());
            return -3;
        }
    };
    let cfg = ir_lower::LowerConfig {
        entry_name: entry_name.to_string(),
        flags,
        pc_group,
        max_wg_x: if max_wg_x == 0 { 256 } else { max_wg_x },
        max_wg_inv: if max_wg_inv == 0 { 256 } else { max_wg_inv },
        max_bind_groups: if max_bind_groups == 0 { 4 } else { max_bind_groups },
    };
    match ir_lower::lower_and_emit(module, &cfg) {
        Ok(out) => {
            set_meta(out.meta_json().into_bytes());
            set_out(out.wgsl.into_bytes());
            0
        }
        Err(e) => {
            set_out(e.into_bytes());
            -4
        }
    }
}
