// A small strict XML reader for editing Office parts in place.
//
// Every node remembers the slice of source it came from, and serialising copies
// that slice unless something inside it was changed. Whatever we do not touch
// therefore survives character for character: comments, odd quoting, unknown
// extensions, attribute order. DTDs are refused outright, which also rules out
// entity-expansion and external-entity tricks.

const XML_NS = 'http://www.w3.org/XML/1998/namespace';
const MAX_DEPTH = 256;
const NAME = /[A-Za-z_:\u00C0-\u{EFFFF}][\w:.\-\u00B7\u00C0-\u{EFFFF}]*/uy;
// Anything outside the XML 1.0 character range, including unpaired surrogates.
const ILLEGAL = /[^\t\n\r\u{20}-\u{D7FF}\u{E000}-\u{FFFD}\u{10000}-\u{10FFFF}]/gu;
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export class XmlError extends Error {
  constructor(message, code = 'xml-malformed') {
    super(message);
    this.name = 'XmlError';
    this.code = code;
  }
}

/** Drop characters XML 1.0 cannot carry, even escaped. */
export const stripIllegal = (s) => String(s ?? '').replace(ILLEGAL, '');
export const escapeText = (s) => stripIllegal(s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r/g, '&#13;');
export const escapeAttr = (s) => escapeText(s)
  .replace(/"/g, '&quot;').replace(/\n/g, '&#10;').replace(/\t/g, '&#9;');

function decode(s) {
  if (!s.includes('&')) return s;
  return s.replace(/&([^;&]*)(;?)/g, (whole, name, semi) => {
    if (!semi) throw new XmlError(`unterminated entity near "${whole.slice(0, 20)}"`);
    if (Object.hasOwn(ENTITIES, name)) return ENTITIES[name];
    const m = /^#(?:x([0-9A-Fa-f]{1,6})|([0-9]{1,7}))$/.exec(name);
    if (!m) throw new XmlError(`unknown entity "&${name};"`);
    const cp = m[1] ? parseInt(m[1], 16) : parseInt(m[2], 10);
    const ch = cp <= 0x10FFFF ? String.fromCodePoint(cp) : '';
    if (!ch || stripIllegal(ch) !== ch) throw new XmlError(`illegal character reference "&${name};"`);
    return ch;
  });
}

const qname = (name) => {
  const i = name.indexOf(':');
  return i < 0 ? ['', name] : [name.slice(0, i), name.slice(i + 1)];
};

export class XmlElement {
  constructor(name, parent, start) {
    this.name = name;
    [this.prefix, this.local] = qname(name);
    this.ns = '';
    this.parent = parent;
    // Offsets into the source: element, end of opening tag, start of closing tag.
    this.start = start;
    this.openEnd = -1;
    this.closeStart = -1;
    this.end = -1;
    this.attrs = [];        // { name, value, raw } where raw includes leading space
    this.children = [];     // XmlElement | { raw, text? }
    this.selfClosing = false;
    this.scope = parent?.scope ?? { xml: XML_NS, '': '' };
    this.dirty = false;     // this element or something below it changed
    this.attrsDirty = false;
  }

  /** Attribute by its written name; null when absent. */
  attr(name) { return this.attrs.find((a) => a.name === name)?.value ?? null; }

  /** Attribute by namespace and local name, whatever prefix the file chose. */
  attrNS(ns, local) {
    for (const a of this.attrs) {
      const [p, l] = qname(a.name);
      if (p && l === local && this.scope[p] === ns) return a.value;
    }
    return null;
  }

  setAttr(name, value) {
    const v = String(value);
    const raw = ` ${name}="${escapeAttr(v)}"`;
    const a = this.attrs.find((x) => x.name === name);
    if (a) { if (a.value === v) return; a.value = v; a.raw = raw; } else this.attrs.push({ name, value: v, raw });
    this.attrsDirty = true;
    this.touch();
  }

  removeAttr(name) {
    const i = this.attrs.findIndex((a) => a.name === name);
    if (i < 0) return;
    this.attrs.splice(i, 1);
    this.attrsDirty = true;
    this.touch();
  }

  touch() { for (let e = this; e && !e.dirty; e = e.parent) e.dirty = true; }

  is(ns, local) { return this.ns === ns && this.local === local; }
  child(ns, local) { return this.children.find((c) => c instanceof XmlElement && c.is(ns, local)) ?? null; }
  childrenNamed(ns, local) { return this.children.filter((c) => c instanceof XmlElement && c.is(ns, local)); }

  /** Follow a chain of children: el.path(P, 'nvSpPr', 'nvPr', 'ph'). */
  path(ns, ...locals) {
    let e = this;
    for (const l of locals) { e = e.child(ns, l); if (!e) return null; }
    return e;
  }

  * descendants() {
    for (const c of this.children) if (c instanceof XmlElement) { yield c; yield* c.descendants(); }
  }

  get text() {
    let s = '';
    for (const c of this.children) s += c instanceof XmlElement ? c.text : (c.text ?? '');
    return s;
  }

  /** Insert ready-made markup at a child index (default: the end). */
  insert(xml, index = this.children.length) {
    const node = { raw: xml };
    this.children.splice(index, 0, node);
    this.touch();
    return node;
  }

  /** Remove a child and return the index it held. */
  remove(node) {
    const i = this.children.indexOf(node);
    if (i >= 0) { this.children.splice(i, 1); this.touch(); }
    return i;
  }
}

/** Bytes to text, honouring a byte-order mark; anything not valid is refused. */
export function decodeXml(bytes) {
  const utf16 = bytes[0] === 0xFF && bytes[1] === 0xFE ? 'utf-16le'
    : bytes[0] === 0xFE && bytes[1] === 0xFF ? 'utf-16be' : null;
  let text;
  try {
    text = new TextDecoder(utf16 || 'utf-8', { fatal: true, ignoreBOM: !utf16 }).decode(bytes);
  } catch {
    throw new XmlError('text is not valid UTF-8 or UTF-16', 'xml-encoding');
  }
  const enc = /^\uFEFF?<\?xml[^>]*?encoding\s*=\s*["']([^"']+)["']/.exec(text)?.[1];
  if (enc && !/^(utf-?8|utf-?16(le|be)?|us-ascii)$/i.test(enc)) {
    throw new XmlError(`unsupported encoding "${enc}"`, 'xml-encoding');
  }
  // Parts are always written back as UTF-8.
  return utf16 ? text.replace(/^(<\?xml[^>]*?encoding\s*=\s*["'])[^"']+/, '$1UTF-8') : text;
}

/**
 * Parse text or bytes into { source, nodes, root }. Throws XmlError.
 * `onClose(element)` is called as each element ends; returning false discards the
 * element, so a long list can be read without holding all of it.
 */
export function parseXml(input, { onClose, maxChildren = Infinity } = {}) {
  const src = typeof input === 'string' ? input : decodeXml(input);
  const fail = (msg, at) => {
    throw new XmlError(`${msg} (line ${src.slice(0, at).split('\n').length})`);
  };
  const illegal = src.search(ILLEGAL);
  if (illegal >= 0) fail('character not allowed in XML', illegal);
  const nodes = [];
  let root = null;
  let cur = null;
  let depth = 0;
  const first = src.charCodeAt(0) === 0xFEFF ? 1 : 0;
  let i = first;
  const add = (n) => {
    // A small file can unpack to millions of empty elements, each costing hundreds of bytes.
    if (cur && cur.children.length >= maxChildren) throw new XmlError('one part of the file has too many pieces', 'xml-too-large');
    (cur ? cur.children : nodes).push(n);
  };
  const until = (token, from) => {
    const j = src.indexOf(token, from);
    if (j < 0) fail(`missing "${token}"`, from);
    return j;
  };
  const readName = (at) => {
    NAME.lastIndex = at;
    const m = NAME.exec(src);
    if (!m) fail('expected a name', at);
    return m[0];
  };
  const skipSpace = () => {
    for (let c = src.charCodeAt(i); c === 32 || c === 10 || c === 9 || c === 13; c = src.charCodeAt(i)) i++;
  };

  while (i < src.length) {
    if (src[i] !== '<') {
      let j = src.indexOf('<', i);
      if (j < 0) j = src.length;
      const raw = src.slice(i, j);
      if (!cur && raw.trim()) fail('text outside the document element', i);
      if (raw.includes(']]>')) fail('"]]>" in text', i);
      add({ raw, text: decode(raw) });
      i = j;
    } else if (src.startsWith('<!--', i)) {
      const j = until('-->', i + 4) + 3;
      if (src.slice(i + 4, j - 3).includes('--')) fail('"--" inside a comment', i);
      add({ raw: src.slice(i, j) });
      i = j;
    } else if (src.startsWith('<![CDATA[', i)) {
      if (!cur) fail('CDATA outside the document element', i);
      const j = until(']]>', i + 9);
      add({ raw: src.slice(i, j + 3), text: src.slice(i + 9, j) });
      i = j + 3;
    } else if (src.startsWith('<?', i)) {
      const j = until('?>', i + 2) + 2;
      if (i !== first && /^xml$/i.test(readName(i + 2))) fail('misplaced XML declaration', i);
      add({ raw: src.slice(i, j) });
      i = j;
    } else if (src.startsWith('<!', i)) {
      throw new XmlError('document type declarations are not allowed', 'xml-dtd');
    } else if (src[i + 1] === '/') {
      const j = until('>', i);
      const name = src.slice(i + 2, j).trimEnd();
      if (!cur || cur.name !== name) fail(`"</${name}>" does not close "<${cur?.name ?? ''}>"`, i);
      cur.closeStart = i;
      cur.end = j + 1;
      const closed = cur;
      cur = cur.parent;
      if (onClose?.(closed) === false) cur?.children.pop();
      depth--;
      i = j + 1;
    } else {
      if (!cur && root) fail('more than one document element', i);
      const start = i;
      const el = new XmlElement(readName(i + 1), cur, start);
      i += 1 + el.name.length;
      let scope = el.scope;
      for (;;) {
        const gap = i;
        skipSpace();
        if (src[i] === '>') { i++; break; }
        if (src[i] === '/' && src[i + 1] === '>') { el.selfClosing = true; i += 2; break; }
        if (i >= src.length) fail('unterminated tag', start);
        if (gap === i) fail('missing space before an attribute', i);
        const name = readName(i);
        i += name.length;
        skipSpace();
        if (src[i] !== '=') fail(`attribute "${name}" has no value`, i);
        i++;
        skipSpace();
        const q = src[i];
        if (q !== '"' && q !== "'") fail(`attribute "${name}" is not quoted`, i);
        const j = until(q, i + 1);
        const rawValue = src.slice(i + 1, j);
        if (rawValue.includes('<')) fail(`"<" in attribute "${name}"`, i);
        if (el.attrs.some((a) => a.name === name)) fail(`duplicate attribute "${name}"`, i);
        const value = decode(rawValue.replace(/\r\n|[\r\n\t]/g, ' '));
        i = j + 1;
        el.attrs.push({ name, value, raw: src.slice(gap, i) });
        if (name === 'xmlns' || name.startsWith('xmlns:')) {
          if (scope === el.scope) scope = Object.create(scope);
          scope[name === 'xmlns' ? '' : name.slice(6)] = value;
        }
      }
      el.scope = scope;
      el.openEnd = i;
      if (scope[el.prefix] === undefined) fail(`undeclared prefix "${el.prefix}"`, start);
      el.ns = scope[el.prefix];
      for (const a of el.attrs) {
        const [p] = qname(a.name);
        if (p && p !== 'xmlns' && scope[p] === undefined) fail(`undeclared prefix "${p}"`, start);
      }
      add(el);
      if (!cur) root = el;
      if (el.selfClosing) {
        el.closeStart = el.end = i;
        if (onClose?.(el) === false) cur?.children.pop();
      } else {
        if (++depth > MAX_DEPTH) throw new XmlError(`elements nested deeper than ${MAX_DEPTH}`);
        cur = el;
      }
    }
  }
  if (cur) fail(`"<${cur.name}>" is never closed`, cur.start);
  if (!root) throw new XmlError('no document element');
  return { source: src, nodes, root };
}

function write(node, src) {
  if (!(node instanceof XmlElement)) return node.raw;
  if (!node.dirty) return src.slice(node.start, node.end);
  const body = node.children.map((c) => write(c, src)).join('');
  if (!node.attrsDirty && !node.selfClosing) {
    return src.slice(node.start, node.openEnd) + body + src.slice(node.closeStart, node.end);
  }
  const open = `<${node.name}${node.attrs.map((a) => a.raw).join('')}`;
  return body || !node.selfClosing ? `${open}>${body}</${node.name}>` : `${open}/>`;
}

/** The document as text, unchanged wherever it was not edited. */
export function serializeXml(doc) {
  const bom = doc.source.charCodeAt(0) === 0xFEFF ? '\uFEFF' : '';
  return bom + doc.nodes.map((n) => write(n, doc.source)).join('');
}
