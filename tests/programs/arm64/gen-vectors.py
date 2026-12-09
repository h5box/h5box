#!/usr/bin/env python3
"""Generates tests/unit/arm64-vectors.json: single instructions with the state before (from a seed) and what
changed after, as an independent emulator executes them. The judge is Unicorn (pip install unicorn), which
is QEMU's translator as a library; it is used here only to produce expected values and is not part of the
repository. tests/unit/arm64-core.test.ts replays the vectors through the core's interpreter, and
tests/unit/arm64-jit.test.ts through what its translator makes of each instruction.

    python3 tests/programs/arm64/gen-vectors.py > tests/unit/arm64-vectors.json

The instructions are random fillings of the rows of the decode table in src/arm64/decode.ts (read from the
source), with the fix-ups below that keep accesses inside the data area and avoid encodings whose result the
architecture leaves open (UNPREDICTABLE)."""
import json, os, random, re, struct, sys, zlib
from unicorn import Uc, UcError, UC_ARCH_ARM64, UC_MODE_ARM, UC_ERR_EXCEPTION, UC_ERR_INSN_INVALID
from unicorn.arm64_const import *

HERE = os.path.dirname(os.path.abspath(__file__))
M64 = (1 << 64) - 1
CODE, CODE_SIZE, PC = 0x400000, 0x10000, 0x408000
DATA, DATA_SIZE, DATA_MID = 0x100000, 0x40000, 0x120000
EDGE = [0, 1, M64, 1 << 63, (1 << 63) - 1, 0xffffffff, 0x80000000, 0x7fffffff]
NICE = [0.0, 1.0, -1.0, 0.5, 1.5, -2.5, 3.0, 100.0, 1e10, -1e-5, 123456.789, 2.5, 7.0, 0.1, 1e30, -65536.0,
        4294967296.0, 9.3e18, 0.4999999, -0.75]
FILL_DATA = bytes((i * 131 + (i >> 8) * 7 + 5) & 0xff for i in range(DATA_SIZE))
FILL_CODE = bytes((i * 29 + 3) & 0xff for i in range(CODE_SIZE))

class SplitMix:
    def __init__(self, seed): self.s = seed & M64
    def __call__(self):
        self.s = (self.s + 0x9E3779B97F4A7C15) & M64
        z = self.s
        z = ((z ^ (z >> 30)) * 0xBF58476D1CE4E5B9) & M64
        z = ((z ^ (z >> 27)) * 0x94D049BB133111EB) & M64
        return z ^ (z >> 31)

# Floating-point values at the edges, by their bits: zeros, infinities, quiet and signalling NaNs with payloads,
# the least and largest subnormals and normals, the largest finite, and numbers whose conversions are at a limit.
SPECIAL64 = [0, 1 << 63, 0x7ff0000000000000, 0xfff0000000000000, 0x7ff8000000000000, 0xfff8000000000123,
             0x7ffc000000000456, 0x7ff0000000000001, 0xfff4000000000abc, 0x7ff4000000000789, 1, 0x800fffffffffffff,
             0x0010000000000000, 0x7fefffffffffffff, 0x3ff0000000000001, 0x4330000000000001, 0x43e0000000000000,
             0xc3e0000000000000]
SPECIAL32 = [0, 1 << 31, 0x7f800000, 0xff800000, 0x7fc00000, 0xffc00123, 0x7fe00456, 0x7f800001, 0xffa00abc, 0x7f900789,
             1, 0x807fffff, 0x00800000, 0x7f7fffff, 0x477fe000, 0x477ff000, 0x38800000, 0x33800000, 0x4f000000, 0xcf000000,
             0x3eaaaaab]

def initial(seed, kind):
    """The state before: the same function is in tests/unit/arm64-machine.ts. Kind 0: random bits in the FP/SIMD
    registers; 1, 2: a double, a single of NICE in each; 3, 4: every element a double, a single, three times in
    four of SPECIAL, else of NICE."""
    rng = SplitMix(seed)
    x = []
    for _ in range(31):
        r = rng()
        x.append(EDGE[(r >> 8) & 7] if (r & 3) == 0 else rng())
    for i in range(1, 5): x[i] = DATA_MID + (rng() & 31) * 16
    for i in range(5, 8): x[i] = rng() & 63
    sp = DATA_MID + 0x1000 + (rng() & 31) * 16
    nzcv = rng() & 15
    v = []
    for _ in range(32):
        if kind == 0: lo = rng(); hi = rng()
        elif kind == 1: lo = struct.unpack('<Q', struct.pack('<d', NICE[rng() % len(NICE)]))[0]; hi = 0
        elif kind == 2: lo = struct.unpack('<I', struct.pack('<f', NICE[rng() % len(NICE)]))[0]; hi = 0
        else:
            bits, special, pack = (64, SPECIAL64, '<d') if kind == 3 else (32, SPECIAL32, '<f')
            lo = 0
            for i in range(128 // bits):
                r = rng()
                if r & 3: e = special[(r >> 2) % len(special)]
                else: e = int.from_bytes(struct.pack(pack, NICE[(r >> 2) % len(NICE)]), 'little')
                lo |= e << (bits * i)
            hi = lo >> 64; lo &= M64
        v.append((hi << 64) | lo)
    return x, sp, nzcv, v

def table():
    src = open(os.path.join(HERE, '..', '..', '..', 'src', 'arm64', 'decode.ts')).read()
    body = src.split('const TABLE = `', 1)[1].split('`;', 1)[0]
    rows = []
    for line in body.splitlines():
        line = line.strip()
        if not line or line.startswith('#'): continue
        name, pattern = line.split()
        rows.append((name, pattern.replace('.', '')))
    return rows

def bits(insn, hi, lo): return (insn >> lo) & ((1 << (hi - lo + 1)) - 1)
def put(insn, hi, lo, v):
    mask = ((1 << (hi - lo + 1)) - 1) << lo
    return (insn & ~mask) | ((v << lo) & mask)

SKIP = {'svc', 'brk', 'hint', 'clrex', 'barrier', 'sys', 'msr', 'mrs'}
MEMORY = {'ldstexcl', 'ldstexcl_pair', 'ldstord', 'cas', 'casp', 'ldstp', 'ldstp_fp', 'ldst_imm9', 'ldst_atomic', 'ldst_reg',
          'ldst_uimm', 'ldst_imm9_fp', 'ldst_reg_fp', 'ldst_uimm_fp', 'ldst_simd_multi', 'ldst_simd_multip', 'ldst_simd_single',
          'ldst_simd_singlep'}
FP = {'fp_int', 'fp_fixed', 'fp_dp1', 'fp_cmp', 'fp_imm', 'fp_ccmp', 'fp_dp2', 'fp_csel', 'fp_dp3'}
# How many of each row (30 if not here). Each row has a random number generator of its own, so adding a row or
# changing another's count leaves the vectors of the others as they are.
COUNT = {'addsub_imm': 60, 'logical_imm': 60, 'bitfield': 80, 'logical_reg': 60, 'addsub_shift': 60, 'addsub_ext': 60,
         'ldst_imm9': 80, 'ldst_uimm': 60, 'ldst_reg': 60, 'ldstp': 60, 'dp2': 60, 'dp1': 50, 'dp3': 60, 'ccmp': 50,
         'csel': 50, 'fp_int': 120, 'fp_dp1': 200, 'fp_dp2': 260, 'fp_dp3': 300, 'fp_cmp': 60, 'fp_ccmp': 50, 'fp_fixed': 120,
         'ldst_simd_multi': 120, 'ldst_simd_multip': 120, 'ldst_simd_single': 160, 'ldst_simd_singlep': 160,
         'simd_copy': 60, 'simd_modimm': 60, 'simd_shift_imm': 400, 'simd_tbl': 90, 'simd_permute': 120, 'simd_ext': 60,
         'simd_3same': 600, 'simd_2misc': 700, 'simd_across': 150, 'simd_3diff': 300, 'simd_scalar_pair': 100,
         'simd_scalar_2misc': 400, 'simd_scalar_3same': 300, 'simd_scalar_shift': 300, 'simd_indexed': 400,
         'simd_scalar_indexed': 200, 'simd_scalar_copy': 40, 'simd_scalar_3diff': 100,
         'crypto_aes': 80, 'crypto_sha2': 80, 'crypto_sha3': 160}

# The opcode fields of the Advanced SIMD rows (bits hi..lo) and the values allocated there: three of four vectors
# take one of these, since a random filling is mostly unallocated in some rows.
FOCUS = {'simd_across': (16, 12, [3, 10, 26, 27, 12, 15]), 'simd_scalar_pair': (16, 12, [27, 12, 13, 15]),
         'simd_scalar_3diff': (15, 12, [9, 11, 13]), 'simd_scalar_indexed': (15, 12, [1, 5, 9, 3, 7, 11, 12, 13]),
         'simd_indexed': (15, 12, [0, 4, 1, 5, 2, 3, 6, 7, 8, 9, 10, 11, 12, 13]),
         'simd_scalar_shift': (15, 11, [0, 2, 4, 6, 8, 10, 12, 14, 16, 17, 18, 19, 28, 31]),
         'simd_shift_imm': (15, 11, [0, 2, 4, 6, 8, 10, 12, 14, 16, 17, 18, 19, 20, 28, 31]),
         'simd_scalar_2misc': (16, 12, [3, 7, 8, 9, 10, 11, 12, 13, 14, 18, 20, 22, 26, 27, 28, 29, 31]),
         'simd_scalar_3same': (15, 11, [1, 5, 6, 7, 8, 9, 10, 11, 16, 17, 22, 26, 27, 28, 29, 31]),
         # (Of floating point twice as often: its forms take U and the size too.)
         'simd_2misc': (16, 12, [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 18, 19, 20] + 2 * [12, 13, 14, 15, 22, 23, 24, 25, 26, 27, 28, 29, 31])}

def fix(name, insn, rnd):
    if name in FOCUS and rnd.random() < 0.75:
        hi, lo, values = FOCUS[name]
        op = rnd.choice(values)
        insn = put(insn, hi, lo, op)
        # And sizes and forms that go with the opcode.
        if name in ('simd_indexed', 'simd_scalar_indexed'):
            insn = put(insn, 23, 22, rnd.choice([2, 3] if op in (1, 5, 9) else [1, 2]))
        if name == 'simd_scalar_3diff': insn = put(insn, 23, 22, rnd.choice([1, 2]))
        if name == 'simd_scalar_pair':
            insn = put(put(insn, 29, 29, 0), 23, 22, 3) if op == 27 else put(insn, 29, 29, 1)
        if name == 'simd_across':
            if op in (12, 15): insn = put(put(put(insn, 29, 29, 1), 22, 22, 0), 30, 30, 1)
            else: insn = put(insn, 23, 22, rnd.randrange(3))
    if name in MEMORY:
        rn = rnd.choice([1, 2, 3, 4, 31])
        insn = put(insn, 9, 5, rn)
        rt = bits(insn, 4, 0)
        if rt == rn: rt = (rn + 9) & 31; insn = put(insn, 4, 0, rt)
        if name in ('ldstp', 'ldstp_fp', 'ldstexcl_pair'):
            rt2 = bits(insn, 14, 10)
            while rt2 in (rt, rn): rt2 = (rt2 + 5) & 31
            insn = put(insn, 14, 10, rt2)
        if name in ('ldstexcl', 'ldstexcl_pair', 'cas', 'ldst_atomic'):
            rs = bits(insn, 20, 16)
            while rs in (rt, rn, bits(insn, 14, 10) if name == 'ldstexcl_pair' else rt): rs = (rs + 3) & 31
            insn = put(insn, 20, 16, rs)
        if name == 'casp':
            # Pairs of registers, even and odd, apart from each other and from the base (what was there is the pair's own
            # 16 bytes: the compare fails, and the success is checked by hand in arm64-core.test.ts).
            rs = rnd.choice([r for r in range(0, 30, 2) if rn not in (r, r + 1)])
            rt = rnd.choice([r for r in range(0, 30, 2) if rn not in (r, r + 1) and r != rs])
            insn = put(put(insn, 20, 16, rs), 4, 0, rt)
        # The judge compares the whole of Rs in the minimum and maximum operations narrower than 64 bits (a defect of
        # its QEMU): those are checked by hand in arm64-core.test.ts instead.
        if name == 'ldst_atomic' and bits(insn, 15, 15) == 0 and bits(insn, 14, 14): insn = put(insn, 31, 30, 3)
        if name in ('ldst_reg', 'ldst_reg_fp'):
            insn = put(insn, 20, 16, rnd.choice([5, 6, 7]))
            insn |= 1 << 14
        if name in ('ldst_simd_multip', 'ldst_simd_singlep'):
            rm = bits(insn, 20, 16)
            if rm != 31: insn = put(insn, 20, 16, rnd.choice([5, 6, 7, 31]))
        if name.startswith('ldst_simd_'):
            # Whole registers from consecutive numbers: keep them clear of the base.
            if rt in (0, 1, 2, 3, 4, 28, 29, 30, 31): insn = put(insn, 4, 0, 8 + (rt & 7))
    if name in ('ldr_lit', 'ldr_lit_fp'):
        insn = put(insn, 23, 5, rnd.randrange(-1000, 1000) & 0x7ffff)
    # Mostly single and double precision: of half precision there are only conversions (the arithmetic is FEAT_FP16).
    if name in FP and rnd.random() < 0.9: insn = put(insn, 23, 23, 0)
    # Mostly the four conversions there are (SCVTF, UCVTF, FCVTZS, FCVTZU), and a scale the register's size allows.
    if name == 'fp_fixed':
        if rnd.random() < 0.85: insn = put(insn, 20, 16, rnd.choice([2, 3, 0x18, 0x19]))
        if bits(insn, 31, 31) == 0 and rnd.random() < 0.9: insn = put(insn, 15, 15, 1)
    # Not FRINT32Z and its kin (FEAT_FRINTTS).
    if name == 'fp_dp1': insn = put(insn, 19, 19, 0)
    # Branch targets stay inside the code area.
    if name == 'b': insn = put(insn, 25, 0, rnd.randrange(-1000, 1000) & 0x3ffffff)
    if name in ('cbz', 'bcond'): insn = put(insn, 23, 5, rnd.randrange(-1000, 1000) & 0x7ffff)
    if name == 'tbz': insn = put(insn, 18, 5, rnd.randrange(-1000, 1000) & 0x3fff)
    if name in ('br', 'blr', 'ret'):
        insn = put(insn, 9, 5, rnd.choice([1, 2, 3, 4]))
    return insn

def kind_of(name, insn, rnd):
    """The kind of initial state (initial()): for the scalar floating point, random bits or numbers of the width the
    instruction takes; for Advanced SIMD, random bits, or doubles, or singles."""
    if name in FP:
        ty = bits(insn, 23, 22)
        return 0 if ty > 1 else rnd.choice([0, 1, 3, 3] if ty == 1 else [0, 2, 4, 4])
    if name.startswith('simd_'): return rnd.choice([0, 0, 3, 4])
    return 0

CLREX = 0xd503305f

def run(uc, insn, seed, kind):
    x, sp, nzcv, v = initial(seed, kind)
    # No exclusive access is open: the judge's monitor outlives a run.
    uc.mem_write(CODE, struct.pack('<I', CLREX))
    uc.ctl_remove_cache(CODE, CODE + 4)
    uc.emu_start(CODE, CODE + CODE_SIZE, count=1)
    uc.mem_write(DATA, FILL_DATA)
    uc.mem_write(PC, struct.pack('<I', insn))
    uc.ctl_remove_cache(PC, PC + 4)
    for i in range(29): uc.reg_write(UC_ARM64_REG_X0 + i, x[i])
    uc.reg_write(UC_ARM64_REG_X29, x[29]); uc.reg_write(UC_ARM64_REG_X30, x[30])
    uc.reg_write(UC_ARM64_REG_SP, sp)
    uc.reg_write(UC_ARM64_REG_NZCV, nzcv << 28)
    uc.reg_write(UC_ARM64_REG_FPCR, 0); uc.reg_write(UC_ARM64_REG_FPSR, 0)
    for i in range(32): uc.reg_write(UC_ARM64_REG_V0 + i, v[i])
    try:
        uc.emu_start(PC, CODE + CODE_SIZE, count=1)
    except UcError as e:
        # Only an instruction the judge does not have: anything else is a mistake of this script.
        if e.errno not in (UC_ERR_EXCEPTION, UC_ERR_INSN_INVALID): raise Exception('%08x: %s' % (insn, e))
        return None
    xo = [uc.reg_read(UC_ARM64_REG_X0 + i) for i in range(29)] + [uc.reg_read(UC_ARM64_REG_X29), uc.reg_read(UC_ARM64_REG_X30)]
    out = {}
    for i in range(31):
        if xo[i] != x[i]: out['x%d' % i] = '%x' % xo[i]
    spo = uc.reg_read(UC_ARM64_REG_SP)
    if spo != sp: out['sp'] = '%x' % spo
    for i in range(32):
        vo = uc.reg_read(UC_ARM64_REG_V0 + i)
        if vo != v[i]: out['v%d' % i] = '%032x' % vo
    fpsr = uc.reg_read(UC_ARM64_REG_FPSR)
    if fpsr: out['fpsr'] = '%x' % fpsr
    pc = uc.reg_read(UC_ARM64_REG_PC)
    return [pc, uc.reg_read(UC_ARM64_REG_NZCV) >> 28, out, zlib.crc32(bytes(uc.mem_read(DATA, DATA_SIZE)))]

def judge(model):
    uc = Uc(UC_ARCH_ARM64, UC_MODE_ARM)
    uc.ctl_set_cpu_model(model)
    uc.mem_map(CODE, CODE_SIZE); uc.mem_map(DATA, DATA_SIZE)
    uc.mem_write(CODE, FILL_CODE)
    uc.reg_write(UC_ARM64_REG_CPACR_EL1, 3 << 20)
    return uc

def main():
    # Floating point and Advanced SIMD as ARMv8.0 has them (with the cryptographic extensions, of which only PMULL of
    # 64 bits is in these rows): a Cortex-A72. Their later extensions (half-precision arithmetic, FEAT_FHM, ...) are
    # undefined here as there; AT_HWCAP does not offer them. The rest by the model with everything (LSE atomics).
    v80, everything = judge(UC_CPU_ARM64_A72), judge(UC_CPU_ARM64_MAX)
    vectors = []
    for name, pattern in table():
        if name in SKIP: continue
        rnd = random.Random(zlib.crc32(name.encode()))
        uc = v80 if name in FP or 'simd' in name or name.startswith('crypto_') or name.endswith('_fp') else everything
        for _ in range(COUNT.get(name, 30)):
            insn = 0
            for c in pattern:
                insn = (insn << 1) | (int(c) if c in '01' else rnd.getrandbits(1))
            insn = fix(name, insn, rnd)
            kind = kind_of(name, insn, rnd)
            seed = rnd.getrandbits(32)
            r = run(uc, insn, seed, kind)
            vectors.append([name, '%08x' % insn, seed, kind] + (r if r else [None]))
    import unicorn
    print('{"judge":"unicorn %s","vectors":[' % unicorn.__version__)
    print(',\n'.join(json.dumps(v, separators=(',', ':')) for v in vectors))
    print(']}')

main()
