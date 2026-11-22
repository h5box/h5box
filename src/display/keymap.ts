// The keyboard: the XKB keymap wl_keyboard.keymap sends (a US layout), and the state of its modifiers that
// wl_keyboard.modifiers reports. Clients turn key codes into characters with the keymap (libxkbcommon); the
// display only tracks which modifiers are held and locked, as the keymap's actions say.
//
// The keymap is a reduction, by hand, of what xkeyboard-config 2.48 compiles for the layout "us" on a pc105
// keyboard: keycodes/evdev, types/basic and numpad(pc), compat/basic, misc, ledcaps and lednum, symbols/pc,
// keypad(x11) and us(basic), keeping the keys of a US keyboard (no media keys, no third level) and giving the
// keys with control or server levels (Print, Pause, the keypad's operators) their first level only. Those
// files carry no notices of their own (but for keypad layouts not used here); the package's COPYING gathers its
// contributors', all of them in LICENSES/xkeyboard-config-COPYING.txt. Among them:
//
//   Copyright (c) 1996 by Silicon Graphics Computer Systems, Inc.
//
//   Permission to use, copy, modify, and distribute this software and its documentation for any purpose and
//   without fee is hereby granted, provided that the above copyright notice appear in all copies and that both
//   that copyright notice and this permission notice appear in supporting documentation, and that the name of
//   Silicon Graphics not be used in advertising or publicity pertaining to distribution of the software
//   without specific prior written permission. Silicon Graphics makes no representation about the suitability
//   of this software for any purpose. It is provided "as is" without any express or implied warranty.
//
//   SILICON GRAPHICS DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE, INCLUDING ALL IMPLIED WARRANTIES OF
//   MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE. IN NO EVENT SHALL SILICON GRAPHICS BE LIABLE FOR ANY
//   SPECIAL, INDIRECT OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR
//   PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN
//   CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
//
//   Copyright (c) 1996 X Consortium
//
//   Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
//   associated documentation files (the "Software"), to deal in the Software without restriction, including
//   without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
//   copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the
//   following conditions:
//
//   The above copyright notice and this permission notice shall be included in all copies or substantial
//   portions of the Software.
//
//   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED
//   TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL
//   THE X CONSORTIUM BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT
//   OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
//   SOFTWARE.
//
//   Except as contained in this notice, the name of the X Consortium shall not be used in advertising or
//   otherwise to promote the sale, use or other dealings in this Software without prior written authorization
//   from the X Consortium.

/** Each key: its Linux key code (wl_keyboard.key; XKB's is 8 more), its XKB name, its keysyms by level. */
const KEYS = `
1 ESC Escape
2 AE01 1 exclam
3 AE02 2 at
4 AE03 3 numbersign
5 AE04 4 dollar
6 AE05 5 percent
7 AE06 6 asciicircum
8 AE07 7 ampersand
9 AE08 8 asterisk
10 AE09 9 parenleft
11 AE10 0 parenright
12 AE11 minus underscore
13 AE12 equal plus
14 BKSP BackSpace
15 TAB Tab ISO_Left_Tab
16 AD01 q Q
17 AD02 w W
18 AD03 e E
19 AD04 r R
20 AD05 t T
21 AD06 y Y
22 AD07 u U
23 AD08 i I
24 AD09 o O
25 AD10 p P
26 AD11 bracketleft braceleft
27 AD12 bracketright braceright
28 RTRN Return
29 LCTL Control_L
30 AC01 a A
31 AC02 s S
32 AC03 d D
33 AC04 f F
34 AC05 g G
35 AC06 h H
36 AC07 j J
37 AC08 k K
38 AC09 l L
39 AC10 semicolon colon
40 AC11 apostrophe quotedbl
41 TLDE grave asciitilde
42 LFSH Shift_L
43 BKSL backslash bar
44 AB01 z Z
45 AB02 x X
46 AB03 c C
47 AB04 v V
48 AB05 b B
49 AB06 n N
50 AB07 m M
51 AB08 comma less
52 AB09 period greater
53 AB10 slash question
54 RTSH Shift_R
55 KPMU KP_Multiply
56 LALT Alt_L
57 SPCE space
58 CAPS Caps_Lock
59 FK01 F1
60 FK02 F2
61 FK03 F3
62 FK04 F4
63 FK05 F5
64 FK06 F6
65 FK07 F7
66 FK08 F8
67 FK09 F9
68 FK10 F10
69 NMLK Num_Lock
70 SCLK Scroll_Lock
71 KP7 KP_Home KP_7
72 KP8 KP_Up KP_8
73 KP9 KP_Prior KP_9
74 KPSU KP_Subtract
75 KP4 KP_Left KP_4
76 KP5 KP_Begin KP_5
77 KP6 KP_Right KP_6
78 KPAD KP_Add
79 KP1 KP_End KP_1
80 KP2 KP_Down KP_2
81 KP3 KP_Next KP_3
82 KP0 KP_Insert KP_0
83 KPDL KP_Delete KP_Decimal
86 LSGT less greater
87 FK11 F11
88 FK12 F12
96 KPEN KP_Enter
97 RCTL Control_R
98 KPDV KP_Divide
99 PRSC Print
100 RALT Alt_R
102 HOME Home
103 UP Up
104 PGUP Prior
105 LEFT Left
106 RGHT Right
107 END End
108 DOWN Down
109 PGDN Next
110 INS Insert
111 DELE Delete
117 KPEQ KP_Equal
119 PAUS Pause
125 LWIN Super_L
126 RWIN Super_R
127 COMP Menu
`
  .trim()
  .split('\n')
  .map((line) => {
    const [code, name, ...syms] = line.split(' ');
    return { code: Number(code), name, syms };
  });

/** The real modifiers, as wl_keyboard.modifiers carries them. */
export const MOD = { shift: 1, lock: 2, control: 4, mod1: 8, mod2: 16, mod4: 64 } as const;

/** What a modifier key does (compat: SetMods, or LockMods for Lock and NumLock), by its first keysym. */
const MODIFIER_KEYS: Record<string, { mod: number; lock: boolean }> = {
  Shift_L: { mod: MOD.shift, lock: false },
  Shift_R: { mod: MOD.shift, lock: false },
  Caps_Lock: { mod: MOD.lock, lock: true },
  Control_L: { mod: MOD.control, lock: false },
  Control_R: { mod: MOD.control, lock: false },
  Alt_L: { mod: MOD.mod1, lock: false },
  Alt_R: { mod: MOD.mod1, lock: false },
  Num_Lock: { mod: MOD.mod2, lock: true },
  Super_L: { mod: MOD.mod4, lock: false },
  Super_R: { mod: MOD.mod4, lock: false },
};
const MOD_NAMES: [number, string][] = [[MOD.shift, 'Shift'], [MOD.lock, 'Lock'], [MOD.control, 'Control'], [MOD.mod1, 'Mod1'], [MOD.mod2, 'Mod2'], [MOD.mod4, 'Mod4']];

/** The modifier action of each key code that has one. */
const ACTIONS = new Map(KEYS.filter((k) => MODIFIER_KEYS[k.syms[0]]).map((k) => [k.code, MODIFIER_KEYS[k.syms[0]]]));

/** The Linux key codes the keymap has. */
export const KEYMAP_CODES: ReadonlySet<number> = new Set(KEYS.map((k) => k.code));

/** The keymap, in the text format (XKB_KEYMAP_FORMAT_TEXT_V1). */
export function keymapText(): string {
  const keycodes = KEYS.map((k) => `<${k.name}> = ${k.code + 8};`);
  const symbols = KEYS.map((k) => `key <${k.name}> { [ ${k.syms.join(', ')} ] };`);
  const modmap = MOD_NAMES.map(([bit, name]) => `modifier_map ${name} { ${Object.keys(MODIFIER_KEYS).filter((s) => MODIFIER_KEYS[s].mod === bit).join(', ')} };`);
  return `xkb_keymap {
xkb_keycodes "evdev" {
minimum = 8;
maximum = 255;
${keycodes.join('\n')}
indicator 1 = "Caps Lock";
indicator 2 = "Num Lock";
};
xkb_types "basic+numpad" {
virtual_modifiers NumLock;
type "ONE_LEVEL" { modifiers = None; map[None] = Level1; level_name[Level1] = "Any"; };
type "TWO_LEVEL" { modifiers = Shift; map[Shift] = Level2; level_name[Level1] = "Base"; level_name[Level2] = "Shift"; };
type "ALPHABETIC" { modifiers = Shift + Lock; map[Shift] = Level2; map[Lock] = Level2; level_name[Level1] = "Base"; level_name[Level2] = "Caps"; };
type "KEYPAD" { modifiers = NumLock; map[None] = Level1; map[NumLock] = Level2; level_name[Level1] = "Base"; level_name[Level2] = "Number"; };
};
xkb_compatibility "basic+misc" {
virtual_modifiers NumLock, Alt, Super;
interpret.repeat = False;
setMods.clearLocks = True;
interpret Any + Lock { action = LockMods(modifiers = Lock); };
interpret Num_Lock + Any { virtualModifier = NumLock; action = LockMods(modifiers = NumLock); };
interpret Alt_L + Any { virtualModifier = Alt; action = SetMods(modifiers = modMapMods); };
interpret Alt_R + Any { virtualModifier = Alt; action = SetMods(modifiers = modMapMods); };
interpret Super_L + Any { virtualModifier = Super; action = SetMods(modifiers = modMapMods); };
interpret Super_R + Any { virtualModifier = Super; action = SetMods(modifiers = modMapMods); };
interpret Any + Any { action = SetMods(modifiers = modMapMods); };
indicator "Caps Lock" { whichModState = Locked; modifiers = Lock; };
indicator "Num Lock" { whichModState = Locked; modifiers = NumLock; };
};
xkb_symbols "pc+us" {
name[Group1] = "English (US)";
${symbols.join('\n')}
${modmap.join('\n')}
};
};
`;
}

/**
 * The modifiers of a keyboard, as the keymap's actions change them: a modifier key holds its modifier while it
 * is down (depressed); Caps Lock and Num Lock also lock theirs on the first press and unlock it on the release
 * of the next (XKB's LockMods).
 */
export class Modifiers {
  depressed = 0;
  locked = 0;
  /** Lock keys held, with the locks their release takes off. */
  private readonly unlocks = new Map<number, number>();
  private readonly held = new Set<number>();

  /** Key `code` went down or up; whether the modifiers changed. */
  key(code: number, pressed: boolean): boolean {
    const action = ACTIONS.get(code);
    if (!action) return false;
    const before = [this.depressed, this.locked];
    if (pressed) {
      this.held.add(code);
      if (action.lock) {
        this.unlocks.set(code, this.locked & action.mod);
        this.locked |= action.mod;
      }
    } else {
      this.held.delete(code);
      if (action.lock) {
        this.locked &= ~(this.unlocks.get(code) ?? 0);
        this.unlocks.delete(code);
      }
    }
    this.depressed = 0;
    for (const c of this.held) this.depressed |= ACTIONS.get(c)!.mod;
    return before[0] !== this.depressed || before[1] !== this.locked;
  }
}
