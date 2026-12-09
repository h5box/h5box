// The A64 decode table: one table of bit patterns, from which the core's decoder is generated
// (tools/arm64/gen-core-table.mjs writes src/arm64/core/src/table.rs) and the judge's vectors are made
// (tests/programs/arm64/gen-vectors.py). The runtime does not decode: this file is not part of what a process loads.
//
// Each row is an operation's name and its 32-bit encoding, most significant bit first: '0' and '1' are fixed
// bits, any other character is an operand bit ('.' separates groups for the reader). Rows are tried in
// order, so a more specific encoding stands before the general one it overlaps. The core's interpreter and its
// translator both go by the row's index: interp.rs execute() has a handler for each.
//
// The encodings are those of the Arm A-profile A64 instruction set (Arm ARM, C4 "A64 Instruction Set
// Encoding"), grouped as there.

const TABLE = `
# --- data processing, immediate
adr              pii10000.iiiiiiiiiiiiiiiiiii.ddddd
addsub_imm       sxS100010.hiiiiiiiiiiii.nnnnn.ddddd
logical_imm      sxx100100.Nrrrrrrssssss.nnnnn.ddddd
movewide         sxx100101.hhiiiiiiiiiiiiiiii.ddddd
bitfield         sxx100110.Nrrrrrrssssss.nnnnn.ddddd
extr             s00100111.N0.mmmmm.ssssss.nnnnn.ddddd

# --- branches, exceptions, system
b                x00101.iiiiiiiiiiiiiiiiiiiiiiiiii
cbz              s011010x.iiiiiiiiiiiiiiiiiii.ttttt
tbz              b011011x.bbbbb.iiiiiiiiiiiiii.ttttt
bcond            01010100.iiiiiiiiiiiiiiiiiii.0cccc
svc              11010100000.iiiiiiiiiiiiiiii.00001
brk              11010100001.iiiiiiiiiiiiiiii.00000
hint             11010101000000110010.xxxxxxx.11111
clrex            11010101000000110011.xxxx.010.11111
barrier          11010101000000110011.xxxx.1xx.11111
sys              1101010100001.xxx.xxxx.xxxx.xxx.ttttt
msr              110101010001.xxxxxxxxxxxxxxx.ttttt
mrs              110101010011.xxxxxxxxxxxxxxx.ttttt
br               1101011000011111000000.nnnnn.00000
blr              1101011000111111000000.nnnnn.00000
ret              1101011001011111000000.nnnnn.00000

# --- loads and stores
ldstexcl         xx001000.0L0.sssss.x.ttttt.nnnnn.ttttt
ldstexcl_pair    1x001000.0L1.sssss.x.ttttt.nnnnn.ttttt
ldstord          xx001000.1L0.sssss.x.ttttt.nnnnn.ttttt
cas              xx001000.1L1.sssss.x.11111.nnnnn.ttttt
casp             0x001000.0L1.sssss.x.11111.nnnnn.ttttt
ldr_lit          xx011000.iiiiiiiiiiiiiiiiiii.ttttt
ldr_lit_fp       xx011100.iiiiiiiiiiiiiiiiiii.ttttt
ldstp            xx10100.xxL.iiiiiii.ttttt.nnnnn.ttttt
ldstp_fp         xx10110.xxL.iiiiiii.ttttt.nnnnn.ttttt
ldst_imm9        xx111000.xx0.iiiiiiiii.xx.nnnnn.ttttt
ldst_atomic      xx111000.xx1.sssss.xxxx00.nnnnn.ttttt
ldst_reg         xx111000.xx1.mmmmm.xxxx10.nnnnn.ttttt
ldst_uimm        xx111001.xx.iiiiiiiiiiii.nnnnn.ttttt
ldst_imm9_fp     xx111100.xx0.iiiiiiiii.xx.nnnnn.ttttt
ldst_reg_fp      xx111100.xx1.mmmmm.xxxx10.nnnnn.ttttt
ldst_uimm_fp     xx111101.xx.iiiiiiiiiiii.nnnnn.ttttt
ldst_simd_multi  0Q0011000L000000.xxxxxx.nnnnn.ttttt
ldst_simd_multip 0Q0011001L0.mmmmm.xxxxxx.nnnnn.ttttt
ldst_simd_single 0Q0011010LR00000.xxxSxx.nnnnn.ttttt
ldst_simd_singlep 0Q0011011LR.mmmmm.xxxSxx.nnnnn.ttttt

# --- data processing, register
logical_reg      sxx01010.xxN.mmmmm.iiiiii.nnnnn.ddddd
addsub_shift     sxS01011.xx0.mmmmm.iiiiii.nnnnn.ddddd
addsub_ext       sxS01011.001.mmmmm.xxxiii.nnnnn.ddddd
adc              sxS11010000.mmmmm.000000.nnnnn.ddddd
ccmp             sx111010010.mmmmm.cccc.x0.nnnnn.0vvvv
csel             sx011010100.mmmmm.cccc.0x.nnnnn.ddddd
dp2              s0011010110.mmmmm.xxxxxx.nnnnn.ddddd
dp1              s101101011000000.xxxxxx.nnnnn.ddddd
dp3              s0011011.xxx.mmmmm.x.aaaaa.nnnnn.ddddd

# --- scalar floating point
fp_int           s0011110.xx1.xxxxx.000000.nnnnn.ddddd
fp_fixed         s0011110.xx0.xxxxx.ffffff.nnnnn.ddddd
fp_dp1           00011110.xx1.xxxxxx.10000.nnnnn.ddddd
fp_cmp           00011110.xx1.mmmmm.001000.nnnnn.xx000
fp_imm           00011110.xx1.iiiiiiii.10000000.ddddd
fp_ccmp          00011110.xx1.mmmmm.cccc.01.nnnnn.xvvvv
fp_dp2           00011110.xx1.mmmmm.xxxx.10.nnnnn.ddddd
fp_csel          00011110.xx1.mmmmm.cccc.11.nnnnn.ddddd
fp_dp3           00011111.xxx.mmmmm.x.aaaaa.nnnnn.ddddd

# --- Advanced SIMD
simd_copy        0xx01110000.iiiii.0.xxxx.1.nnnnn.ddddd
simd_modimm      0Qx0111100000.abc.xxxx.01.defgh.ddddd
simd_shift_imm   0Qx011110.hhhhiii.xxxxx.1.nnnnn.ddddd
simd_tbl         0Q001110000.mmmmm.0xxx00.nnnnn.ddddd
simd_permute     0Q001110.xx0.mmmmm.0xxx10.nnnnn.ddddd
simd_ext         0Q101110000.mmmmm.0iiii0.nnnnn.ddddd
simd_3same       0Qx01110.xx1.mmmmm.xxxxx.1.nnnnn.ddddd
simd_2misc       0Qx01110.xx10000.xxxxx.10.nnnnn.ddddd
simd_across      0Qx01110.xx11000.xxxxx.10.nnnnn.ddddd
simd_3diff       0Qx01110.xx1.mmmmm.xxxx.00.nnnnn.ddddd
simd_scalar_pair 01x11110.xx11000.xxxxx.10.nnnnn.ddddd
simd_scalar_2misc 01x11110.xx10000.xxxxx.10.nnnnn.ddddd
simd_scalar_3same 01x11110.xx1.mmmmm.xxxxx.1.nnnnn.ddddd
simd_scalar_shift 01x111110.hhhhiii.xxxxx.1.nnnnn.ddddd
simd_indexed     0Qx01111.xxLMmmmm.xxxxH0.nnnnn.ddddd
simd_scalar_indexed 01x11111.xxLMmmmm.xxxxH0.nnnnn.ddddd
simd_scalar_copy 01011110000.iiiii.000001.nnnnn.ddddd
simd_scalar_3diff 01x11110.xx1.mmmmm.xxxx00.nnnnn.ddddd

# --- Cryptographic extensions (ARMv8.0)
crypto_aes       01001110.00101000.01xx10.nnnnn.ddddd
crypto_sha2      01011110.00101000.00xx10.nnnnn.ddddd
crypto_sha3      01011110.000.mmmmm.0xxx00.nnnnn.ddddd
`;

export interface Op {
  name: string;
  mask: number;
  value: number;
}

function parse(table: string): Op[] {
  const ops: Op[] = [];
  for (const raw of table.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const [name, pattern] = line.split(/\s+/);
    const bits = pattern.replace(/\./g, '');
    if (bits.length !== 32) throw new Error(`arm64 decode table: ${name} has ${bits.length} bits`);
    let mask = 0;
    let value = 0;
    for (let i = 0; i < 32; i++) {
      const c = bits[i];
      if (c === '0' || c === '1') {
        mask |= 1 << (31 - i);
        if (c === '1') value |= 1 << (31 - i);
      }
    }
    ops.push({ name, mask: mask >>> 0, value: value >>> 0 });
  }
  return ops;
}

/** The operations, in matching order. */
export const OPS: readonly Op[] = parse(TABLE);
