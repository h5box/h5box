//! ARMv8.0 cryptographic extensions: AES (AESE, AESD, AESMC, AESIMC), SHA-1 (SHA1C, SHA1P, SHA1M, SHA1H,
//! SHA1SU0, SHA1SU1) and SHA-256 (SHA256H, SHA256H2, SHA256SU0, SHA256SU1).
//!
//! This module is the canonical semantics for the interpreter and for translated code that calls into the core
//! (interp.rs called()). AES stays on this path; SHA-1 and SHA-256 also have inlined emitters in translate.rs.

use crate::cpu::Cpu;
use crate::interp::{rd, rm, rn, undefined};

/// Multiplication in GF(2^8) modulo x^8 + x^4 + x^3 + x + 1 (0x1b).
const fn gf_mul(mut a: u8, mut b: u8) -> u8 {
    let mut r = 0u8;
    let mut i = 0;
    while i < 8 {
        if b & 1 != 0 {
            r ^= a;
        }
        let hi = a & 0x80;
        a <<= 1;
        if hi != 0 {
            a ^= 0x1b;
        }
        b >>= 1;
        i += 1;
    }
    r
}

/// Multiplicative inverse in GF(2^8) (0 maps to 0), via a^254.
const fn gf_inv(a: u8) -> u8 {
    let mut r = 1u8;
    let mut base = a;
    let mut exp = 254u8;
    while exp != 0 {
        if exp & 1 != 0 {
            r = gf_mul(r, base);
        }
        base = gf_mul(base, base);
        exp >>= 1;
    }
    if a == 0 {
        0
    } else {
        r
    }
}

const fn make_sbox() -> [u8; 256] {
    let mut t = [0u8; 256];
    let mut i = 0;
    while i < 256 {
        let inv = gf_inv(i as u8);
        t[i] = inv ^ inv.rotate_left(1) ^ inv.rotate_left(2) ^ inv.rotate_left(3) ^ inv.rotate_left(4) ^ 0x63;
        i += 1;
    }
    t
}

const fn make_inv_sbox() -> [u8; 256] {
    let sbox = make_sbox();
    let mut t = [0u8; 256];
    let mut i = 0;
    while i < 256 {
        t[sbox[i] as usize] = i as u8;
        i += 1;
    }
    t
}

static SBOX: [u8; 256] = make_sbox();
static INV_SBOX: [u8; 256] = make_inv_sbox();

const SHIFT_ROWS: [usize; 16] = [0, 5, 10, 15, 4, 9, 14, 3, 8, 13, 2, 7, 12, 1, 6, 11];
const INV_SHIFT_ROWS: [usize; 16] = [0, 13, 10, 7, 4, 1, 14, 11, 8, 5, 2, 15, 12, 9, 6, 3];

#[inline(always)]
fn xtime(a: u8) -> u8 {
    (a << 1) ^ if a & 0x80 != 0 { 0x1b } else { 0 }
}

#[inline(always)]
fn mix_column(s0: u8, s1: u8, s2: u8, s3: u8) -> [u8; 4] {
    let t = s0 ^ s1 ^ s2 ^ s3;
    [
        s0 ^ t ^ xtime(s0 ^ s1),
        s1 ^ t ^ xtime(s1 ^ s2),
        s2 ^ t ^ xtime(s2 ^ s3),
        s3 ^ t ^ xtime(s3 ^ s0),
    ]
}

#[inline(always)]
fn vwords(cpu: &Cpu, r: usize) -> [u32; 4] {
    let lo = cpu.v[r & 31][0];
    let hi = cpu.v[r & 31][1];
    [lo as u32, (lo >> 32) as u32, hi as u32, (hi >> 32) as u32]
}

#[inline(always)]
fn set_vwords(cpu: &mut Cpu, r: usize, w: [u32; 4]) {
    cpu.v[r & 31][0] = (w[0] as u64) | ((w[1] as u64) << 32);
    cpu.v[r & 31][1] = (w[2] as u64) | ((w[3] as u64) << 32);
}

#[inline(always)]
fn vbytes(cpu: &Cpu, r: usize) -> [u8; 16] {
    let lo = cpu.v[r & 31][0].to_le_bytes();
    let hi = cpu.v[r & 31][1].to_le_bytes();
    [
        lo[0], lo[1], lo[2], lo[3], lo[4], lo[5], lo[6], lo[7],
        hi[0], hi[1], hi[2], hi[3], hi[4], hi[5], hi[6], hi[7],
    ]
}

#[inline(always)]
fn set_vbytes(cpu: &mut Cpu, r: usize, b: [u8; 16]) {
    cpu.v[r & 31][0] = u64::from_le_bytes([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]]);
    cpu.v[r & 31][1] = u64::from_le_bytes([b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]]);
}

/// AESE, AESD, AESMC and AESIMC (row crypto_aes).
pub fn aes(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let op = (insn >> 12) & 3;
    let n = rn(insn);
    let d = rd(insn);
    let src = vbytes(cpu, n);
    let mut out = [0u8; 16];
    match op {
        0 => {
            // AESE: AddRoundKey(Vd, Vn), ShiftRows, SubBytes.
            let dst = vbytes(cpu, d);
            let mut x = [0u8; 16];
            let mut i = 0;
            while i < 16 {
                x[i] = dst[i] ^ src[i];
                i += 1;
            }
            let mut i = 0;
            while i < 16 {
                out[i] = SBOX[x[SHIFT_ROWS[i]] as usize];
                i += 1;
            }
        }
        1 => {
            // AESD: AddRoundKey(Vd, Vn), InvShiftRows, InvSubBytes.
            let dst = vbytes(cpu, d);
            let mut x = [0u8; 16];
            let mut i = 0;
            while i < 16 {
                x[i] = dst[i] ^ src[i];
                i += 1;
            }
            let mut i = 0;
            while i < 16 {
                out[i] = INV_SBOX[x[INV_SHIFT_ROWS[i]] as usize];
                i += 1;
            }
        }
        2 => {
            // AESMC: MixColumns(Vn).
            let mut c = 0;
            while c < 16 {
                let col = mix_column(src[c], src[c + 1], src[c + 2], src[c + 3]);
                out[c] = col[0];
                out[c + 1] = col[1];
                out[c + 2] = col[2];
                out[c + 3] = col[3];
                c += 4;
            }
        }
        _ => {
            // AESIMC: InvMixColumns(Vn), decomposed as pre-mix u=4*(s0^s2), v=4*(s1^s3) then MixColumns.
            let mut c = 0;
            while c < 16 {
                let (s0, s1, s2, s3) = (src[c], src[c + 1], src[c + 2], src[c + 3]);
                let u = xtime(xtime(s0 ^ s2));
                let v = xtime(xtime(s1 ^ s3));
                let col = mix_column(s0 ^ u, s1 ^ v, s2 ^ u, s3 ^ v);
                out[c] = col[0];
                out[c + 1] = col[1];
                out[c + 2] = col[2];
                out[c + 3] = col[3];
                c += 4;
            }
        }
    }
    set_vbytes(cpu, d, out);
    pc + 4
}

/// SHA1H, SHA1SU1 and SHA256SU0 (row crypto_sha2).
pub fn sha2(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let op = (insn >> 12) & 3;
    let n = rn(insn);
    let d = rd(insn);
    let vn = vwords(cpu, n);
    let out = match op {
        0 => {
            // SHA1H Sd, Sn: ROL(Vn[0], 30), upper 96 bits zero.
            [vn[0].rotate_left(30), 0, 0, 0]
        }
        1 => {
            // SHA1SU1 Vd.4S, Vn.4S.
            let vd = vwords(cpu, d);
            let t0 = vd[0] ^ vn[1];
            let t1 = vd[1] ^ vn[2];
            let t2 = vd[2] ^ vn[3];
            let t3 = vd[3];
            let r0 = t0.rotate_left(1);
            [r0, t1.rotate_left(1), t2.rotate_left(1), (t3 ^ r0).rotate_left(1)]
        }
        2 => {
            // SHA256SU0 Vd.4S, Vn.4S.
            let vd = vwords(cpu, d);
            let t = [vd[1], vd[2], vd[3], vn[0]];
            let s0 = |x: u32| x.rotate_right(7) ^ x.rotate_right(18) ^ (x >> 3);
            [
                vd[0].wrapping_add(s0(t[0])),
                vd[1].wrapping_add(s0(t[1])),
                vd[2].wrapping_add(s0(t[2])),
                vd[3].wrapping_add(s0(t[3])),
            ]
        }
        _ => return undefined(cpu, pc),
    };
    set_vwords(cpu, d, out);
    pc + 4
}

/// Four SHA-256 compression rounds on state (x = [a,b,c,d], y = [e,f,g,h]) with schedule+K words `w`.
#[inline(always)]
fn sha256_hash(mut x: [u32; 4], mut y: [u32; 4], w: [u32; 4], part1: bool) -> [u32; 4] {
    let mut i = 0;
    while i < 4 {
        let [a, b, c, d] = x;
        let [e, f, g, h] = y;
        let ch = ((f ^ g) & e) ^ g;
        let maj = (a & b) | ((a | b) & c);
        let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
        let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
        let t1 = h.wrapping_add(s1).wrapping_add(ch).wrapping_add(w[i]);
        let t2 = s0.wrapping_add(maj);
        x = [t1.wrapping_add(t2), a, b, c];
        y = [d.wrapping_add(t1), e, f, g];
        i += 1;
    }
    if part1 { x } else { y }
}

/// SHA1C, SHA1P, SHA1M, SHA1SU0, SHA256H, SHA256H2 and SHA256SU1 (row crypto_sha3).
pub fn sha3(cpu: &mut Cpu, insn: u32, pc: u64) -> u64 {
    let op = (insn >> 12) & 7;
    let m = rm(insn);
    let n = rn(insn);
    let d = rd(insn);
    let vd = vwords(cpu, d);
    let vn = vwords(cpu, n);
    let vm = vwords(cpu, m);
    let out = match op {
        0..=2 => {
            // SHA1C (choose), SHA1P (parity), SHA1M (majority): 4 rounds.
            let mut x = vd;
            let mut e = vn[0];
            let mut i = 0;
            while i < 4 {
                let [a, b, c, dd] = x;
                let f = match op {
                    0 => ((c ^ dd) & b) ^ dd,
                    1 => b ^ c ^ dd,
                    _ => (b & c) | ((b | c) & dd),
                };
                let na = a.rotate_left(5).wrapping_add(f).wrapping_add(e).wrapping_add(vm[i]);
                e = dd;
                x = [na, a, b.rotate_left(30), c];
                i += 1;
            }
            x
        }
        3 => {
            // SHA1SU0 Vd.4S, Vn.4S, Vm.4S.
            [vd[2] ^ vd[0] ^ vm[0], vd[3] ^ vd[1] ^ vm[1], vn[0] ^ vd[2] ^ vm[2], vn[1] ^ vd[3] ^ vm[3]]
        }
        4 => sha256_hash(vd, vn, vm, true),
        5 => sha256_hash(vn, vd, vm, false),
        6 => {
            // SHA256SU1 Vd.4S, Vn.4S, Vm.4S.
            let s1 = |x: u32| x.rotate_right(17) ^ x.rotate_right(19) ^ (x >> 10);
            let r0 = vd[0].wrapping_add(vn[1]).wrapping_add(s1(vm[2]));
            let r1 = vd[1].wrapping_add(vn[2]).wrapping_add(s1(vm[3]));
            let r2 = vd[2].wrapping_add(vn[3]).wrapping_add(s1(r0));
            let r3 = vd[3].wrapping_add(vm[0]).wrapping_add(s1(r1));
            [r0, r1, r2, r3]
        }
        _ => return undefined(cpu, pc),
    };
    set_vwords(cpu, d, out);
    pc + 4
}
