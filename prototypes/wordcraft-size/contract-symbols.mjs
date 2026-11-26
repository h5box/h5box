// An attribution reader for Rust v0 symbols. It keeps the impl's defining
// path, which demanglers normally hide, and the optional instantiating crate.
// https://doc.rust-lang.org/rustc/symbol-mangling/v0.html
// Linked bodies can contain inlined code from any crate. Names cannot split it.

class V0 {
  constructor(symbol) {
    this.text = symbol.slice(2);
    this.pos = 0;
    this.generic = false;
  }

  get next() { return this.text[this.pos] ?? ''; }

  eat(char) {
    if (this.next !== char) return false;
    this.pos++;
    return true;
  }

  expect(char) {
    if (!this.eat(char)) throw new Error('expected ' + char);
  }

  token(re) {
    const end = this.text.indexOf('_', this.pos);
    if (end < 0) throw new Error('unterminated number');
    const token = this.text.slice(this.pos, end);
    if (!re.test(token)) throw new Error('invalid number');
    this.pos = end + 1;
    return token;
  }

  optional(tag) {
    if (this.eat(tag)) this.token(/^[0-9a-zA-Z]*$/);
  }

  ident(hasDisambiguator = true) {
    if (hasDisambiguator) this.optional('s');
    const unicode = this.eat('u');
    const start = this.pos;
    if (!this.eat('0')) while (/^[0-9]$/.test(this.next)) this.pos++;
    if (start === this.pos) throw new Error('missing identifier length');
    const len = Number(this.text.slice(start, this.pos));
    this.eat('_');
    const name = this.text.slice(this.pos, this.pos + len);
    if (name.length !== len || !/^[0-9A-Za-z_]*$/.test(name)) throw new Error('invalid identifier');
    this.pos += len;
    return (unicode ? 'punycode:' : '') + name;
  }

  backref() {
    const from = this.pos - 1;
    const digits = this.token(/^[0-9a-zA-Z]*$/);
    let n = 0;
    for (const c of digits) {
      const code = c.charCodeAt(0);
      n = n * 62 + (code >= 97 ? code - 87 : code >= 65 ? code - 29 : code - 48);
      if (n + 1 >= from) throw new Error('invalid back reference');
    }
    const offset = digits ? n + 1 : 0;
    if (offset >= from) throw new Error('invalid back reference');
    return offset;
  }

  atReference(read) {
    const ref = this.backref();
    const pos = this.pos;
    this.pos = ref;
    const result = read();
    this.pos = pos;
    return result;
  }

  list(read) {
    while (!this.eat('E')) read();
  }

  path(depth = 0) {
    if (depth > 256) throw new Error('excessive symbol depth');
    const tag = this.next;
    this.pos++;
    const child = () => this.path(depth + 1);
    const type = () => this.type(depth + 1);
    switch (tag) {
      case 'C':
        return { names: [this.ident()], kind: 'definition' };
      case 'N': {
        const ns = this.next;
        if (!/^[a-zA-Z]$/.test(ns)) throw new Error('invalid namespace');
        this.pos++;
        const parent = child();
        const name = this.ident();
        if (/^[A-Z]$/.test(ns)) {
          const kind = ns === 'C' ? 'closure' : ns === 'S' ? 'shim' : 'generated';
          return { ...parent, kind };
        }
        if (!name) return parent;
        return { ...parent, names: [...parent.names, name],
          valueAt: parent.valueAt ?? (ns === 'v' ? parent.names.length : undefined) };
      }
      case 'M':
      case 'X': {
        this.optional('s');
        const parent = child();
        const self = type();
        const trait = tag === 'X' ? child() : undefined;
        return { ...parent, kind: 'impl', implType: self?.names.join('::'), trait: trait?.names.join('::') };
      }
      case 'Y': {
        const self = type();
        return { ...child(), kind: 'trait-default', implType: self?.names.join('::') };
      }
      case 'I': {
        this.generic = true;
        const parent = child();
        this.list(() => {
          if (this.eat('L')) this.token(/^[0-9a-zA-Z]*$/);
          else if (this.eat('K')) this.constant(depth + 1);
          else type();
        });
        return parent;
      }
      case 'B':
        return this.atReference(child);
      default:
        throw new Error('unsupported path tag');
    }
  }

  type(depth) {
    if (depth > 256) throw new Error('excessive symbol depth');
    this.eat('w');
    if (/^[a-z]$/.test(this.next)) {
      this.pos++;
      return;
    }
    const child = () => this.type(depth + 1);
    const constant = () => this.constant(depth + 1);
    const path = () => this.path(depth + 1);
    const tag = this.next;
    if ('RQPOSATFDWB'.includes(tag) && tag) this.pos++;
    switch (tag) {
      case 'R':
      case 'Q':
        this.optional('L');
        return child();
      case 'P':
      case 'O':
      case 'S':
        return child();
      case 'A': {
        const item = child();
        constant();
        return item;
      }
      case 'T':
        this.list(child);
        return;
      case 'F':
        this.optional('G');
        this.eat('U');
        if (this.eat('K') && !this.eat('C')) this.ident(false);
        this.list(child);
        child();
        return;
      case 'D':
        this.optional('G');
        this.list(() => {
          path();
          while (this.eat('p')) {
            this.ident(false);
            if (this.eat('K')) constant();
            else child();
          }
        });
        this.expect('L');
        this.token(/^[0-9a-zA-Z]*$/);
        return;
      case 'W': {
        const item = child();
        this.pattern(depth + 1);
        return item;
      }
      case 'B':
        return this.atReference(child);
      default:
        return path();
    }
  }

  pattern(depth) {
    if (depth > 256) throw new Error('excessive symbol depth');
    if (this.eat('R')) {
      this.constant(depth + 1);
      this.constant(depth + 1);
    } else if (this.eat('O')) {
      this.list(() => this.pattern(depth + 1));
    } else {
      this.expect('N');
    }
  }

  constant(depth) {
    if (depth > 256) throw new Error('excessive symbol depth');
    const tag = this.next;
    this.pos++;
    const child = () => this.constant(depth + 1);
    if (tag === 'p') return;
    if (/^[htmyojaslxnbice]$/.test(tag)) {
      if (/^[aslxni]$/.test(tag)) this.eat('n');
      this.token(/^[0-9a-f]*$/);
    } else if (tag === 'R' || tag === 'Q') {
      child();
    } else if (tag === 'A' || tag === 'T') {
      this.list(child);
    } else if (tag === 'B') {
      this.backref();
    } else if (tag === 'V') {
      this.path(depth + 1);
      if (this.eat('T')) this.list(child);
      else if (this.eat('S')) this.list(() => { this.ident(); child(); });
      else this.expect('U');
    } else {
      throw new Error('unsupported constant tag');
    }
  }
}

/** The named definition and, where encoded separately, the crate instantiating it. */
export function rustSymbolOwner(symbol) {
  const unknown = (kind) => ({ crate: null, module: null, kind, instantiatingCrate: null });
  if (!symbol) return unknown('unnamed');
  if (!symbol.startsWith('_R')) {
    // The legacy Rust scheme shares its prefix with C++. Require the Rust hash.
    if (!/^_ZN.*17h[0-9a-f]{16}E(?:[.$].*)?$/.test(symbol)) return unknown('other');
    const reader = new V0(symbol);
    reader.pos = 1;
    let names;
    try {
      names = [];
      while (!reader.eat('E')) names.push(reader.ident(false));
    } catch {
      return unknown('unsupported-rust');
    }
    const definition = names.slice(0, -1).join('::');
    return { crate: names[0], module: names.slice(1, -2).join('::'), definition, kind: 'legacy',
      instantiatingCrate: null, generic: null };
  }
  try {
    const reader = new V0(symbol);
    const path = reader.path();
    const definitionKey = symbol.slice(0, reader.pos + 2);
    const generic = reader.generic;
    const instantiatingCrate = /^[CNMXYIB]$/.test(reader.next) ? reader.path().names[0] : null;
    if (reader.next && reader.next !== '.' && reader.next !== '$') throw new Error('trailing symbol');
    const { names, valueAt, implType, trait } = path;
    const definition = names.join('::');
    const kind = /^core::ptr::(?:drop_in_place|drop_glue)$/.test(definition) ? 'drop-glue' : path.kind;
    return { crate: names[0], module: names.slice(1, valueAt ?? -1).join('::'), definition,
      kind, instantiatingCrate, generic, implType, trait, definitionKey };
  } catch {
    return unknown('unsupported-rust-v0');
  }
}
