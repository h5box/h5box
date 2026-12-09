// Naga IR lowering passes for Vulkan 1.1/1.2 Compute SPIR-V → browser WebGPU WGSL:
// 1. Entry point pruning + subgroup / int64 capability validation.
// 2. Push constants (`AddressSpace::Immediate`) → dynamic-offset uniform buffer (`array<vec4<u32>, N>`).
// 3. Storage buffer access promotion (`LOAD` → `LOAD | STORE`) so sub-allocated VkBuffers sharing one GPUBuffer
//    do not trigger WebGPU's read-only + read-write synchronization scope validation error.
// 4. Byte-addressed storage lowering (`array<u32>` or `array<atomic<u32>>`) for:
//    - aliased `(group, binding)` declarations (e.g. `ggml-vulkan` binding 0 as both `block_q4_0[]` and `block_q4_0_packed16[]`),
//    - 8-bit / 16-bit integer storage (`u8`, `i8`, `u16`, `i16`),
//    - `f16` storage when host lacks `shader-f16` or inside non-4-byte-strided structs (e.g. `block_q4_0` stride 18),
//    - non-WGSL-aligned struct/array strides.
//    Sub-32-bit stores automatically upgrade that binding to `array<atomic<u32>>` with atomic CAS helpers.
// 5. Local/private/workgroup scalar promotion (`u8`/`u16` → `u32`, `i8`/`i16` → `i32`, `f16` → `f32` when `!has_f16`).
// 6. Barrier-free workgroup size folding (e.g. `local_size_x = 512` → `256` with 2× loop on SwiftShader).
// 7. Reflection metadata extraction (bindings, workgroup size, push constants, features).

use std::collections::{BTreeMap, HashMap, HashSet};

use naga::{
    AddressSpace, ArraySize, AtomicFunction, BinaryOperator, Block, BuiltIn, Constant,
    Expression, Function, FunctionArgument, GlobalVariable, Handle, Literal,
    LocalVariable, MathFunction, Module, Range, ResourceBinding, Scalar, ScalarKind, Span,
    Statement, StorageAccess, StructMember, SwitchCase, Type, TypeInner, UnaryOperator, VectorSize,
};

use crate::spv_prep::{FLAG_HAS_SHADER_F16, FLAG_HAS_SUBGROUPS, FLAG_HAS_UNIFORM_STD_LAYOUT};

pub struct LowerConfig {
    pub entry_name: String,
    pub flags: u32,
    pub pc_group: u32,
    pub max_wg_x: u32,
    pub max_wg_inv: u32,
    pub max_bind_groups: u32,
}

#[derive(Clone, Debug)]
pub struct BindingMeta {
    pub group: u32,
    pub binding: u32,
    pub kind: &'static str, // "storage" | "uniform"
}

pub struct LowerOutput {
    pub wgsl: String,
    pub wg: [u32; 3],
    pub virt_wg: [u32; 3],
    pub pc_group: Option<u32>,
    pub pc_size: u32,
    pub uses_subgroups: bool,
    pub uses_f16: bool,
    pub bindings: Vec<BindingMeta>,
}

impl LowerOutput {
    pub fn meta_json(&self) -> String {
        let mut s = String::with_capacity(256);
        s.push_str("{\"wg\":[");
        s.push_str(&format!("{},{},{}", self.wg[0], self.wg[1], self.wg[2]));
        s.push_str("],\"virtWg\":[");
        s.push_str(&format!("{},{},{}", self.virt_wg[0], self.virt_wg[1], self.virt_wg[2]));
        s.push_str("],\"pcGroup\":");
        match self.pc_group {
            Some(g) => s.push_str(&g.to_string()),
            None => s.push_str("null"),
        }
        s.push_str(&format!(
            ",\"pcSize\":{},\"usesSubgroups\":{},\"usesF16\":{},\"bindings\":[",
            self.pc_size, self.uses_subgroups, self.uses_f16
        ));
        for (i, b) in self.bindings.iter().enumerate() {
            if i > 0 {
                s.push(',');
            }
            s.push_str(&format!(
                "{{\"group\":{},\"binding\":{},\"kind\":\"{}\"}}",
                b.group, b.binding, b.kind
            ));
        }
        s.push_str("]}");
        s
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum LoweredBufKind {
    StorageU32,
    StorageAtomicU32,
    UniformVec4U32,
}

struct LoweredBuf {
    new_global: Handle<GlobalVariable>,
    kind: LoweredBufKind,
    st8_fn: Option<Handle<Function>>,
    st16_fn: Option<Handle<Function>>,
}

/// Checks if a type contains any sub-32-bit scalar, non-4-byte stride, or uniform-illegal layout.
fn type_needs_byte_lowering(
    types: &naga::UniqueArena<Type>,
    ty: Handle<Type>,
    has_f16: bool,
    is_uniform: bool,
    has_uniform_std: bool,
) -> bool {
    match types[ty].inner {
        TypeInner::Scalar(s) => match (s.kind, s.width) {
            (ScalarKind::Uint | ScalarKind::Sint, w) if w < 4 => true,
            (ScalarKind::Float, 2) => !has_f16,
            _ => false,
        },
        TypeInner::Vector { scalar, .. } => match (scalar.kind, scalar.width) {
            (ScalarKind::Uint | ScalarKind::Sint, w) if w < 4 => true,
            (ScalarKind::Float, 2) => !has_f16,
            _ => false,
        },
        TypeInner::Matrix { scalar, .. } => scalar.width < 4 && !has_f16,
        TypeInner::Array { base, stride, .. } => {
            if stride % 4 != 0 || stride != type_byte_size(types, base) {
                return true;
            }
            if is_uniform && !has_uniform_std && stride % 16 != 0 {
                return true;
            }
            type_needs_byte_lowering(types, base, has_f16, is_uniform, has_uniform_std)
        }
        TypeInner::Struct { ref members, span } => {
            if span % 4 != 0 {
                return true;
            }
            for m in members {
                if m.offset % 4 != 0 {
                    return true;
                }
                if type_needs_byte_lowering(types, m.ty, has_f16, is_uniform, has_uniform_std) {
                    return true;
                }
            }
            false
        }
        _ => false,
    }
}

fn type_has_sub32(types: &naga::UniqueArena<Type>, ty: Handle<Type>) -> bool {
    match types[ty].inner {
        TypeInner::Scalar(s) => s.kind != ScalarKind::Bool && s.width < 4,
        TypeInner::Vector { scalar, .. } | TypeInner::Matrix { scalar, .. } => scalar.width < 4,
        TypeInner::Array { base, .. } => type_has_sub32(types, base),
        TypeInner::Struct { ref members, .. } => members.iter().any(|m| type_has_sub32(types, m.ty)),
        _ => false,
    }
}

fn type_uses_int64(types: &naga::UniqueArena<Type>, ty: Handle<Type>) -> bool {
    match types[ty].inner {
        TypeInner::Scalar(s) => matches!(s.kind, ScalarKind::Sint | ScalarKind::Uint) && s.width == 8,
        TypeInner::Vector { scalar, .. } => matches!(scalar.kind, ScalarKind::Sint | ScalarKind::Uint) && scalar.width == 8,
        TypeInner::Array { base, .. } | TypeInner::Pointer { base, .. } => type_uses_int64(types, base),
        TypeInner::Struct { ref members, .. } => members.iter().any(|m| type_uses_int64(types, m.ty)),
        _ => false,
    }
}

fn type_uses_f16(types: &naga::UniqueArena<Type>, ty: Handle<Type>) -> bool {
    match types[ty].inner {
        TypeInner::Scalar(s) => s.kind == ScalarKind::Float && s.width == 2,
        TypeInner::Vector { scalar, .. } | TypeInner::Matrix { scalar, .. } => {
            scalar.kind == ScalarKind::Float && scalar.width == 2
        }
        TypeInner::Array { base, .. } | TypeInner::Pointer { base, .. } => type_uses_f16(types, base),
        TypeInner::Struct { ref members, .. } => members.iter().any(|m| type_uses_f16(types, m.ty)),
        _ => false,
    }
}

fn type_byte_size(types: &naga::UniqueArena<Type>, ty: Handle<Type>) -> u32 {
    match types[ty].inner {
        TypeInner::Scalar(s) => s.width as u32,
        TypeInner::Atomic(s) => s.width as u32,
        TypeInner::Vector { size, scalar } => (size as u32) * (scalar.width as u32),
        TypeInner::Matrix { columns, rows, scalar } => {
            let col_stride = match rows {
                VectorSize::Tri => 4 * scalar.width as u32,
                _ => (rows as u32) * (scalar.width as u32),
            };
            (columns as u32) * col_stride
        }
        TypeInner::Array { size: ArraySize::Constant(n), stride, .. } => n.get() * stride,
        TypeInner::Array { size: ArraySize::Dynamic, stride, .. } => stride.max(4),
        TypeInner::Struct { span, .. } => span,
        _ => 4,
    }
}

fn type_align(types: &naga::UniqueArena<Type>, ty: Handle<Type>) -> u32 {
    match types[ty].inner {
        TypeInner::Scalar(s) => (s.width as u32).max(1),
        TypeInner::Atomic(s) => (s.width as u32).max(4),
        TypeInner::Vector { size, scalar } => {
            let lanes = match size {
                VectorSize::Bi => 2,
                VectorSize::Tri | VectorSize::Quad => 4,
            };
            lanes * (scalar.width as u32)
        }
        TypeInner::Matrix { rows, scalar, .. } => {
            let lanes = match rows {
                VectorSize::Bi => 2,
                VectorSize::Tri | VectorSize::Quad => 4,
            };
            lanes * (scalar.width as u32)
        }
        TypeInner::Array { base, .. } => type_align(types, base),
        TypeInner::Struct { ref members, .. } => members.iter().map(|m| type_align(types, m.ty)).max().unwrap_or(4),
        _ => 4,
    }
}

/// Resolves the original (un-lowered) type of an access chain starting at a global variable.
fn resolve_chain_type(
    orig_types: &naga::UniqueArena<Type>,
    orig_globals: &naga::Arena<GlobalVariable>,
    func: &Function,
    expr: Handle<Expression>,
) -> Option<(Handle<GlobalVariable>, Handle<Type>)> {
    match func.expressions[expr] {
        Expression::GlobalVariable(gv) => Some((gv, orig_globals[gv].ty)),
        Expression::Access { base, .. } => {
            let (gv, base_ty) = resolve_chain_type(orig_types, orig_globals, func, base)?;
            let next_ty = match orig_types[base_ty].inner {
                TypeInner::Array { base, .. } => base,
                TypeInner::Vector { scalar, .. } => {
                    // Find scalar handle matching `scalar`.
                    orig_types
                        .iter()
                        .find(|(_, t)| t.inner == TypeInner::Scalar(scalar))
                        .map(|(h, _)| h)?
                }
                TypeInner::Matrix { rows, scalar, .. } => orig_types
                    .iter()
                    .find(|(_, t)| t.inner == TypeInner::Vector { size: rows, scalar })
                    .map(|(h, _)| h)?,
                _ => return None,
            };
            Some((gv, next_ty))
        }
        Expression::AccessIndex { base, index } => {
            let (gv, base_ty) = resolve_chain_type(orig_types, orig_globals, func, base)?;
            let next_ty = match orig_types[base_ty].inner {
                TypeInner::Struct { ref members, .. } => members.get(index as usize)?.ty,
                TypeInner::Array { base, .. } => base,
                TypeInner::Vector { scalar, .. } => orig_types
                    .iter()
                    .find(|(_, t)| t.inner == TypeInner::Scalar(scalar))
                    .map(|(h, _)| h)?,
                TypeInner::Matrix { rows, scalar, .. } => orig_types
                    .iter()
                    .find(|(_, t)| t.inner == TypeInner::Vector { size: rows, scalar })
                    .map(|(h, _)| h)?,
                _ => return None,
            };
            Some((gv, next_ty))
        }
        _ => None,
    }
}

/// Checks if a block tree uses barriers or subgroup statements/builtins.
fn scan_block_features(
    func: &Function,
    block: &Block,
    has_barrier: &mut bool,
    has_subgroup: &mut bool,
) {
    for stmt in block.iter() {
        match stmt {
            Statement::ControlBarrier(_) | Statement::MemoryBarrier(_) => *has_barrier = true,
            Statement::WorkGroupUniformLoad { .. } => *has_barrier = true,
            Statement::SubgroupBallot { .. }
            | Statement::SubgroupCollectiveOperation { .. }
            | Statement::SubgroupGather { .. } => *has_subgroup = true,
            Statement::Block(b) => scan_block_features(func, b, has_barrier, has_subgroup),
            Statement::If { accept, reject, .. } => {
                scan_block_features(func, accept, has_barrier, has_subgroup);
                scan_block_features(func, reject, has_barrier, has_subgroup);
            }
            Statement::Switch { cases, .. } => {
                for c in cases {
                    scan_block_features(func, &c.body, has_barrier, has_subgroup);
                }
            }
            Statement::Loop { body, continuing, .. } => {
                scan_block_features(func, body, has_barrier, has_subgroup);
                scan_block_features(func, continuing, has_barrier, has_subgroup);
            }
            _ => {}
        }
    }
}

fn builtin_is_subgroup(b: BuiltIn) -> bool {
    matches!(
        b,
        BuiltIn::SubgroupSize
            | BuiltIn::SubgroupInvocationId
            | BuiltIn::SubgroupId
            | BuiltIn::NumSubgroups
    )
}

fn scan_module_subgroups_and_barriers(module: &Module) -> (bool, bool, bool) {
    let mut has_barrier = false;
    let mut has_subgroup = false;
    let mut has_workgroup_var = false;
    for (_, gv) in module.global_variables.iter() {
        if gv.space == AddressSpace::WorkGroup {
            has_workgroup_var = true;
        }
    }
    for (_, f) in module.functions.iter() {
        scan_block_features(f, &f.body, &mut has_barrier, &mut has_subgroup);
        for a in &f.arguments {
            if let Some(naga::Binding::BuiltIn(b)) = a.binding {
                if builtin_is_subgroup(b) {
                    has_subgroup = true;
                }
            }
        }
    }
    for ep in &module.entry_points {
        scan_block_features(&ep.function, &ep.function.body, &mut has_barrier, &mut has_subgroup);
        for a in &ep.function.arguments {
            if let Some(naga::Binding::BuiltIn(b)) = a.binding {
                if builtin_is_subgroup(b) {
                    has_subgroup = true;
                }
            }
        }
    }
    (has_barrier, has_subgroup, has_workgroup_var)
}

/// Checks if any reachable function or global actually uses 64-bit integer types or expressions.
fn check_no_active_int64(module: &Module) -> Result<(), String> {
    let check_fn = |f: &Function| -> Result<(), String> {
        for a in &f.arguments {
            if type_uses_int64(&module.types, a.ty) {
                return Err("SPIR-V uses 64-bit integer (Int64) function arguments which WebGPU WGSL does not support".to_string());
            }
        }
        for (_, lv) in f.local_variables.iter() {
            if type_uses_int64(&module.types, lv.ty) {
                return Err("SPIR-V uses 64-bit integer (Int64) local variables which WebGPU WGSL does not support".to_string());
            }
        }
        for (_, e) in f.expressions.iter() {
            match *e {
                Expression::Literal(Literal::I64(_) | Literal::U64(_)) => {
                    return Err("SPIR-V uses 64-bit integer (Int64) literals which WebGPU WGSL does not support".to_string());
                }
                Expression::As { target, .. }
                    if matches!(target.kind, ScalarKind::Sint | ScalarKind::Uint) && target.width == 8 =>
                {
                    return Err("SPIR-V uses 64-bit integer (Int64) conversions which WebGPU WGSL does not support".to_string());
                }
                Expression::ZeroValue(ty) | Expression::Compose { ty, .. } | Expression::Bitcast { ty, .. } => {
                    if type_uses_int64(&module.types, ty) {
                        return Err("SPIR-V uses 64-bit integer (Int64) values which WebGPU WGSL does not support".to_string());
                    }
                }
                _ => {}
            }
        }
        Ok(())
    };
    for (_, f) in module.functions.iter() {
        check_fn(f)?;
    }
    for ep in &module.entry_points {
        check_fn(&ep.function)?;
    }
    Ok(())
}

/// Promotes sub-32-bit scalar types to 32-bit equivalents.
fn promote_scalar(s: Scalar, keep_f16: bool) -> Scalar {
    match (s.kind, s.width) {
        (ScalarKind::Uint, 1 | 2) => Scalar::U32,
        (ScalarKind::Sint, 1 | 2) => Scalar::I32,
        (ScalarKind::Float, 2) if !keep_f16 => Scalar::F32,
        _ => s,
    }
}

/// Inserts a type into `types` and returns its handle.
fn add_ty(types: &mut naga::UniqueArena<Type>, inner: TypeInner, name: Option<String>) -> Handle<Type> {
    types.insert(Type { name, inner }, Span::UNDEFINED)
}

/// Builds a promoted mirror of `orig_ty` inside `types` (so `u8`/`u16` → `u32`, `i8`/`i16` → `i32`, `f16` → `f32` if `!keep_f16`).
fn promote_type(
    orig_types: &naga::UniqueArena<Type>,
    types: &mut naga::UniqueArena<Type>,
    orig_ty: Handle<Type>,
    keep_f16: bool,
    cache: &mut HashMap<Handle<Type>, Handle<Type>>,
) -> Handle<Type> {
    if let Some(&h) = cache.get(&orig_ty) {
        return h;
    }
    let orig = &orig_types[orig_ty];
    let inner = match orig.inner {
        TypeInner::Scalar(s) => TypeInner::Scalar(promote_scalar(s, keep_f16)),
        TypeInner::Vector { size, scalar } => TypeInner::Vector {
            size,
            scalar: promote_scalar(scalar, keep_f16),
        },
        TypeInner::Matrix { columns, rows, scalar } => TypeInner::Matrix {
            columns,
            rows,
            scalar: promote_scalar(scalar, keep_f16),
        },
        TypeInner::Pointer { base, space } => {
            let new_base = promote_type(orig_types, types, base, keep_f16, cache);
            let new_space = match space {
                AddressSpace::Storage { .. } => AddressSpace::Storage {
                    access: StorageAccess::LOAD | StorageAccess::STORE,
                },
                AddressSpace::Immediate => AddressSpace::Uniform,
                other => other,
            };
            TypeInner::Pointer { base: new_base, space: new_space }
        }
        TypeInner::Array { base, size, stride } => {
            let new_base = promote_type(orig_types, types, base, keep_f16, cache);
            let elem_sz = type_byte_size(types, new_base);
            let elem_al = type_align(types, new_base).max(1);
            let new_stride = stride.max(elem_sz);
            let new_stride = (new_stride + elem_al - 1) & !(elem_al - 1);
            TypeInner::Array { base: new_base, size, stride: new_stride }
        }
        TypeInner::Struct { ref members, .. } => {
            let mut offset = 0u32;
            let mut max_align = 4u32;
            let mut new_members = Vec::with_capacity(members.len());
            for m in members {
                let mt = promote_type(orig_types, types, m.ty, keep_f16, cache);
                let sz = type_byte_size(types, mt);
                let align = type_align(types, mt).max(1);
                max_align = max_align.max(align);
                offset = (offset + align - 1) & !(align - 1);
                new_members.push(StructMember {
                    name: m.name.clone(),
                    ty: mt,
                    binding: m.binding.clone(),
                    offset,
                });
                offset += sz;
            }
            let span = ((offset + max_align - 1) & !(max_align - 1)).max(max_align);
            TypeInner::Struct { members: new_members, span }
        }
        ref other => other.clone(),
    };
    let h = add_ty(types, inner, orig.name.clone());
    cache.insert(orig_ty, h);
    h
}

/// Builds per-buffer atomic CAS store helper for 8-bit (`bits = 8`) or 16-bit (`bits = 16`) stores.
fn make_atomic_subword_store_fn(
    module: &mut Module,
    buf_gv: Handle<GlobalVariable>,
    name: String,
    bits: u32,
) -> Handle<Function> {
    let ty_u32 = add_ty(&mut module.types, TypeInner::Scalar(Scalar::U32), None);
    let ty_bool = add_ty(&mut module.types, TypeInner::Scalar(Scalar::BOOL), None);
    let atomic_res_ty = module
        .special_types
        .predeclared_types
        .get(&naga::PredeclaredType::AtomicCompareExchangeWeakResult(Scalar::U32))
        .copied()
        .unwrap_or_else(|| {
            let h = add_ty(
                &mut module.types,
                TypeInner::Struct {
                    members: vec![
                        StructMember { name: Some("old_value".into()), ty: ty_u32, binding: None, offset: 0 },
                        StructMember { name: Some("exchanged".into()), ty: ty_bool, binding: None, offset: 4 },
                    ],
                    span: 8,
                },
                Some("__atomic_compare_exchange_result_u32".into()),
            );
            module
                .special_types
                .predeclared_types
                .insert(naga::PredeclaredType::AtomicCompareExchangeWeakResult(Scalar::U32), h);
            h
        });

    let mut f = Function {
        name: Some(name),
        arguments: vec![
            FunctionArgument { name: Some("off".into()), ty: ty_u32, binding: None },
            FunctionArgument { name: Some("val".into()), ty: ty_u32, binding: None },
        ],
        ..Default::default()
    };

    let arg_off = f.expressions.append(Expression::FunctionArgument(0), Span::UNDEFINED);
    let arg_val = f.expressions.append(Expression::FunctionArgument(1), Span::UNDEFINED);
    let gv_expr = f.expressions.append(Expression::GlobalVariable(buf_gv), Span::UNDEFINED);

    let c2 = f.expressions.append(Expression::Literal(Literal::U32(2)), Span::UNDEFINED);
    let c8 = f.expressions.append(Expression::Literal(Literal::U32(8)), Span::UNDEFINED);
    let align_mask = f.expressions.append(
        Expression::Literal(Literal::U32(if bits == 8 { 3 } else { 2 })),
        Span::UNDEFINED,
    );
    let val_mask = f.expressions.append(
        Expression::Literal(Literal::U32(if bits == 8 { 0xff } else { 0xffff })),
        Span::UNDEFINED,
    );

    let w_idx = f.expressions.append(
        Expression::Binary { op: BinaryOperator::ShiftRight, left: arg_off, right: c2 },
        Span::UNDEFINED,
    );
    let byte_lane = f.expressions.append(
        Expression::Binary { op: BinaryOperator::And, left: arg_off, right: align_mask },
        Span::UNDEFINED,
    );
    let shift = f.expressions.append(
        Expression::Binary { op: BinaryOperator::Multiply, left: byte_lane, right: c8 },
        Span::UNDEFINED,
    );
    let shifted_mask = f.expressions.append(
        Expression::Binary { op: BinaryOperator::ShiftLeft, left: val_mask, right: shift },
        Span::UNDEFINED,
    );
    let clear_mask = f.expressions.append(
        Expression::Unary { op: UnaryOperator::BitwiseNot, expr: shifted_mask },
        Span::UNDEFINED,
    );
    let masked_val = f.expressions.append(
        Expression::Binary { op: BinaryOperator::And, left: arg_val, right: val_mask },
        Span::UNDEFINED,
    );
    let ins_bits = f.expressions.append(
        Expression::Binary { op: BinaryOperator::ShiftLeft, left: masked_val, right: shift },
        Span::UNDEFINED,
    );
    let arr_ptr = f.expressions.append(
        Expression::AccessIndex { base: gv_expr, index: 0 },
        Span::UNDEFINED,
    );
    let elem_ptr = f.expressions.append(
        Expression::Access { base: arr_ptr, index: w_idx },
        Span::UNDEFINED,
    );

    let range_setup = Range::new_from_bounds(w_idx, elem_ptr);
    f.body.push(Statement::Emit(range_setup), Span::UNDEFINED);

    // Loop: old = atomicLoad(&ptr); next = (old & clear_mask) | ins_bits; res = atomicCompareExchangeWeak(&ptr, old, next); if res.exchanged { break; }
    let mut loop_body = Block::new();
    let old_val = f.expressions.append(Expression::Load { pointer: elem_ptr }, Span::UNDEFINED);
    let cleared = f.expressions.append(
        Expression::Binary { op: BinaryOperator::And, left: old_val, right: clear_mask },
        Span::UNDEFINED,
    );
    let next_val = f.expressions.append(
        Expression::Binary { op: BinaryOperator::InclusiveOr, left: cleared, right: ins_bits },
        Span::UNDEFINED,
    );
    loop_body.push(
        Statement::Emit(Range::new_from_bounds(old_val, next_val)),
        Span::UNDEFINED,
    );

    let cas_res = f.expressions.append(
        Expression::AtomicResult { ty: atomic_res_ty, comparison: true },
        Span::UNDEFINED,
    );
    loop_body.push(
        Statement::Atomic {
            pointer: elem_ptr,
            fun: AtomicFunction::Exchange { compare: Some(old_val) },
            value: next_val,
            result: Some(cas_res),
        },
        Span::UNDEFINED,
    );
    let exchanged = f.expressions.append(
        Expression::AccessIndex { base: cas_res, index: 1 },
        Span::UNDEFINED,
    );
    loop_body.push(
        Statement::Emit(Range::new_from_bounds(exchanged, exchanged)),
        Span::UNDEFINED,
    );
    let mut accept = Block::new();
    accept.push(Statement::Break, Span::UNDEFINED);
    loop_body.push(
        Statement::If { condition: exchanged, accept, reject: Block::new() },
        Span::UNDEFINED,
    );
    f.body.push(
        Statement::Loop { body: loop_body, continuing: Block::new(), break_if: None },
        Span::UNDEFINED,
    );
    module.functions.append(f, Span::UNDEFINED)
}

/// Rewrites one function's expressions and statements:
/// - lowers byte-addressed storage/uniform accesses & stores,
/// - promotes sub-32-bit types/literals/casts,
/// - remaps non-lowered global & user function handles directly (without touching newly emitted lowered refs),
/// - ensures all `Statement::Emit` ranges are valid and ordered.
struct FnRewriter<'a> {
    orig_types: &'a naga::UniqueArena<Type>,
    orig_globals: &'a naga::Arena<GlobalVariable>,
    types: &'a mut naga::UniqueArena<Type>,
    type_cache: &'a mut HashMap<Handle<Type>, Handle<Type>>,
    lowered_bufs: &'a HashMap<Handle<GlobalVariable>, LoweredBuf>,
    gv_remap: &'a HashMap<Handle<GlobalVariable>, Handle<GlobalVariable>>,
    fn_remap: &'a HashMap<Handle<Function>, Handle<Function>>,
    const_map: &'a HashMap<Handle<Constant>, Handle<Constant>>,
    const_int_vals: &'a HashMap<Handle<Constant>, (i128, bool)>,  // new_const -> (val, is_signed)
    nonfinite_consts: &'a HashMap<Handle<Constant>, (u32, bool)>, // orig_const -> (f32_bits, is_f16)
    keep_f16: bool,
    old_fn: &'a Function,
    new_fn: Function,
    prologue: Block,
    nonfinite_local: HashMap<(u32, bool), Handle<Expression>>,
    expr_map: HashMap<Handle<Expression>, Handle<Expression>>,
    /// Tracks byte-offset expressions for access chains rooted at a lowered buffer.
    chain_offset: HashMap<Handle<Expression>, (Handle<GlobalVariable>, Handle<Type>, Handle<Expression>, bool)>,
    ty_u32: Handle<Type>,
    ty_i32: Handle<Type>,
    ty_f32: Handle<Type>,
    ty_vec2_f32: Handle<Type>,
}

impl<'a> FnRewriter<'a> {
    fn eval_const_int(&self, h: Handle<Expression>, depth: u32) -> Option<(i128, bool)> {
        if depth > 12 {
            return None;
        }
        match self.new_fn.expressions[h] {
            Expression::Literal(Literal::U32(v)) => Some((v as i128, false)),
            Expression::Literal(Literal::I32(v)) => Some((v as i128, true)),
            Expression::Constant(c) => self.const_int_vals.get(&c).copied(),
            Expression::ZeroValue(ty) => match self.types[ty].inner {
                TypeInner::Scalar(Scalar { kind: ScalarKind::Uint, .. }) => Some((0, false)),
                TypeInner::Scalar(Scalar { kind: ScalarKind::Sint, .. }) => Some((0, true)),
                _ => None,
            },
            Expression::As { expr, target } => {
                let (v, _) = self.eval_const_int(expr, depth + 1)?;
                match target.kind {
                    ScalarKind::Uint => Some(((v as u32) as i128, false)),
                    ScalarKind::Sint => Some(((v as i32) as i128, true)),
                    _ => None,
                }
            }
            Expression::Binary { op, left, right } => {
                let (a, sa) = self.eval_const_int(left, depth + 1)?;
                let (b, _) = self.eval_const_int(right, depth + 1)?;
                let r = match op {
                    BinaryOperator::Add => a.wrapping_add(b),
                    BinaryOperator::Subtract => a.wrapping_sub(b),
                    BinaryOperator::Multiply => a.wrapping_mul(b),
                    BinaryOperator::Divide => if b == 0 { 0 } else { a / b },
                    BinaryOperator::Modulo => if b == 0 { 0 } else { a % b },
                    BinaryOperator::And => a & b,
                    BinaryOperator::InclusiveOr => a | b,
                    BinaryOperator::ExclusiveOr => a ^ b,
                    BinaryOperator::ShiftLeft => a.wrapping_shl((b & 31) as u32),
                    BinaryOperator::ShiftRight => a.wrapping_shr((b & 31) as u32),
                    _ => return None,
                };
                let norm = if sa { (r as i32) as i128 } else { (r as u32) as i128 };
                Some((norm, sa))
            }
            _ => None,
        }
    }

    fn avoid_const_zero_divisor(&mut self, nr: Handle<Expression>) -> Handle<Expression> {
        if let Some((0, signed)) = self.eval_const_int(nr, 0) {
            return self.new_fn.expressions.append(
                Expression::Literal(if signed { Literal::I32(1) } else { Literal::U32(1) }),
                Span::UNDEFINED,
            );
        }
        nr
    }
    fn get_nonfinite(&mut self, bits: u32, as_f16: bool) -> Option<Handle<Expression>> {
        let key = (bits, as_f16 && self.keep_f16);
        if let Some(&h) = self.nonfinite_local.get(&key) {
            return Some(h);
        }
        let lv = self.new_fn.local_variables.append(
            LocalVariable {
                name: Some(format!("_vk_nf_{bits:08x}")),
                ty: self.ty_u32,
                init: None,
            },
            Span::UNDEFINED,
        );
        let ptr = self.new_fn.expressions.append(Expression::LocalVariable(lv), Span::UNDEFINED);
        let lit = self.new_fn.expressions.append(Expression::Literal(Literal::U32(bits)), Span::UNDEFINED);
        self.prologue.push(Statement::Store { pointer: ptr, value: lit }, Span::UNDEFINED);
        let b = self.new_fn.expressions.append(Expression::Load { pointer: ptr }, Span::UNDEFINED);
        let f32_val = self.new_fn.expressions.append(Expression::Bitcast { expr: b, ty: self.ty_f32 }, Span::UNDEFINED);
        let res = if key.1 {
            let h16 = self.new_fn.expressions.append(Expression::As { expr: f32_val, target: Scalar::F16 }, Span::UNDEFINED);
            self.prologue.push(Statement::Emit(Range::new_from_bounds(b, h16)), Span::UNDEFINED);
            h16
        } else {
            self.prologue.push(Statement::Emit(Range::new_from_bounds(b, f32_val)), Span::UNDEFINED);
            f32_val
        };
        self.nonfinite_local.insert(key, res);
        Some(res)
    }

    fn emit_one(&mut self, expr: Expression, stmts: &mut Block) -> Handle<Expression> {
        let needs_emit = !matches!(
            expr,
            Expression::Literal(_)
                | Expression::Constant(_)
                | Expression::Override(_)
                | Expression::ZeroValue(_)
                | Expression::FunctionArgument(_)
                | Expression::GlobalVariable(_)
                | Expression::LocalVariable(_)
                | Expression::CallResult(_)
                | Expression::AtomicResult { .. }
                | Expression::WorkGroupUniformLoadResult { .. }
                | Expression::SubgroupBallotResult
                | Expression::SubgroupOperationResult { .. }
        );
        let h = self.new_fn.expressions.append(expr, Span::UNDEFINED);
        if needs_emit {
            stmts.push(Statement::Emit(Range::new_from_bounds(h, h)), Span::UNDEFINED);
        }
        h
    }

    fn lit_u32(&mut self, v: u32) -> Handle<Expression> {
        self.new_fn.expressions.append(Expression::Literal(Literal::U32(v)), Span::UNDEFINED)
    }

    fn lit_f32(&mut self, v: f32) -> Handle<Expression> {
        self.new_fn.expressions.append(Expression::Literal(Literal::F32(v)), Span::UNDEFINED)
    }

    fn to_u32(&mut self, h: Handle<Expression>, stmts: &mut Block) -> Handle<Expression> {
        self.emit_one(Expression::As { expr: h, target: Scalar::U32 }, stmts)
    }

    fn add_u32(&mut self, a: Handle<Expression>, b: u32, stmts: &mut Block) -> Handle<Expression> {
        if b == 0 {
            return a;
        }
        let cb = self.lit_u32(b);
        self.emit_one(Expression::Binary { op: BinaryOperator::Add, left: a, right: cb }, stmts)
    }

    /// Reads one 32-bit aligned word at `word_idx` from a lowered buffer.
    fn read_word(&mut self, buf: &LoweredBuf, word_idx: Handle<Expression>, stmts: &mut Block) -> Handle<Expression> {
        let gv_e = self.new_fn.expressions.append(Expression::GlobalVariable(buf.new_global), Span::UNDEFINED);
        let arr_ptr = self.emit_one(Expression::AccessIndex { base: gv_e, index: 0 }, stmts);
        match buf.kind {
            LoweredBufKind::StorageU32 | LoweredBufKind::StorageAtomicU32 => {
                let elem_ptr = self.emit_one(Expression::Access { base: arr_ptr, index: word_idx }, stmts);
                self.emit_one(Expression::Load { pointer: elem_ptr }, stmts)
            }
            LoweredBufKind::UniformVec4U32 => {
                let c2 = self.lit_u32(2);
                let c3 = self.lit_u32(3);
                let vec_idx = self.emit_one(
                    Expression::Binary { op: BinaryOperator::ShiftRight, left: word_idx, right: c2 },
                    stmts,
                );
                let lane_idx = self.emit_one(
                    Expression::Binary { op: BinaryOperator::And, left: word_idx, right: c3 },
                    stmts,
                );
                let vec_ptr = self.emit_one(Expression::Access { base: arr_ptr, index: vec_idx }, stmts);
                let vec_val = self.emit_one(Expression::Load { pointer: vec_ptr }, stmts);
                self.emit_one(Expression::Access { base: vec_val, index: lane_idx }, stmts)
            }
        }
    }

    /// Loads a 32-bit word from `buf` at byte offset `off` (fast path when statically 4-byte aligned).
    fn load_u32_at(&mut self, buf: &LoweredBuf, off: Handle<Expression>, aligned4: bool, stmts: &mut Block) -> Handle<Expression> {
        let c2 = self.lit_u32(2);
        let w_idx = self.emit_one(Expression::Binary { op: BinaryOperator::ShiftRight, left: off, right: c2 }, stmts);
        let w0 = self.read_word(buf, w_idx, stmts);
        if aligned4 {
            return w0;
        }
        let c1 = self.lit_u32(1);
        let c3 = self.lit_u32(3);
        let c8 = self.lit_u32(8);
        let c32 = self.lit_u32(32);
        let c0 = self.lit_u32(0);
        let lane = self.emit_one(Expression::Binary { op: BinaryOperator::And, left: off, right: c3 }, stmts);
        let is_aligned = self.emit_one(Expression::Binary { op: BinaryOperator::Equal, left: lane, right: c0 }, stmts);
        let sh = self.emit_one(Expression::Binary { op: BinaryOperator::Multiply, left: lane, right: c8 }, stmts);
        let rsh = self.emit_one(Expression::Binary { op: BinaryOperator::Subtract, left: c32, right: sh }, stmts);
        let w1_idx = self.emit_one(Expression::Binary { op: BinaryOperator::Add, left: w_idx, right: c1 }, stmts);
        let w1 = self.read_word(buf, w1_idx, stmts);
        let lo = self.emit_one(Expression::Binary { op: BinaryOperator::ShiftRight, left: w0, right: sh }, stmts);
        let hi = self.emit_one(Expression::Binary { op: BinaryOperator::ShiftLeft, left: w1, right: rsh }, stmts);
        let comb = self.emit_one(Expression::Binary { op: BinaryOperator::InclusiveOr, left: lo, right: hi }, stmts);
        self.emit_one(Expression::Select { condition: is_aligned, accept: w0, reject: comb }, stmts)
    }

    /// Loads a scalar of original SPIR-V type `scalar` at byte offset `off`.
    fn load_scalar_at(
        &mut self,
        buf: &LoweredBuf,
        scalar: Scalar,
        off: Handle<Expression>,
        aligned4: bool,
        stmts: &mut Block,
    ) -> Handle<Expression> {
        let c2 = self.lit_u32(2);
        let c8 = self.lit_u32(8);
        match (scalar.kind, scalar.width) {
            (ScalarKind::Uint, 4) => self.load_u32_at(buf, off, aligned4, stmts),
            (ScalarKind::Sint, 4) => {
                let u = self.load_u32_at(buf, off, aligned4, stmts);
                self.emit_one(Expression::Bitcast { expr: u, ty: self.ty_i32 }, stmts)
            }
            (ScalarKind::Float, 4) => {
                let u = self.load_u32_at(buf, off, aligned4, stmts);
                self.emit_one(Expression::Bitcast { expr: u, ty: self.ty_f32 }, stmts)
            }
            (ScalarKind::Bool, _) => {
                let u = self.load_u32_at(buf, off, aligned4, stmts);
                let z = self.lit_u32(0);
                self.emit_one(Expression::Binary { op: BinaryOperator::NotEqual, left: u, right: z }, stmts)
            }
            (ScalarKind::Uint, 1) => {
                let w_idx = self.emit_one(Expression::Binary { op: BinaryOperator::ShiftRight, left: off, right: c2 }, stmts);
                let w = self.read_word(buf, w_idx, stmts);
                let c3 = self.lit_u32(3);
                let lane = self.emit_one(Expression::Binary { op: BinaryOperator::And, left: off, right: c3 }, stmts);
                let sh = self.emit_one(Expression::Binary { op: BinaryOperator::Multiply, left: lane, right: c8 }, stmts);
                let s = self.emit_one(Expression::Binary { op: BinaryOperator::ShiftRight, left: w, right: sh }, stmts);
                let mask = self.lit_u32(0xff);
                self.emit_one(Expression::Binary { op: BinaryOperator::And, left: s, right: mask }, stmts)
            }
            (ScalarKind::Sint, 1) => {
                let w_idx = self.emit_one(Expression::Binary { op: BinaryOperator::ShiftRight, left: off, right: c2 }, stmts);
                let w = self.read_word(buf, w_idx, stmts);
                let wi = self.emit_one(Expression::Bitcast { expr: w, ty: self.ty_i32 }, stmts);
                let c3 = self.lit_u32(3);
                let lane = self.emit_one(Expression::Binary { op: BinaryOperator::And, left: off, right: c3 }, stmts);
                let sh = self.emit_one(Expression::Binary { op: BinaryOperator::Multiply, left: lane, right: c8 }, stmts);
                self.emit_one(
                    Expression::Math { fun: MathFunction::ExtractBits, arg: wi, arg1: Some(sh), arg2: Some(c8), arg3: None },
                    stmts,
                )
            }
            (ScalarKind::Uint, 2) => {
                let w_idx = self.emit_one(Expression::Binary { op: BinaryOperator::ShiftRight, left: off, right: c2 }, stmts);
                let w = self.read_word(buf, w_idx, stmts);
                let lane = self.emit_one(Expression::Binary { op: BinaryOperator::And, left: off, right: c2 }, stmts);
                let sh = self.emit_one(Expression::Binary { op: BinaryOperator::Multiply, left: lane, right: c8 }, stmts);
                let s = self.emit_one(Expression::Binary { op: BinaryOperator::ShiftRight, left: w, right: sh }, stmts);
                let mask = self.lit_u32(0xffff);
                self.emit_one(Expression::Binary { op: BinaryOperator::And, left: s, right: mask }, stmts)
            }
            (ScalarKind::Sint, 2) => {
                let w_idx = self.emit_one(Expression::Binary { op: BinaryOperator::ShiftRight, left: off, right: c2 }, stmts);
                let w = self.read_word(buf, w_idx, stmts);
                let wi = self.emit_one(Expression::Bitcast { expr: w, ty: self.ty_i32 }, stmts);
                let lane = self.emit_one(Expression::Binary { op: BinaryOperator::And, left: off, right: c2 }, stmts);
                let sh = self.emit_one(Expression::Binary { op: BinaryOperator::Multiply, left: lane, right: c8 }, stmts);
                let c16 = self.lit_u32(16);
                self.emit_one(
                    Expression::Math { fun: MathFunction::ExtractBits, arg: wi, arg1: Some(sh), arg2: Some(c16), arg3: None },
                    stmts,
                )
            }
            (ScalarKind::Float, 2) => {
                let w_idx = self.emit_one(Expression::Binary { op: BinaryOperator::ShiftRight, left: off, right: c2 }, stmts);
                let w = self.read_word(buf, w_idx, stmts);
                let pair = self.emit_one(
                    Expression::Math { fun: MathFunction::Unpack2x16float, arg: w, arg1: None, arg2: None, arg3: None },
                    stmts,
                );
                let c1 = self.lit_u32(1);
                let half_idx = self.emit_one(Expression::Binary { op: BinaryOperator::ShiftRight, left: off, right: c1 }, stmts);
                let lane = self.emit_one(Expression::Binary { op: BinaryOperator::And, left: half_idx, right: c1 }, stmts);
                let f32_val = self.emit_one(Expression::Access { base: pair, index: lane }, stmts);
                if self.keep_f16 {
                    self.emit_one(Expression::As { expr: f32_val, target: Scalar::F16 }, stmts)
                } else {
                    f32_val
                }
            }
            _ => self.load_u32_at(buf, off, aligned4, stmts),
        }
    }

    /// Loads any original SPIR-V type `orig_ty` from `buf` at byte offset `off`.
    fn load_type_at(
        &mut self,
        buf: &LoweredBuf,
        orig_ty: Handle<Type>,
        off: Handle<Expression>,
        aligned4: bool,
        stmts: &mut Block,
    ) -> Result<Handle<Expression>, String> {
        match self.orig_types[orig_ty].inner {
            TypeInner::Scalar(s) => Ok(self.load_scalar_at(buf, s, off, aligned4, stmts)),
            TypeInner::Vector { size, scalar } => {
                // Fast path: 4-byte aligned f16vec2 / f16vec4 via unpack2x16float.
                if scalar == Scalar::F16 && aligned4 && !self.keep_f16 && size == VectorSize::Bi {
                    let c2 = self.lit_u32(2);
                    let w_idx = self.emit_one(Expression::Binary { op: BinaryOperator::ShiftRight, left: off, right: c2 }, stmts);
                    let w = self.read_word(buf, w_idx, stmts);
                    return Ok(self.emit_one(
                        Expression::Math { fun: MathFunction::Unpack2x16float, arg: w, arg1: None, arg2: None, arg3: None },
                        stmts,
                    ));
                }
                let n = size as u32;
                let mut comps = Vec::with_capacity(n as usize);
                for i in 0..n {
                    let elem_off = self.add_u32(off, i * (scalar.width as u32), stmts);
                    let elem_aligned4 = aligned4 && ((i * scalar.width as u32) % 4 == 0);
                    comps.push(self.load_scalar_at(buf, scalar, elem_off, elem_aligned4, stmts));
                }
                let new_ty = promote_type(self.orig_types, self.types, orig_ty, self.keep_f16, self.type_cache);
                Ok(self.emit_one(Expression::Compose { ty: new_ty, components: comps }, stmts))
            }
            TypeInner::Matrix { columns, rows, scalar } => {
                let col_stride = match rows {
                    VectorSize::Tri => 4 * (scalar.width as u32),
                    _ => (rows as u32) * (scalar.width as u32),
                };
                let vec_ty = add_ty(
                    self.types,
                    TypeInner::Vector { size: rows, scalar: promote_scalar(scalar, self.keep_f16) },
                    None,
                );
                let mut cols = Vec::with_capacity(columns as usize);
                for c in 0..(columns as u32) {
                    let mut comps = Vec::with_capacity(rows as usize);
                    for r in 0..(rows as u32) {
                        let o = c * col_stride + r * (scalar.width as u32);
                        let eo = self.add_u32(off, o, stmts);
                        comps.push(self.load_scalar_at(buf, scalar, eo, aligned4 && o % 4 == 0, stmts));
                    }
                    cols.push(self.emit_one(Expression::Compose { ty: vec_ty, components: comps }, stmts));
                }
                let new_ty = promote_type(self.orig_types, self.types, orig_ty, self.keep_f16, self.type_cache);
                Ok(self.emit_one(Expression::Compose { ty: new_ty, components: cols }, stmts))
            }
            TypeInner::Array { base, size: ArraySize::Constant(n), stride } => {
                let count = n.get();
                let mut comps = Vec::with_capacity(count as usize);
                for i in 0..count {
                    let eo = self.add_u32(off, i * stride, stmts);
                    comps.push(self.load_type_at(buf, base, eo, aligned4 && (i * stride) % 4 == 0, stmts)?);
                }
                let new_ty = promote_type(self.orig_types, self.types, orig_ty, self.keep_f16, self.type_cache);
                Ok(self.emit_one(Expression::Compose { ty: new_ty, components: comps }, stmts))
            }
            TypeInner::Struct { ref members, .. } => {
                let members_copy = members.clone();
                let mut comps = Vec::with_capacity(members_copy.len());
                for m in &members_copy {
                    let mo = self.add_u32(off, m.offset, stmts);
                    comps.push(self.load_type_at(buf, m.ty, mo, aligned4 && m.offset % 4 == 0, stmts)?);
                }
                let new_ty = promote_type(self.orig_types, self.types, orig_ty, self.keep_f16, self.type_cache);
                Ok(self.emit_one(Expression::Compose { ty: new_ty, components: comps }, stmts))
            }
            _ => Err("cannot byte-load unsupported type".to_string()),
        }
    }

    /// Writes a 32-bit word into a lowered storage buffer at word index `w_idx`.
    fn store_word(&mut self, buf: &LoweredBuf, w_idx: Handle<Expression>, val_u32: Handle<Expression>, stmts: &mut Block) {
        let gv_e = self.new_fn.expressions.append(Expression::GlobalVariable(buf.new_global), Span::UNDEFINED);
        let arr_ptr = self.emit_one(Expression::AccessIndex { base: gv_e, index: 0 }, stmts);
        let elem_ptr = self.emit_one(Expression::Access { base: arr_ptr, index: w_idx }, stmts);
        stmts.push(Statement::Store { pointer: elem_ptr, value: val_u32 }, Span::UNDEFINED);
    }

    fn store_scalar_at(
        &mut self,
        buf: &LoweredBuf,
        scalar: Scalar,
        off: Handle<Expression>,
        val: Handle<Expression>,
        stmts: &mut Block,
    ) -> Result<(), String> {
        let c2 = self.lit_u32(2);
        match (scalar.kind, scalar.width) {
            (ScalarKind::Uint, 4) => {
                let w_idx = self.emit_one(Expression::Binary { op: BinaryOperator::ShiftRight, left: off, right: c2 }, stmts);
                self.store_word(buf, w_idx, val, stmts);
                Ok(())
            }
            (ScalarKind::Sint | ScalarKind::Float, 4) => {
                let bits = self.emit_one(Expression::Bitcast { expr: val, ty: self.ty_u32 }, stmts);
                let w_idx = self.emit_one(Expression::Binary { op: BinaryOperator::ShiftRight, left: off, right: c2 }, stmts);
                self.store_word(buf, w_idx, bits, stmts);
                Ok(())
            }
            (ScalarKind::Uint | ScalarKind::Sint, 1) => {
                let bits = self.to_u32(val, stmts);
                let helper = buf.st8_fn.ok_or("missing 8-bit atomic store helper")?;
                stmts.push(Statement::Call { function: helper, arguments: vec![off, bits], result: None }, Span::UNDEFINED);
                Ok(())
            }
            (ScalarKind::Uint | ScalarKind::Sint, 2) => {
                let bits = self.to_u32(val, stmts);
                let helper = buf.st16_fn.ok_or("missing 16-bit atomic store helper")?;
                stmts.push(Statement::Call { function: helper, arguments: vec![off, bits], result: None }, Span::UNDEFINED);
                Ok(())
            }
            (ScalarKind::Float, 2) => {
                let f32_v = if self.keep_f16 {
                    self.emit_one(Expression::As { expr: val, target: Scalar::F32 }, stmts)
                } else {
                    val
                };
                let z = self.lit_f32(0.0);
                let pair = self.emit_one(Expression::Compose { ty: self.ty_vec2_f32, components: vec![f32_v, z] }, stmts);
                let packed = self.emit_one(
                    Expression::Math { fun: MathFunction::Pack2x16float, arg: pair, arg1: None, arg2: None, arg3: None },
                    stmts,
                );
                let helper = buf.st16_fn.ok_or("missing 16-bit atomic store helper")?;
                stmts.push(Statement::Call { function: helper, arguments: vec![off, packed], result: None }, Span::UNDEFINED);
                Ok(())
            }
            _ => Err("cannot byte-store unsupported scalar".to_string()),
        }
    }

    fn store_type_at(
        &mut self,
        buf: &LoweredBuf,
        orig_ty: Handle<Type>,
        off: Handle<Expression>,
        val: Handle<Expression>,
        stmts: &mut Block,
    ) -> Result<(), String> {
        match self.orig_types[orig_ty].inner {
            TypeInner::Scalar(s) => self.store_scalar_at(buf, s, off, val, stmts),
            TypeInner::Vector { size, scalar } => {
                for i in 0..(size as u32) {
                    let comp = self.emit_one(Expression::AccessIndex { base: val, index: i }, stmts);
                    let eo = self.add_u32(off, i * (scalar.width as u32), stmts);
                    self.store_scalar_at(buf, scalar, eo, comp, stmts)?;
                }
                Ok(())
            }
            TypeInner::Array { base, size: ArraySize::Constant(n), stride } => {
                for i in 0..n.get() {
                    let elem = self.emit_one(Expression::AccessIndex { base: val, index: i }, stmts);
                    let eo = self.add_u32(off, i * stride, stmts);
                    self.store_type_at(buf, base, eo, elem, stmts)?;
                }
                Ok(())
            }
            TypeInner::Struct { ref members, .. } => {
                let members_copy = members.clone();
                for (i, m) in members_copy.iter().enumerate() {
                    let field = self.emit_one(Expression::AccessIndex { base: val, index: i as u32 }, stmts);
                    let mo = self.add_u32(off, m.offset, stmts);
                    self.store_type_at(buf, m.ty, mo, field, stmts)?;
                }
                Ok(())
            }
            _ => Err("cannot byte-store unsupported type".to_string()),
        }
    }

    fn map_expr(&mut self, old: Handle<Expression>, stmts: &mut Block) -> Result<Handle<Expression>, String> {
        if let Some(&h) = self.expr_map.get(&old) {
            return Ok(h);
        }
        // Check if this is an access chain into a lowered buffer.
        if let Some((gv, orig_ty)) = resolve_chain_type(self.orig_types, self.orig_globals, self.old_fn, old) {
            if self.lowered_bufs.contains_key(&gv) {
                let (off, aligned4) = self.build_chain_offset(old, stmts)?;
                self.chain_offset.insert(old, (gv, orig_ty, off, aligned4));
                self.expr_map.insert(old, off);
                return Ok(off);
            }
        }
        let cloned = self.old_fn.expressions[old].clone();
        let new_h = match cloned {
            Expression::Literal(lit) => match lit {
                Literal::F32(v) if !v.is_finite() || v.abs() >= 3.4028234e38_f32 => {
                    if let Some(h) = self.get_nonfinite(v.to_bits(), false) {
                        h
                    } else {
                        let clamped = if v.is_nan() { 0.0 } else if v.is_sign_negative() { -3.4028234e38_f32 } else { 3.4028234e38_f32 };
                        self.emit_one(Expression::Literal(Literal::F32(clamped)), stmts)
                    }
                }
                Literal::F16(v) if !v.to_f32().is_finite() => {
                    let f = v.to_f32();
                    if let Some(h) = self.get_nonfinite(f.to_bits(), true) {
                        h
                    } else {
                        let clamped = if f.is_nan() { 0.0 } else if f.is_sign_negative() { -65504.0 } else { 65504.0 };
                        self.emit_one(Expression::Literal(Literal::F32(clamped)), stmts)
                    }
                }
                Literal::F16(v) if !self.keep_f16 => self.emit_one(Expression::Literal(Literal::F32(v.to_f32())), stmts),
                Literal::U16(v) => self.emit_one(Expression::Literal(Literal::U32(v as u32)), stmts),
                Literal::I16(v) => self.emit_one(Expression::Literal(Literal::I32(v as i32)), stmts),
                other => self.emit_one(Expression::Literal(other), stmts),
            },
            Expression::Constant(c) => {
                if let Some(&(bits, is_f16)) = self.nonfinite_consts.get(&c) {
                    if let Some(h) = self.get_nonfinite(bits, is_f16) {
                        h
                    } else {
                        let nc = self.const_map.get(&c).copied().unwrap_or(c);
                        self.emit_one(Expression::Constant(nc), stmts)
                    }
                } else {
                    let nc = self.const_map.get(&c).copied().unwrap_or(c);
                    self.emit_one(Expression::Constant(nc), stmts)
                }
            }
            Expression::ZeroValue(ty) => {
                let nt = promote_type(self.orig_types, self.types, ty, self.keep_f16, self.type_cache);
                self.emit_one(Expression::ZeroValue(nt), stmts)
            }
            Expression::Compose { ty, components } => {
                let nt = promote_type(self.orig_types, self.types, ty, self.keep_f16, self.type_cache);
                let mut new_comps = Vec::with_capacity(components.len());
                for c in components {
                    new_comps.push(self.map_expr(c, stmts)?);
                }
                self.emit_one(Expression::Compose { ty: nt, components: new_comps }, stmts)
            }
            Expression::Access { base, index } => {
                let nb = self.map_expr(base, stmts)?;
                let ni = self.map_expr(index, stmts)?;
                self.emit_one(Expression::Access { base: nb, index: ni }, stmts)
            }
            Expression::AccessIndex { base, index } => {
                let nb = self.map_expr(base, stmts)?;
                self.emit_one(Expression::AccessIndex { base: nb, index }, stmts)
            }
            Expression::Splat { size, value } => {
                let nv = self.map_expr(value, stmts)?;
                self.emit_one(Expression::Splat { size, value: nv }, stmts)
            }
            Expression::Swizzle { size, vector, pattern } => {
                let nv = self.map_expr(vector, stmts)?;
                self.emit_one(Expression::Swizzle { size, vector: nv, pattern }, stmts)
            }
            Expression::FunctionArgument(i) => self.emit_one(Expression::FunctionArgument(i), stmts),
            Expression::GlobalVariable(gv) => {
                let ngv = self.gv_remap.get(&gv).copied().unwrap_or(gv);
                self.emit_one(Expression::GlobalVariable(ngv), stmts)
            }
            Expression::LocalVariable(lv) => self.emit_one(Expression::LocalVariable(lv), stmts),
            Expression::Load { pointer } => {
                if let Some((gv, orig_ty)) = resolve_chain_type(self.orig_types, self.orig_globals, self.old_fn, pointer) {
                    if let Some(buf) = self.lowered_bufs.get(&gv) {
                        let (off, aligned4) = if let Some(&(_, _, o, a)) = self.chain_offset.get(&pointer) {
                            (o, a)
                        } else {
                            let (o, a) = self.build_chain_offset(pointer, stmts)?;
                            self.chain_offset.insert(pointer, (gv, orig_ty, o, a));
                            (o, a)
                        };
                        let buf_copy = LoweredBuf {
                            new_global: buf.new_global,
                            kind: buf.kind,
                            st8_fn: buf.st8_fn,
                            st16_fn: buf.st16_fn,
                        };
                        let loaded = self.load_type_at(&buf_copy, orig_ty, off, aligned4, stmts)?;
                        self.expr_map.insert(old, loaded);
                        return Ok(loaded);
                    }
                }
                let np = self.map_expr(pointer, stmts)?;
                self.emit_one(Expression::Load { pointer: np }, stmts)
            }
            Expression::ArrayLength(ptr) => {
                if let Some((gv, orig_ty)) = resolve_chain_type(self.orig_types, self.orig_globals, self.old_fn, ptr) {
                    if let Some(buf) = self.lowered_bufs.get(&gv) {
                        let stride = match self.orig_types[orig_ty].inner {
                            TypeInner::Array { stride, .. } => stride.max(1),
                            _ => 4,
                        };
                        let (off, _) = self.build_chain_offset(ptr, stmts)?;
                        let gv_e = self.new_fn.expressions.append(Expression::GlobalVariable(buf.new_global), Span::UNDEFINED);
                        let arr_ptr = self.emit_one(Expression::AccessIndex { base: gv_e, index: 0 }, stmts);
                        let raw_len = self.emit_one(Expression::ArrayLength(arr_ptr), stmts);
                        let c4 = self.lit_u32(4);
                        let byte_len = self.emit_one(Expression::Binary { op: BinaryOperator::Multiply, left: raw_len, right: c4 }, stmts);
                        let rem = self.emit_one(Expression::Binary { op: BinaryOperator::Subtract, left: byte_len, right: off }, stmts);
                        let cs = self.lit_u32(stride);
                        let elem_len = self.emit_one(Expression::Binary { op: BinaryOperator::Divide, left: rem, right: cs }, stmts);
                        self.expr_map.insert(old, elem_len);
                        return Ok(elem_len);
                    }
                }
                let np = self.map_expr(ptr, stmts)?;
                self.emit_one(Expression::ArrayLength(np), stmts)
            }
            Expression::Unary { op, expr } => {
                let ne = self.map_expr(expr, stmts)?;
                self.emit_one(Expression::Unary { op, expr: ne }, stmts)
            }
            Expression::Binary { op, left, right } => {
                let nl = self.map_expr(left, stmts)?;
                let mut nr = self.map_expr(right, stmts)?;
                if matches!(op, BinaryOperator::Divide | BinaryOperator::Modulo) {
                    nr = self.avoid_const_zero_divisor(nr);
                }
                self.emit_one(Expression::Binary { op, left: nl, right: nr }, stmts)
            }
            Expression::Select { condition, accept, reject } => {
                let nc = self.map_expr(condition, stmts)?;
                let na = self.map_expr(accept, stmts)?;
                let nr = self.map_expr(reject, stmts)?;
                self.emit_one(Expression::Select { condition: nc, accept: na, reject: nr }, stmts)
            }
            Expression::Relational { fun, argument } => {
                let na = self.map_expr(argument, stmts)?;
                self.emit_one(Expression::Relational { fun, argument: na }, stmts)
            }
            Expression::Math { fun, arg, arg1, arg2, arg3 } => {
                let a0 = self.map_expr(arg, stmts)?;
                let a1 = match arg1 { Some(x) => Some(self.map_expr(x, stmts)?), None => None };
                let a2 = match arg2 { Some(x) => Some(self.map_expr(x, stmts)?), None => None };
                let a3 = match arg3 { Some(x) => Some(self.map_expr(x, stmts)?), None => None };
                self.emit_one(Expression::Math { fun, arg: a0, arg1: a1, arg2: a2, arg3: a3 }, stmts)
            }
            Expression::As { expr, target } => {
                let ne = self.map_expr(expr, stmts)?;
                match (target.kind, target.width) {
                    // Narrowing to u8 / u16 -> convert to u32 and mask.
                    (ScalarKind::Uint, 1) => {
                        let u = self.emit_one(Expression::As { expr: ne, target: Scalar::U32 }, stmts);
                        let m = self.lit_u32(0xff);
                        self.emit_one(Expression::Binary { op: BinaryOperator::And, left: u, right: m }, stmts)
                    }
                    (ScalarKind::Uint, 2) => {
                        let u = self.emit_one(Expression::As { expr: ne, target: Scalar::U32 }, stmts);
                        let m = self.lit_u32(0xffff);
                        self.emit_one(Expression::Binary { op: BinaryOperator::And, left: u, right: m }, stmts)
                    }
                    // Narrowing to i8 / i16 -> convert to i32 and sign-extend low bits.
                    (ScalarKind::Sint, 1) => {
                        let s = self.emit_one(Expression::As { expr: ne, target: Scalar::I32 }, stmts);
                        let z = self.lit_u32(0);
                        let c8 = self.lit_u32(8);
                        self.emit_one(
                            Expression::Math { fun: MathFunction::ExtractBits, arg: s, arg1: Some(z), arg2: Some(c8), arg3: None },
                            stmts,
                        )
                    }
                    (ScalarKind::Sint, 2) => {
                        let s = self.emit_one(Expression::As { expr: ne, target: Scalar::I32 }, stmts);
                        let z = self.lit_u32(0);
                        let c16 = self.lit_u32(16);
                        self.emit_one(
                            Expression::Math { fun: MathFunction::ExtractBits, arg: s, arg1: Some(z), arg2: Some(c16), arg3: None },
                            stmts,
                        )
                    }
                    // Float16 conversion when host lacks shader-f16 -> f32.
                    (ScalarKind::Float, 2) if !self.keep_f16 => {
                        self.emit_one(Expression::As { expr: ne, target: Scalar::F32 }, stmts)
                    }
                    _ => self.emit_one(Expression::As { expr: ne, target }, stmts),
                }
            }
            Expression::Bitcast { expr, ty } => {
                let ne = self.map_expr(expr, stmts)?;
                match self.orig_types[ty].inner {
                    // u32 -> vec2<f16> when !keep_f16: unpack2x16float(u32) -> vec2<f32>.
                    TypeInner::Vector { size: VectorSize::Bi, scalar } if scalar == Scalar::F16 && !self.keep_f16 => {
                        let u = self.emit_one(Expression::Bitcast { expr: ne, ty: self.ty_u32 }, stmts);
                        self.emit_one(
                            Expression::Math { fun: MathFunction::Unpack2x16float, arg: u, arg1: None, arg2: None, arg3: None },
                            stmts,
                        )
                    }
                    // u16 -> f16 when !keep_f16: unpack2x16float(u32(ne)).x.
                    TypeInner::Scalar(s) if s == Scalar::F16 && !self.keep_f16 => {
                        let u = self.to_u32(ne, stmts);
                        let pair = self.emit_one(
                            Expression::Math { fun: MathFunction::Unpack2x16float, arg: u, arg1: None, arg2: None, arg3: None },
                            stmts,
                        );
                        self.emit_one(Expression::AccessIndex { base: pair, index: 0 }, stmts)
                    }
                    // u32 -> vec2<u16>: vec2<u32>(u & 0xffff, u >> 16).
                    TypeInner::Vector { size: VectorSize::Bi, scalar } if scalar.kind == ScalarKind::Uint && scalar.width == 2 => {
                        let u = self.emit_one(Expression::Bitcast { expr: ne, ty: self.ty_u32 }, stmts);
                        let m = self.lit_u32(0xffff);
                        let c16 = self.lit_u32(16);
                        let lo = self.emit_one(Expression::Binary { op: BinaryOperator::And, left: u, right: m }, stmts);
                        let hi = self.emit_one(Expression::Binary { op: BinaryOperator::ShiftRight, left: u, right: c16 }, stmts);
                        let nt = promote_type(self.orig_types, self.types, ty, self.keep_f16, self.type_cache);
                        self.emit_one(Expression::Compose { ty: nt, components: vec![lo, hi] }, stmts)
                    }
                    // u32 -> vec4<u8>: 4 lanes masked.
                    TypeInner::Vector { size: VectorSize::Quad, scalar } if scalar.kind == ScalarKind::Uint && scalar.width == 1 => {
                        let u = self.emit_one(Expression::Bitcast { expr: ne, ty: self.ty_u32 }, stmts);
                        let m = self.lit_u32(0xff);
                        let mut comps = Vec::with_capacity(4);
                        for k in 0..4u32 {
                            let s = if k == 0 {
                                u
                            } else {
                                let sh = self.lit_u32(k * 8);
                                self.emit_one(Expression::Binary { op: BinaryOperator::ShiftRight, left: u, right: sh }, stmts)
                            };
                            comps.push(self.emit_one(Expression::Binary { op: BinaryOperator::And, left: s, right: m }, stmts));
                        }
                        let nt = promote_type(self.orig_types, self.types, ty, self.keep_f16, self.type_cache);
                        self.emit_one(Expression::Compose { ty: nt, components: comps }, stmts)
                    }
                    // u32 -> vec4<i8>: 4 lanes sign-extended via extractBits.
                    TypeInner::Vector { size: VectorSize::Quad, scalar } if scalar.kind == ScalarKind::Sint && scalar.width == 1 => {
                        let i = self.emit_one(Expression::Bitcast { expr: ne, ty: self.ty_i32 }, stmts);
                        let c8 = self.lit_u32(8);
                        let mut comps = Vec::with_capacity(4);
                        for k in 0..4u32 {
                            let off = self.lit_u32(k * 8);
                            comps.push(self.emit_one(
                                Expression::Math { fun: MathFunction::ExtractBits, arg: i, arg1: Some(off), arg2: Some(c8), arg3: None },
                                stmts,
                            ));
                        }
                        let nt = promote_type(self.orig_types, self.types, ty, self.keep_f16, self.type_cache);
                        self.emit_one(Expression::Compose { ty: nt, components: comps }, stmts)
                    }
                    _ => {
                        let nt = promote_type(self.orig_types, self.types, ty, self.keep_f16, self.type_cache);
                        self.emit_one(Expression::Bitcast { expr: ne, ty: nt }, stmts)
                    }
                }
            }
            Expression::CallResult(f) => {
                let nf = self.fn_remap.get(&f).copied().unwrap_or(f);
                self.emit_one(Expression::CallResult(nf), stmts)
            }
            Expression::AtomicResult { ty, comparison } => {
                let nt = promote_type(self.orig_types, self.types, ty, self.keep_f16, self.type_cache);
                self.emit_one(Expression::AtomicResult { ty: nt, comparison }, stmts)
            }
            Expression::WorkGroupUniformLoadResult { ty } => {
                let nt = promote_type(self.orig_types, self.types, ty, self.keep_f16, self.type_cache);
                self.emit_one(Expression::WorkGroupUniformLoadResult { ty: nt }, stmts)
            }
            Expression::SubgroupBallotResult => self.emit_one(Expression::SubgroupBallotResult, stmts),
            Expression::SubgroupOperationResult { ty } => {
                let nt = promote_type(self.orig_types, self.types, ty, self.keep_f16, self.type_cache);
                self.emit_one(Expression::SubgroupOperationResult { ty: nt }, stmts)
            }
            other => self.emit_one(other, stmts),
        };
        self.expr_map.insert(old, new_h);
        Ok(new_h)
    }

    /// Computes `(byte_offset_u32, is_statically_4byte_aligned)` for an access chain rooted at a lowered buffer.
    fn build_chain_offset(&mut self, expr: Handle<Expression>, stmts: &mut Block) -> Result<(Handle<Expression>, bool), String> {
        if let Some(&(_, _, off, al)) = self.chain_offset.get(&expr) {
            return Ok((off, al));
        }
        match self.old_fn.expressions[expr] {
            Expression::GlobalVariable(_) => Ok((self.lit_u32(0), true)),
            Expression::AccessIndex { base, index } => {
                let (base_off, base_al) = self.build_chain_offset(base, stmts)?;
                let (_, base_ty) = resolve_chain_type(self.orig_types, self.orig_globals, self.old_fn, base)
                    .ok_or("failed to resolve base type for AccessIndex")?;
                let delta = match self.orig_types[base_ty].inner {
                    TypeInner::Struct { ref members, .. } => members[index as usize].offset,
                    TypeInner::Array { stride, .. } => index * stride,
                    TypeInner::Vector { scalar, .. } => index * (scalar.width as u32),
                    TypeInner::Matrix { rows, scalar, .. } => {
                        let col_stride = match rows {
                            VectorSize::Tri => 4 * (scalar.width as u32),
                            _ => (rows as u32) * (scalar.width as u32),
                        };
                        index * col_stride
                    }
                    _ => 0,
                };
                Ok((self.add_u32(base_off, delta, stmts), base_al && delta % 4 == 0))
            }
            Expression::Access { base, index } => {
                let (base_off, base_al) = self.build_chain_offset(base, stmts)?;
                let (_, base_ty) = resolve_chain_type(self.orig_types, self.orig_globals, self.old_fn, base)
                    .ok_or("failed to resolve base type for Access")?;
                let stride = match self.orig_types[base_ty].inner {
                    TypeInner::Array { stride, .. } => stride,
                    TypeInner::Vector { scalar, .. } => scalar.width as u32,
                    TypeInner::Matrix { rows, scalar, .. } => match rows {
                        VectorSize::Tri => 4 * (scalar.width as u32),
                        _ => (rows as u32) * (scalar.width as u32),
                    },
                    _ => 4,
                };
                let idx_expr = self.map_expr(index, stmts)?;
                let idx_u32 = self.to_u32(idx_expr, stmts);
                let cs = self.lit_u32(stride);
                let delta = self.emit_one(Expression::Binary { op: BinaryOperator::Multiply, left: idx_u32, right: cs }, stmts);
                let sum = self.emit_one(Expression::Binary { op: BinaryOperator::Add, left: base_off, right: delta }, stmts);
                Ok((sum, base_al && stride % 4 == 0))
            }
            _ => Err("unexpected expression inside lowered buffer access chain".to_string()),
        }
    }

    fn rewrite_block(&mut self, block: &Block) -> Result<Block, String> {
        let mut out = Block::new();
        for stmt in block.iter() {
            match stmt {
                Statement::Emit(range) => {
                    for h in range.clone() {
                        let _ = self.map_expr(h, &mut out)?;
                    }
                }
                Statement::Block(b) => {
                    let nb = self.rewrite_block(b)?;
                    out.push(Statement::Block(nb), Span::UNDEFINED);
                }
                Statement::If { condition, accept, reject } => {
                    let nc = self.map_expr(*condition, &mut out)?;
                    let na = self.rewrite_block(accept)?;
                    let nr = self.rewrite_block(reject)?;
                    out.push(Statement::If { condition: nc, accept: na, reject: nr }, Span::UNDEFINED);
                }
                Statement::Switch { selector, cases } => {
                    let ns = self.map_expr(*selector, &mut out)?;
                    let mut ncases = Vec::with_capacity(cases.len());
                    for c in cases {
                        ncases.push(SwitchCase {
                            value: c.value,
                            body: self.rewrite_block(&c.body)?,
                            fall_through: c.fall_through,
                        });
                    }
                    out.push(Statement::Switch { selector: ns, cases: ncases }, Span::UNDEFINED);
                }
                Statement::Loop { body, continuing, break_if } => {
                    let nb = self.rewrite_block(body)?;
                    let mut ncont = self.rewrite_block(continuing)?;
                    let nbi = match break_if {
                        Some(b) => Some(self.map_expr(*b, &mut ncont)?),
                        None => None,
                    };
                    out.push(Statement::Loop { body: nb, continuing: ncont, break_if: nbi }, Span::UNDEFINED);
                }
                Statement::Break => out.push(Statement::Break, Span::UNDEFINED),
                Statement::Continue => out.push(Statement::Continue, Span::UNDEFINED),
                Statement::Return { value } => {
                    let nv = match value {
                        Some(v) => Some(self.map_expr(*v, &mut out)?),
                        None => None,
                    };
                    out.push(Statement::Return { value: nv }, Span::UNDEFINED);
                }
                Statement::Kill => out.push(Statement::Kill, Span::UNDEFINED),
                Statement::ControlBarrier(b) => out.push(Statement::ControlBarrier(*b), Span::UNDEFINED),
                Statement::MemoryBarrier(b) => out.push(Statement::MemoryBarrier(*b), Span::UNDEFINED),
                Statement::Store { pointer, value } => {
                    let nv = self.map_expr(*value, &mut out)?;
                    if let Some((gv, orig_ty)) = resolve_chain_type(self.orig_types, self.orig_globals, self.old_fn, *pointer) {
                        if let Some(buf) = self.lowered_bufs.get(&gv) {
                            let (off, _) = if let Some(&(_, _, o, a)) = self.chain_offset.get(pointer) {
                                (o, a)
                            } else {
                                self.build_chain_offset(*pointer, &mut out)?
                            };
                            let buf_copy = LoweredBuf {
                                new_global: buf.new_global,
                                kind: buf.kind,
                                st8_fn: buf.st8_fn,
                                st16_fn: buf.st16_fn,
                            };
                            self.store_type_at(&buf_copy, orig_ty, off, nv, &mut out)?;
                            continue;
                        }
                    }
                    let np = self.map_expr(*pointer, &mut out)?;
                    out.push(Statement::Store { pointer: np, value: nv }, Span::UNDEFINED);
                }
                Statement::Atomic { pointer, fun, value, result } => {
                    let np = self.map_expr(*pointer, &mut out)?;
                    let nv = self.map_expr(*value, &mut out)?;
                    let nfun = match *fun {
                        AtomicFunction::Exchange { compare: Some(c) } => {
                            AtomicFunction::Exchange { compare: Some(self.map_expr(c, &mut out)?) }
                        }
                        other => other,
                    };
                    let nres = match *result {
                        Some(r) => {
                            let nr = self.map_expr(r, &mut out)?;
                            Some(nr)
                        }
                        None => None,
                    };
                    out.push(Statement::Atomic { pointer: np, fun: nfun, value: nv, result: nres }, Span::UNDEFINED);
                }
                Statement::WorkGroupUniformLoad { pointer, result } => {
                    let np = self.map_expr(*pointer, &mut out)?;
                    let nr = self.map_expr(*result, &mut out)?;
                    out.push(Statement::WorkGroupUniformLoad { pointer: np, result: nr }, Span::UNDEFINED);
                }
                Statement::Call { function, arguments, result } => {
                    let mut nargs = Vec::with_capacity(arguments.len());
                    for a in arguments {
                        nargs.push(self.map_expr(*a, &mut out)?);
                    }
                    let nres = match *result {
                        Some(r) => Some(self.map_expr(r, &mut out)?),
                        None => None,
                    };
                    let nf = self.fn_remap.get(function).copied().unwrap_or(*function);
                    out.push(Statement::Call { function: nf, arguments: nargs, result: nres }, Span::UNDEFINED);
                }
                Statement::SubgroupBallot { result, predicate } => {
                    let np = match predicate {
                        Some(p) => Some(self.map_expr(*p, &mut out)?),
                        None => None,
                    };
                    let nr = self.map_expr(*result, &mut out)?;
                    out.push(Statement::SubgroupBallot { result: nr, predicate: np }, Span::UNDEFINED);
                }
                Statement::SubgroupCollectiveOperation { op, collective_op, argument, result } => {
                    let na = self.map_expr(*argument, &mut out)?;
                    let nr = self.map_expr(*result, &mut out)?;
                    out.push(
                        Statement::SubgroupCollectiveOperation { op: *op, collective_op: *collective_op, argument: na, result: nr },
                        Span::UNDEFINED,
                    );
                }
                Statement::SubgroupGather { mode, argument, result } => {
                    let nmode = match *mode {
                        naga::GatherMode::BroadcastFirst => naga::GatherMode::BroadcastFirst,
                        naga::GatherMode::Broadcast(i) => naga::GatherMode::Broadcast(self.map_expr(i, &mut out)?),
                        naga::GatherMode::Shuffle(i) => naga::GatherMode::Shuffle(self.map_expr(i, &mut out)?),
                        naga::GatherMode::ShuffleDown(i) => naga::GatherMode::ShuffleDown(self.map_expr(i, &mut out)?),
                        naga::GatherMode::ShuffleUp(i) => naga::GatherMode::ShuffleUp(self.map_expr(i, &mut out)?),
                        naga::GatherMode::ShuffleXor(i) => naga::GatherMode::ShuffleXor(self.map_expr(i, &mut out)?),
                        naga::GatherMode::QuadBroadcast(i) => naga::GatherMode::QuadBroadcast(self.map_expr(i, &mut out)?),
                        naga::GatherMode::QuadSwap(d) => naga::GatherMode::QuadSwap(d),
                    };
                    let na = self.map_expr(*argument, &mut out)?;
                    let nr = self.map_expr(*result, &mut out)?;
                    out.push(Statement::SubgroupGather { mode: nmode, argument: na, result: nr }, Span::UNDEFINED);
                }
                _ => return Err("unsupported Naga statement in compute shader".to_string()),
            }
        }
        Ok(out)
    }
}

fn root_global(func: &Function, mut expr: Handle<Expression>) -> Option<Handle<GlobalVariable>> {
    for _ in 0..32 {
        match func.expressions[expr] {
            Expression::GlobalVariable(gv) => return Some(gv),
            Expression::Access { base, .. } | Expression::AccessIndex { base, .. } => expr = base,
            _ => return None,
        }
    }
    None
}

/// Scans all stores, atomics, and pointer calls in a function to find which original globals receive
/// sub-32-bit stores and which receive any write.
fn scan_storage_writes(
    orig_types: &naga::UniqueArena<Type>,
    orig_globals: &naga::Arena<GlobalVariable>,
    func: &Function,
    block: &Block,
    sub32_out: &mut HashSet<Handle<GlobalVariable>>,
    written_out: &mut HashSet<Handle<GlobalVariable>>,
) {
    for stmt in block.iter() {
        match stmt {
            Statement::Store { pointer, .. } => {
                if let Some(gv) = root_global(func, *pointer) {
                    written_out.insert(gv);
                }
                if let Some((gv, ty)) = resolve_chain_type(orig_types, orig_globals, func, *pointer) {
                    written_out.insert(gv);
                    if type_has_sub32(orig_types, ty) {
                        sub32_out.insert(gv);
                    }
                }
            }
            Statement::Atomic { pointer, .. } => {
                if let Some(gv) = root_global(func, *pointer) {
                    written_out.insert(gv);
                }
            }
            Statement::Call { arguments, .. } => {
                for &a in arguments {
                    if let Some(gv) = root_global(func, a) {
                        written_out.insert(gv);
                    }
                }
            }
            Statement::Block(b) => scan_storage_writes(orig_types, orig_globals, func, b, sub32_out, written_out),
            Statement::If { accept, reject, .. } => {
                scan_storage_writes(orig_types, orig_globals, func, accept, sub32_out, written_out);
                scan_storage_writes(orig_types, orig_globals, func, reject, sub32_out, written_out);
            }
            Statement::Switch { cases, .. } => {
                for c in cases {
                    scan_storage_writes(orig_types, orig_globals, func, &c.body, sub32_out, written_out);
                }
            }
            Statement::Loop { body, continuing, .. } => {
                scan_storage_writes(orig_types, orig_globals, func, body, sub32_out, written_out);
                scan_storage_writes(orig_types, orig_globals, func, continuing, sub32_out, written_out);
            }
            _ => {}
        }
    }
}

pub fn lower_and_emit(mut module: Module, cfg: &LowerConfig) -> Result<LowerOutput, String> {
    let has_subgroups = (cfg.flags & FLAG_HAS_SUBGROUPS) != 0;
    let has_f16 = (cfg.flags & FLAG_HAS_SHADER_F16) != 0;
    let has_uniform_std = (cfg.flags & FLAG_HAS_UNIFORM_STD_LAYOUT) != 0;

    // 1. Keep only the requested compute entry point.
    let ep_pos = module
        .entry_points
        .iter()
        .position(|ep| ep.stage == naga::ShaderStage::Compute && ep.name == cfg.entry_name)
        .ok_or_else(|| format!("compute entry point '{}' not found", cfg.entry_name))?;
    let target_ep = module.entry_points.swap_remove(ep_pos);
    module.entry_points.clear();
    module.entry_points.push(target_ep);

    // 2. Check active int64 usage & scan subgroups / barriers / workgroup vars.
    check_no_active_int64(&module)?;
    let (has_barrier, uses_subgroups, has_workgroup_var) = scan_module_subgroups_and_barriers(&module);
    if uses_subgroups && !has_subgroups {
        return Err("shader uses subgroup operations/builtins, which the host WebGPU adapter does not support".to_string());
    }

    // 3. Check workgroup size against host limits (support barrier-free single-axis folding AND barrier-aware 1D coarsening).
    let virt_wg = module.entry_points[0].workgroup_size;
    let mut phys_wg = virt_wg;
    let max_wg = [cfg.max_wg_x, cfg.max_wg_x, 64u32.min(cfg.max_wg_x.max(1))];
    let total_inv = virt_wg[0].saturating_mul(virt_wg[1]).saturating_mul(virt_wg[2]);
    let over_limits = cfg.max_wg_inv > 0
        && (total_inv > cfg.max_wg_inv
            || virt_wg[0] > max_wg[0]
            || virt_wg[1] > max_wg[1]
            || virt_wg[2] > max_wg[2]);
    enum FoldMode {
        None,
        BarrierFree { axis: usize, orig: u32, phys: u32 },
        BarrierAware { axis: usize, orig: u32, phys: u32 },
    }
    let fold_mode = if !over_limits {
        FoldMode::None
    } else if !uses_subgroups {
        if let Some((axis, orig, phys)) = crate::wg_fold::choose_fold_axis(virt_wg, max_wg, cfg.max_wg_inv) {
            let factor = orig / phys;
            if !has_barrier && !has_workgroup_var {
                phys_wg = [1, 1, 1];
                phys_wg[axis] = phys;
                FoldMode::BarrierFree { axis, orig, phys }
            } else if factor <= 8 {
                phys_wg = [1, 1, 1];
                phys_wg[axis] = phys;
                FoldMode::BarrierAware { axis, orig, phys }
            } else {
                return Err(format!(
                    "workgroup size ({},{},{}) exceeds WebGPU device limits (maxX={}, maxInv={}) with unsupported coarsening factor {factor}",
                    virt_wg[0], virt_wg[1], virt_wg[2], cfg.max_wg_x, cfg.max_wg_inv
                ));
            }
        } else {
            return Err(format!(
                "workgroup size ({},{},{}) exceeds WebGPU device limits (maxX={}, maxInv={}) and cannot be folded (barrier={}, workgroupVar={}, subgroup={})",
                virt_wg[0], virt_wg[1], virt_wg[2], cfg.max_wg_x, cfg.max_wg_inv, has_barrier, has_workgroup_var, uses_subgroups
            ));
        }
    } else {
        return Err(format!(
            "workgroup size ({},{},{}) exceeds WebGPU device limits (maxX={}, maxInv={}) and cannot be folded (barrier={}, workgroupVar={}, subgroup={})",
            virt_wg[0], virt_wg[1], virt_wg[2], cfg.max_wg_x, cfg.max_wg_inv, has_barrier, has_workgroup_var, uses_subgroups
        ));
    };

    // Snapshot original types, globals, constants, global expressions.
    let orig_types = module.types.clone();
    let orig_globals = module.global_variables.clone();
    let orig_consts = module.constants.clone();
    let orig_global_exprs = module.global_expressions.clone();

    // 4. Inspect bindings: check max_bind_groups, detect aliased storage bindings, push constants, and sub-32-bit stores.
    let mut storage_by_binding: BTreeMap<(u32, u32), Vec<Handle<GlobalVariable>>> = BTreeMap::new();
    let mut used_groups: HashSet<u32> = HashSet::new();
    let mut pc_globals: Vec<Handle<GlobalVariable>> = Vec::new();
    let mut uniform_globals: Vec<Handle<GlobalVariable>> = Vec::new();

    for (h, gv) in orig_globals.iter() {
        match gv.space {
            AddressSpace::Storage { .. } => {
                let b = gv.binding.ok_or("storage buffer global missing binding decoration")?;
                if b.group >= cfg.max_bind_groups {
                    return Err(format!("descriptor set {} exceeds WebGPU maxBindGroups ({})", b.group, cfg.max_bind_groups));
                }
                used_groups.insert(b.group);
                storage_by_binding.entry((b.group, b.binding)).or_default().push(h);
            }
            AddressSpace::Uniform => {
                let b = gv.binding.ok_or("uniform buffer global missing binding decoration")?;
                if b.group >= cfg.max_bind_groups {
                    return Err(format!("descriptor set {} exceeds WebGPU maxBindGroups ({})", b.group, cfg.max_bind_groups));
                }
                used_groups.insert(b.group);
                uniform_globals.push(h);
            }
            AddressSpace::Immediate => {
                pc_globals.push(h);
            }
            _ => {}
        }
    }

    // Detect which original globals receive sub-32-bit stores and which receive any write.
    let mut sub32_store_globals: HashSet<Handle<GlobalVariable>> = HashSet::new();
    let mut written_globals: HashSet<Handle<GlobalVariable>> = HashSet::new();
    for (_, f) in module.functions.iter() {
        scan_storage_writes(&orig_types, &orig_globals, f, &f.body, &mut sub32_store_globals, &mut written_globals);
    }
    for ep in &module.entry_points {
        scan_storage_writes(
            &orig_types,
            &orig_globals,
            &ep.function,
            &ep.function.body,
            &mut sub32_store_globals,
            &mut written_globals,
        );
    }

    // Determine push constant group if needed.
    let mut pc_group_out: Option<u32> = None;
    let mut pc_size_out: u32 = 0;
    if !pc_globals.is_empty() {
        let chosen = if cfg.pc_group < cfg.max_bind_groups && !used_groups.contains(&cfg.pc_group) {
            cfg.pc_group
        } else {
            (0..cfg.max_bind_groups)
                .rev()
                .find(|g| !used_groups.contains(g))
                .ok_or_else(|| {
                    format!(
                        "shader uses push constants and all {} WebGPU bind groups are occupied",
                        cfg.max_bind_groups
                    )
                })?
        };
        pc_group_out = Some(chosen);
    }

    // 5. Rebuild types, constants, and globals cleanly (we keep non-lowered globals at their same handles,
    //    and redirect lowered globals into newly added unified raw buffers).
    let keep_f16 = has_f16;
    let mut type_cache: HashMap<Handle<Type>, Handle<Type>> = HashMap::new();
    let mut new_types = naga::UniqueArena::new();
    let ty_u32 = add_ty(&mut new_types, TypeInner::Scalar(Scalar::U32), None);
    let ty_i32 = add_ty(&mut new_types, TypeInner::Scalar(Scalar::I32), None);
    let ty_f32 = add_ty(&mut new_types, TypeInner::Scalar(Scalar::F32), None);
    let ty_vec2_f32 = add_ty(&mut new_types, TypeInner::Vector { size: VectorSize::Bi, scalar: Scalar::F32 }, None);
    let ty_vec4_u32 = add_ty(&mut new_types, TypeInner::Vector { size: VectorSize::Quad, scalar: Scalar::U32 }, None);

    // Prepare raw storage buffer struct types lazily.
    let mut raw_u32_struct: Option<Handle<Type>> = None;
    let mut raw_atomic_struct: Option<Handle<Type>> = None;

    let mut lowered_bufs: HashMap<Handle<GlobalVariable>, LoweredBuf> = HashMap::new();
    let mut bindings_meta: Vec<BindingMeta> = Vec::new();
    let mut globals_to_drop: HashSet<Handle<GlobalVariable>> = HashSet::new();

    // Build unified storage buffers for aliased or sub-32-bit/unaligned bindings.
    let mut new_globals = naga::Arena::new();
    // First preserve non-lowered global handles at their exact indices so untouched GlobalVariable(h) stays valid.
    let mut lowered_binding_specs: Vec<(Vec<Handle<GlobalVariable>>, (u32, u32), LoweredBufKind)> = Vec::new();
    let mut ro_storage_bindings: HashSet<(u32, u32)> = HashSet::new();

    for (&(g, b), gvs) in &storage_by_binding {
        let aliased = gvs.len() > 1;
        let needs_byte = aliased
            || gvs
                .iter()
                .any(|&h| type_needs_byte_lowering(&orig_types, orig_globals[h].ty, keep_f16, false, has_uniform_std));
        // Keep unwritten storage buffers as `var<storage, read>` (`read-only-storage`) so WebGPU / Tint
        // uniformity analysis recognizes uniform loads around barriers AND in-place shaders (where an input
        // aliases the writable output range) are safely snapshotted by the worker instead of failing WebGPU's
        // writable-storage overlap check.
        let is_ro = !gvs.iter().any(|h| written_globals.contains(h));
        if is_ro {
            ro_storage_bindings.insert((g, b));
        }
        bindings_meta.push(BindingMeta {
            group: g,
            binding: b,
            kind: if is_ro { "read-only-storage" } else { "storage" },
        });
        if needs_byte {
            let needs_atomic = !is_ro && gvs.iter().any(|h| sub32_store_globals.contains(h));
            let kind = if needs_atomic {
                LoweredBufKind::StorageAtomicU32
            } else {
                LoweredBufKind::StorageU32
            };
            for &h in gvs {
                globals_to_drop.insert(h);
            }
            lowered_binding_specs.push((gvs.clone(), (g, b), kind));
        }
    }

    let mut lowered_uniform_specs: Vec<(Handle<GlobalVariable>, (u32, u32), u32)> = Vec::new();
    for &h in &uniform_globals {
        let b = orig_globals[h].binding.unwrap();
        bindings_meta.push(BindingMeta { group: b.group, binding: b.binding, kind: "uniform" });
        if type_needs_byte_lowering(&orig_types, orig_globals[h].ty, keep_f16, true, has_uniform_std) {
            let sz = type_byte_size(&orig_types, orig_globals[h].ty).max(16);
            globals_to_drop.insert(h);
            lowered_uniform_specs.push((h, (b.group, b.binding), sz));
        }
    }

    for &h in &pc_globals {
        let sz = type_byte_size(&orig_types, orig_globals[h].ty).max(16);
        pc_size_out = pc_size_out.max(sz);
        globals_to_drop.insert(h);
    }
    if let Some(pcg) = pc_group_out {
        pc_size_out = ((pc_size_out + 15) & !15).clamp(16, 256);
        bindings_meta.push(BindingMeta { group: pcg, binding: 0, kind: "uniform" });
    }

    // Re-populate `new_globals` with only live globals and keep a `gv_remap` table.
    let mut gv_remap: HashMap<Handle<GlobalVariable>, Handle<GlobalVariable>> = HashMap::new();
    for (h, gv) in orig_globals.iter() {
        if globals_to_drop.contains(&h) {
            continue;
        }
        let mut ngv = gv.clone();
        ngv.ty = promote_type(&orig_types, &mut new_types, gv.ty, keep_f16, &mut type_cache);
        if matches!(ngv.space, AddressSpace::Storage { .. }) {
            let keep_ro = ngv
                .binding
                .map_or(false, |b| ro_storage_bindings.contains(&(b.group, b.binding)));
            ngv.space = AddressSpace::Storage {
                access: if keep_ro { StorageAccess::LOAD } else { StorageAccess::LOAD | StorageAccess::STORE },
            };
        }
        let nh = new_globals.append(ngv, Span::UNDEFINED);
        gv_remap.insert(h, nh);
    }

    // Append unified raw storage globals.
    let mut pending_atomic_helpers: Vec<(Handle<GlobalVariable>, u32, u32, Vec<Handle<GlobalVariable>>)> = Vec::new();
    for (gvs, (g, b), kind) in lowered_binding_specs {
        let st_ty = match kind {
            LoweredBufKind::StorageU32 => *raw_u32_struct.get_or_insert_with(|| {
                let arr = add_ty(
                    &mut new_types,
                    TypeInner::Array { base: ty_u32, size: ArraySize::Dynamic, stride: 4 },
                    None,
                );
                add_ty(
                    &mut new_types,
                    TypeInner::Struct {
                        members: vec![StructMember { name: Some("data".into()), ty: arr, binding: None, offset: 0 }],
                        span: 4,
                    },
                    Some("_VkRawBuf".into()),
                )
            }),
            LoweredBufKind::StorageAtomicU32 => *raw_atomic_struct.get_or_insert_with(|| {
                let at = add_ty(&mut new_types, TypeInner::Atomic(Scalar::U32), None);
                let arr = add_ty(
                    &mut new_types,
                    TypeInner::Array { base: at, size: ArraySize::Dynamic, stride: 4 },
                    None,
                );
                add_ty(
                    &mut new_types,
                    TypeInner::Struct {
                        members: vec![StructMember { name: Some("data".into()), ty: arr, binding: None, offset: 0 }],
                        span: 4,
                    },
                    Some("_VkRawAtomicBuf".into()),
                )
            }),
            LoweredBufKind::UniformVec4U32 => unreachable!(),
        };
        let keep_ro = kind == LoweredBufKind::StorageU32 && ro_storage_bindings.contains(&(g, b));
        let new_gv = new_globals.append(
            GlobalVariable {
                name: Some(format!("_vk_b_{g}_{b}")),
                space: AddressSpace::Storage {
                    access: if keep_ro { StorageAccess::LOAD } else { StorageAccess::LOAD | StorageAccess::STORE },
                },
                binding: Some(ResourceBinding { group: g, binding: b }),
                ty: st_ty,
                init: None,
                memory_decorations: naga::MemoryDecorations::empty(),
            },
            Span::UNDEFINED,
        );
        if kind == LoweredBufKind::StorageAtomicU32 {
            pending_atomic_helpers.push((new_gv, g, b, gvs.clone()));
        }
        for old_h in gvs {
            lowered_bufs.insert(old_h, LoweredBuf { new_global: new_gv, kind, st8_fn: None, st16_fn: None });
        }
    }

    // Append lowered uniform buffers (including push constants).
    let make_uniform_vec4_struct = |types: &mut naga::UniqueArena<Type>, bytes: u32, name: String| -> Handle<Type> {
        let vec4_count = ((bytes + 15) / 16).max(1);
        let arr = add_ty(
            types,
            TypeInner::Array {
                base: ty_vec4_u32,
                size: ArraySize::Constant(std::num::NonZeroU32::new(vec4_count).unwrap()),
                stride: 16,
            },
            None,
        );
        add_ty(
            types,
            TypeInner::Struct {
                members: vec![StructMember { name: Some("data".into()), ty: arr, binding: None, offset: 0 }],
                span: vec4_count * 16,
            },
            Some(name),
        )
    };

    for (old_h, (g, b), sz) in lowered_uniform_specs {
        let st_ty = make_uniform_vec4_struct(&mut new_types, sz, format!("_VkUbo_{g}_{b}"));
        let new_gv = new_globals.append(
            GlobalVariable {
                name: Some(format!("_vk_u_{g}_{b}")),
                space: AddressSpace::Uniform,
                binding: Some(ResourceBinding { group: g, binding: b }),
                ty: st_ty,
                init: None,
                memory_decorations: naga::MemoryDecorations::empty(),
            },
            Span::UNDEFINED,
        );
        lowered_bufs.insert(
            old_h,
            LoweredBuf { new_global: new_gv, kind: LoweredBufKind::UniformVec4U32, st8_fn: None, st16_fn: None },
        );
    }

    if let Some(pcg) = pc_group_out {
        let st_ty = make_uniform_vec4_struct(&mut new_types, pc_size_out, "_VkPcBuf".into());
        let new_gv = new_globals.append(
            GlobalVariable {
                name: Some("_vk_pc".into()),
                space: AddressSpace::Uniform,
                binding: Some(ResourceBinding { group: pcg, binding: 0 }),
                ty: st_ty,
                init: None,
                memory_decorations: naga::MemoryDecorations::empty(),
            },
            Span::UNDEFINED,
        );
        for &old_h in &pc_globals {
            lowered_bufs.insert(
                old_h,
                LoweredBuf { new_global: new_gv, kind: LoweredBufKind::UniformVec4U32, st8_fn: None, st16_fn: None },
            );
        }
    }

    // Rebuild global_expressions and constants with promoted types.
    // Non-finite floats (+inf, -inf, NaN) are forbidden in WGSL const-expressions; record them here so runtime uses
    // load `bitcast<f32>(_vk_nf_XXXXXXXX)` from a private u32 variable while global constants remain finite and valid.
    let mut new_global_exprs = naga::Arena::new();
    let mut gexpr_map: HashMap<Handle<Expression>, Handle<Expression>> = HashMap::new();
    let mut new_consts = naga::Arena::new();
    let mut const_map: HashMap<Handle<Constant>, Handle<Constant>> = HashMap::new();
    let mut nonfinite_consts: HashMap<Handle<Constant>, (u32, bool)> = HashMap::new();
    let needs_f32_bitcast = |v: f32| -> bool { !v.is_finite() || v.abs() >= 3.4028234e38_f32 };

    for (h, c) in orig_consts.iter() {
        match orig_global_exprs[c.init] {
            Expression::Literal(Literal::F32(v)) if needs_f32_bitcast(v) => {
                nonfinite_consts.insert(h, (v.to_bits(), false));
            }
            Expression::Literal(Literal::F16(v)) if !v.to_f32().is_finite() => {
                nonfinite_consts.insert(h, (v.to_f32().to_bits(), true));
            }
            _ => {}
        }
    }

    let sanitize_f32 = |v: f32| -> f32 {
        if v.is_nan() {
            0.0
        } else if !v.is_finite() || v.abs() >= 3.4028234e38_f32 {
            if v.is_sign_negative() { -3.4028234e38_f32 } else { 3.4028234e38_f32 }
        } else {
            v
        }
    };

    for (h, e) in orig_global_exprs.iter() {
        let map_g = |x: Handle<Expression>, m: &HashMap<Handle<Expression>, Handle<Expression>>| -> Handle<Expression> {
            m.get(&x).copied().unwrap_or(x)
        };
        let ne = match e.clone() {
            Expression::Literal(Literal::F32(v)) if needs_f32_bitcast(v) => {
                Expression::Literal(Literal::F32(sanitize_f32(v)))
            }
            Expression::Literal(Literal::F16(v)) if !keep_f16 => Expression::Literal(Literal::F32(sanitize_f32(v.to_f32()))),
            Expression::Literal(Literal::F16(v)) if !v.to_f32().is_finite() => {
                let ty_f16 = add_ty(&mut new_types, TypeInner::Scalar(Scalar::F16), None);
                Expression::ZeroValue(ty_f16)
            }
            Expression::Literal(Literal::U16(v)) => Expression::Literal(Literal::U32(v as u32)),
            Expression::Literal(Literal::I16(v)) => Expression::Literal(Literal::I32(v as i32)),
            Expression::Literal(Literal::U64(v)) => Expression::Literal(Literal::U32(v as u32)),
            Expression::Literal(Literal::I64(v)) => Expression::Literal(Literal::I32(v as i32)),
            Expression::ZeroValue(ty) => {
                Expression::ZeroValue(promote_type(&orig_types, &mut new_types, ty, keep_f16, &mut type_cache))
            }
            Expression::Compose { ty, components } => Expression::Compose {
                ty: promote_type(&orig_types, &mut new_types, ty, keep_f16, &mut type_cache),
                components: components.into_iter().map(|c| map_g(c, &gexpr_map)).collect(),
            },
            Expression::Splat { size, value } => Expression::Splat { size, value: map_g(value, &gexpr_map) },
            Expression::Swizzle { size, vector, pattern } => {
                Expression::Swizzle { size, vector: map_g(vector, &gexpr_map), pattern }
            }
            Expression::Access { base, index } => {
                Expression::Access { base: map_g(base, &gexpr_map), index: map_g(index, &gexpr_map) }
            }
            Expression::AccessIndex { base, index } => {
                Expression::AccessIndex { base: map_g(base, &gexpr_map), index }
            }
            Expression::Unary { op, expr } => Expression::Unary { op, expr: map_g(expr, &gexpr_map) },
            Expression::Binary { op, left, right } => {
                Expression::Binary { op, left: map_g(left, &gexpr_map), right: map_g(right, &gexpr_map) }
            }
            Expression::Select { condition, accept, reject } => Expression::Select {
                condition: map_g(condition, &gexpr_map),
                accept: map_g(accept, &gexpr_map),
                reject: map_g(reject, &gexpr_map),
            },
            Expression::As { expr, target } => Expression::As {
                expr: map_g(expr, &gexpr_map),
                target: promote_scalar(target, keep_f16),
            },
            Expression::Bitcast { expr, ty } => Expression::Bitcast {
                expr: map_g(expr, &gexpr_map),
                ty: promote_type(&orig_types, &mut new_types, ty, keep_f16, &mut type_cache),
            },
            other => other,
        };
        let nh = new_global_exprs.append(ne, Span::UNDEFINED);
        gexpr_map.insert(h, nh);
    }

    for (h, c) in orig_consts.iter() {
        // Skip unused int64 constants if any lingered from headers.
        if type_uses_int64(&orig_types, c.ty) {
            continue;
        }
        let nc = Constant {
            name: c.name.clone(),
            ty: promote_type(&orig_types, &mut new_types, c.ty, keep_f16, &mut type_cache),
            init: gexpr_map.get(&c.init).copied().unwrap_or(c.init),
        };
        let nh = new_consts.append(nc, Span::UNDEFINED);
        const_map.insert(h, nh);
    }

    for (_, e) in new_global_exprs.iter_mut() {
        if let Expression::Constant(c) = e {
            if let Some(&nc) = const_map.get(c) {
                *c = nc;
            }
        }
    }

    let mut const_int_vals: HashMap<Handle<Constant>, (i128, bool)> = HashMap::new();
    for (nh, nc) in new_consts.iter() {
        match new_global_exprs[nc.init] {
            Expression::Literal(Literal::U32(v)) => {
                const_int_vals.insert(nh, (v as i128, false));
            }
            Expression::Literal(Literal::I32(v)) => {
                const_int_vals.insert(nh, (v as i128, true));
            }
            Expression::ZeroValue(ty) => match new_types[ty].inner {
                TypeInner::Scalar(Scalar { kind: ScalarKind::Uint, .. }) => {
                    const_int_vals.insert(nh, (0, false));
                }
                TypeInner::Scalar(Scalar { kind: ScalarKind::Sint, .. }) => {
                    const_int_vals.insert(nh, (0, true));
                }
                _ => {}
            },
            _ => {}
        }
    }

    // Install rebuilt types/constants/globals onto module before creating helper functions.
    let orig_functions = std::mem::take(&mut module.functions);
    let orig_eps = std::mem::take(&mut module.entry_points);
    module.types = new_types;
    module.global_variables = new_globals;
    module.constants = new_consts;
    module.global_expressions = new_global_exprs;
    module.overrides = naga::Arena::new();
    module.special_types = naga::SpecialTypes::default();

    // Emit atomic sub-word store helper functions BEFORE user functions (Naga requires callees to appear earlier in `functions`).
    for (new_gv, g, b, gvs) in pending_atomic_helpers {
        let st8 = make_atomic_subword_store_fn(&mut module, new_gv, format!("_vk_st8_{g}_{b}"), 8);
        let st16 = make_atomic_subword_store_fn(&mut module, new_gv, format!("_vk_st16_{g}_{b}"), 16);
        for old_h in gvs {
            if let Some(entry) = lowered_bufs.get_mut(&old_h) {
                entry.st8_fn = Some(st8);
                entry.st16_fn = Some(st16);
            }
        }
    }

    // Remap function handles because atomic helpers were prepended!
    let mut fn_remap: HashMap<Handle<Function>, Handle<Function>> = HashMap::new();

    // Helper to rewrite one function (regular or entry point).
    let rewrite_one_fn = |old_fn: &Function,
                          module: &mut Module,
                          type_cache: &mut HashMap<Handle<Type>, Handle<Type>>,
                          fn_remap: &HashMap<Handle<Function>, Handle<Function>>|
     -> Result<Function, String> {
        let mut new_fn = Function {
            name: old_fn.name.clone(),
            arguments: old_fn
                .arguments
                .iter()
                .map(|a| FunctionArgument {
                    name: a.name.clone(),
                    ty: promote_type(&orig_types, &mut module.types, a.ty, keep_f16, type_cache),
                    binding: a.binding.clone(),
                })
                .collect(),
            result: old_fn.result.as_ref().map(|r| naga::FunctionResult {
                ty: promote_type(&orig_types, &mut module.types, r.ty, keep_f16, type_cache),
                binding: r.binding.clone(),
            }),
            ..Default::default()
        };
        for (_, lv) in old_fn.local_variables.iter() {
            let nty = promote_type(&orig_types, &mut module.types, lv.ty, keep_f16, type_cache);
            let ninit = lv.init.and_then(|e| gexpr_map.get(&e).copied());
            new_fn.local_variables.append(
                LocalVariable { name: lv.name.clone(), ty: nty, init: ninit },
                Span::UNDEFINED,
            );
        }

        let mut rewriter = FnRewriter {
            orig_types: &orig_types,
            orig_globals: &orig_globals,
            types: &mut module.types,
            type_cache,
            lowered_bufs: &lowered_bufs,
            gv_remap: &gv_remap,
            fn_remap,
            const_map: &const_map,
            const_int_vals: &const_int_vals,
            nonfinite_consts: &nonfinite_consts,
            keep_f16,
            old_fn,
            new_fn,
            prologue: Block::new(),
            nonfinite_local: HashMap::new(),
            expr_map: HashMap::new(),
            chain_offset: HashMap::new(),
            ty_u32,
            ty_i32,
            ty_f32,
            ty_vec2_f32,
        };
        let body = rewriter.rewrite_block(&old_fn.body)?;
        let mut nf = rewriter.new_fn;
        if rewriter.prologue.is_empty() {
            nf.body = body;
        } else {
            let mut full = rewriter.prologue;
            for (stmt, span) in body.span_into_iter() {
                full.push(stmt, span);
            }
            nf.body = full;
        }
        Ok(nf)
    };

    for (old_h, old_f) in orig_functions.iter() {
        let nf = rewrite_one_fn(old_f, &mut module, &mut type_cache, &fn_remap)?;
        let new_h = module.functions.append(nf, Span::UNDEFINED);
        fn_remap.insert(old_h, new_h);
    }

    for mut ep in orig_eps {
        ep.function = rewrite_one_fn(&ep.function, &mut module, &mut type_cache, &fn_remap)?;
        module.entry_points.push(ep);
    }

    // 5b. Promote read-only uniform `@builtin(workgroup_id)` / `@builtin(num_workgroups)` `var<private>` globals
    //     to function parameters so WebGPU / Tint uniformity analysis sees them as uniform around `workgroupBarrier()`.
    crate::wg_fold::promote_uniform_builtin_privates(&mut module);

    // 6. Validate with host-matching Naga capabilities, apply optional workgroup folding, and emit WGSL.
    let mut caps = naga::valid::Capabilities::empty();
    if has_subgroups {
        caps |= naga::valid::Capabilities::SUBGROUP | naga::valid::Capabilities::SUBGROUP_BARRIER;
    }
    if has_f16 {
        caps |= naga::valid::Capabilities::SHADER_FLOAT16;
    }

    let mut info = match fold_mode {
        FoldMode::None => {
            let mut validator = naga::valid::Validator::new(naga::valid::ValidationFlags::all(), caps);
            validator
                .validate(&module)
                .map_err(|e| format!("naga validation error: {e}"))?
        }
        FoldMode::BarrierFree { axis, orig, phys } => {
            crate::wg_fold::fold_barrier_free(&mut module, 0, axis, orig, phys)?;
            let mut validator = naga::valid::Validator::new(naga::valid::ValidationFlags::all(), caps);
            validator
                .validate(&module)
                .map_err(|e| format!("naga validation error: {e}"))?
        }
        FoldMode::BarrierAware { axis, orig, phys } => {
            let mut pre_val = naga::valid::Validator::new(naga::valid::ValidationFlags::all(), caps);
            let pre_info = pre_val
                .validate(&module)
                .map_err(|e| format!("naga pre-fold validation error: {e}"))?;
            crate::wg_fold::fold_barrier_wg(&mut module, &pre_info, 0, axis, orig, phys)?;
            let mut post_val = naga::valid::Validator::new(naga::valid::ValidationFlags::all(), caps);
            post_val
                .validate(&module)
                .map_err(|e| format!("naga post-fold validation error: {e}"))?
        }
    };

    if has_barrier && crate::wg_fold::uniformize_barrier_conditions(&mut module, &info) {
        let mut post_u = naga::valid::Validator::new(naga::valid::ValidationFlags::all(), caps);
        info = post_u
            .validate(&module)
            .map_err(|e| format!("naga post-uniformize validation error: {e}"))?;
    }

    let body_wgsl = naga::back::wgsl::write_string(&module, &info, naga::back::wgsl::WriterFlags::empty())
        .map_err(|e| format!("naga WGSL emission error: {e}"))?;

    let uses_f16_out = has_f16 && module.types.iter().any(|(h, _)| type_uses_f16(&module.types, h));
    let mut wgsl = String::with_capacity(body_wgsl.len() + 64);
    if uses_subgroups && !body_wgsl.contains("enable subgroups;") {
        wgsl.push_str("enable subgroups;\n");
    }
    wgsl.push_str(&body_wgsl);

    bindings_meta.sort_by_key(|b| (b.group, b.binding));

    Ok(LowerOutput {
        wgsl,
        wg: phys_wg,
        virt_wg,
        pc_group: pc_group_out,
        pc_size: pc_size_out,
        uses_subgroups,
        uses_f16: uses_f16_out,
        bindings: bindings_meta,
    })
}
