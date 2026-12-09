// SPIR-V binary pre-pass for h5box Vulkan → WebGPU translation:
// 1. Strict structural bounds validation (untrusted guest SPIR-V must never panic).
// 2. Capability gate: reject capabilities unsupported on WebGPU (Float64, CooperativeMatrix, BDA, RayTracing, etc.)
//    and Subgroup capabilities when the host adapter lacks `subgroups`.
// 3. Specialization constant evaluation (`OpSpecConstant*`, `OpSpecConstantOp`, `OpSpecConstantComposite`,
//    `BuiltIn WorkgroupSize`, `OpExecutionModeId LocalSizeId`) into concrete `OpConstant*` and `OpExecutionMode LocalSize`.
// 4. Strip NonSemantic.* debug instructions/extensions so Naga parses cleanly.

use std::collections::{HashMap, HashSet};

pub const FLAG_HAS_SUBGROUPS: u32 = 1 << 0;
pub const FLAG_HAS_SHADER_F16: u32 = 1 << 1;
pub const FLAG_HAS_UNIFORM_STD_LAYOUT: u32 = 1 << 2;

const SPV_MAGIC: u32 = 0x0723_0203;

// SPIR-V opcodes used by the pre-pass.
const OP_NOP: u16 = 0;
const OP_SOURCE: u16 = 3;
const OP_SOURCE_EXT: u16 = 4;
const OP_EXTENSION: u16 = 10;
const OP_EXT_INST_IMPORT: u16 = 11;
const OP_EXT_INST: u16 = 12;
const OP_ENTRY_POINT: u16 = 15;
const OP_EXECUTION_MODE: u16 = 16;
const OP_CAPABILITY: u16 = 17;
const OP_TYPE_VOID: u16 = 19;
const OP_TYPE_BOOL: u16 = 20;
const OP_TYPE_INT: u16 = 21;
const OP_TYPE_FLOAT: u16 = 22;
const OP_TYPE_VECTOR: u16 = 23;
const OP_TYPE_ARRAY: u16 = 28;
const OP_TYPE_RUNTIME_ARRAY: u16 = 29;
const OP_TYPE_STRUCT: u16 = 30;
const OP_TYPE_POINTER: u16 = 32;
const OP_CONSTANT_TRUE: u16 = 41;
const OP_CONSTANT_FALSE: u16 = 42;
const OP_CONSTANT: u16 = 43;
const OP_CONSTANT_COMPOSITE: u16 = 44;
const OP_SPEC_CONSTANT_TRUE: u16 = 48;
const OP_SPEC_CONSTANT_FALSE: u16 = 49;
const OP_SPEC_CONSTANT: u16 = 50;
const OP_SPEC_CONSTANT_COMPOSITE: u16 = 51;
const OP_SPEC_CONSTANT_OP: u16 = 52;
const OP_FUNCTION: u16 = 54;
const OP_VARIABLE: u16 = 59;
const OP_LOAD: u16 = 61;
const OP_DECORATE: u16 = 71;
const OP_COMPOSITE_CONSTRUCT: u16 = 80;
const OP_COMPOSITE_EXTRACT: u16 = 81;
const OP_BITCAST: u16 = 124;
const OP_IADD: u16 = 128;
const OP_IMUL: u16 = 132;
const OP_UMUL_EXTENDED: u16 = 151;
const OP_IEQUAL: u16 = 170;
const OP_SHIFT_RIGHT_LOGICAL: u16 = 194;
const OP_BITWISE_AND: u16 = 199;
const OP_BITFIELD_S_EXTRACT: u16 = 202;
const OP_BITFIELD_U_EXTRACT: u16 = 203;
const OP_EXECUTION_MODE_ID: u16 = 331;
const OP_GROUP_NON_UNIFORM_ELECT: u16 = 333;
const OP_GROUP_NON_UNIFORM_BROADCAST_FIRST: u16 = 338;
const OP_COPY_LOGICAL: u16 = 400;

// Execution models / modes / decorations / storage classes.
const EXEC_MODEL_GLCOMPUTE: u32 = 5;
const EXEC_MODE_LOCAL_SIZE: u32 = 17;
const EXEC_MODE_LOCAL_SIZE_ID: u32 = 38;
const DEC_SPEC_ID: u32 = 1;
const DEC_BLOCK: u32 = 2;
const DEC_BUILT_IN: u32 = 11;
const BUILTIN_WORKGROUP_SIZE: u32 = 25;
const BUILTIN_SUBGROUP_LOCAL_INVOCATION_ID: u32 = 41;
const SC_INPUT: u32 = 1;

// SPIR-V capabilities (numeric values from SPIR-V specification).
const CAP_FLOAT64: u32 = 10;
const CAP_INT64_ATOMICS: u32 = 12;
const CAP_GROUP_NON_UNIFORM: u32 = 61;
const CAP_GROUP_NON_UNIFORM_VOTE: u32 = 62;
const CAP_GROUP_NON_UNIFORM_ARITHMETIC: u32 = 63;
const CAP_GROUP_NON_UNIFORM_BALLOT: u32 = 64;
const CAP_GROUP_NON_UNIFORM_SHUFFLE: u32 = 65;
const CAP_GROUP_NON_UNIFORM_SHUFFLE_REL: u32 = 66;
const CAP_GROUP_NON_UNIFORM_CLUSTERED: u32 = 67;
const CAP_GROUP_NON_UNIFORM_QUAD: u32 = 68;
const CAP_COOPERATIVE_MATRIX_NV: u32 = 5357;
const CAP_PHYSICAL_STORAGE_BUFFER: u32 = 5347;
const CAP_RAY_TRACING_KHR: u32 = 4479;
const CAP_RAY_QUERY_KHR: u32 = 4472;
const CAP_MESH_SHADING_EXT: u32 = 5283;
const CAP_COOPERATIVE_MATRIX_KHR: u32 = 6022;
const CAP_BFLOAT16_TYPE_KHR: u32 = 5116;
const CAP_SHADER_CLOCK_KHR: u32 = 5055;
const CAP_ATOMIC_FLOAT32_ADD_EXT: u32 = 6033;
const CAP_ATOMIC_FLOAT16_ADD_EXT: u32 = 6095;

#[derive(Clone, Copy, Debug)]
enum ScalarTy {
    Bool,
    Int { width: u32, signed: bool },
    Float { width: u32 },
}

#[derive(Clone, Debug)]
enum ConstVal {
    Bool(bool),
    Int { width: u32, signed: bool, bits: u64 },
    Float { width: u32, bits: u64 },
    Composite(Vec<u32>),
}

impl ConstVal {
    fn as_u32(&self) -> Option<u32> {
        match *self {
            ConstVal::Bool(b) => Some(b as u32),
            ConstVal::Int { bits, .. } => Some(bits as u32),
            _ => None,
        }
    }
    fn as_i64(&self) -> Option<i64> {
        match *self {
            ConstVal::Bool(b) => Some(b as i64),
            ConstVal::Int { width, signed, bits } => {
                if !signed {
                    Some(bits as i64)
                } else {
                    match width {
                        8 => Some((bits as i8) as i64),
                        16 => Some((bits as i16) as i64),
                        32 => Some((bits as i32) as i64),
                        _ => Some(bits as i64),
                    }
                }
            }
            _ => None,
        }
    }
    fn as_u64(&self) -> Option<u64> {
        match *self {
            ConstVal::Bool(b) => Some(b as u64),
            ConstVal::Int { width, bits, .. } => {
                let mask = if width >= 64 { u64::MAX } else { (1u64 << width) - 1 };
                Some(bits & mask)
            }
            _ => None,
        }
    }
    fn as_bool(&self) -> Option<bool> {
        match *self {
            ConstVal::Bool(b) => Some(b),
            ConstVal::Int { bits, .. } => Some(bits != 0),
            _ => None,
        }
    }
}

pub struct PrepResult {
    pub words: Vec<u32>,
    #[allow(dead_code)]
    pub workgroup_size: Option<[u32; 3]>,
}

/// Validates basic SPIR-V binary framing and converts raw LE bytes into `Vec<u32>`.
pub fn bytes_to_words(bytes: &[u8]) -> Result<Vec<u32>, String> {
    if bytes.len() < 20 || (bytes.len() & 3) != 0 {
        return Err(format!("SPIR-V byte length {} is invalid (must be >= 20 and multiple of 4)", bytes.len()));
    }
    let mut words = Vec::with_capacity(bytes.len() / 4);
    for chunk in bytes.chunks_exact(4) {
        words.push(u32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]));
    }
    if words[0] != SPV_MAGIC {
        return Err(format!("invalid SPIR-V magic 0x{:08x} (expected 0x{:08x})", words[0], SPV_MAGIC));
    }
    // Verify every instruction word count fits within bounds.
    let mut pos = 5;
    while pos < words.len() {
        let wc = (words[pos] >> 16) as usize;
        if wc == 0 || pos + wc > words.len() {
            return Err(format!("truncated or zero-length SPIR-V instruction at word {pos} (wc={wc})"));
        }
        pos += wc;
    }
    Ok(words)
}

/// Decodes packed specialization map `[count: u32, (spec_id: u32, size: u32, lo: u32, hi: u32)*count]`.
pub fn parse_spec_constants(bytes: &[u8]) -> Result<HashMap<u32, (u32, u64)>, String> {
    let mut map = HashMap::new();
    if bytes.is_empty() {
        return Ok(map);
    }
    if bytes.len() < 4 || (bytes.len() & 3) != 0 {
        return Err("malformed specialization constant buffer".to_string());
    }
    let count = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize;
    if bytes.len() < 4 + count * 16 {
        return Err(format!("specialization buffer too short for {count} entries"));
    }
    for i in 0..count {
        let base = 4 + i * 16;
        let id = u32::from_le_bytes(bytes[base..base + 4].try_into().unwrap());
        let size = u32::from_le_bytes(bytes[base + 4..base + 8].try_into().unwrap());
        let lo = u32::from_le_bytes(bytes[base + 8..base + 12].try_into().unwrap()) as u64;
        let hi = u32::from_le_bytes(bytes[base + 12..base + 16].try_into().unwrap()) as u64;
        map.insert(id, (size, lo | (hi << 32)));
    }
    Ok(map)
}

fn read_spv_string(words: &[u32]) -> String {
    let mut out = Vec::new();
    for &w in words {
        for b in w.to_le_bytes() {
            if b == 0 {
                return String::from_utf8_lossy(&out).into_owned();
            }
            out.push(b);
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn check_capability(cap: u32, flags: u32) -> Result<(), String> {
    let unsupported = match cap {
        CAP_FLOAT64 => Some("Float64"),
        CAP_INT64_ATOMICS => Some("Int64Atomics"),
        CAP_COOPERATIVE_MATRIX_KHR => Some("CooperativeMatrixKHR"),
        CAP_COOPERATIVE_MATRIX_NV => Some("CooperativeMatrixNV"),
        CAP_PHYSICAL_STORAGE_BUFFER => Some("PhysicalStorageBufferAddresses"),
        CAP_RAY_TRACING_KHR => Some("RayTracingKHR"),
        CAP_RAY_QUERY_KHR => Some("RayQueryKHR"),
        CAP_MESH_SHADING_EXT => Some("MeshShadingEXT"),
        CAP_BFLOAT16_TYPE_KHR => Some("BFloat16TypeKHR"),
        CAP_SHADER_CLOCK_KHR => Some("ShaderClockKHR"),
        CAP_ATOMIC_FLOAT32_ADD_EXT => Some("AtomicFloat32AddEXT"),
        CAP_ATOMIC_FLOAT16_ADD_EXT => Some("AtomicFloat16AddEXT"),
        CAP_GROUP_NON_UNIFORM
        | CAP_GROUP_NON_UNIFORM_VOTE
        | CAP_GROUP_NON_UNIFORM_ARITHMETIC
        | CAP_GROUP_NON_UNIFORM_BALLOT
        | CAP_GROUP_NON_UNIFORM_SHUFFLE
        | CAP_GROUP_NON_UNIFORM_SHUFFLE_REL
        | CAP_GROUP_NON_UNIFORM_CLUSTERED
        | CAP_GROUP_NON_UNIFORM_QUAD => {
            if flags & FLAG_HAS_SUBGROUPS == 0 {
                Some("GroupNonUniform (host WebGPU adapter lacks subgroups)")
            } else {
                None
            }
        }
        _ => None,
    };
    if let Some(name) = unsupported {
        return Err(format!("unsupported SPIR-V capability: {name} (id {cap})"));
    }
    Ok(())
}

/// Evaluates `OpSpecConstantOp` on already-resolved constant operands.
fn eval_spec_op(
    res_ty: ScalarTy,
    opcode: u16,
    operands: &[u32],
    consts: &HashMap<u32, ConstVal>,
) -> Result<ConstVal, String> {
    let get = |idx: usize| -> Result<&ConstVal, String> {
        let id = *operands.get(idx).ok_or_else(|| format!("OpSpecConstantOp {opcode} missing operand {idx}"))?;
        consts.get(&id).ok_or_else(|| format!("OpSpecConstantOp {opcode} unresolved operand %{id}"))
    };
    let make_int = |bits: u64| -> ConstVal {
        match res_ty {
            ScalarTy::Int { width, signed } => {
                let mask = if width >= 64 { u64::MAX } else { (1u64 << width) - 1 };
                ConstVal::Int { width, signed, bits: bits & mask }
            }
            ScalarTy::Bool => ConstVal::Bool(bits != 0),
            ScalarTy::Float { width } => ConstVal::Float { width, bits },
        }
    };
    // SPIR-V opcodes for OpSpecConstantOp:
    match opcode {
        // Conversions
        113 | 114 => {
            // SConvert / UConvert
            let a = get(0)?;
            let v = if opcode == 113 { a.as_i64().unwrap_or(0) as u64 } else { a.as_u64().unwrap_or(0) };
            Ok(make_int(v))
        }
        115 => {
            // FConvert
            let a = get(0)?;
            let f = match *a {
                ConstVal::Float { width: 32, bits } => f32::from_bits(bits as u32) as f64,
                ConstVal::Float { width: 64, bits } => f64::from_bits(bits),
                _ => 0.0,
            };
            match res_ty {
                ScalarTy::Float { width: 32 } => Ok(ConstVal::Float { width: 32, bits: (f as f32).to_bits() as u64 }),
                ScalarTy::Float { width: 64 } => Ok(ConstVal::Float { width: 64, bits: f.to_bits() }),
                _ => Ok(make_int(f as u64)),
            }
        }
        124 => {
            // Bitcast
            let a = get(0)?;
            let bits = match *a {
                ConstVal::Int { bits, .. } | ConstVal::Float { bits, .. } => bits,
                ConstVal::Bool(b) => b as u64,
                _ => 0,
            };
            Ok(make_int(bits))
        }
        126 => Ok(make_int((-(get(0)?.as_i64().unwrap_or(0))) as u64)), // SNegate
        128 => Ok(make_int(get(0)?.as_u64().unwrap_or(0).wrapping_add(get(1)?.as_u64().unwrap_or(0)))), // IAdd
        130 => Ok(make_int(get(0)?.as_u64().unwrap_or(0).wrapping_sub(get(1)?.as_u64().unwrap_or(0)))), // ISub
        132 => Ok(make_int(get(0)?.as_u64().unwrap_or(0).wrapping_mul(get(1)?.as_u64().unwrap_or(0)))), // IMul
        134 => {
            // UDiv
            let b = get(1)?.as_u64().unwrap_or(1);
            Ok(make_int(if b == 0 { 0 } else { get(0)?.as_u64().unwrap_or(0) / b }))
        }
        135 => {
            // SDiv
            let b = get(1)?.as_i64().unwrap_or(1);
            Ok(make_int(if b == 0 { 0 } else { get(0)?.as_i64().unwrap_or(0).wrapping_div(b) as u64 }))
        }
        137 => {
            // UMod
            let b = get(1)?.as_u64().unwrap_or(1);
            Ok(make_int(if b == 0 { 0 } else { get(0)?.as_u64().unwrap_or(0) % b }))
        }
        138 | 139 => {
            // SRem / SMod
            let a = get(0)?.as_i64().unwrap_or(0);
            let b = get(1)?.as_i64().unwrap_or(1);
            let r = if b == 0 { 0 } else if opcode == 138 { a.wrapping_rem(b) } else { ((a % b) + b) % b };
            Ok(make_int(r as u64))
        }
        164 => Ok(ConstVal::Bool(get(0)?.as_bool().unwrap_or(false) == get(1)?.as_bool().unwrap_or(false))), // LogicalEqual
        165 => Ok(ConstVal::Bool(get(0)?.as_bool().unwrap_or(false) != get(1)?.as_bool().unwrap_or(false))), // LogicalNotEqual
        166 => Ok(ConstVal::Bool(get(0)?.as_bool().unwrap_or(false) || get(1)?.as_bool().unwrap_or(false))), // LogicalOr
        167 => Ok(ConstVal::Bool(get(0)?.as_bool().unwrap_or(false) && get(1)?.as_bool().unwrap_or(false))), // LogicalAnd
        168 => Ok(ConstVal::Bool(!get(0)?.as_bool().unwrap_or(false))), // LogicalNot
        169 => {
            // Select
            let cond = get(0)?.as_bool().unwrap_or(false);
            Ok(if cond { get(1)?.clone() } else { get(2)?.clone() })
        }
        170 => Ok(ConstVal::Bool(get(0)?.as_u64().unwrap_or(0) == get(1)?.as_u64().unwrap_or(0))), // IEqual
        171 => Ok(ConstVal::Bool(get(0)?.as_u64().unwrap_or(0) != get(1)?.as_u64().unwrap_or(0))), // INotEqual
        172 => Ok(ConstVal::Bool(get(0)?.as_u64().unwrap_or(0) > get(1)?.as_u64().unwrap_or(0))),  // UGreaterThan
        173 => Ok(ConstVal::Bool(get(0)?.as_i64().unwrap_or(0) > get(1)?.as_i64().unwrap_or(0))),  // SGreaterThan
        174 => Ok(ConstVal::Bool(get(0)?.as_u64().unwrap_or(0) >= get(1)?.as_u64().unwrap_or(0))), // UGreaterThanEqual
        175 => Ok(ConstVal::Bool(get(0)?.as_i64().unwrap_or(0) >= get(1)?.as_i64().unwrap_or(0))), // SGreaterThanEqual
        176 => Ok(ConstVal::Bool(get(0)?.as_u64().unwrap_or(0) < get(1)?.as_u64().unwrap_or(0))),  // ULessThan
        177 => Ok(ConstVal::Bool(get(0)?.as_i64().unwrap_or(0) < get(1)?.as_i64().unwrap_or(0))),  // SLessThan
        178 => Ok(ConstVal::Bool(get(0)?.as_u64().unwrap_or(0) <= get(1)?.as_u64().unwrap_or(0))), // ULessThanEqual
        179 => Ok(ConstVal::Bool(get(0)?.as_i64().unwrap_or(0) <= get(1)?.as_i64().unwrap_or(0))), // SLessThanEqual
        194 => {
            // ShiftRightLogical
            let sh = (get(1)?.as_u64().unwrap_or(0) & 63) as u32;
            Ok(make_int(get(0)?.as_u64().unwrap_or(0).wrapping_shr(sh)))
        }
        195 => {
            // ShiftRightArithmetic
            let sh = (get(1)?.as_u64().unwrap_or(0) & 63) as u32;
            Ok(make_int((get(0)?.as_i64().unwrap_or(0).wrapping_shr(sh)) as u64))
        }
        196 => {
            // ShiftLeftLogical
            let sh = (get(1)?.as_u64().unwrap_or(0) & 63) as u32;
            Ok(make_int(get(0)?.as_u64().unwrap_or(0).wrapping_shl(sh)))
        }
        197 => Ok(make_int(get(0)?.as_u64().unwrap_or(0) | get(1)?.as_u64().unwrap_or(0))), // BitwiseOr
        198 => Ok(make_int(get(0)?.as_u64().unwrap_or(0) ^ get(1)?.as_u64().unwrap_or(0))), // BitwiseXor
        199 => Ok(make_int(get(0)?.as_u64().unwrap_or(0) & get(1)?.as_u64().unwrap_or(0))), // BitwiseAnd
        200 => Ok(make_int(!get(0)?.as_u64().unwrap_or(0))),                                 // Not
        81 => {
            // CompositeExtract
            let comp = get(0)?;
            let idx = *operands.get(1).ok_or("CompositeExtract missing index")? as usize;
            if let ConstVal::Composite(elems) = comp {
                let elem_id = *elems.get(idx).ok_or("CompositeExtract index out of range")?;
                consts.get(&elem_id).cloned().ok_or_else(|| format!("CompositeExtract unresolved elem %{elem_id}"))
            } else {
                Err("CompositeExtract on non-composite".to_string())
            }
        }
        _ => Err(format!("unsupported OpSpecConstantOp opcode {opcode}")),
    }
}

fn push_ins(out: &mut Vec<u32>, op: u16, operands: &[u32]) {
    out.push((((operands.len() + 1) as u32) << 16) | (op as u32));
    out.extend_from_slice(operands);
}

#[allow(clippy::too_many_arguments)]
fn emit_copy_logical(
    dst_ty: u32,
    final_id: Option<u32>,
    src_id: u32,
    path: &mut Vec<u32>,
    struct_members: &HashMap<u32, Vec<u32>>,
    array_types: &HashMap<u32, (u32, u32)>,
    consts: &HashMap<u32, ConstVal>,
    next_id: &mut u32,
    out: &mut Vec<u32>,
) -> Result<u32, String> {
    if path.len() > 16 {
        return Err("OpCopyLogical nesting depth exceeded".to_string());
    }
    if let Some(members) = struct_members.get(&dst_ty) {
        let mut fields = Vec::with_capacity(members.len());
        for (i, &m_ty) in members.iter().enumerate() {
            path.push(i as u32);
            let f = emit_copy_logical(m_ty, None, src_id, path, struct_members, array_types, consts, next_id, out)?;
            path.pop();
            fields.push(f);
        }
        let id = final_id.unwrap_or_else(|| {
            let i = *next_id;
            *next_id += 1;
            i
        });
        let mut ops = Vec::with_capacity(2 + fields.len());
        ops.push(dst_ty);
        ops.push(id);
        ops.extend_from_slice(&fields);
        push_ins(out, OP_COMPOSITE_CONSTRUCT, &ops);
        Ok(id)
    } else if let Some(&(elem_ty, len_id)) = array_types.get(&dst_ty) {
        let len = consts
            .get(&len_id)
            .and_then(ConstVal::as_u32)
            .ok_or_else(|| format!("OpCopyLogical array length %{len_id} unresolved"))?;
        if len > 4096 {
            return Err(format!("OpCopyLogical array length {len} exceeds limit"));
        }
        let mut elems = Vec::with_capacity(len as usize);
        for i in 0..len {
            path.push(i);
            let e = emit_copy_logical(elem_ty, None, src_id, path, struct_members, array_types, consts, next_id, out)?;
            path.pop();
            elems.push(e);
        }
        let id = final_id.unwrap_or_else(|| {
            let i = *next_id;
            *next_id += 1;
            i
        });
        let mut ops = Vec::with_capacity(2 + elems.len());
        ops.push(dst_ty);
        ops.push(id);
        ops.extend_from_slice(&elems);
        push_ins(out, OP_COMPOSITE_CONSTRUCT, &ops);
        Ok(id)
    } else {
        let id = final_id.unwrap_or_else(|| {
            let i = *next_id;
            *next_id += 1;
            i
        });
        let mut ops = Vec::with_capacity(3 + path.len());
        ops.push(dst_ty);
        ops.push(id);
        ops.push(src_id);
        ops.extend_from_slice(path);
        push_ins(out, OP_COMPOSITE_EXTRACT, &ops);
        Ok(id)
    }
}

pub fn prepare_spirv(
    bytes: &[u8],
    entry_name: Option<&str>,
    spec_map: &HashMap<u32, (u32, u64)>,
    flags: u32,
) -> Result<PrepResult, String> {
    let words = bytes_to_words(bytes)?;

    // Pass 1: inspect capabilities, entry points, decorations, types, constants, non-semantic imports, and lowerable ops.
    let mut scalar_types: HashMap<u32, ScalarTy> = HashMap::new();
    let mut struct_members: HashMap<u32, Vec<u32>> = HashMap::new();
    let mut array_types: HashMap<u32, (u32, u32)> = HashMap::new();
    let mut runtime_array_types: HashMap<u32, u32> = HashMap::new();
    let mut vec_types: HashMap<u32, (u32, u32)> = HashMap::new();
    let mut ptr_types: HashMap<u32, (u32, u32)> = HashMap::new();
    let mut spec_ids: HashMap<u32, u32> = HashMap::new();
    let mut block_types: HashSet<u32> = HashSet::new();
    let mut int8_const_tys: HashSet<u32> = HashSet::new();
    let mut wg_size_builtin_ids: HashSet<u32> = HashSet::new();
    let mut sg_lid_builtin_ids: HashSet<u32> = HashSet::new();
    let mut non_semantic_sets: HashSet<u32> = HashSet::new();
    let mut entry_points: Vec<(u32, String)> = Vec::new();
    let mut local_size_id_modes: HashMap<u32, [u32; 3]> = HashMap::new();
    let mut consts: HashMap<u32, ConstVal> = HashMap::new();

    let mut u32_ty_id: Option<u32> = None;
    let mut ptr_input_u32_id: Option<u32> = None;
    let mut sg_lid_var_id: Option<u32> = None;
    let mut has_umul_ext = false;
    let mut umul_vec_tys: Vec<u32> = Vec::new();
    let mut has_sg_elect = false;
    let mut has_bitcast = false;

    let mut pos = 5;
    while pos < words.len() {
        let head = words[pos];
        let op = (head & 0xffff) as u16;
        let wc = (head >> 16) as usize;
        let ins = &words[pos..pos + wc];
        match op {
            OP_CAPABILITY if wc >= 2 => {
                check_capability(ins[1], flags)?;
            }
            OP_EXT_INST_IMPORT if wc >= 3 => {
                let name = read_spv_string(&ins[2..]);
                if name.starts_with("NonSemantic.") {
                    non_semantic_sets.insert(ins[1]);
                }
            }
            OP_ENTRY_POINT if wc >= 4 => {
                if ins[1] == EXEC_MODEL_GLCOMPUTE {
                    entry_points.push((ins[2], read_spv_string(&ins[3..])));
                }
            }
            OP_EXECUTION_MODE_ID if wc >= 6 && ins[2] == EXEC_MODE_LOCAL_SIZE_ID => {
                local_size_id_modes.insert(ins[1], [ins[3], ins[4], ins[5]]);
            }
            OP_DECORATE if wc >= 3 => {
                if ins[2] == DEC_BLOCK {
                    block_types.insert(ins[1]);
                } else if wc >= 4 && ins[2] == DEC_SPEC_ID {
                    spec_ids.insert(ins[1], ins[3]);
                } else if wc >= 4 && ins[2] == DEC_BUILT_IN && ins[3] == BUILTIN_WORKGROUP_SIZE {
                    wg_size_builtin_ids.insert(ins[1]);
                } else if wc >= 4 && ins[2] == DEC_BUILT_IN && ins[3] == BUILTIN_SUBGROUP_LOCAL_INVOCATION_ID {
                    sg_lid_builtin_ids.insert(ins[1]);
                }
            }
            OP_TYPE_BOOL if wc >= 2 => {
                scalar_types.insert(ins[1], ScalarTy::Bool);
            }
            OP_TYPE_INT if wc >= 4 => {
                scalar_types.insert(ins[1], ScalarTy::Int { width: ins[2], signed: ins[3] != 0 });
                if ins[2] == 32 && ins[3] == 0 && u32_ty_id.is_none() {
                    u32_ty_id = Some(ins[1]);
                }
            }
            OP_TYPE_FLOAT if wc >= 3 => {
                scalar_types.insert(ins[1], ScalarTy::Float { width: ins[2] });
            }
            OP_TYPE_VECTOR if wc >= 4 => {
                vec_types.insert(ins[1], (ins[2], ins[3]));
            }
            OP_TYPE_ARRAY if wc >= 4 => {
                array_types.insert(ins[1], (ins[2], ins[3]));
            }
            OP_TYPE_RUNTIME_ARRAY if wc >= 3 => {
                runtime_array_types.insert(ins[1], ins[2]);
            }
            OP_TYPE_STRUCT if wc >= 2 => {
                struct_members.insert(ins[1], ins[2..].to_vec());
            }
            OP_TYPE_POINTER if wc >= 4 => {
                ptr_types.insert(ins[1], (ins[2], ins[3]));
                if ins[2] == SC_INPUT && Some(ins[3]) == u32_ty_id && ptr_input_u32_id.is_none() {
                    ptr_input_u32_id = Some(ins[1]);
                }
            }
            OP_VARIABLE if wc >= 4 => {
                if ins[3] == SC_INPUT && sg_lid_builtin_ids.contains(&ins[2]) {
                    sg_lid_var_id = Some(ins[2]);
                }
            }
            OP_CONSTANT_TRUE if wc >= 3 => {
                consts.insert(ins[2], ConstVal::Bool(true));
            }
            OP_CONSTANT_FALSE if wc >= 3 => {
                consts.insert(ins[2], ConstVal::Bool(false));
            }
            OP_CONSTANT if wc >= 4 => {
                let bits = if wc >= 5 { (ins[3] as u64) | ((ins[4] as u64) << 32) } else { ins[3] as u64 };
                if let Some(&ty) = scalar_types.get(&ins[1]) {
                    if let ScalarTy::Int { width: 8, .. } = ty {
                        int8_const_tys.insert(ins[1]);
                    }
                    let v = match ty {
                        ScalarTy::Bool => ConstVal::Bool(bits != 0),
                        ScalarTy::Int { width, signed } => ConstVal::Int { width, signed, bits },
                        ScalarTy::Float { width } => ConstVal::Float { width, bits },
                    };
                    consts.insert(ins[2], v);
                }
            }
            OP_CONSTANT_COMPOSITE if wc >= 3 => {
                consts.insert(ins[2], ConstVal::Composite(ins[3..].to_vec()));
            }
            OP_SPEC_CONSTANT_TRUE | OP_SPEC_CONSTANT_FALSE if wc >= 3 => {
                let mut val = op == OP_SPEC_CONSTANT_TRUE;
                if let Some(&sid) = spec_ids.get(&ins[2]) {
                    if let Some(&(_, bits)) = spec_map.get(&sid) {
                        val = bits != 0;
                    }
                }
                consts.insert(ins[2], ConstVal::Bool(val));
            }
            OP_SPEC_CONSTANT if wc >= 4 => {
                let mut bits = if wc >= 5 { (ins[3] as u64) | ((ins[4] as u64) << 32) } else { ins[3] as u64 };
                if let Some(&sid) = spec_ids.get(&ins[2]) {
                    if let Some(&(size, ov)) = spec_map.get(&sid) {
                        let mask = if size >= 8 { u64::MAX } else if size == 0 { 0 } else { (1u64 << (size * 8)) - 1 };
                        bits = ov & mask;
                    }
                }
                if let Some(&ty) = scalar_types.get(&ins[1]) {
                    if let ScalarTy::Int { width: 8, .. } = ty {
                        int8_const_tys.insert(ins[1]);
                    }
                    let v = match ty {
                        ScalarTy::Bool => ConstVal::Bool(bits != 0),
                        ScalarTy::Int { width, signed } => ConstVal::Int { width, signed, bits },
                        ScalarTy::Float { width } => ConstVal::Float { width, bits },
                    };
                    consts.insert(ins[2], v);
                }
            }
            OP_SPEC_CONSTANT_COMPOSITE if wc >= 3 => {
                consts.insert(ins[2], ConstVal::Composite(ins[3..].to_vec()));
            }
            OP_SPEC_CONSTANT_OP if wc >= 4 => {
                let res_ty = scalar_types.get(&ins[1]).copied().unwrap_or(ScalarTy::Int { width: 32, signed: false });
                let sub_op = ins[3] as u16;
                let val = eval_spec_op(res_ty, sub_op, &ins[4..], &consts)?;
                consts.insert(ins[2], val);
            }
            OP_UMUL_EXTENDED if wc >= 5 => {
                has_umul_ext = true;
                if let Some(members) = struct_members.get(&ins[1]) {
                    if let Some(&elem_ty) = members.first() {
                        if vec_types.contains_key(&elem_ty) && !umul_vec_tys.contains(&elem_ty) {
                            umul_vec_tys.push(elem_ty);
                        }
                    }
                }
            }
            OP_GROUP_NON_UNIFORM_ELECT if wc >= 4 => {
                has_sg_elect = true;
            }
            OP_BITCAST if wc >= 4 => {
                has_bitcast = true;
            }
            _ => {}
        }
        pos += wc;
    }

    // Compute all types reachable from Block-decorated interface structs so we never widen an 8-bit storage layout type.
    let mut block_work: Vec<u32> = block_types.iter().copied().collect();
    while let Some(tid) = block_work.pop() {
        if let Some(members) = struct_members.get(&tid) {
            for &m in members {
                if block_types.insert(m) {
                    block_work.push(m);
                }
            }
        }
        if let Some(&(elem, _)) = array_types.get(&tid) {
            if block_types.insert(elem) {
                block_work.push(elem);
            }
        }
        if let Some(&elem) = runtime_array_types.get(&tid) {
            if block_types.insert(elem) {
                block_work.push(elem);
            }
        }
        if let Some(&(elem, _)) = vec_types.get(&tid) {
            if block_types.insert(elem) {
                block_work.push(elem);
            }
        }
    }

    // Any 8-bit integer scalar with OpConstants that is NOT part of a Block interface struct can be safely widened to 32-bit
    // before Naga parses (since Naga's SPIR-V frontend lacks 8-bit Literal variants).
    let mut promote_int8: HashMap<u32, bool> = HashMap::new(); // int8_ty_id -> signed
    for &tid in &int8_const_tys {
        if !block_types.contains(&tid) {
            if let Some(ScalarTy::Int { width: 8, signed }) = scalar_types.get(&tid) {
                promote_int8.insert(tid, *signed);
            }
        }
    }
    let need_int8_bitcast_consts = has_bitcast && !promote_int8.is_empty();

    // Verify requested compute entry point exists (when translating a pipeline).
    let target_ep_fn = if let Some(want) = entry_name {
        let found = entry_points.iter().find(|(_, n)| n == want);
        match found {
            Some((fn_id, _)) => Some(*fn_id),
            None => return Err(format!("compute entry point '{want}' not found in SPIR-V module")),
        }
    } else {
        entry_points.first().map(|(id, _)| *id)
    };

    // Resolve concrete workgroup size from `BuiltIn WorkgroupSize` or `LocalSizeId` if present.
    let mut resolved_wg: Option<[u32; 3]> = None;
    for &wg_id in &wg_size_builtin_ids {
        if let Some(ConstVal::Composite(elems)) = consts.get(&wg_id) {
            if elems.len() == 3 {
                let x = consts.get(&elems[0]).and_then(ConstVal::as_u32).unwrap_or(1);
                let y = consts.get(&elems[1]).and_then(ConstVal::as_u32).unwrap_or(1);
                let z = consts.get(&elems[2]).and_then(ConstVal::as_u32).unwrap_or(1);
                resolved_wg = Some([x, y, z]);
            }
        }
    }
    if let Some(ep_fn) = target_ep_fn {
        if let Some(&[ix, iy, iz]) = local_size_id_modes.get(&ep_fn) {
            let x = consts.get(&ix).and_then(ConstVal::as_u32).unwrap_or(1);
            let y = consts.get(&iy).and_then(ConstVal::as_u32).unwrap_or(1);
            let z = consts.get(&iz).and_then(ConstVal::as_u32).unwrap_or(1);
            resolved_wg = Some([x, y, z]);
        }
    }

    // Reserve synthetic IDs needed for OpUMulExtended, OpGroupNonUniformElect, and v4int8 OpBitcast lowering.
    let mut next_id = words[3];
    let mut alloc_id = || -> u32 {
        let id = next_id;
        next_id += 1;
        id
    };

    let mut synth_u32_ty: Option<u32> = None;
    let mut synth_ptr_input_u32: Option<u32> = None;
    let mut synth_sg_lid_var: Option<u32> = None;
    let mut umul_consts: HashMap<u32, (u32, u32)> = HashMap::new(); // elem_ty -> (c_ffff, c_16)
    let mut synth_umul_scalar: Option<(u32, u32)> = None; // (c_ffff, c_16)
    let mut synth_umul_vecs: Vec<(u32, u32, u32, u32)> = Vec::new(); // (vec_ty, count, c_ffff_vec, c_16_vec)
    let mut synth_int8_shifts: Option<[u32; 4]> = None; // [0, 8, 16, 24]

    if has_umul_ext || (has_sg_elect && sg_lid_var_id.is_none()) || need_int8_bitcast_consts {
        let u32_id = match u32_ty_id {
            Some(id) => id,
            None => {
                let id = alloc_id();
                synth_u32_ty = Some(id);
                u32_ty_id = Some(id);
                id
            }
        };
        if has_umul_ext {
            let c_ffff = alloc_id();
            let c_16 = alloc_id();
            synth_umul_scalar = Some((c_ffff, c_16));
            umul_consts.insert(u32_id, (c_ffff, c_16));
            for &vty in &umul_vec_tys {
                if let Some(&(_, cnt)) = vec_types.get(&vty) {
                    let vf = alloc_id();
                    let v16 = alloc_id();
                    synth_umul_vecs.push((vty, cnt, vf, v16));
                    umul_consts.insert(vty, (vf, v16));
                }
            }
        }
        if need_int8_bitcast_consts {
            synth_int8_shifts = Some([alloc_id(), alloc_id(), alloc_id(), alloc_id()]);
        }
        if has_sg_elect && sg_lid_var_id.is_none() {
            let ptr_id = match ptr_input_u32_id {
                Some(id) => id,
                None => {
                    let id = alloc_id();
                    synth_ptr_input_u32 = Some(id);
                    ptr_input_u32_id = Some(id);
                    id
                }
            };
            let _ = ptr_id;
            let var_id = alloc_id();
            synth_sg_lid_var = Some(var_id);
            sg_lid_var_id = Some(var_id);
        }
    }
    let _ = ptr_types;
    let array_len_ids: HashSet<u32> = array_types.values().map(|&(_, len_id)| len_id).collect();

    // Pass 2: emit rewritten SPIR-V stream.
    let mut out = Vec::with_capacity(words.len() + 64);
    out.extend_from_slice(&words[0..5]);

    let mut emitted_local_size = false;
    let mut emitted_synth_decs = false;
    let mut emitted_synth_globals = false;
    let mut pos = 5;
    while pos < words.len() {
        let head = words[pos];
        let op = (head & 0xffff) as u16;
        let wc = (head >> 16) as usize;
        let ins = &words[pos..pos + wc];

        // Inject synthetic BuiltIn decoration at the end of the Annotations section (before Types/Constants/Functions).
        if !emitted_synth_decs && (op == OP_FUNCTION || (op >= OP_TYPE_VOID && op <= OP_SPEC_CONSTANT_OP) || op == OP_VARIABLE) {
            emitted_synth_decs = true;
            if let Some(var_id) = synth_sg_lid_var {
                push_ins(&mut out, OP_DECORATE, &[var_id, DEC_BUILT_IN, BUILTIN_SUBGROUP_LOCAL_INVOCATION_ID]);
            }
        }

        // Inject synthetic types, constants, and BuiltIn variables right before the first OpFunction.
        if !emitted_synth_globals && op == OP_FUNCTION {
            emitted_synth_globals = true;
            if let Some(u32_id) = synth_u32_ty {
                push_ins(&mut out, OP_TYPE_INT, &[u32_id, 32, 0]);
            }
            if let Some(ptr_id) = synth_ptr_input_u32 {
                push_ins(&mut out, OP_TYPE_POINTER, &[ptr_id, SC_INPUT, u32_ty_id.unwrap()]);
            }
            if let Some((c_ffff, c_16)) = synth_umul_scalar {
                let u32_id = u32_ty_id.unwrap();
                push_ins(&mut out, OP_CONSTANT, &[u32_id, c_ffff, 0xffff]);
                push_ins(&mut out, OP_CONSTANT, &[u32_id, c_16, 16]);
                for &(vty, cnt, vf, v16) in &synth_umul_vecs {
                    let mut ops_f = vec![vty, vf];
                    let mut ops_16 = vec![vty, v16];
                    for _ in 0..cnt {
                        ops_f.push(c_ffff);
                        ops_16.push(c_16);
                    }
                    push_ins(&mut out, OP_CONSTANT_COMPOSITE, &ops_f);
                    push_ins(&mut out, OP_CONSTANT_COMPOSITE, &ops_16);
                }
            }
            if let Some([c0, c8, c16, c24]) = synth_int8_shifts {
                let u32_id = u32_ty_id.unwrap();
                push_ins(&mut out, OP_CONSTANT, &[u32_id, c0, 0]);
                push_ins(&mut out, OP_CONSTANT, &[u32_id, c8, 8]);
                push_ins(&mut out, OP_CONSTANT, &[u32_id, c16, 16]);
                push_ins(&mut out, OP_CONSTANT, &[u32_id, c24, 24]);
            }
            if let Some(var_id) = synth_sg_lid_var {
                push_ins(&mut out, OP_VARIABLE, &[ptr_input_u32_id.unwrap(), var_id, SC_INPUT]);
            }
        }

        match op {
            OP_NOP | OP_SOURCE | OP_SOURCE_EXT => {
                // Keep minimal; drop source text to avoid bloat.
            }
            OP_EXTENSION if wc >= 2 => {
                let ext = read_spv_string(&ins[1..]);
                if ext == "SPV_KHR_non_semantic_info" {
                    pos += wc;
                    continue;
                }
                out.extend_from_slice(ins);
            }
            OP_EXT_INST_IMPORT if wc >= 2 && non_semantic_sets.contains(&ins[1]) => {
                pos += wc;
                continue;
            }
            OP_EXT_INST if wc >= 4 && non_semantic_sets.contains(&ins[3]) => {
                pos += wc;
                continue;
            }
            OP_ENTRY_POINT => {
                if let Some(var_id) = synth_sg_lid_var {
                    if ins.len() >= 3 && ins[1] == EXEC_MODEL_GLCOMPUTE {
                        out.push((((wc + 1) as u32) << 16) | (OP_ENTRY_POINT as u32));
                        out.extend_from_slice(&ins[1..]);
                        out.push(var_id);
                    } else {
                        out.extend_from_slice(ins);
                    }
                } else {
                    out.extend_from_slice(ins);
                }
                // If we resolved a workgroup size from SpecId/BuiltIn WorkgroupSize, emit LocalSize right after target OpEntryPoint.
                if let (Some(ep_fn), Some([wx, wy, wz])) = (target_ep_fn, resolved_wg) {
                    if ins.len() >= 3 && ins[2] == ep_fn && !emitted_local_size {
                        out.push(((6u32) << 16) | (OP_EXECUTION_MODE as u32));
                        out.push(ep_fn);
                        out.push(EXEC_MODE_LOCAL_SIZE);
                        out.push(wx);
                        out.push(wy);
                        out.push(wz);
                        emitted_local_size = true;
                    }
                }
            }
            OP_EXECUTION_MODE if wc >= 3 && ins[2] == EXEC_MODE_LOCAL_SIZE => {
                if emitted_local_size && target_ep_fn == Some(ins[1]) {
                    // Replaced by our specialized LocalSize above.
                } else {
                    out.extend_from_slice(ins);
                }
            }
            OP_EXECUTION_MODE_ID if wc >= 6 && ins[2] == EXEC_MODE_LOCAL_SIZE_ID => {
                if emitted_local_size && target_ep_fn == Some(ins[1]) {
                    // Already emitted concrete LocalSize.
                } else {
                    let x = consts.get(&ins[3]).and_then(ConstVal::as_u32).unwrap_or(1);
                    let y = consts.get(&ins[4]).and_then(ConstVal::as_u32).unwrap_or(1);
                    let z = consts.get(&ins[5]).and_then(ConstVal::as_u32).unwrap_or(1);
                    out.push(((6u32) << 16) | (OP_EXECUTION_MODE as u32));
                    out.push(ins[1]);
                    out.push(EXEC_MODE_LOCAL_SIZE);
                    out.push(x);
                    out.push(y);
                    out.push(z);
                }
            }
            OP_DECORATE if wc >= 4 && (ins[2] == DEC_SPEC_ID || (ins[2] == DEC_BUILT_IN && ins[3] == BUILTIN_WORKGROUP_SIZE)) => {
                // Drop SpecId and BuiltIn WorkgroupSize decorations now that constants are concrete.
            }
            OP_TYPE_INT if wc >= 4 && promote_int8.contains_key(&ins[1]) => {
                push_ins(&mut out, OP_TYPE_INT, &[ins[1], 32, ins[3]]);
            }
            OP_CONSTANT if wc >= 4 && promote_int8.contains_key(&ins[1]) => {
                let signed = promote_int8[&ins[1]];
                let raw = ins[3] & 0xff;
                let widened = if signed { ((raw as u8 as i8) as i32) as u32 } else { raw };
                push_ins(&mut out, OP_CONSTANT, &[ins[1], ins[2], widened]);
            }
            OP_SPEC_CONSTANT_TRUE | OP_SPEC_CONSTANT_FALSE if wc >= 3 => {
                let b = consts.get(&ins[2]).and_then(ConstVal::as_bool).unwrap_or(op == OP_SPEC_CONSTANT_TRUE);
                let new_op = if b { OP_CONSTANT_TRUE } else { OP_CONSTANT_FALSE };
                out.push((3u32 << 16) | (new_op as u32));
                out.push(ins[1]);
                out.push(ins[2]);
            }
            OP_SPEC_CONSTANT if wc >= 4 => {
                let (w_count, mut lo, hi_opt) = match consts.get(&ins[2]) {
                    Some(ConstVal::Int { width, bits, .. }) | Some(ConstVal::Float { width, bits }) if *width > 32 => {
                        (5u32, *bits as u32, Some((*bits >> 32) as u32))
                    }
                    Some(ConstVal::Int { bits, .. }) | Some(ConstVal::Float { bits, .. }) => (4u32, *bits as u32, None),
                    _ => (wc as u32, ins[3], if wc >= 5 { Some(ins[4]) } else { None }),
                };
                if let Some(&signed) = promote_int8.get(&ins[1]) {
                    let raw = lo & 0xff;
                    lo = if signed { ((raw as u8 as i8) as i32) as u32 } else { raw };
                }
                if entry_name.is_none() && array_len_ids.contains(&ins[2]) && lo == 0 && hi_opt.unwrap_or(0) == 0 {
                    lo = 1;
                }
                out.push((w_count << 16) | (OP_CONSTANT as u32));
                out.push(ins[1]);
                out.push(ins[2]);
                out.push(lo);
                if let Some(hi) = hi_opt {
                    out.push(hi);
                }
            }
            OP_SPEC_CONSTANT_COMPOSITE if wc >= 3 => {
                out.push(((wc as u32) << 16) | (OP_CONSTANT_COMPOSITE as u32));
                out.extend_from_slice(&ins[1..]);
            }
            OP_SPEC_CONSTANT_OP if wc >= 4 => {
                match consts.get(&ins[2]) {
                    Some(ConstVal::Bool(b)) => {
                        let new_op = if *b { OP_CONSTANT_TRUE } else { OP_CONSTANT_FALSE };
                        out.push((3u32 << 16) | (new_op as u32));
                        out.push(ins[1]);
                        out.push(ins[2]);
                    }
                    Some(ConstVal::Int { width, bits, .. }) | Some(ConstVal::Float { width, bits }) => {
                        let mut v = *bits;
                        if entry_name.is_none() && array_len_ids.contains(&ins[2]) && v == 0 {
                            v = 1;
                        }
                        if *width > 32 {
                            out.push((5u32 << 16) | (OP_CONSTANT as u32));
                            out.push(ins[1]);
                            out.push(ins[2]);
                            out.push(v as u32);
                            out.push((v >> 32) as u32);
                        } else {
                            out.push((4u32 << 16) | (OP_CONSTANT as u32));
                            out.push(ins[1]);
                            out.push(ins[2]);
                            out.push(v as u32);
                        }
                    }
                    _ => return Err(format!("could not materialize OpSpecConstantOp %{}", ins[2])),
                }
            }
            OP_BITCAST if wc >= 4 => {
                if let (Some(&(elem_ty, 4)), Some([c0, c8, c16, c24])) = (vec_types.get(&ins[1]), synth_int8_shifts) {
                    if let Some(&signed) = promote_int8.get(&elem_ty) {
                        let res_ty = ins[1];
                        let res_id = ins[2];
                        let src = ins[3];
                        let ext_op = if signed { OP_BITFIELD_S_EXTRACT } else { OP_BITFIELD_U_EXTRACT };
                        let mut nid = || -> u32 {
                            let i = next_id;
                            next_id += 1;
                            i
                        };
                        let base = nid();
                        let b0 = nid();
                        let b1 = nid();
                        let b2 = nid();
                        let b3 = nid();
                        push_ins(&mut out, OP_BITCAST, &[elem_ty, base, src]);
                        push_ins(&mut out, ext_op, &[elem_ty, b0, base, c0, c8]);
                        push_ins(&mut out, ext_op, &[elem_ty, b1, base, c8, c8]);
                        push_ins(&mut out, ext_op, &[elem_ty, b2, base, c16, c8]);
                        push_ins(&mut out, ext_op, &[elem_ty, b3, base, c24, c8]);
                        push_ins(&mut out, OP_COMPOSITE_CONSTRUCT, &[res_ty, res_id, b0, b1, b2, b3]);
                        pos += wc;
                        continue;
                    }
                }
                out.extend_from_slice(ins);
            }
            OP_UMUL_EXTENDED if wc >= 5 => {
                // Lower 32x32 -> {lsb, msb} unsigned multiply into pure 32-bit SPIR-V arithmetic (zero overflow).
                let res_ty = ins[1];
                let res_id = ins[2];
                let a = ins[3];
                let b = ins[4];
                let elem_ty = struct_members
                    .get(&res_ty)
                    .and_then(|m| m.first().copied())
                    .ok_or_else(|| format!("OpUMulExtended result type %{res_ty} is not a 2-member struct"))?;
                let &(mask_ffff, shift_16) = umul_consts
                    .get(&elem_ty)
                    .ok_or_else(|| format!("OpUMulExtended unsupported operand type %{elem_ty}"))?;
                let mut nid = || -> u32 {
                    let i = next_id;
                    next_id += 1;
                    i
                };
                let a_lo = nid();
                let a_hi = nid();
                let b_lo = nid();
                let b_hi = nid();
                let p0 = nid();
                let p1 = nid();
                let p2 = nid();
                let p3 = nid();
                let p0h = nid();
                let p1l = nid();
                let p2l = nid();
                let m1 = nid();
                let mid = nid();
                let p1h = nid();
                let p2h = nid();
                let midh = nid();
                let h1 = nid();
                let h2 = nid();
                let hi = nid();
                let lo = nid();
                push_ins(&mut out, OP_BITWISE_AND, &[elem_ty, a_lo, a, mask_ffff]);
                push_ins(&mut out, OP_SHIFT_RIGHT_LOGICAL, &[elem_ty, a_hi, a, shift_16]);
                push_ins(&mut out, OP_BITWISE_AND, &[elem_ty, b_lo, b, mask_ffff]);
                push_ins(&mut out, OP_SHIFT_RIGHT_LOGICAL, &[elem_ty, b_hi, b, shift_16]);
                push_ins(&mut out, OP_IMUL, &[elem_ty, p0, a_lo, b_lo]);
                push_ins(&mut out, OP_IMUL, &[elem_ty, p1, a_lo, b_hi]);
                push_ins(&mut out, OP_IMUL, &[elem_ty, p2, a_hi, b_lo]);
                push_ins(&mut out, OP_IMUL, &[elem_ty, p3, a_hi, b_hi]);
                push_ins(&mut out, OP_SHIFT_RIGHT_LOGICAL, &[elem_ty, p0h, p0, shift_16]);
                push_ins(&mut out, OP_BITWISE_AND, &[elem_ty, p1l, p1, mask_ffff]);
                push_ins(&mut out, OP_BITWISE_AND, &[elem_ty, p2l, p2, mask_ffff]);
                push_ins(&mut out, OP_IADD, &[elem_ty, m1, p0h, p1l]);
                push_ins(&mut out, OP_IADD, &[elem_ty, mid, m1, p2l]);
                push_ins(&mut out, OP_SHIFT_RIGHT_LOGICAL, &[elem_ty, p1h, p1, shift_16]);
                push_ins(&mut out, OP_SHIFT_RIGHT_LOGICAL, &[elem_ty, p2h, p2, shift_16]);
                push_ins(&mut out, OP_SHIFT_RIGHT_LOGICAL, &[elem_ty, midh, mid, shift_16]);
                push_ins(&mut out, OP_IADD, &[elem_ty, h1, p3, p1h]);
                push_ins(&mut out, OP_IADD, &[elem_ty, h2, h1, p2h]);
                push_ins(&mut out, OP_IADD, &[elem_ty, hi, h2, midh]);
                push_ins(&mut out, OP_IMUL, &[elem_ty, lo, a, b]);
                push_ins(&mut out, OP_COMPOSITE_CONSTRUCT, &[res_ty, res_id, lo, hi]);
            }
            OP_GROUP_NON_UNIFORM_ELECT if wc >= 4 => {
                // Lower OpGroupNonUniformElect(scope) -> (sg_lid == OpGroupNonUniformBroadcastFirst(scope, sg_lid)).
                let bool_ty = ins[1];
                let res_id = ins[2];
                let scope = ins[3];
                let u32_id = u32_ty_id.ok_or("OpGroupNonUniformElect missing uint32 type")?;
                let var_id = sg_lid_var_id.ok_or("OpGroupNonUniformElect missing SubgroupLocalInvocationId")?;
                let lane = next_id;
                next_id += 1;
                let first = next_id;
                next_id += 1;
                push_ins(&mut out, OP_LOAD, &[u32_id, lane, var_id]);
                push_ins(&mut out, OP_GROUP_NON_UNIFORM_BROADCAST_FIRST, &[u32_id, first, scope, lane]);
                push_ins(&mut out, OP_IEQUAL, &[bool_ty, res_id, lane, first]);
            }
            OP_COPY_LOGICAL if wc >= 4 => {
                let mut path = Vec::new();
                emit_copy_logical(
                    ins[1],
                    Some(ins[2]),
                    ins[3],
                    &mut path,
                    &struct_members,
                    &array_types,
                    &consts,
                    &mut next_id,
                    &mut out,
                )?;
            }
            _ => out.extend_from_slice(ins),
        }
        pos += wc;
    }

    out[3] = next_id;
    Ok(PrepResult { words: out, workgroup_size: resolved_wg })
}
