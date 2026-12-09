// Workgroup size folding for h5box Vulkan → WebGPU translation:
// 1. Barrier-free single-axis folding (`fold_barrier_free`): folds `[orig, 1, 1]`, `[1, orig, 1]`, or `[1, 1, orig]`
//    into `[phys, 1, 1]` / `[1, phys, 1]` / `[1, 1, phys]` by looping the inner entry-point helper `orig/phys` times.
// 2. Barrier-aware 1D workgroup coarsening (`fold_barrier_wg`): folds barrier/shared-memory compute shaders whose
//    workgroup size exceeds host WebGPU limits (e.g. `512` on SwiftShader `maxComputeInvocationsPerWorkgroup = 256`)
//    into `phys` physical threads executing `K = orig / phys` virtual lanes in lockstep across every `workgroupBarrier()`.
//    - `var<workgroup>` stays shared across all `orig` virtual invocations.
//    - `var<function>` and per-lane `var<private>` become `array<T, K>` indexed by virtual lane `_vk_vi`.
//    - SSA expressions crossing barrier-separated micro-regions are spilled into `array<T, K>` locals using exact
//      types from pre-fold Naga validation (`ModuleInfo`).
//    - Structured uniform control flow containing barriers (`If`, `Loop`, `Switch`, `Return`) executes outside the
//      virtual-lane loop so all `K` virtual lanes synchronize at every barrier.

use std::collections::{HashMap, HashSet};
use std::num::NonZeroU32;

use naga::valid::{FunctionInfo, ModuleInfo};
use naga::{
    AddressSpace, ArraySize, AtomicFunction, BinaryOperator, Block, BuiltIn, Expression, Function,
    FunctionArgument, GlobalVariable, Handle, Literal, LocalVariable, Module, Range, Scalar, ScalarKind, Span,
    Statement, SwitchCase, Type, TypeInner, VectorSize,
};

fn add_ty(types: &mut naga::UniqueArena<Type>, inner: TypeInner, name: Option<String>) -> Handle<Type> {
    types.insert(Type { name, inner }, Span::UNDEFINED)
}

fn type_byte_size(types: &naga::UniqueArena<Type>, ty: Handle<Type>) -> u32 {
    match types[ty].inner {
        TypeInner::Scalar(s) | TypeInner::Atomic(s) => s.width as u32,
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

fn make_array_ty(types: &mut naga::UniqueArena<Type>, elem_ty: Handle<Type>, len: u32) -> Handle<Type> {
    let sz = type_byte_size(types, elem_ty);
    let al = type_align(types, elem_ty).max(1);
    let stride = ((sz + al - 1) & !(al - 1)).max(al);
    add_ty(
        types,
        TypeInner::Array {
            base: elem_ty,
            size: ArraySize::Constant(NonZeroU32::new(len).unwrap()),
            stride,
        },
        None,
    )
}

/// Finds a single non-unit axis `(axis, orig_dim, phys_dim)` if the workgroup exceeds device limits and can be folded.
pub fn choose_fold_axis(
    virt_wg: [u32; 3],
    max_wg: [u32; 3],
    max_inv: u32,
) -> Option<(usize, u32, u32)> {
    let total = virt_wg[0].saturating_mul(virt_wg[1]).saturating_mul(virt_wg[2]);
    let over = (max_inv > 0 && total > max_inv)
        || (max_wg[0] > 0 && virt_wg[0] > max_wg[0])
        || (max_wg[1] > 0 && virt_wg[1] > max_wg[1])
        || (max_wg[2] > 0 && virt_wg[2] > max_wg[2]);
    if !over {
        return None;
    }
    // Single active axis (the other two axes are 1).
    for axis in 0..3 {
        let o1 = (axis + 1) % 3;
        let o2 = (axis + 2) % 3;
        if virt_wg[o1] == 1 && virt_wg[o2] == 1 {
            let cap = if max_wg[axis] > 0 && max_inv > 0 {
                max_wg[axis].min(max_inv)
            } else if max_wg[axis] > 0 {
                max_wg[axis]
            } else {
                max_inv
            };
            if cap == 0 || virt_wg[axis] <= cap {
                return None;
            }
            // Pick largest divisor of virt_wg[axis] <= cap (for power-of-2 sizes like 512/1024 and cap=256, picks 256).
            let mut phys = cap;
            while phys > 1 && virt_wg[axis] % phys != 0 {
                phys -= 1;
            }
            if phys >= 1 && virt_wg[axis] % phys == 0 {
                return Some((axis, virt_wg[axis], phys));
            }
        }
    }
    None
}

/// Folds a barrier/workgroup/subgroup-free compute entry point along one axis (`X`, `Y`, or `Z`).
pub fn fold_barrier_free(
    module: &mut Module,
    ep_idx: usize,
    axis: usize,
    orig_dim: u32,
    phys_dim: u32,
) -> Result<(), String> {
    let factor = orig_dim / phys_dim;
    let ty_u32 = add_ty(&mut module.types, TypeInner::Scalar(Scalar::U32), None);
    let ty_vec3_u32 = add_ty(
        &mut module.types,
        TypeInner::Vector { size: VectorSize::Tri, scalar: Scalar::U32 },
        None,
    );

    let ep = &mut module.entry_points[ep_idx];
    let orig_args = ep.function.arguments.clone();
    let mut inner_fn = std::mem::take(&mut ep.function);
    inner_fn.name = Some("_vk_wg_inner".to_string());
    for a in &mut inner_fn.arguments {
        a.binding = None;
    }
    let helper_handle = module.functions.append(inner_fn, Span::UNDEFINED);

    let mut wrap = Function {
        name: Some(module.entry_points[ep_idx].name.clone()),
        ..Default::default()
    };
    let mut need_wg_id = false;
    let mut need_lid = false;
    for a in &orig_args {
        if let Some(naga::Binding::BuiltIn(b)) = a.binding {
            if matches!(b, BuiltIn::GlobalInvocationId | BuiltIn::LocalInvocationId | BuiltIn::LocalInvocationIndex) {
                need_lid = true;
            }
            if matches!(b, BuiltIn::GlobalInvocationId) {
                need_wg_id = true;
            }
        }
    }
    let mut arg_indices = Vec::with_capacity(orig_args.len());
    let mut wg_id_arg: Option<u32> = None;
    let mut lid_arg: Option<u32> = None;
    for a in &orig_args {
        let idx = wrap.arguments.len() as u32;
        if let Some(naga::Binding::BuiltIn(BuiltIn::WorkGroupId)) = a.binding {
            wg_id_arg = Some(idx);
        }
        if let Some(naga::Binding::BuiltIn(BuiltIn::LocalInvocationId)) = a.binding {
            lid_arg = Some(idx);
        }
        wrap.arguments.push(a.clone());
        arg_indices.push((idx, a.binding.clone()));
    }
    if need_wg_id && wg_id_arg.is_none() {
        wg_id_arg = Some(wrap.arguments.len() as u32);
        wrap.arguments.push(FunctionArgument {
            name: Some("_vk_wg_id".into()),
            ty: ty_vec3_u32,
            binding: Some(naga::Binding::BuiltIn(BuiltIn::WorkGroupId)),
        });
    }
    if need_lid && lid_arg.is_none() {
        lid_arg = Some(wrap.arguments.len() as u32);
        wrap.arguments.push(FunctionArgument {
            name: Some("_vk_lid".into()),
            ty: ty_vec3_u32,
            binding: Some(naga::Binding::BuiltIn(BuiltIn::LocalInvocationId)),
        });
    }

    let lv_vi = wrap.local_variables.append(
        LocalVariable { name: Some("_vk_vi".into()), ty: ty_u32, init: None },
        Span::UNDEFINED,
    );
    let lv_ptr = wrap.expressions.append(Expression::LocalVariable(lv_vi), Span::UNDEFINED);
    let c0 = wrap.expressions.append(Expression::Literal(Literal::U32(0)), Span::UNDEFINED);
    let c1 = wrap.expressions.append(Expression::Literal(Literal::U32(1)), Span::UNDEFINED);
    let c_factor = wrap.expressions.append(Expression::Literal(Literal::U32(factor)), Span::UNDEFINED);
    let c_phys = wrap.expressions.append(Expression::Literal(Literal::U32(phys_dim)), Span::UNDEFINED);
    let c_orig = wrap.expressions.append(Expression::Literal(Literal::U32(orig_dim)), Span::UNDEFINED);

    wrap.body.push(Statement::Store { pointer: lv_ptr, value: c0 }, Span::UNDEFINED);

    let mut loop_body = Block::new();
    let vi_val = wrap.expressions.append(Expression::Load { pointer: lv_ptr }, Span::UNDEFINED);
    let cond = wrap.expressions.append(
        Expression::Binary { op: BinaryOperator::GreaterEqual, left: vi_val, right: c_factor },
        Span::UNDEFINED,
    );
    loop_body.push(Statement::Emit(Range::new_from_bounds(vi_val, cond)), Span::UNDEFINED);
    let mut brk = Block::new();
    brk.push(Statement::Break, Span::UNDEFINED);
    loop_body.push(Statement::If { condition: cond, accept: brk, reject: Block::new() }, Span::UNDEFINED);

    let mut call_args = Vec::with_capacity(arg_indices.len());
    for (idx, binding) in arg_indices {
        match binding {
            Some(naga::Binding::BuiltIn(BuiltIn::LocalInvocationId)) => {
                let lid_e = wrap.expressions.append(Expression::FunctionArgument(lid_arg.unwrap()), Span::UNDEFINED);
                let l0 = wrap.expressions.append(Expression::AccessIndex { base: lid_e, index: 0 }, Span::UNDEFINED);
                let l1 = wrap.expressions.append(Expression::AccessIndex { base: lid_e, index: 1 }, Span::UNDEFINED);
                let l2 = wrap.expressions.append(Expression::AccessIndex { base: lid_e, index: 2 }, Span::UNDEFINED);
                let mut comps = [l0, l1, l2];
                let step = wrap.expressions.append(Expression::Binary { op: BinaryOperator::Multiply, left: vi_val, right: c_phys }, Span::UNDEFINED);
                let vaxis = wrap.expressions.append(Expression::Binary { op: BinaryOperator::Add, left: comps[axis], right: step }, Span::UNDEFINED);
                comps[axis] = vaxis;
                let v = wrap.expressions.append(Expression::Compose { ty: ty_vec3_u32, components: comps.to_vec() }, Span::UNDEFINED);
                loop_body.push(Statement::Emit(Range::new_from_bounds(l0, v)), Span::UNDEFINED);
                call_args.push(v);
            }
            Some(naga::Binding::BuiltIn(BuiltIn::GlobalInvocationId)) => {
                let wg_e = wrap.expressions.append(Expression::FunctionArgument(wg_id_arg.unwrap()), Span::UNDEFINED);
                let lid_e = wrap.expressions.append(Expression::FunctionArgument(lid_arg.unwrap()), Span::UNDEFINED);
                let orig_gid = wrap.expressions.append(Expression::FunctionArgument(idx), Span::UNDEFINED);
                let g0 = wrap.expressions.append(Expression::AccessIndex { base: orig_gid, index: 0 }, Span::UNDEFINED);
                let g1 = wrap.expressions.append(Expression::AccessIndex { base: orig_gid, index: 1 }, Span::UNDEFINED);
                let g2 = wrap.expressions.append(Expression::AccessIndex { base: orig_gid, index: 2 }, Span::UNDEFINED);
                let wga = wrap.expressions.append(Expression::AccessIndex { base: wg_e, index: axis as u32 }, Span::UNDEFINED);
                let la = wrap.expressions.append(Expression::AccessIndex { base: lid_e, index: axis as u32 }, Span::UNDEFINED);
                let base_a = wrap.expressions.append(Expression::Binary { op: BinaryOperator::Multiply, left: wga, right: c_orig }, Span::UNDEFINED);
                let step = wrap.expressions.append(Expression::Binary { op: BinaryOperator::Multiply, left: vi_val, right: c_phys }, Span::UNDEFINED);
                let vla = wrap.expressions.append(Expression::Binary { op: BinaryOperator::Add, left: la, right: step }, Span::UNDEFINED);
                let vga = wrap.expressions.append(Expression::Binary { op: BinaryOperator::Add, left: base_a, right: vla }, Span::UNDEFINED);
                let mut comps = [g0, g1, g2];
                comps[axis] = vga;
                let v = wrap.expressions.append(Expression::Compose { ty: ty_vec3_u32, components: comps.to_vec() }, Span::UNDEFINED);
                loop_body.push(Statement::Emit(Range::new_from_bounds(g0, v)), Span::UNDEFINED);
                call_args.push(v);
            }
            Some(naga::Binding::BuiltIn(BuiltIn::LocalInvocationIndex)) => {
                let lid_e = wrap.expressions.append(Expression::FunctionArgument(lid_arg.unwrap()), Span::UNDEFINED);
                let la = wrap.expressions.append(Expression::AccessIndex { base: lid_e, index: axis as u32 }, Span::UNDEFINED);
                let step = wrap.expressions.append(Expression::Binary { op: BinaryOperator::Multiply, left: vi_val, right: c_phys }, Span::UNDEFINED);
                let vla = wrap.expressions.append(Expression::Binary { op: BinaryOperator::Add, left: la, right: step }, Span::UNDEFINED);
                loop_body.push(Statement::Emit(Range::new_from_bounds(la, vla)), Span::UNDEFINED);
                call_args.push(vla);
            }
            _ => {
                call_args.push(wrap.expressions.append(Expression::FunctionArgument(idx), Span::UNDEFINED));
            }
        }
    }
    loop_body.push(
        Statement::Call { function: helper_handle, arguments: call_args, result: None },
        Span::UNDEFINED,
    );

    let mut continuing = Block::new();
    let cur = wrap.expressions.append(Expression::Load { pointer: lv_ptr }, Span::UNDEFINED);
    let next = wrap.expressions.append(Expression::Binary { op: BinaryOperator::Add, left: cur, right: c1 }, Span::UNDEFINED);
    continuing.push(Statement::Emit(Range::new_from_bounds(cur, next)), Span::UNDEFINED);
    continuing.push(Statement::Store { pointer: lv_ptr, value: next }, Span::UNDEFINED);

    wrap.body.push(
        Statement::Loop { body: loop_body, continuing, break_if: None },
        Span::UNDEFINED,
    );

    let mut phys_wg = [1u32; 3];
    phys_wg[axis] = phys_dim;
    module.entry_points[ep_idx].function = wrap;
    module.entry_points[ep_idx].workgroup_size = phys_wg;
    Ok(())
}

/* ==================== Barrier-aware Workgroup Coarsening ==================== */

fn block_has_barrier(block: &Block, barrier_fns: &HashSet<Handle<Function>>) -> bool {
    for stmt in block.iter() {
        match stmt {
            Statement::ControlBarrier(_)
            | Statement::MemoryBarrier(_)
            | Statement::WorkGroupUniformLoad { .. } => return true,
            Statement::Call { function, .. } if barrier_fns.contains(function) => return true,
            Statement::Block(b) if block_has_barrier(b, barrier_fns) => return true,
            Statement::If { accept, reject, .. }
                if block_has_barrier(accept, barrier_fns) || block_has_barrier(reject, barrier_fns) =>
            {
                return true;
            }
            Statement::Switch { cases, .. } if cases.iter().any(|c| block_has_barrier(&c.body, barrier_fns)) => {
                return true;
            }
            Statement::Loop { body, continuing, .. }
                if block_has_barrier(body, barrier_fns) || block_has_barrier(continuing, barrier_fns) =>
            {
                return true;
            }
            _ => {}
        }
    }
    false
}

/// True iff `stmt` must execute OUTSIDE a virtual-lane loop (barriers, barrier-containing structured flow,
/// uniform exits of an enclosing barrier-containing loop, or function return).
fn stmt_is_structured(stmt: &Statement, barrier_fns: &HashSet<Handle<Function>>, in_barrier_loop: bool) -> bool {
    match stmt {
        Statement::ControlBarrier(_)
        | Statement::MemoryBarrier(_)
        | Statement::WorkGroupUniformLoad { .. } => true,
        Statement::Call { function, .. } => barrier_fns.contains(function),
        Statement::Loop { body, continuing, .. } => {
            block_has_barrier(body, barrier_fns) || block_has_barrier(continuing, barrier_fns)
        }
        Statement::Block(b) => b.iter().any(|s| stmt_is_structured(s, barrier_fns, in_barrier_loop)),
        Statement::If { accept, reject, .. } => {
            accept.iter().any(|s| stmt_is_structured(s, barrier_fns, in_barrier_loop))
                || reject.iter().any(|s| stmt_is_structured(s, barrier_fns, in_barrier_loop))
        }
        Statement::Switch { cases, .. } => cases
            .iter()
            .any(|c| c.body.iter().any(|s| stmt_is_structured(s, barrier_fns, in_barrier_loop))),
        Statement::Break | Statement::Continue => in_barrier_loop,
        Statement::Return { .. } => true,
        _ => false,
    }
}

fn expr_is_pointer(func_info: &FunctionInfo, types: &naga::UniqueArena<Type>, e: Handle<Expression>) -> bool {
    matches!(
        func_info[e].ty.inner_with(types),
        TypeInner::Pointer { .. } | TypeInner::ValuePointer { .. }
    )
}

fn expr_is_never_spilled(e: &Expression) -> bool {
    matches!(
        e,
        Expression::Literal(_)
            | Expression::Constant(_)
            | Expression::Override(_)
            | Expression::ZeroValue(_)
            | Expression::GlobalVariable(_)
            | Expression::LocalVariable(_)
            | Expression::FunctionArgument(_)
    )
}

fn visit_expr_children(e: &Expression, mut f: impl FnMut(Handle<Expression>)) {
    match *e {
        Expression::Compose { ref components, .. } => {
            for &c in components {
                f(c);
            }
        }
        Expression::Access { base, index } => {
            f(base);
            f(index);
        }
        Expression::AccessIndex { base, .. } => f(base),
        Expression::Splat { value, .. } => f(value),
        Expression::Swizzle { vector, .. } => f(vector),
        Expression::Load { pointer } => f(pointer),
        Expression::ArrayLength(p) => f(p),
        Expression::Unary { expr, .. } => f(expr),
        Expression::Binary { left, right, .. } => {
            f(left);
            f(right);
        }
        Expression::Select { condition, accept, reject } => {
            f(condition);
            f(accept);
            f(reject);
        }
        Expression::Relational { argument, .. } => f(argument),
        Expression::Math { arg, arg1, arg2, arg3, .. } => {
            f(arg);
            if let Some(x) = arg1 { f(x); }
            if let Some(x) = arg2 { f(x); }
            if let Some(x) = arg3 { f(x); }
        }
        Expression::As { expr, .. } | Expression::Bitcast { expr, .. } => f(expr),
        _ => {}
    }
}

struct RegionScan<'a> {
    func: &'a Function,
    func_info: &'a FunctionInfo,
    types: &'a naga::UniqueArena<Type>,
    barrier_fns: &'a HashSet<Handle<Function>>,
    next_region: u32,
    def_region: HashMap<Handle<Expression>, u32>,
    spilled: HashSet<Handle<Expression>>,
}

impl<'a> RegionScan<'a> {
    fn new_region(&mut self) -> u32 {
        let r = self.next_region;
        self.next_region += 1;
        r
    }

    fn note_use(&mut self, e: Handle<Expression>, cur_region: u32) {
        if expr_is_never_spilled(&self.func.expressions[e]) {
            return;
        }
        if expr_is_pointer(self.func_info, self.types, e) {
            // Pointers are re-materialized at use site; mark any non-pointer subexpressions (e.g. indices) as used here.
            let cloned = self.func.expressions[e].clone();
            visit_expr_children(&cloned, |child| self.note_use(child, cur_region));
            return;
        }
        if self.def_region.get(&e).copied() != Some(cur_region) {
            self.spilled.insert(e);
        }
    }

    fn scan_micro_stmt(&mut self, stmt: &Statement, region: u32) {
        match stmt {
            Statement::Emit(range) => {
                for h in range.clone() {
                    let cloned = self.func.expressions[h].clone();
                    visit_expr_children(&cloned, |c| self.note_use(c, region));
                    self.def_region.insert(h, region);
                }
            }
            Statement::Block(b) => {
                for s in b.iter() {
                    self.scan_micro_stmt(s, region);
                }
            }
            Statement::If { condition, accept, reject } => {
                self.note_use(*condition, region);
                for s in accept.iter() { self.scan_micro_stmt(s, region); }
                for s in reject.iter() { self.scan_micro_stmt(s, region); }
            }
            Statement::Switch { selector, cases } => {
                self.note_use(*selector, region);
                for c in cases {
                    for s in c.body.iter() { self.scan_micro_stmt(s, region); }
                }
            }
            Statement::Loop { body, continuing, break_if } => {
                for s in body.iter() { self.scan_micro_stmt(s, region); }
                for s in continuing.iter() { self.scan_micro_stmt(s, region); }
                if let Some(bi) = break_if { self.note_use(*bi, region); }
            }
            Statement::Store { pointer, value } => {
                self.note_use(*pointer, region);
                self.note_use(*value, region);
            }
            Statement::Atomic { pointer, fun, value, result } => {
                self.note_use(*pointer, region);
                self.note_use(*value, region);
                if let AtomicFunction::Exchange { compare: Some(c) } = *fun {
                    self.note_use(c, region);
                }
                if let Some(r) = *result {
                    self.def_region.insert(r, region);
                }
            }
            Statement::Call { arguments, result, .. } => {
                for &a in arguments {
                    self.note_use(a, region);
                }
                if let Some(r) = *result {
                    self.def_region.insert(r, region);
                }
            }
            Statement::Return { value } => {
                if let Some(v) = *value {
                    self.note_use(v, region);
                }
            }
            _ => {}
        }
    }

    fn scan_block(&mut self, block: &Block, in_barrier_loop: bool) {
        let mut cur_micro: Option<u32> = None;
        for stmt in block.iter() {
            if !stmt_is_structured(stmt, self.barrier_fns, in_barrier_loop) {
                let r = *cur_micro.get_or_insert_with(|| self.new_region());
                self.scan_micro_stmt(stmt, r);
            } else {
                cur_micro = None;
                match stmt {
                    Statement::ControlBarrier(_) | Statement::MemoryBarrier(_) | Statement::Break | Statement::Continue => {}
                    Statement::WorkGroupUniformLoad { pointer, result } => {
                        let r = self.new_region();
                        self.note_use(*pointer, r);
                        self.def_region.insert(*result, r);
                        self.spilled.insert(*result);
                    }
                    Statement::Block(b) => self.scan_block(b, in_barrier_loop),
                    Statement::If { condition, accept, reject } => {
                        let r = self.new_region();
                        self.note_use(*condition, r);
                        self.scan_block(accept, in_barrier_loop);
                        self.scan_block(reject, in_barrier_loop);
                    }
                    Statement::Switch { selector, cases } => {
                        let r = self.new_region();
                        self.note_use(*selector, r);
                        for c in cases {
                            self.scan_block(&c.body, in_barrier_loop);
                        }
                    }
                    Statement::Loop { body, continuing, break_if } => {
                        self.scan_block(body, true);
                        self.scan_block(continuing, true);
                        if let Some(bi) = break_if {
                            let r = self.new_region();
                            self.note_use(*bi, r);
                        }
                    }
                    Statement::Call { arguments, result, .. } => {
                        let r = self.new_region();
                        for &a in arguments {
                            self.note_use(a, r);
                        }
                        if let Some(res) = *result {
                            self.def_region.insert(res, r);
                            self.spilled.insert(res);
                        }
                    }
                    Statement::Return { value } => {
                        if let Some(v) = *value {
                            let r = self.new_region();
                            self.note_use(v, r);
                        }
                    }
                    _ => {}
                }
            }
        }
    }
}

struct CoarsenFn<'a> {
    old_fn: &'a Function,
    new_fn: Function,
    barrier_fns: &'a HashSet<Handle<Function>>,
    coarsened_priv: &'a HashSet<Handle<GlobalVariable>>,
    priv_lane_fns: &'a HashSet<Handle<Function>>,
    def_region: &'a HashMap<Handle<Expression>, u32>,
    spill_lvs: &'a HashMap<Handle<Expression>, Handle<LocalVariable>>,
    vi_lv: Handle<LocalVariable>,
    factor: u32,
    next_region: u32,
    c0: Handle<Expression>,
    c1: Handle<Expression>,
    c_factor: Handle<Expression>,
    vi_ptr: Handle<Expression>,
}

impl<'a> CoarsenFn<'a> {
    fn next_reg(&mut self) -> u32 {
        let r = self.next_region;
        self.next_region += 1;
        r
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

    fn map_expr(
        &mut self,
        old: Handle<Expression>,
        cur_region: u32,
        lane_expr: Handle<Expression>,
        local_map: &mut HashMap<Handle<Expression>, Handle<Expression>>,
        stmts: &mut Block,
    ) -> Result<Handle<Expression>, String> {
        if let Some(&h) = local_map.get(&old) {
            return Ok(h);
        }
        // If spilled in an earlier region, load from spill array[lane_expr].
        if let Some(&sp_lv) = self.spill_lvs.get(&old) {
            if self.def_region.get(&old).copied() != Some(cur_region) {
                let lv_e = self.new_fn.expressions.append(Expression::LocalVariable(sp_lv), Span::UNDEFINED);
                let ptr = self.emit_one(Expression::Access { base: lv_e, index: lane_expr }, stmts);
                let val = self.emit_one(Expression::Load { pointer: ptr }, stmts);
                local_map.insert(old, val);
                return Ok(val);
            }
        }
        let cloned = self.old_fn.expressions[old].clone();
        let new_h = match cloned {
            Expression::LocalVariable(lv) => {
                let base = self.new_fn.expressions.append(Expression::LocalVariable(lv), Span::UNDEFINED);
                self.emit_one(Expression::Access { base, index: lane_expr }, stmts)
            }
            Expression::GlobalVariable(gv) => {
                let base = self.new_fn.expressions.append(Expression::GlobalVariable(gv), Span::UNDEFINED);
                if self.coarsened_priv.contains(&gv) {
                    self.emit_one(Expression::Access { base, index: lane_expr }, stmts)
                } else {
                    base
                }
            }
            Expression::Compose { ty, components } => {
                let mut nc = Vec::with_capacity(components.len());
                for c in components {
                    nc.push(self.map_expr(c, cur_region, lane_expr, local_map, stmts)?);
                }
                self.emit_one(Expression::Compose { ty, components: nc }, stmts)
            }
            Expression::Access { base, index } => {
                let nb = self.map_expr(base, cur_region, lane_expr, local_map, stmts)?;
                let ni = self.map_expr(index, cur_region, lane_expr, local_map, stmts)?;
                self.emit_one(Expression::Access { base: nb, index: ni }, stmts)
            }
            Expression::AccessIndex { base, index } => {
                let nb = self.map_expr(base, cur_region, lane_expr, local_map, stmts)?;
                self.emit_one(Expression::AccessIndex { base: nb, index }, stmts)
            }
            Expression::Splat { size, value } => {
                let nv = self.map_expr(value, cur_region, lane_expr, local_map, stmts)?;
                self.emit_one(Expression::Splat { size, value: nv }, stmts)
            }
            Expression::Swizzle { size, vector, pattern } => {
                let nv = self.map_expr(vector, cur_region, lane_expr, local_map, stmts)?;
                self.emit_one(Expression::Swizzle { size, vector: nv, pattern }, stmts)
            }
            Expression::Load { pointer } => {
                let np = self.map_expr(pointer, cur_region, lane_expr, local_map, stmts)?;
                self.emit_one(Expression::Load { pointer: np }, stmts)
            }
            Expression::ArrayLength(p) => {
                let np = self.map_expr(p, cur_region, lane_expr, local_map, stmts)?;
                self.emit_one(Expression::ArrayLength(np), stmts)
            }
            Expression::Unary { op, expr } => {
                let ne = self.map_expr(expr, cur_region, lane_expr, local_map, stmts)?;
                self.emit_one(Expression::Unary { op, expr: ne }, stmts)
            }
            Expression::Binary { op, left, right } => {
                let nl = self.map_expr(left, cur_region, lane_expr, local_map, stmts)?;
                let nr = self.map_expr(right, cur_region, lane_expr, local_map, stmts)?;
                self.emit_one(Expression::Binary { op, left: nl, right: nr }, stmts)
            }
            Expression::Select { condition, accept, reject } => {
                let nc = self.map_expr(condition, cur_region, lane_expr, local_map, stmts)?;
                let na = self.map_expr(accept, cur_region, lane_expr, local_map, stmts)?;
                let nr = self.map_expr(reject, cur_region, lane_expr, local_map, stmts)?;
                self.emit_one(Expression::Select { condition: nc, accept: na, reject: nr }, stmts)
            }
            Expression::Relational { fun, argument } => {
                let na = self.map_expr(argument, cur_region, lane_expr, local_map, stmts)?;
                self.emit_one(Expression::Relational { fun, argument: na }, stmts)
            }
            Expression::Math { fun, arg, arg1, arg2, arg3 } => {
                let a0 = self.map_expr(arg, cur_region, lane_expr, local_map, stmts)?;
                let a1 = match arg1 { Some(x) => Some(self.map_expr(x, cur_region, lane_expr, local_map, stmts)?), None => None };
                let a2 = match arg2 { Some(x) => Some(self.map_expr(x, cur_region, lane_expr, local_map, stmts)?), None => None };
                let a3 = match arg3 { Some(x) => Some(self.map_expr(x, cur_region, lane_expr, local_map, stmts)?), None => None };
                self.emit_one(Expression::Math { fun, arg: a0, arg1: a1, arg2: a2, arg3: a3 }, stmts)
            }
            Expression::As { expr, target } => {
                let ne = self.map_expr(expr, cur_region, lane_expr, local_map, stmts)?;
                self.emit_one(Expression::As { expr: ne, target }, stmts)
            }
            Expression::Bitcast { expr, ty } => {
                let ne = self.map_expr(expr, cur_region, lane_expr, local_map, stmts)?;
                self.emit_one(Expression::Bitcast { expr: ne, ty }, stmts)
            }
            other => self.emit_one(other, stmts),
        };
        local_map.insert(old, new_h);
        // If this expression is spilled and defined in this region, save it to spill_lv[lane_expr].
        if let Some(&sp_lv) = self.spill_lvs.get(&old) {
            if self.def_region.get(&old).copied() == Some(cur_region) {
                let lv_e = self.new_fn.expressions.append(Expression::LocalVariable(sp_lv), Span::UNDEFINED);
                let ptr = self.emit_one(Expression::Access { base: lv_e, index: lane_expr }, stmts);
                stmts.push(Statement::Store { pointer: ptr, value: new_h }, Span::UNDEFINED);
            }
        }
        Ok(new_h)
    }

    fn rewrite_micro_stmt(
        &mut self,
        stmt: &Statement,
        region: u32,
        lane_expr: Handle<Expression>,
        local_map: &mut HashMap<Handle<Expression>, Handle<Expression>>,
        out: &mut Block,
    ) -> Result<(), String> {
        match stmt {
            Statement::Emit(range) => {
                for h in range.clone() {
                    let _ = self.map_expr(h, region, lane_expr, local_map, out)?;
                }
            }
            Statement::Block(b) => {
                let mut nb = Block::new();
                let mut sub_map = local_map.clone();
                for s in b.iter() {
                    self.rewrite_micro_stmt(s, region, lane_expr, &mut sub_map, &mut nb)?;
                }
                out.push(Statement::Block(nb), Span::UNDEFINED);
            }
            Statement::If { condition, accept, reject } => {
                let nc = self.map_expr(*condition, region, lane_expr, local_map, out)?;
                let mut na = Block::new();
                let mut acc_map = local_map.clone();
                for s in accept.iter() {
                    self.rewrite_micro_stmt(s, region, lane_expr, &mut acc_map, &mut na)?;
                }
                let mut nr = Block::new();
                let mut rej_map = local_map.clone();
                for s in reject.iter() {
                    self.rewrite_micro_stmt(s, region, lane_expr, &mut rej_map, &mut nr)?;
                }
                out.push(Statement::If { condition: nc, accept: na, reject: nr }, Span::UNDEFINED);
            }
            Statement::Switch { selector, cases } => {
                let ns = self.map_expr(*selector, region, lane_expr, local_map, out)?;
                let mut ncases = Vec::with_capacity(cases.len());
                for c in cases {
                    let mut nb = Block::new();
                    let mut case_map = local_map.clone();
                    for s in c.body.iter() {
                        self.rewrite_micro_stmt(s, region, lane_expr, &mut case_map, &mut nb)?;
                    }
                    ncases.push(SwitchCase { value: c.value, body: nb, fall_through: c.fall_through });
                }
                out.push(Statement::Switch { selector: ns, cases: ncases }, Span::UNDEFINED);
            }
            Statement::Loop { body, continuing, break_if } => {
                let mut loop_map = local_map.clone();
                let mut nb = Block::new();
                for s in body.iter() {
                    self.rewrite_micro_stmt(s, region, lane_expr, &mut loop_map, &mut nb)?;
                }
                let mut nc = Block::new();
                for s in continuing.iter() {
                    self.rewrite_micro_stmt(s, region, lane_expr, &mut loop_map, &mut nc)?;
                }
                let nbi = match break_if {
                    Some(b) => Some(self.map_expr(*b, region, lane_expr, &mut loop_map, &mut nc)?),
                    None => None,
                };
                out.push(Statement::Loop { body: nb, continuing: nc, break_if: nbi }, Span::UNDEFINED);
            }
            Statement::Break => out.push(Statement::Break, Span::UNDEFINED),
            Statement::Continue => out.push(Statement::Continue, Span::UNDEFINED),
            Statement::Store { pointer, value } => {
                let np = self.map_expr(*pointer, region, lane_expr, local_map, out)?;
                let nv = self.map_expr(*value, region, lane_expr, local_map, out)?;
                out.push(Statement::Store { pointer: np, value: nv }, Span::UNDEFINED);
            }
            Statement::Atomic { pointer, fun, value, result } => {
                let np = self.map_expr(*pointer, region, lane_expr, local_map, out)?;
                let nv = self.map_expr(*value, region, lane_expr, local_map, out)?;
                let nfun = match *fun {
                    AtomicFunction::Exchange { compare: Some(c) } => {
                        AtomicFunction::Exchange { compare: Some(self.map_expr(c, region, lane_expr, local_map, out)?) }
                    }
                    other => other,
                };
                let nres = match *result {
                    Some(r) => {
                        let nr = self.map_expr(r, region, lane_expr, local_map, out)?;
                        Some(nr)
                    }
                    None => None,
                };
                out.push(Statement::Atomic { pointer: np, fun: nfun, value: nv, result: nres }, Span::UNDEFINED);
                if let (Some(old_r), Some(new_r)) = (*result, nres) {
                    if let Some(&sp_lv) = self.spill_lvs.get(&old_r) {
                        let lv_e = self.new_fn.expressions.append(Expression::LocalVariable(sp_lv), Span::UNDEFINED);
                        let ptr = self.emit_one(Expression::Access { base: lv_e, index: lane_expr }, out);
                        out.push(Statement::Store { pointer: ptr, value: new_r }, Span::UNDEFINED);
                    }
                }
            }
            Statement::Call { function, arguments, result } => {
                let mut nargs = Vec::with_capacity(arguments.len() + 1);
                for &a in arguments {
                    nargs.push(self.map_expr(a, region, lane_expr, local_map, out)?);
                }
                if self.priv_lane_fns.contains(function) {
                    nargs.push(lane_expr);
                }
                let nres = match *result {
                    Some(r) => Some(self.map_expr(r, region, lane_expr, local_map, out)?),
                    None => None,
                };
                out.push(Statement::Call { function: *function, arguments: nargs, result: nres }, Span::UNDEFINED);
                if let (Some(old_r), Some(new_r)) = (*result, nres) {
                    if let Some(&sp_lv) = self.spill_lvs.get(&old_r) {
                        let lv_e = self.new_fn.expressions.append(Expression::LocalVariable(sp_lv), Span::UNDEFINED);
                        let ptr = self.emit_one(Expression::Access { base: lv_e, index: lane_expr }, out);
                        out.push(Statement::Store { pointer: ptr, value: new_r }, Span::UNDEFINED);
                    }
                }
            }
            _ => return Err("barrier coarsening unsupported micro-region statement".to_string()),
        }
        Ok(())
    }

    fn flush_micro(&mut self, run: &[&Statement], out: &mut Block) -> Result<(), String> {
        if run.is_empty() {
            return Ok(());
        }
        let region = self.next_reg();
        let _ = self.vi_lv;
        let _ = self.factor;
        out.push(Statement::Store { pointer: self.vi_ptr, value: self.c0 }, Span::UNDEFINED);

        let mut loop_body = Block::new();
        let vi_val = self.emit_one(Expression::Load { pointer: self.vi_ptr }, &mut loop_body);
        let cond = self.emit_one(
            Expression::Binary { op: BinaryOperator::GreaterEqual, left: vi_val, right: self.c_factor },
            &mut loop_body,
        );
        let mut brk = Block::new();
        brk.push(Statement::Break, Span::UNDEFINED);
        loop_body.push(Statement::If { condition: cond, accept: brk, reject: Block::new() }, Span::UNDEFINED);

        let mut local_map: HashMap<Handle<Expression>, Handle<Expression>> = HashMap::new();
        for &s in run {
            self.rewrite_micro_stmt(s, region, vi_val, &mut local_map, &mut loop_body)?;
        }

        let mut continuing = Block::new();
        let cur = self.emit_one(Expression::Load { pointer: self.vi_ptr }, &mut continuing);
        let next = self.emit_one(
            Expression::Binary { op: BinaryOperator::Add, left: cur, right: self.c1 },
            &mut continuing,
        );
        continuing.push(Statement::Store { pointer: self.vi_ptr, value: next }, Span::UNDEFINED);

        out.push(Statement::Loop { body: loop_body, continuing, break_if: None }, Span::UNDEFINED);
        Ok(())
    }

    fn coarsen_block(&mut self, block: &Block, in_barrier_loop: bool) -> Result<Block, String> {
        let mut out = Block::new();
        let mut run: Vec<&Statement> = Vec::new();
        for stmt in block.iter() {
            if !stmt_is_structured(stmt, self.barrier_fns, in_barrier_loop) {
                run.push(stmt);
                continue;
            }
            self.flush_micro(&run, &mut out)?;
            run.clear();
            match stmt {
                Statement::ControlBarrier(b) => out.push(Statement::ControlBarrier(*b), Span::UNDEFINED),
                Statement::MemoryBarrier(b) => out.push(Statement::MemoryBarrier(*b), Span::UNDEFINED),
                Statement::Break => out.push(Statement::Break, Span::UNDEFINED),
                Statement::Continue => out.push(Statement::Continue, Span::UNDEFINED),
                Statement::Return { value } => {
                    if value.is_some() {
                        return Err("barrier coarsening does not support non-void return".to_string());
                    }
                    out.push(Statement::Return { value: None }, Span::UNDEFINED);
                }
                Statement::WorkGroupUniformLoad { pointer, result } => {
                    let region = self.next_reg();
                    let mut lm = HashMap::new();
                    let np = self.map_expr(*pointer, region, self.c0, &mut lm, &mut out)?;
                    let nr = self.emit_one(self.old_fn.expressions[*result].clone(), &mut out);
                    out.push(Statement::WorkGroupUniformLoad { pointer: np, result: nr }, Span::UNDEFINED);
                    if let Some(&sp_lv) = self.spill_lvs.get(result) {
                        for k in 0..self.factor {
                            let ck = self.new_fn.expressions.append(Expression::Literal(Literal::U32(k)), Span::UNDEFINED);
                            let lv_e = self.new_fn.expressions.append(Expression::LocalVariable(sp_lv), Span::UNDEFINED);
                            let ptr = self.emit_one(Expression::Access { base: lv_e, index: ck }, &mut out);
                            out.push(Statement::Store { pointer: ptr, value: nr }, Span::UNDEFINED);
                        }
                    }
                }
                Statement::Block(b) => {
                    let nb = self.coarsen_block(b, in_barrier_loop)?;
                    out.push(Statement::Block(nb), Span::UNDEFINED);
                }
                Statement::If { condition, accept, reject } => {
                    let region = self.next_reg();
                    let mut lm = HashMap::new();
                    let nc = self.map_expr(*condition, region, self.c0, &mut lm, &mut out)?;
                    let na = self.coarsen_block(accept, in_barrier_loop)?;
                    let nr = self.coarsen_block(reject, in_barrier_loop)?;
                    out.push(Statement::If { condition: nc, accept: na, reject: nr }, Span::UNDEFINED);
                }
                Statement::Switch { selector, cases } => {
                    let region = self.next_reg();
                    let mut lm = HashMap::new();
                    let ns = self.map_expr(*selector, region, self.c0, &mut lm, &mut out)?;
                    let mut ncases = Vec::with_capacity(cases.len());
                    for c in cases {
                        ncases.push(SwitchCase {
                            value: c.value,
                            body: self.coarsen_block(&c.body, in_barrier_loop)?,
                            fall_through: c.fall_through,
                        });
                    }
                    out.push(Statement::Switch { selector: ns, cases: ncases }, Span::UNDEFINED);
                }
                Statement::Loop { body, continuing, break_if } => {
                    let nb = self.coarsen_block(body, true)?;
                    let mut nc = self.coarsen_block(continuing, true)?;
                    let nbi = match break_if {
                        Some(b) => {
                            let region = self.next_reg();
                            let mut lm = HashMap::new();
                            Some(self.map_expr(*b, region, self.c0, &mut lm, &mut nc)?)
                        }
                        None => None,
                    };
                    out.push(Statement::Loop { body: nb, continuing: nc, break_if: nbi }, Span::UNDEFINED);
                }
                Statement::Call { function, arguments, result } => {
                    if result.is_some() {
                        return Err("barrier coarsening only supports void barrier helper calls".to_string());
                    }
                    let region = self.next_reg();
                    let mut lm = HashMap::new();
                    let mut nargs = Vec::with_capacity(arguments.len());
                    for &a in arguments {
                        nargs.push(self.map_expr(a, region, self.c0, &mut lm, &mut out)?);
                    }
                    out.push(
                        Statement::Call { function: *function, arguments: nargs, result: None },
                        Span::UNDEFINED,
                    );
                }
                _ => return Err("barrier coarsening unexpected structured statement".to_string()),
            }
        }
        self.flush_micro(&run, &mut out)?;
        Ok(out)
    }
}

fn fn_uses_any_global_or_fn(
    f: &Function,
    globals: &HashSet<Handle<GlobalVariable>>,
    fns: &HashSet<Handle<Function>>,
) -> bool {
    for (_, e) in f.expressions.iter() {
        if let Expression::GlobalVariable(gv) = *e {
            if globals.contains(&gv) {
                return true;
            }
        }
    }
    fn scan_calls(b: &Block, fns: &HashSet<Handle<Function>>) -> bool {
        for s in b.iter() {
            match s {
                Statement::Call { function, .. } if fns.contains(function) => return true,
                Statement::Block(x) if scan_calls(x, fns) => return true,
                Statement::If { accept, reject, .. } if scan_calls(accept, fns) || scan_calls(reject, fns) => return true,
                Statement::Switch { cases, .. } if cases.iter().any(|c| scan_calls(&c.body, fns)) => return true,
                Statement::Loop { body, continuing, .. } if scan_calls(body, fns) || scan_calls(continuing, fns) => return true,
                _ => {}
            }
        }
        false
    }
    scan_calls(&f.body, fns)
}

fn rewrite_priv_lane_helper(
    old_fn: &Function,
    coarsened_priv: &HashSet<Handle<GlobalVariable>>,
    priv_lane_fns: &HashSet<Handle<Function>>,
    ty_u32: Handle<Type>,
) -> Function {
    let mut nf = old_fn.clone();
    let lane_arg_idx = nf.arguments.len() as u32;
    nf.arguments.push(FunctionArgument {
        name: Some("_vk_lane".into()),
        ty: ty_u32,
        binding: None,
    });
    let lane_expr = nf.expressions.append(Expression::FunctionArgument(lane_arg_idx), Span::UNDEFINED);

    // Replace every Expression::GlobalVariable(priv_g) with Access(GlobalVariable(priv_g), lane_expr) inside a rewritten body.
    struct HelperRew<'a> {
        old_fn: &'a Function,
        nf: Function,
        coarsened_priv: &'a HashSet<Handle<GlobalVariable>>,
        priv_lane_fns: &'a HashSet<Handle<Function>>,
        lane_expr: Handle<Expression>,
    }
    impl<'a> HelperRew<'a> {
        fn emit(&mut self, expr: Expression, out: &mut Block) -> Handle<Expression> {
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
            );
            let h = self.nf.expressions.append(expr, Span::UNDEFINED);
            if needs_emit {
                out.push(Statement::Emit(Range::new_from_bounds(h, h)), Span::UNDEFINED);
            }
            h
        }
        fn map_e(
            &mut self,
            old: Handle<Expression>,
            map: &mut HashMap<Handle<Expression>, Handle<Expression>>,
            out: &mut Block,
        ) -> Handle<Expression> {
            if let Some(&h) = map.get(&old) {
                return h;
            }
            let c = self.old_fn.expressions[old].clone();
            let h = match c {
                Expression::GlobalVariable(gv) if self.coarsened_priv.contains(&gv) => {
                    let b = self.nf.expressions.append(Expression::GlobalVariable(gv), Span::UNDEFINED);
                    self.emit(Expression::Access { base: b, index: self.lane_expr }, out)
                }
                Expression::Compose { ty, components } => {
                    let nc = components.into_iter().map(|x| self.map_e(x, map, out)).collect();
                    self.emit(Expression::Compose { ty, components: nc }, out)
                }
                Expression::Access { base, index } => {
                    let nb = self.map_e(base, map, out);
                    let ni = self.map_e(index, map, out);
                    self.emit(Expression::Access { base: nb, index: ni }, out)
                }
                Expression::AccessIndex { base, index } => {
                    let nb = self.map_e(base, map, out);
                    self.emit(Expression::AccessIndex { base: nb, index }, out)
                }
                Expression::Splat { size, value } => {
                    let nv = self.map_e(value, map, out);
                    self.emit(Expression::Splat { size, value: nv }, out)
                }
                Expression::Swizzle { size, vector, pattern } => {
                    let nv = self.map_e(vector, map, out);
                    self.emit(Expression::Swizzle { size, vector: nv, pattern }, out)
                }
                Expression::Load { pointer } => {
                    let np = self.map_e(pointer, map, out);
                    self.emit(Expression::Load { pointer: np }, out)
                }
                Expression::ArrayLength(p) => {
                    let np = self.map_e(p, map, out);
                    self.emit(Expression::ArrayLength(np), out)
                }
                Expression::Unary { op, expr } => {
                    let ne = self.map_e(expr, map, out);
                    self.emit(Expression::Unary { op, expr: ne }, out)
                }
                Expression::Binary { op, left, right } => {
                    let nl = self.map_e(left, map, out);
                    let nr = self.map_e(right, map, out);
                    self.emit(Expression::Binary { op, left: nl, right: nr }, out)
                }
                Expression::Select { condition, accept, reject } => {
                    let nc = self.map_e(condition, map, out);
                    let na = self.map_e(accept, map, out);
                    let nr = self.map_e(reject, map, out);
                    self.emit(Expression::Select { condition: nc, accept: na, reject: nr }, out)
                }
                Expression::Relational { fun, argument } => {
                    let na = self.map_e(argument, map, out);
                    self.emit(Expression::Relational { fun, argument: na }, out)
                }
                Expression::Math { fun, arg, arg1, arg2, arg3 } => {
                    let a0 = self.map_e(arg, map, out);
                    let a1 = arg1.map(|x| self.map_e(x, map, out));
                    let a2 = arg2.map(|x| self.map_e(x, map, out));
                    let a3 = arg3.map(|x| self.map_e(x, map, out));
                    self.emit(Expression::Math { fun, arg: a0, arg1: a1, arg2: a2, arg3: a3 }, out)
                }
                Expression::As { expr, target } => {
                    let ne = self.map_e(expr, map, out);
                    self.emit(Expression::As { expr: ne, target }, out)
                }
                Expression::Bitcast { expr, ty } => {
                    let ne = self.map_e(expr, map, out);
                    self.emit(Expression::Bitcast { expr: ne, ty }, out)
                }
                other => self.emit(other, out),
            };
            map.insert(old, h);
            h
        }
        fn rew_block(
            &mut self,
            b: &Block,
            map: &mut HashMap<Handle<Expression>, Handle<Expression>>,
        ) -> Block {
            let mut out = Block::new();
            for s in b.iter() {
                match s {
                    Statement::Emit(r) => {
                        for h in r.clone() {
                            let _ = self.map_e(h, map, &mut out);
                        }
                    }
                    Statement::Block(x) => {
                        let mut sub = map.clone();
                        let nx = self.rew_block(x, &mut sub);
                        out.push(Statement::Block(nx), Span::UNDEFINED);
                    }
                    Statement::If { condition, accept, reject } => {
                        let nc = self.map_e(*condition, map, &mut out);
                        let mut am = map.clone();
                        let na = self.rew_block(accept, &mut am);
                        let mut rm = map.clone();
                        let nr = self.rew_block(reject, &mut rm);
                        out.push(Statement::If { condition: nc, accept: na, reject: nr }, Span::UNDEFINED);
                    }
                    Statement::Switch { selector, cases } => {
                        let ns = self.map_e(*selector, map, &mut out);
                        let ncases = cases
                            .iter()
                            .map(|c| {
                                let mut cm = map.clone();
                                SwitchCase {
                                    value: c.value,
                                    body: self.rew_block(&c.body, &mut cm),
                                    fall_through: c.fall_through,
                                }
                            })
                            .collect();
                        out.push(Statement::Switch { selector: ns, cases: ncases }, Span::UNDEFINED);
                    }
                    Statement::Loop { body, continuing, break_if } => {
                        let mut lm = map.clone();
                        let nb = self.rew_block(body, &mut lm);
                        let mut nc = self.rew_block(continuing, &mut lm);
                        let nbi = break_if.map(|x| self.map_e(x, &mut lm, &mut nc));
                        out.push(Statement::Loop { body: nb, continuing: nc, break_if: nbi }, Span::UNDEFINED);
                    }
                    Statement::Break => out.push(Statement::Break, Span::UNDEFINED),
                    Statement::Continue => out.push(Statement::Continue, Span::UNDEFINED),
                    Statement::Return { value } => {
                        let nv = value.map(|x| self.map_e(x, map, &mut out));
                        out.push(Statement::Return { value: nv }, Span::UNDEFINED);
                    }
                    Statement::Store { pointer, value } => {
                        let np = self.map_e(*pointer, map, &mut out);
                        let nv = self.map_e(*value, map, &mut out);
                        out.push(Statement::Store { pointer: np, value: nv }, Span::UNDEFINED);
                    }
                    Statement::Atomic { pointer, fun, value, result } => {
                        let np = self.map_e(*pointer, map, &mut out);
                        let nv = self.map_e(*value, map, &mut out);
                        let nfun = match *fun {
                            AtomicFunction::Exchange { compare: Some(c) } => {
                                AtomicFunction::Exchange { compare: Some(self.map_e(c, map, &mut out)) }
                            }
                            other => other,
                        };
                        let nres = result.map(|r| self.map_e(r, map, &mut out));
                        out.push(Statement::Atomic { pointer: np, fun: nfun, value: nv, result: nres }, Span::UNDEFINED);
                    }
                    Statement::Call { function, arguments, result } => {
                        let mut nargs: Vec<_> = arguments.iter().map(|&a| self.map_e(a, map, &mut out)).collect();
                        if self.priv_lane_fns.contains(function) {
                            nargs.push(self.lane_expr);
                        }
                        let nres = result.map(|r| self.map_e(r, map, &mut out));
                        out.push(Statement::Call { function: *function, arguments: nargs, result: nres }, Span::UNDEFINED);
                    }
                    _ => {}
                }
            }
            out
        }
    }
    let mut base_nf = Function {
        name: nf.name,
        arguments: nf.arguments,
        result: nf.result,
        local_variables: nf.local_variables,
        ..Default::default()
    };
    let lane_e = base_nf.expressions.append(Expression::FunctionArgument(lane_arg_idx), Span::UNDEFINED);
    let _ = lane_expr;
    let mut rew = HelperRew {
        old_fn,
        nf: base_nf,
        coarsened_priv,
        priv_lane_fns,
        lane_expr: lane_e,
    };
    let mut top_map = HashMap::new();
    let body = rew.rew_block(&old_fn.body, &mut top_map);
    let mut out_fn = rew.nf;
    out_fn.body = body;
    out_fn
}

fn coarsen_single_barrier_fn(
    old_fn: &Function,
    func_info: &FunctionInfo,
    types: &mut naga::UniqueArena<Type>,
    global_exprs: &mut naga::Arena<Expression>,
    barrier_fns: &HashSet<Handle<Function>>,
    coarsened_priv: &HashSet<Handle<GlobalVariable>>,
    priv_lane_fns: &HashSet<Handle<Function>>,
    factor: u32,
    ty_u32: Handle<Type>,
) -> Result<Function, String> {
    if old_fn.result.is_some() {
        return Err("barrier coarsening only supports void barrier functions".to_string());
    }
    let (def_region, spilled) = {
        let mut scan = RegionScan {
            func: old_fn,
            func_info,
            types,
            barrier_fns,
            next_region: 1,
            def_region: HashMap::new(),
            spilled: HashSet::new(),
        };
        scan.scan_block(&old_fn.body, false);
        (scan.def_region, scan.spilled)
    };

    let mut new_fn = Function {
        name: old_fn.name.clone(),
        arguments: old_fn.arguments.clone(),
        ..Default::default()
    };

    // Promote every original LocalVariable T -> array<T, factor>.
    for (_, lv) in old_fn.local_variables.iter() {
        let arr_ty = make_array_ty(types, lv.ty, factor);
        let new_init = lv.init.map(|init_e| {
            global_exprs.append(
                Expression::Compose { ty: arr_ty, components: vec![init_e; factor as usize] },
                Span::UNDEFINED,
            )
        });
        new_fn.local_variables.append(
            LocalVariable { name: lv.name.clone(), ty: arr_ty, init: new_init },
            Span::UNDEFINED,
        );
    }

    // Allocate spill LocalVariables `array<T, factor>` for every cross-region SSA value.
    let mut spill_handles: Vec<Handle<Expression>> = spilled.iter().copied().collect();
    spill_handles.sort_by_key(|h| h.index());
    let mut spill_lvs: HashMap<Handle<Expression>, Handle<LocalVariable>> = HashMap::new();
    for (idx, h) in spill_handles.into_iter().enumerate() {
        let ty_h = match func_info[h].ty {
            naga::proc::TypeResolution::Handle(th) => th,
            naga::proc::TypeResolution::Value(ref inner) => add_ty(types, inner.clone(), None),
        };
        let arr_ty = make_array_ty(types, ty_h, factor);
        let lv = new_fn.local_variables.append(
            LocalVariable { name: Some(format!("_vk_sp_{idx}")), ty: arr_ty, init: None },
            Span::UNDEFINED,
        );
        spill_lvs.insert(h, lv);
    }

    let vi_lv = new_fn.local_variables.append(
        LocalVariable { name: Some("_vk_vi".into()), ty: ty_u32, init: None },
        Span::UNDEFINED,
    );
    let c0 = new_fn.expressions.append(Expression::Literal(Literal::U32(0)), Span::UNDEFINED);
    let c1 = new_fn.expressions.append(Expression::Literal(Literal::U32(1)), Span::UNDEFINED);
    let c_factor = new_fn.expressions.append(Expression::Literal(Literal::U32(factor)), Span::UNDEFINED);
    let vi_ptr = new_fn.expressions.append(Expression::LocalVariable(vi_lv), Span::UNDEFINED);

    let mut coarsener = CoarsenFn {
        old_fn,
        new_fn,
        barrier_fns,
        coarsened_priv,
        priv_lane_fns,
        def_region: &def_region,
        spill_lvs: &spill_lvs,
        vi_lv,
        factor,
        next_region: 1,
        c0,
        c1,
        c_factor,
        vi_ptr,
    };
    let body = coarsener.coarsen_block(&old_fn.body, false)?;
    let mut nf = coarsener.new_fn;
    nf.body = body;
    Ok(nf)
}

/// Folds a barrier/shared-memory compute shader from `orig_dim` → `phys_dim` along `axis` (`factor = orig_dim / phys_dim`).
/// Requires `module` to have already passed `Validator::validate(&module)` producing `pre_info`.
pub fn fold_barrier_wg(
    module: &mut Module,
    pre_info: &ModuleInfo,
    ep_idx: usize,
    axis: usize,
    orig_dim: u32,
    phys_dim: u32,
) -> Result<(), String> {
    let factor = orig_dim / phys_dim;
    if factor <= 1 || factor > 8 || orig_dim % phys_dim != 0 {
        return Err(format!("barrier coarsening unsupported factor {orig_dim}/{phys_dim}"));
    }

    let ty_u32 = add_ty(&mut module.types, TypeInner::Scalar(Scalar::U32), None);
    let ty_vec3_u32 = add_ty(
        &mut module.types,
        TypeInner::Vector { size: VectorSize::Tri, scalar: Scalar::U32 },
        None,
    );

    // 1. Identify which regular functions contain barriers (transitively).
    let mut barrier_fns: HashSet<Handle<Function>> = HashSet::new();
    loop {
        let mut changed = false;
        for (h, f) in module.functions.iter() {
            if !barrier_fns.contains(&h) && block_has_barrier(&f.body, &barrier_fns) {
                barrier_fns.insert(h);
                changed = true;
            }
        }
        if !changed {
            break;
        }
    }

    // 2. Inspect entry point: detect Spirv-front's standard pattern where `ep.function` copies BuiltIn args
    //    into `var<private>` globals and calls a single 0-arg helper (or has inline statements).
    let ep_fn = &module.entry_points[ep_idx].function;
    let mut uniform_priv_gvs: HashSet<Handle<GlobalVariable>> = HashSet::new();
    let mut builtin_priv_map: HashMap<Handle<GlobalVariable>, BuiltIn> = HashMap::new();
    for stmt in ep_fn.body.iter() {
        if let Statement::Store { pointer, value } = stmt {
            if let (Expression::GlobalVariable(gv), Expression::FunctionArgument(arg_i)) =
                (&ep_fn.expressions[*pointer], &ep_fn.expressions[*value])
            {
                if module.global_variables[*gv].space == AddressSpace::Private {
                    if let Some(naga::Binding::BuiltIn(bi)) = ep_fn.arguments.get(*arg_i as usize).and_then(|a| a.binding.as_ref()) {
                        builtin_priv_map.insert(*gv, *bi);
                        if matches!(bi, BuiltIn::WorkGroupId | BuiltIn::NumWorkGroups) {
                            uniform_priv_gvs.insert(*gv);
                        }
                    }
                }
            }
        }
    }

    // Verify entry point only does builtin-to-private stores + a single void call into a barrier function
    // (accepting uniform BuiltIn arguments promoted by `promote_uniform_builtin_privates`).
    let mut entry_target_fn: Option<Handle<Function>> = None;
    let mut target_call_arg_builtins: Vec<BuiltIn> = Vec::new();
    for stmt in ep_fn.body.iter() {
        match stmt {
            Statement::Store { pointer, value } => {
                if let (Expression::GlobalVariable(gv), Expression::FunctionArgument(_)) =
                    (&ep_fn.expressions[*pointer], &ep_fn.expressions[*value])
                {
                    if builtin_priv_map.contains_key(gv) {
                        continue;
                    }
                }
                return Err("barrier coarsening: entry point contains non-builtin store".to_string());
            }
            Statement::Call { function, arguments, result } if result.is_none() => {
                if entry_target_fn.is_some() {
                    return Err("barrier coarsening: entry point has multiple calls".to_string());
                }
                for &a in arguments {
                    if let Expression::FunctionArgument(arg_i) = ep_fn.expressions[a] {
                        if let Some(naga::Binding::BuiltIn(bi)) =
                            ep_fn.arguments.get(arg_i as usize).and_then(|arg| arg.binding.as_ref())
                        {
                            if matches!(bi, BuiltIn::WorkGroupId | BuiltIn::NumWorkGroups) {
                                target_call_arg_builtins.push(*bi);
                                continue;
                            }
                        }
                    }
                    return Err("barrier coarsening: entry point call passes non-uniform argument".to_string());
                }
                entry_target_fn = Some(*function);
            }
            Statement::Return { value: None } => {}
            _ => return Err("barrier coarsening: unexpected statement in entry point wrapper".to_string()),
        }
    }
    let target_fn = entry_target_fn.ok_or("barrier coarsening: entry point does not call inner function")?;
    if !barrier_fns.contains(&target_fn) {
        return Err("barrier coarsening: inner function has no barriers".to_string());
    }

    // 3. Coarsen all actively referenced non-uniform `AddressSpace::Private` global variables to `array<T, factor>`.
    let mut used_priv_gvs: HashSet<Handle<GlobalVariable>> = HashSet::new();
    for (_, f) in module.functions.iter() {
        for (_, e) in f.expressions.iter() {
            if let Expression::GlobalVariable(gv) = *e {
                used_priv_gvs.insert(gv);
            }
        }
    }
    for (_, e) in module.entry_points[ep_idx].function.expressions.iter() {
        if let Expression::GlobalVariable(gv) = *e {
            used_priv_gvs.insert(gv);
        }
    }
    let mut coarsened_priv: HashSet<Handle<GlobalVariable>> = HashSet::new();
    for (h, gv) in module.global_variables.iter_mut() {
        if gv.space == AddressSpace::Private && !uniform_priv_gvs.contains(&h) && used_priv_gvs.contains(&h) {
            let arr_ty = make_array_ty(&mut module.types, gv.ty, factor);
            gv.ty = arr_ty;
            if let Some(init_e) = gv.init {
                let comp = module.global_expressions.append(
                    Expression::Compose { ty: arr_ty, components: vec![init_e; factor as usize] },
                    Span::UNDEFINED,
                );
                gv.init = Some(comp);
            }
            coarsened_priv.insert(h);
        }
    }

    // 4. Find non-barrier helper functions that touch coarsened_priv (transitively) so they receive `_vk_lane: u32`.
    let mut priv_lane_fns: HashSet<Handle<Function>> = HashSet::new();
    loop {
        let mut changed = false;
        for (h, f) in module.functions.iter() {
            if !barrier_fns.contains(&h)
                && !priv_lane_fns.contains(&h)
                && fn_uses_any_global_or_fn(f, &coarsened_priv, &priv_lane_fns)
            {
                priv_lane_fns.insert(h);
                changed = true;
            }
        }
        if !changed {
            break;
        }
    }

    // 5. Rewrite functions: barrier_fns get barrier-region coarsening; priv_lane_fns get `_vk_lane` arg.
    let old_fns: Vec<(Handle<Function>, Function)> = module
        .functions
        .iter()
        .map(|(h, f)| (h, f.clone()))
        .collect();
    for (h, old_f) in old_fns {
        if barrier_fns.contains(&h) {
            let nf = coarsen_single_barrier_fn(
                &old_f,
                &pre_info[h],
                &mut module.types,
                &mut module.global_expressions,
                &barrier_fns,
                &coarsened_priv,
                &priv_lane_fns,
                factor,
                ty_u32,
            )?;
            module.functions[h] = nf;
        } else if priv_lane_fns.contains(&h) {
            let nf = rewrite_priv_lane_helper(&old_f, &coarsened_priv, &priv_lane_fns, ty_u32);
            module.functions[h] = nf;
        }
    }

    // 6. Rebuild entry point wrapper to populate uniform privates + per-lane builtin arrays `[0..factor]`, then call target_fn(...).
    let orig_args = module.entry_points[ep_idx].function.arguments.clone();
    let mut wrap = Function {
        name: Some(module.entry_points[ep_idx].name.clone()),
        ..Default::default()
    };
    let mut need_wg_id = false;
    let mut need_lid = false;
    for (_, bi) in &builtin_priv_map {
        if matches!(bi, BuiltIn::GlobalInvocationId | BuiltIn::LocalInvocationId | BuiltIn::LocalInvocationIndex) {
            need_lid = true;
        }
        if matches!(bi, BuiltIn::GlobalInvocationId) {
            need_wg_id = true;
        }
    }
    let mut bi_to_arg: HashMap<BuiltIn, u32> = HashMap::new();
    for a in &orig_args {
        let idx = wrap.arguments.len() as u32;
        if let Some(naga::Binding::BuiltIn(bi)) = a.binding {
            bi_to_arg.insert(bi, idx);
        }
        wrap.arguments.push(a.clone());
    }
    if need_wg_id && !bi_to_arg.contains_key(&BuiltIn::WorkGroupId) {
        let idx = wrap.arguments.len() as u32;
        wrap.arguments.push(FunctionArgument {
            name: Some("_vk_wg_id".into()),
            ty: ty_vec3_u32,
            binding: Some(naga::Binding::BuiltIn(BuiltIn::WorkGroupId)),
        });
        bi_to_arg.insert(BuiltIn::WorkGroupId, idx);
    }
    if need_lid && !bi_to_arg.contains_key(&BuiltIn::LocalInvocationId) {
        let idx = wrap.arguments.len() as u32;
        wrap.arguments.push(FunctionArgument {
            name: Some("_vk_lid".into()),
            ty: ty_vec3_u32,
            binding: Some(naga::Binding::BuiltIn(BuiltIn::LocalInvocationId)),
        });
        bi_to_arg.insert(BuiltIn::LocalInvocationId, idx);
    }

    // Store uniform builtins directly (if any remained unpromoted).
    let mut sorted_priv: Vec<(Handle<GlobalVariable>, BuiltIn)> = builtin_priv_map.into_iter().collect();
    sorted_priv.sort_by_key(|(h, _)| h.index());
    for &(gv, bi) in &sorted_priv {
        if uniform_priv_gvs.contains(&gv) {
            if let Some(&arg_i) = bi_to_arg.get(&bi) {
                let ptr = wrap.expressions.append(Expression::GlobalVariable(gv), Span::UNDEFINED);
                let val = wrap.expressions.append(Expression::FunctionArgument(arg_i), Span::UNDEFINED);
                wrap.body.push(Statement::Store { pointer: ptr, value: val }, Span::UNDEFINED);
            }
        }
    }

    // Populate per-lane builtin arrays for k in 0..factor.
    let c_phys = wrap.expressions.append(Expression::Literal(Literal::U32(phys_dim)), Span::UNDEFINED);
    let c_orig = wrap.expressions.append(Expression::Literal(Literal::U32(orig_dim)), Span::UNDEFINED);
    for k in 0..factor {
        let ck = wrap.expressions.append(Expression::Literal(Literal::U32(k)), Span::UNDEFINED);
        for &(gv, bi) in &sorted_priv {
            if uniform_priv_gvs.contains(&gv) {
                continue;
            }
            let gv_e = wrap.expressions.append(Expression::GlobalVariable(gv), Span::UNDEFINED);
            let slot_ptr = wrap.expressions.append(Expression::Access { base: gv_e, index: ck }, Span::UNDEFINED);
            wrap.body.push(Statement::Emit(Range::new_from_bounds(slot_ptr, slot_ptr)), Span::UNDEFINED);
            match bi {
                BuiltIn::LocalInvocationId => {
                    let lid_e = wrap.expressions.append(Expression::FunctionArgument(bi_to_arg[&BuiltIn::LocalInvocationId]), Span::UNDEFINED);
                    let l0 = wrap.expressions.append(Expression::AccessIndex { base: lid_e, index: 0 }, Span::UNDEFINED);
                    let l1 = wrap.expressions.append(Expression::AccessIndex { base: lid_e, index: 1 }, Span::UNDEFINED);
                    let l2 = wrap.expressions.append(Expression::AccessIndex { base: lid_e, index: 2 }, Span::UNDEFINED);
                    let mut comps = [l0, l1, l2];
                    let step = wrap.expressions.append(Expression::Binary { op: BinaryOperator::Multiply, left: ck, right: c_phys }, Span::UNDEFINED);
                    let va = wrap.expressions.append(Expression::Binary { op: BinaryOperator::Add, left: comps[axis], right: step }, Span::UNDEFINED);
                    comps[axis] = va;
                    let v = wrap.expressions.append(Expression::Compose { ty: ty_vec3_u32, components: comps.to_vec() }, Span::UNDEFINED);
                    wrap.body.push(Statement::Emit(Range::new_from_bounds(l0, v)), Span::UNDEFINED);
                    wrap.body.push(Statement::Store { pointer: slot_ptr, value: v }, Span::UNDEFINED);
                }
                BuiltIn::GlobalInvocationId => {
                    let wg_e = wrap.expressions.append(Expression::FunctionArgument(bi_to_arg[&BuiltIn::WorkGroupId]), Span::UNDEFINED);
                    let lid_e = wrap.expressions.append(Expression::FunctionArgument(bi_to_arg[&BuiltIn::LocalInvocationId]), Span::UNDEFINED);
                    let orig_gid = wrap.expressions.append(Expression::FunctionArgument(bi_to_arg[&BuiltIn::GlobalInvocationId]), Span::UNDEFINED);
                    let g0 = wrap.expressions.append(Expression::AccessIndex { base: orig_gid, index: 0 }, Span::UNDEFINED);
                    let g1 = wrap.expressions.append(Expression::AccessIndex { base: orig_gid, index: 1 }, Span::UNDEFINED);
                    let g2 = wrap.expressions.append(Expression::AccessIndex { base: orig_gid, index: 2 }, Span::UNDEFINED);
                    let wga = wrap.expressions.append(Expression::AccessIndex { base: wg_e, index: axis as u32 }, Span::UNDEFINED);
                    let la = wrap.expressions.append(Expression::AccessIndex { base: lid_e, index: axis as u32 }, Span::UNDEFINED);
                    let base_a = wrap.expressions.append(Expression::Binary { op: BinaryOperator::Multiply, left: wga, right: c_orig }, Span::UNDEFINED);
                    let step = wrap.expressions.append(Expression::Binary { op: BinaryOperator::Multiply, left: ck, right: c_phys }, Span::UNDEFINED);
                    let vla = wrap.expressions.append(Expression::Binary { op: BinaryOperator::Add, left: la, right: step }, Span::UNDEFINED);
                    let vga = wrap.expressions.append(Expression::Binary { op: BinaryOperator::Add, left: base_a, right: vla }, Span::UNDEFINED);
                    let mut comps = [g0, g1, g2];
                    comps[axis] = vga;
                    let v = wrap.expressions.append(Expression::Compose { ty: ty_vec3_u32, components: comps.to_vec() }, Span::UNDEFINED);
                    wrap.body.push(Statement::Emit(Range::new_from_bounds(g0, v)), Span::UNDEFINED);
                    wrap.body.push(Statement::Store { pointer: slot_ptr, value: v }, Span::UNDEFINED);
                }
                BuiltIn::LocalInvocationIndex => {
                    let lid_e = wrap.expressions.append(Expression::FunctionArgument(bi_to_arg[&BuiltIn::LocalInvocationId]), Span::UNDEFINED);
                    let la = wrap.expressions.append(Expression::AccessIndex { base: lid_e, index: axis as u32 }, Span::UNDEFINED);
                    let step = wrap.expressions.append(Expression::Binary { op: BinaryOperator::Multiply, left: ck, right: c_phys }, Span::UNDEFINED);
                    let vla = wrap.expressions.append(Expression::Binary { op: BinaryOperator::Add, left: la, right: step }, Span::UNDEFINED);
                    wrap.body.push(Statement::Emit(Range::new_from_bounds(la, vla)), Span::UNDEFINED);
                    wrap.body.push(Statement::Store { pointer: slot_ptr, value: vla }, Span::UNDEFINED);
                }
                _ => {
                    if let Some(&arg_i) = bi_to_arg.get(&bi) {
                        let val = wrap.expressions.append(Expression::FunctionArgument(arg_i), Span::UNDEFINED);
                        wrap.body.push(Statement::Store { pointer: slot_ptr, value: val }, Span::UNDEFINED);
                    }
                }
            }
        }
    }

    let mut call_args = Vec::with_capacity(target_call_arg_builtins.len());
    for bi in target_call_arg_builtins {
        let arg_i = bi_to_arg[&bi];
        call_args.push(wrap.expressions.append(Expression::FunctionArgument(arg_i), Span::UNDEFINED));
    }
    wrap.body.push(
        Statement::Call { function: target_fn, arguments: call_args, result: None },
        Span::UNDEFINED,
    );

    let mut phys_wg = [1u32; 3];
    phys_wg[axis] = phys_dim;
    module.entry_points[ep_idx].function = wrap;
    module.entry_points[ep_idx].workgroup_size = phys_wg;
    Ok(())
}

/* ==================== Uniform Builtin var<private> Promotion ==================== */
// WebGPU / Tint uniformity analysis conservatively treats every read from module-scope `var<private>`
// as potentially non-uniform. Because `naga::front::spv` copies `@builtin(workgroup_id)` and
// `@builtin(num_workgroups)` into `var<private>` globals in the entry point, any compute shader that
// calls `workgroupBarrier()` inside control flow depending on `gl_WorkGroupID` / `gl_NumWorkGroups`
// fails Tint uniformity validation unless those read-only uniform builtins are passed as function parameters.

fn compute_derived_ptrs(
    f: &Function,
    cands: &HashSet<Handle<GlobalVariable>>,
) -> (HashMap<Handle<Expression>, Handle<GlobalVariable>>, HashSet<Handle<GlobalVariable>>) {
    let mut derived: HashMap<Handle<Expression>, Handle<GlobalVariable>> = HashMap::new();
    let mut bad: HashSet<Handle<GlobalVariable>> = HashSet::new();
    for (h, e) in f.expressions.iter() {
        match *e {
            Expression::GlobalVariable(gv) if cands.contains(&gv) => {
                derived.insert(h, gv);
            }
            Expression::AccessIndex { base, .. } => {
                if let Some(&gv) = derived.get(&base) {
                    derived.insert(h, gv);
                }
            }
            Expression::Access { base, index } => {
                if let Some(&gv) = derived.get(&index) {
                    bad.insert(gv);
                }
                if let Some(&gv) = derived.get(&base) {
                    derived.insert(h, gv);
                }
            }
            Expression::Load { pointer } => {
                // Reading a value from a derived pointer is valid; the loaded result is a plain value.
                let _ = pointer;
            }
            ref other => {
                visit_expr_children(other, |c| {
                    if let Some(&gv) = derived.get(&c) {
                        bad.insert(gv);
                    }
                });
            }
        }
    }
    (derived, bad)
}

fn check_stmts_for_ptr_misuse(
    block: &Block,
    derived: &HashMap<Handle<Expression>, Handle<GlobalVariable>>,
    skip_top_stores: Option<&HashSet<usize>>,
    bad: &mut HashSet<Handle<GlobalVariable>>,
) {
    let note = |e: Handle<Expression>, bad: &mut HashSet<Handle<GlobalVariable>>| {
        if let Some(&gv) = derived.get(&e) {
            bad.insert(gv);
        }
    };
    for (idx, stmt) in block.iter().enumerate() {
        match stmt {
            Statement::Block(b) => check_stmts_for_ptr_misuse(b, derived, None, bad),
            Statement::If { condition, accept, reject } => {
                note(*condition, bad);
                check_stmts_for_ptr_misuse(accept, derived, None, bad);
                check_stmts_for_ptr_misuse(reject, derived, None, bad);
            }
            Statement::Switch { selector, cases } => {
                note(*selector, bad);
                for c in cases {
                    check_stmts_for_ptr_misuse(&c.body, derived, None, bad);
                }
            }
            Statement::Loop { body, continuing, break_if } => {
                check_stmts_for_ptr_misuse(body, derived, None, bad);
                check_stmts_for_ptr_misuse(continuing, derived, None, bad);
                if let Some(bi) = break_if {
                    note(*bi, bad);
                }
            }
            Statement::Return { value } => {
                if let Some(v) = value {
                    note(*v, bad);
                }
            }
            Statement::Store { pointer, value } => {
                if skip_top_stores.map_or(false, |s| s.contains(&idx)) {
                    note(*value, bad);
                } else {
                    note(*pointer, bad);
                    note(*value, bad);
                }
            }
            Statement::Atomic { pointer, fun, value, .. } => {
                note(*pointer, bad);
                note(*value, bad);
                if let AtomicFunction::Exchange { compare: Some(c) } = *fun {
                    note(c, bad);
                }
            }
            Statement::WorkGroupUniformLoad { pointer, .. } => note(*pointer, bad),
            Statement::Call { arguments, .. } => {
                for &a in arguments {
                    note(a, bad);
                }
            }
            Statement::SubgroupBallot { predicate, .. } => {
                if let Some(p) = predicate {
                    note(*p, bad);
                }
            }
            Statement::SubgroupCollectiveOperation { argument, .. } => note(*argument, bad),
            Statement::SubgroupGather { mode, argument, .. } => {
                note(*argument, bad);
                match *mode {
                    naga::GatherMode::Broadcast(i)
                    | naga::GatherMode::Shuffle(i)
                    | naga::GatherMode::ShuffleDown(i)
                    | naga::GatherMode::ShuffleUp(i)
                    | naga::GatherMode::ShuffleXor(i)
                    | naga::GatherMode::QuadBroadcast(i) => note(i, bad),
                    _ => {}
                }
            }
            _ => {}
        }
    }
}

pub fn promote_uniform_builtin_privates(module: &mut Module) {
    if module.entry_points.is_empty() {
        return;
    }
    let ep_fn = &module.entry_points[0].function;

    // 1. Identify candidate `var<private>` globals initialized once at top-level of `ep_fn` from WorkGroupId / NumWorkGroups.
    let mut cand_info: HashMap<Handle<GlobalVariable>, (u32, BuiltIn, usize)> = HashMap::new();
    let mut dup_gvs: HashSet<Handle<GlobalVariable>> = HashSet::new();
    for (idx, stmt) in ep_fn.body.iter().enumerate() {
        if let Statement::Store { pointer, value } = stmt {
            if let (Expression::GlobalVariable(gv), Expression::FunctionArgument(arg_i)) =
                (&ep_fn.expressions[*pointer], &ep_fn.expressions[*value])
            {
                let g = &module.global_variables[*gv];
                if g.space == AddressSpace::Private && g.init.is_none() {
                    if let Some(naga::Binding::BuiltIn(bi)) =
                        ep_fn.arguments.get(*arg_i as usize).and_then(|a| a.binding.as_ref())
                    {
                        if matches!(bi, BuiltIn::WorkGroupId | BuiltIn::NumWorkGroups) {
                            if cand_info.contains_key(gv) {
                                dup_gvs.insert(*gv);
                            } else {
                                cand_info.insert(*gv, (*arg_i, *bi, idx));
                            }
                        }
                    }
                }
            }
        }
    }
    for gv in &dup_gvs {
        cand_info.remove(gv);
    }
    if cand_info.is_empty() {
        return;
    }

    let mut cands: HashSet<Handle<GlobalVariable>> = cand_info.keys().copied().collect();
    let mut bad: HashSet<Handle<GlobalVariable>> = HashSet::new();
    let ep_skip_stores: HashSet<usize> = cand_info.values().map(|&(_, _, idx)| idx).collect();
    {
        let (derived, b) = compute_derived_ptrs(ep_fn, &cands);
        bad.extend(b);
        check_stmts_for_ptr_misuse(&ep_fn.body, &derived, Some(&ep_skip_stores), &mut bad);
    }
    for (_, f) in module.functions.iter() {
        let (derived, b) = compute_derived_ptrs(f, &cands);
        bad.extend(b);
        check_stmts_for_ptr_misuse(&f.body, &derived, None, &mut bad);
    }
    for gv in bad {
        cands.remove(&gv);
        cand_info.remove(&gv);
    }
    if cands.is_empty() {
        return;
    }

    // 2. Compute transitive set of promoted globals needed by each function in `module.functions`.
    let mut needs_set: HashMap<Handle<Function>, HashSet<Handle<GlobalVariable>>> = HashMap::new();
    for (h, f) in module.functions.iter() {
        let mut s = HashSet::new();
        for (_, e) in f.expressions.iter() {
            if let Expression::GlobalVariable(gv) = *e {
                if cands.contains(&gv) {
                    s.insert(gv);
                }
            }
        }
        needs_set.insert(h, s);
    }
    fn collect_calls(block: &Block, out: &mut Vec<Handle<Function>>) {
        for s in block.iter() {
            match s {
                Statement::Call { function, .. } => out.push(*function),
                Statement::Block(b) => collect_calls(b, out),
                Statement::If { accept, reject, .. } => {
                    collect_calls(accept, out);
                    collect_calls(reject, out);
                }
                Statement::Switch { cases, .. } => {
                    for c in cases {
                        collect_calls(&c.body, out);
                    }
                }
                Statement::Loop { body, continuing, .. } => {
                    collect_calls(body, out);
                    collect_calls(continuing, out);
                }
                _ => {}
            }
        }
    }
    loop {
        let mut changed = false;
        let handles: Vec<Handle<Function>> = module.functions.iter().map(|(h, _)| h).collect();
        for h in handles {
            let mut callees = Vec::new();
            collect_calls(&module.functions[h].body, &mut callees);
            let mut add = Vec::new();
            for c in callees {
                if let Some(cs) = needs_set.get(&c) {
                    for &gv in cs {
                        if !needs_set[&h].contains(&gv) {
                            add.push(gv);
                        }
                    }
                }
            }
            if !add.is_empty() {
                let entry = needs_set.get_mut(&h).unwrap();
                for gv in add {
                    entry.insert(gv);
                }
                changed = true;
            }
        }
        if !changed {
            break;
        }
    }
    let mut needs_vec: HashMap<Handle<Function>, Vec<Handle<GlobalVariable>>> = HashMap::new();
    for (h, s) in needs_set {
        let mut v: Vec<Handle<GlobalVariable>> = s.into_iter().collect();
        v.sort_by_key(|g| g.index());
        needs_vec.insert(h, v);
    }

    // 3. Function rewriter substituting promoted `var<private>` loads with uniform `FunctionArgument` values.
    struct PromoRew<'a> {
        old_fn: &'a Function,
        nf: Function,
        derived: &'a HashMap<Handle<Expression>, Handle<GlobalVariable>>,
        gv_to_arg: &'a HashMap<Handle<GlobalVariable>, u32>,
        callee_needs: &'a HashMap<Handle<Function>, Vec<Handle<GlobalVariable>>>,
        drop_top_stores: Option<&'a HashSet<usize>>,
    }
    impl<'a> PromoRew<'a> {
        fn emit(&mut self, expr: Expression, out: &mut Block) -> Handle<Expression> {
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
            let h = self.nf.expressions.append(expr, Span::UNDEFINED);
            if needs_emit {
                out.push(Statement::Emit(Range::new_from_bounds(h, h)), Span::UNDEFINED);
            }
            h
        }
        fn map_e(
            &mut self,
            old: Handle<Expression>,
            map: &mut HashMap<Handle<Expression>, Handle<Expression>>,
            out: &mut Block,
        ) -> Handle<Expression> {
            if let Some(&h) = map.get(&old) {
                return h;
            }
            let c = self.old_fn.expressions[old].clone();
            let h = match c {
                Expression::GlobalVariable(gv) => {
                    if let Some(&arg_i) = self.gv_to_arg.get(&gv) {
                        self.nf.expressions.append(Expression::FunctionArgument(arg_i), Span::UNDEFINED)
                    } else {
                        self.nf.expressions.append(Expression::GlobalVariable(gv), Span::UNDEFINED)
                    }
                }
                Expression::Load { pointer } => {
                    if self.derived.contains_key(&pointer) {
                        // Pointer was promoted to a plain value; return the value directly without Load.
                        self.map_e(pointer, map, out)
                    } else {
                        let np = self.map_e(pointer, map, out);
                        self.emit(Expression::Load { pointer: np }, out)
                    }
                }
                Expression::Compose { ty, components } => {
                    let nc = components.into_iter().map(|x| self.map_e(x, map, out)).collect();
                    self.emit(Expression::Compose { ty, components: nc }, out)
                }
                Expression::Access { base, index } => {
                    let nb = self.map_e(base, map, out);
                    let ni = self.map_e(index, map, out);
                    self.emit(Expression::Access { base: nb, index: ni }, out)
                }
                Expression::AccessIndex { base, index } => {
                    let nb = self.map_e(base, map, out);
                    self.emit(Expression::AccessIndex { base: nb, index }, out)
                }
                Expression::Splat { size, value } => {
                    let nv = self.map_e(value, map, out);
                    self.emit(Expression::Splat { size, value: nv }, out)
                }
                Expression::Swizzle { size, vector, pattern } => {
                    let nv = self.map_e(vector, map, out);
                    self.emit(Expression::Swizzle { size, vector: nv, pattern }, out)
                }
                Expression::ArrayLength(p) => {
                    let np = self.map_e(p, map, out);
                    self.emit(Expression::ArrayLength(np), out)
                }
                Expression::Unary { op, expr } => {
                    let ne = self.map_e(expr, map, out);
                    self.emit(Expression::Unary { op, expr: ne }, out)
                }
                Expression::Binary { op, left, right } => {
                    let nl = self.map_e(left, map, out);
                    let nr = self.map_e(right, map, out);
                    self.emit(Expression::Binary { op, left: nl, right: nr }, out)
                }
                Expression::Select { condition, accept, reject } => {
                    let nc = self.map_e(condition, map, out);
                    let na = self.map_e(accept, map, out);
                    let nr = self.map_e(reject, map, out);
                    self.emit(Expression::Select { condition: nc, accept: na, reject: nr }, out)
                }
                Expression::Relational { fun, argument } => {
                    let na = self.map_e(argument, map, out);
                    self.emit(Expression::Relational { fun, argument: na }, out)
                }
                Expression::Math { fun, arg, arg1, arg2, arg3 } => {
                    let a0 = self.map_e(arg, map, out);
                    let a1 = arg1.map(|x| self.map_e(x, map, out));
                    let a2 = arg2.map(|x| self.map_e(x, map, out));
                    let a3 = arg3.map(|x| self.map_e(x, map, out));
                    self.emit(Expression::Math { fun, arg: a0, arg1: a1, arg2: a2, arg3: a3 }, out)
                }
                Expression::As { expr, target } => {
                    let ne = self.map_e(expr, map, out);
                    self.emit(Expression::As { expr: ne, target }, out)
                }
                Expression::Bitcast { expr, ty } => {
                    let ne = self.map_e(expr, map, out);
                    self.emit(Expression::Bitcast { expr: ne, ty }, out)
                }
                other => self.emit(other, out),
            };
            map.insert(old, h);
            h
        }
        fn rew_block(
            &mut self,
            b: &Block,
            map: &mut HashMap<Handle<Expression>, Handle<Expression>>,
            top: bool,
        ) -> Block {
            let mut out = Block::new();
            for (idx, s) in b.iter().enumerate() {
                if top && self.drop_top_stores.map_or(false, |d| d.contains(&idx)) {
                    continue;
                }
                match s {
                    Statement::Emit(r) => {
                        for h in r.clone() {
                            let _ = self.map_e(h, map, &mut out);
                        }
                    }
                    Statement::Block(x) => {
                        let mut sub = map.clone();
                        let nx = self.rew_block(x, &mut sub, false);
                        out.push(Statement::Block(nx), Span::UNDEFINED);
                    }
                    Statement::If { condition, accept, reject } => {
                        let nc = self.map_e(*condition, map, &mut out);
                        let mut am = map.clone();
                        let na = self.rew_block(accept, &mut am, false);
                        let mut rm = map.clone();
                        let nr = self.rew_block(reject, &mut rm, false);
                        out.push(Statement::If { condition: nc, accept: na, reject: nr }, Span::UNDEFINED);
                    }
                    Statement::Switch { selector, cases } => {
                        let ns = self.map_e(*selector, map, &mut out);
                        let ncases = cases
                            .iter()
                            .map(|c| {
                                let mut cm = map.clone();
                                SwitchCase {
                                    value: c.value,
                                    body: self.rew_block(&c.body, &mut cm, false),
                                    fall_through: c.fall_through,
                                }
                            })
                            .collect();
                        out.push(Statement::Switch { selector: ns, cases: ncases }, Span::UNDEFINED);
                    }
                    Statement::Loop { body, continuing, break_if } => {
                        let mut lm = map.clone();
                        let nb = self.rew_block(body, &mut lm, false);
                        let mut nc = self.rew_block(continuing, &mut lm, false);
                        let nbi = break_if.map(|x| self.map_e(x, &mut lm, &mut nc));
                        out.push(Statement::Loop { body: nb, continuing: nc, break_if: nbi }, Span::UNDEFINED);
                    }
                    Statement::Break => out.push(Statement::Break, Span::UNDEFINED),
                    Statement::Continue => out.push(Statement::Continue, Span::UNDEFINED),
                    Statement::Kill => out.push(Statement::Kill, Span::UNDEFINED),
                    Statement::ControlBarrier(x) => out.push(Statement::ControlBarrier(*x), Span::UNDEFINED),
                    Statement::MemoryBarrier(x) => out.push(Statement::MemoryBarrier(*x), Span::UNDEFINED),
                    Statement::Return { value } => {
                        let nv = value.map(|x| self.map_e(x, map, &mut out));
                        out.push(Statement::Return { value: nv }, Span::UNDEFINED);
                    }
                    Statement::Store { pointer, value } => {
                        let np = self.map_e(*pointer, map, &mut out);
                        let nv = self.map_e(*value, map, &mut out);
                        out.push(Statement::Store { pointer: np, value: nv }, Span::UNDEFINED);
                    }
                    Statement::Atomic { pointer, fun, value, result } => {
                        let np = self.map_e(*pointer, map, &mut out);
                        let nv = self.map_e(*value, map, &mut out);
                        let nfun = match *fun {
                            AtomicFunction::Exchange { compare: Some(c) } => {
                                AtomicFunction::Exchange { compare: Some(self.map_e(c, map, &mut out)) }
                            }
                            other => other,
                        };
                        let nres = result.map(|r| self.map_e(r, map, &mut out));
                        out.push(Statement::Atomic { pointer: np, fun: nfun, value: nv, result: nres }, Span::UNDEFINED);
                    }
                    Statement::WorkGroupUniformLoad { pointer, result } => {
                        let np = self.map_e(*pointer, map, &mut out);
                        let nr = self.map_e(*result, map, &mut out);
                        out.push(Statement::WorkGroupUniformLoad { pointer: np, result: nr }, Span::UNDEFINED);
                    }
                    Statement::Call { function, arguments, result } => {
                        let mut nargs: Vec<_> = arguments.iter().map(|&a| self.map_e(a, map, &mut out)).collect();
                        if let Some(c_needs) = self.callee_needs.get(function) {
                            for &gv in c_needs {
                                let arg_i = self.gv_to_arg[&gv];
                                nargs.push(self.nf.expressions.append(Expression::FunctionArgument(arg_i), Span::UNDEFINED));
                            }
                        }
                        let nres = result.map(|r| self.map_e(r, map, &mut out));
                        out.push(Statement::Call { function: *function, arguments: nargs, result: nres }, Span::UNDEFINED);
                    }
                    Statement::SubgroupBallot { result, predicate } => {
                        let np = predicate.map(|p| self.map_e(p, map, &mut out));
                        let nr = self.map_e(*result, map, &mut out);
                        out.push(Statement::SubgroupBallot { result: nr, predicate: np }, Span::UNDEFINED);
                    }
                    Statement::SubgroupCollectiveOperation { op, collective_op, argument, result } => {
                        let na = self.map_e(*argument, map, &mut out);
                        let nr = self.map_e(*result, map, &mut out);
                        out.push(
                            Statement::SubgroupCollectiveOperation {
                                op: *op,
                                collective_op: *collective_op,
                                argument: na,
                                result: nr,
                            },
                            Span::UNDEFINED,
                        );
                    }
                    Statement::SubgroupGather { mode, argument, result } => {
                        let nmode = match *mode {
                            naga::GatherMode::BroadcastFirst => naga::GatherMode::BroadcastFirst,
                            naga::GatherMode::Broadcast(i) => naga::GatherMode::Broadcast(self.map_e(i, map, &mut out)),
                            naga::GatherMode::Shuffle(i) => naga::GatherMode::Shuffle(self.map_e(i, map, &mut out)),
                            naga::GatherMode::ShuffleDown(i) => naga::GatherMode::ShuffleDown(self.map_e(i, map, &mut out)),
                            naga::GatherMode::ShuffleUp(i) => naga::GatherMode::ShuffleUp(self.map_e(i, map, &mut out)),
                            naga::GatherMode::ShuffleXor(i) => naga::GatherMode::ShuffleXor(self.map_e(i, map, &mut out)),
                            naga::GatherMode::QuadBroadcast(i) => naga::GatherMode::QuadBroadcast(self.map_e(i, map, &mut out)),
                            naga::GatherMode::QuadSwap(d) => naga::GatherMode::QuadSwap(d),
                        };
                        let na = self.map_e(*argument, map, &mut out);
                        let nr = self.map_e(*result, map, &mut out);
                        out.push(Statement::SubgroupGather { mode: nmode, argument: na, result: nr }, Span::UNDEFINED);
                    }
                    other => out.push(other.clone(), Span::UNDEFINED),
                }
            }
            out
        }
    }

    // Rewrite regular functions needing promoted globals.
    let fn_handles: Vec<Handle<Function>> = module.functions.iter().map(|(h, _)| h).collect();
    for h in fn_handles {
        let my_needs = match needs_vec.get(&h) {
            Some(v) if !v.is_empty() => v,
            _ => continue,
        };
        let old_f = module.functions[h].clone();
        let (derived, _) = compute_derived_ptrs(&old_f, &cands);
        let mut nf = Function {
            name: old_f.name.clone(),
            arguments: old_f.arguments.clone(),
            result: old_f.result.clone(),
            local_variables: old_f.local_variables.clone(),
            ..Default::default()
        };
        let mut gv_to_arg = HashMap::new();
        for &gv in my_needs {
            let arg_i = nf.arguments.len() as u32;
            let (_, bi, _) = cand_info[&gv];
            let name = match bi {
                BuiltIn::WorkGroupId => "_vk_wg_id",
                BuiltIn::NumWorkGroups => "_vk_num_wg",
                _ => "_vk_ubi",
            };
            nf.arguments.push(FunctionArgument {
                name: Some(name.into()),
                ty: module.global_variables[gv].ty,
                binding: None,
            });
            gv_to_arg.insert(gv, arg_i);
        }
        let mut rew = PromoRew {
            old_fn: &old_f,
            nf,
            derived: &derived,
            gv_to_arg: &gv_to_arg,
            callee_needs: &needs_vec,
            drop_top_stores: None,
        };
        let mut map = HashMap::new();
        let body = rew.rew_block(&old_f.body, &mut map, true);
        let mut out_f = rew.nf;
        out_f.body = body;
        module.functions[h] = out_f;
    }

    // Rewrite entry point: drop promoted init stores and pass `@builtin` arguments to callees.
    let old_ep = module.entry_points[0].function.clone();
    let (derived, _) = compute_derived_ptrs(&old_ep, &cands);
    let gv_to_arg: HashMap<Handle<GlobalVariable>, u32> =
        cand_info.iter().map(|(&gv, &(arg_i, _, _))| (gv, arg_i)).collect();
    let drop_stores: HashSet<usize> = cand_info.values().map(|&(_, _, idx)| idx).collect();
    let nf = Function {
        name: old_ep.name.clone(),
        arguments: old_ep.arguments.clone(),
        result: old_ep.result.clone(),
        local_variables: old_ep.local_variables.clone(),
        ..Default::default()
    };
    let mut rew = PromoRew {
        old_fn: &old_ep,
        nf,
        derived: &derived,
        gv_to_arg: &gv_to_arg,
        callee_needs: &needs_vec,
        drop_top_stores: Some(&drop_stores),
    };
    let mut map = HashMap::new();
    let body = rew.rew_block(&old_ep.body, &mut map, true);
    let mut out_ep = rew.nf;
    out_ep.body = body;
    module.entry_points[0].function = out_ep;
}

/* ==================== Barrier Condition Uniformization ==================== */
// Vulkan allows barriers inside branches whose condition is *dynamically* uniform across the workgroup
// (for example, `flash_attn.comp`'s reduction over `shared float tmpsh[]` + `subgroupAll` before `continue`).
// WebGPU / Tint's *static* uniformity analysis rejects reads from `var<workgroup>` or `var<storage, read_write>`
// in barrier-controlling conditions unless routed through `workgroupUniformLoad(&var<workgroup>)`.
// For every branch (`If` / `Switch`) that controls a `workgroupBarrier()` (contains a barrier, exits a barrier
// loop, or early-returns before a subsequent barrier), invocation 0 writes the dynamically-uniform condition to
// a 4-byte `var<workgroup> _vk_ucond: u32` and all invocations read it via `workgroupUniformLoad(&_vk_ucond)`.

fn stmt_has_barrier(stmt: &Statement, barrier_fns: &HashSet<Handle<Function>>) -> bool {
    match stmt {
        Statement::ControlBarrier(_)
        | Statement::MemoryBarrier(_)
        | Statement::WorkGroupUniformLoad { .. } => true,
        Statement::Call { function, .. } => barrier_fns.contains(function),
        Statement::Block(b) => block_has_barrier(b, barrier_fns),
        Statement::If { accept, reject, .. } => {
            block_has_barrier(accept, barrier_fns) || block_has_barrier(reject, barrier_fns)
        }
        Statement::Switch { cases, .. } => cases.iter().any(|c| block_has_barrier(&c.body, barrier_fns)),
        Statement::Loop { body, continuing, .. } => {
            block_has_barrier(body, barrier_fns) || block_has_barrier(continuing, barrier_fns)
        }
        _ => false,
    }
}

fn stmt_has_return(stmt: &Statement) -> bool {
    match stmt {
        Statement::Return { .. } => true,
        Statement::Block(b) => b.iter().any(stmt_has_return),
        Statement::If { accept, reject, .. } => accept.iter().any(stmt_has_return) || reject.iter().any(stmt_has_return),
        Statement::Switch { cases, .. } => cases.iter().any(|c| c.body.iter().any(stmt_has_return)),
        Statement::Loop { body, continuing, .. } => {
            body.iter().any(stmt_has_return) || continuing.iter().any(stmt_has_return)
        }
        _ => false,
    }
}

/// True iff `stmt` can exit an enclosing loop (via `Break`/`Continue` not trapped inside an inner `Loop`) or `Return`.
fn stmt_has_enclosing_loop_exit(stmt: &Statement) -> bool {
    match stmt {
        Statement::Break | Statement::Continue | Statement::Return { .. } => true,
        Statement::Block(b) => b.iter().any(stmt_has_enclosing_loop_exit),
        Statement::If { accept, reject, .. } => {
            accept.iter().any(stmt_has_enclosing_loop_exit) || reject.iter().any(stmt_has_enclosing_loop_exit)
        }
        Statement::Switch { cases, .. } => cases.iter().any(|c| c.body.iter().any(stmt_has_enclosing_loop_exit)),
        // Break/Continue inside an inner Loop only exit the inner Loop; Return still exits the enclosing barrier loop.
        Statement::Loop { body, continuing, .. } => {
            body.iter().any(stmt_has_return) || continuing.iter().any(stmt_has_return)
        }
        _ => false,
    }
}

fn stmt_controls_barrier(
    stmt: &Statement,
    barrier_fns: &HashSet<Handle<Function>>,
    in_barrier_loop: bool,
    has_barrier_after: bool,
) -> bool {
    stmt_has_barrier(stmt, barrier_fns)
        || (in_barrier_loop && stmt_has_enclosing_loop_exit(stmt))
        || (has_barrier_after && stmt_has_return(stmt))
}

fn block_needs_uniformize(
    block: &Block,
    barrier_fns: &HashSet<Handle<Function>>,
    in_barrier_loop: bool,
    outer_barrier_after: bool,
) -> bool {
    let stmts: Vec<&Statement> = block.iter().collect();
    let n = stmts.len();
    let mut suffix = vec![false; n];
    let mut seen = outer_barrier_after;
    for i in (0..n).rev() {
        suffix[i] = seen;
        if stmt_has_barrier(stmts[i], barrier_fns) {
            seen = true;
        }
    }
    for (i, &s) in stmts.iter().enumerate() {
        if !stmt_controls_barrier(s, barrier_fns, in_barrier_loop, suffix[i]) {
            continue;
        }
        match s {
            Statement::If { .. } | Statement::Switch { .. } => return true,
            Statement::Block(b) => {
                if block_needs_uniformize(b, barrier_fns, in_barrier_loop, suffix[i]) {
                    return true;
                }
            }
            Statement::Loop { body, continuing, .. } => {
                let lb = block_has_barrier(body, barrier_fns) || block_has_barrier(continuing, barrier_fns);
                if block_needs_uniformize(body, barrier_fns, lb, lb || suffix[i])
                    || block_needs_uniformize(continuing, barrier_fns, lb, lb || suffix[i])
                {
                    return true;
                }
            }
            _ => {}
        }
    }
    false
}

#[allow(clippy::too_many_arguments)]
fn uniformize_block(
    block: Block,
    f: &mut Function,
    func_info: &FunctionInfo,
    types: &naga::UniqueArena<Type>,
    barrier_fns: &HashSet<Handle<Function>>,
    uniform_fns: &HashSet<Handle<Function>>,
    ucond_gv: Handle<GlobalVariable>,
    lane0_expr: Handle<Expression>,
    ty_u32: Handle<Type>,
    ty_i32: Handle<Type>,
    in_barrier_loop: bool,
    outer_barrier_after: bool,
) -> Block {
    let stmts: Vec<Statement> = block.span_into_iter().map(|(s, _)| s).collect();
    let n = stmts.len();
    let mut suffix = vec![false; n];
    let mut seen = outer_barrier_after;
    for i in (0..n).rev() {
        suffix[i] = seen;
        if stmt_has_barrier(&stmts[i], barrier_fns) {
            seen = true;
        }
    }

    let mut out = Block::new();
    for (i, stmt) in stmts.into_iter().enumerate() {
        if !stmt_controls_barrier(&stmt, barrier_fns, in_barrier_loop, suffix[i]) {
            out.push(stmt, Span::UNDEFINED);
            continue;
        }
        match stmt {
            Statement::Block(b) => {
                let nb = uniformize_block(
                    b, f, func_info, types, barrier_fns, uniform_fns, ucond_gv, lane0_expr, ty_u32, ty_i32,
                    in_barrier_loop, suffix[i],
                );
                out.push(Statement::Block(nb), Span::UNDEFINED);
            }
            Statement::If { condition, accept, reject } => {
                let c0 = f.expressions.append(Expression::Literal(Literal::U32(0)), Span::UNDEFINED);
                let c1 = f.expressions.append(Expression::Literal(Literal::U32(1)), Span::UNDEFINED);
                let ucond_ptr = f.expressions.append(Expression::GlobalVariable(ucond_gv), Span::UNDEFINED);
                let sel = f.expressions.append(
                    Expression::Select { condition, accept: c1, reject: c0 },
                    Span::UNDEFINED,
                );
                let mut store_blk = Block::new();
                store_blk.push(Statement::Emit(Range::new_from_bounds(sel, sel)), Span::UNDEFINED);
                store_blk.push(Statement::Store { pointer: ucond_ptr, value: sel }, Span::UNDEFINED);
                out.push(
                    Statement::If { condition: lane0_expr, accept: store_blk, reject: Block::new() },
                    Span::UNDEFINED,
                );
                let loaded = f.expressions.append(
                    Expression::WorkGroupUniformLoadResult { ty: ty_u32 },
                    Span::UNDEFINED,
                );
                out.push(
                    Statement::WorkGroupUniformLoad { pointer: ucond_ptr, result: loaded },
                    Span::UNDEFINED,
                );
                let ucond_bool = f.expressions.append(
                    Expression::Binary { op: BinaryOperator::NotEqual, left: loaded, right: c0 },
                    Span::UNDEFINED,
                );
                out.push(Statement::Emit(Range::new_from_bounds(ucond_bool, ucond_bool)), Span::UNDEFINED);

                let na = uniformize_block(
                    accept, f, func_info, types, barrier_fns, uniform_fns, ucond_gv, lane0_expr, ty_u32, ty_i32,
                    in_barrier_loop, suffix[i],
                );
                let nr = uniformize_block(
                    reject, f, func_info, types, barrier_fns, uniform_fns, ucond_gv, lane0_expr, ty_u32, ty_i32,
                    in_barrier_loop, suffix[i],
                );
                out.push(Statement::If { condition: ucond_bool, accept: na, reject: nr }, Span::UNDEFINED);
            }
            Statement::Switch { selector, cases } => {
                let is_i32 = matches!(
                    func_info[selector].ty.inner_with(types),
                    TypeInner::Scalar(Scalar { kind: ScalarKind::Sint, .. })
                );
                let ucond_ptr = f.expressions.append(Expression::GlobalVariable(ucond_gv), Span::UNDEFINED);
                let mut store_blk = Block::new();
                let store_val = if is_i32 {
                    let b = f.expressions.append(Expression::Bitcast { expr: selector, ty: ty_u32 }, Span::UNDEFINED);
                    store_blk.push(Statement::Emit(Range::new_from_bounds(b, b)), Span::UNDEFINED);
                    b
                } else {
                    selector
                };
                store_blk.push(Statement::Store { pointer: ucond_ptr, value: store_val }, Span::UNDEFINED);
                out.push(
                    Statement::If { condition: lane0_expr, accept: store_blk, reject: Block::new() },
                    Span::UNDEFINED,
                );
                let loaded = f.expressions.append(
                    Expression::WorkGroupUniformLoadResult { ty: ty_u32 },
                    Span::UNDEFINED,
                );
                out.push(
                    Statement::WorkGroupUniformLoad { pointer: ucond_ptr, result: loaded },
                    Span::UNDEFINED,
                );
                let new_sel = if is_i32 {
                    let b = f.expressions.append(Expression::Bitcast { expr: loaded, ty: ty_i32 }, Span::UNDEFINED);
                    out.push(Statement::Emit(Range::new_from_bounds(b, b)), Span::UNDEFINED);
                    b
                } else {
                    loaded
                };
                let mut ncases = Vec::with_capacity(cases.len());
                for c in cases {
                    let nb = uniformize_block(
                        c.body, f, func_info, types, barrier_fns, uniform_fns, ucond_gv, lane0_expr, ty_u32, ty_i32,
                        in_barrier_loop, suffix[i],
                    );
                    ncases.push(SwitchCase { value: c.value, body: nb, fall_through: c.fall_through });
                }
                out.push(Statement::Switch { selector: new_sel, cases: ncases }, Span::UNDEFINED);
            }
            Statement::Loop { body, continuing, break_if } => {
                let lb = block_has_barrier(&body, barrier_fns) || block_has_barrier(&continuing, barrier_fns);
                let nb = uniformize_block(
                    body, f, func_info, types, barrier_fns, uniform_fns, ucond_gv, lane0_expr, ty_u32, ty_i32,
                    lb, lb || suffix[i],
                );
                let nc = uniformize_block(
                    continuing, f, func_info, types, barrier_fns, uniform_fns, ucond_gv, lane0_expr, ty_u32, ty_i32,
                    lb, lb || suffix[i],
                );
                out.push(Statement::Loop { body: nb, continuing: nc, break_if }, Span::UNDEFINED);
            }
            Statement::Call { function, mut arguments, result } => {
                if uniform_fns.contains(&function) {
                    arguments.push(lane0_expr);
                }
                out.push(Statement::Call { function, arguments, result }, Span::UNDEFINED);
            }
            other => out.push(other, Span::UNDEFINED),
        }
    }
    out
}

pub fn uniformize_barrier_conditions(module: &mut Module, info: &ModuleInfo) -> bool {
    if module.entry_points.is_empty() {
        return false;
    }

    // 1. Find all functions containing barriers (transitively).
    let mut barrier_fns: HashSet<Handle<Function>> = HashSet::new();
    loop {
        let mut changed = false;
        for (h, f) in module.functions.iter() {
            if !barrier_fns.contains(&h) && block_has_barrier(&f.body, &barrier_fns) {
                barrier_fns.insert(h);
                changed = true;
            }
        }
        if !changed {
            break;
        }
    }

    // 2. Find which functions (and entry point) directly or transitively need barrier condition uniformization.
    let mut uniform_fns: HashSet<Handle<Function>> = HashSet::new();
    for &h in &barrier_fns {
        if block_needs_uniformize(&module.functions[h].body, &barrier_fns, false, false) {
            uniform_fns.insert(h);
        }
    }
    fn block_calls_any(block: &Block, set: &HashSet<Handle<Function>>) -> bool {
        for s in block.iter() {
            match s {
                Statement::Call { function, .. } if set.contains(function) => return true,
                Statement::Block(b) if block_calls_any(b, set) => return true,
                Statement::If { accept, reject, .. }
                    if block_calls_any(accept, set) || block_calls_any(reject, set) =>
                {
                    return true;
                }
                Statement::Switch { cases, .. } if cases.iter().any(|c| block_calls_any(&c.body, set)) => return true,
                Statement::Loop { body, continuing, .. }
                    if block_calls_any(body, set) || block_calls_any(continuing, set) =>
                {
                    return true;
                }
                _ => {}
            }
        }
        false
    }
    loop {
        let mut changed = false;
        for &h in &barrier_fns {
            if !uniform_fns.contains(&h) && block_calls_any(&module.functions[h].body, &uniform_fns) {
                uniform_fns.insert(h);
                changed = true;
            }
        }
        if !changed {
            break;
        }
    }
    let ep_direct = block_needs_uniformize(&module.entry_points[0].function.body, &barrier_fns, false, false);
    let ep_calls = block_calls_any(&module.entry_points[0].function.body, &uniform_fns);
    if !ep_direct && !ep_calls {
        return false;
    }

    let ty_u32 = add_ty(&mut module.types, TypeInner::Scalar(Scalar::U32), None);
    let ty_i32 = add_ty(&mut module.types, TypeInner::Scalar(Scalar::I32), None);
    let ty_bool = add_ty(&mut module.types, TypeInner::Scalar(Scalar::BOOL), None);

    // 3. Add a single 4-byte `var<workgroup> _vk_ucond: u32;` shared across the workgroup.
    let ucond_gv = module.global_variables.append(
        GlobalVariable {
            name: Some("_vk_ucond".into()),
            space: AddressSpace::WorkGroup,
            binding: None,
            ty: ty_u32,
            init: None,
            memory_decorations: naga::MemoryDecorations::empty(),
        },
        Span::UNDEFINED,
    );

    // 4. Rewrite each function in `uniform_fns` to accept `_vk_lane0: bool`.
    let fn_handles: Vec<Handle<Function>> = module.functions.iter().map(|(h, _)| h).collect();
    for h in fn_handles {
        if !uniform_fns.contains(&h) {
            continue;
        }
        let mut f = module.functions[h].clone();
        let lane0_arg = f.arguments.len() as u32;
        f.arguments.push(FunctionArgument {
            name: Some("_vk_lane0".into()),
            ty: ty_bool,
            binding: None,
        });
        let lane0_expr = f.expressions.append(Expression::FunctionArgument(lane0_arg), Span::UNDEFINED);
        let old_body = std::mem::take(&mut f.body);
        f.body = uniformize_block(
            old_body,
            &mut f,
            &info[h],
            &module.types,
            &barrier_fns,
            &uniform_fns,
            ucond_gv,
            lane0_expr,
            ty_u32,
            ty_i32,
            false,
            false,
        );
        module.functions[h] = f;
    }

    // 5. Compute `_vk_lane0 = (local_invocation_index == 0u)` in `entry_points[0]` and rewrite its body/calls.
    let mut ep_fn = std::mem::take(&mut module.entry_points[0].function);
    let lidx_arg = ep_fn
        .arguments
        .iter()
        .position(|a| matches!(a.binding, Some(naga::Binding::BuiltIn(BuiltIn::LocalInvocationIndex))))
        .map(|i| i as u32)
        .unwrap_or_else(|| {
            let idx = ep_fn.arguments.len() as u32;
            ep_fn.arguments.push(FunctionArgument {
                name: Some("_vk_lidx".into()),
                ty: ty_u32,
                binding: Some(naga::Binding::BuiltIn(BuiltIn::LocalInvocationIndex)),
            });
            idx
        });
    let lidx_e = ep_fn.expressions.append(Expression::FunctionArgument(lidx_arg), Span::UNDEFINED);
    let c0 = ep_fn.expressions.append(Expression::Literal(Literal::U32(0)), Span::UNDEFINED);
    let lane0_expr = ep_fn.expressions.append(
        Expression::Binary { op: BinaryOperator::Equal, left: lidx_e, right: c0 },
        Span::UNDEFINED,
    );
    let old_body = std::mem::take(&mut ep_fn.body);
    let rewritten = uniformize_block(
        old_body,
        &mut ep_fn,
        info.get_entry_point(0),
        &module.types,
        &barrier_fns,
        &uniform_fns,
        ucond_gv,
        lane0_expr,
        ty_u32,
        ty_i32,
        false,
        false,
    );
    let mut full_body = Block::new();
    full_body.push(Statement::Emit(Range::new_from_bounds(lane0_expr, lane0_expr)), Span::UNDEFINED);
    for (s, sp) in rewritten.span_into_iter() {
        full_body.push(s, sp);
    }
    ep_fn.body = full_body;
    module.entry_points[0].function = ep_fn;
    true
}


