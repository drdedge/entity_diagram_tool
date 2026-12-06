// FR-1c — CSV / XLSX entity-register import (R18.1).
//
// A register is the artefact analysts actually have: one row per (entity, parent)
// with the ownership percentage and whatever annotation columns the deal team
// kept. This module turns that table into a canonical model matching
// schemas/model.schema.json, and it is deliberately tolerant about *shape* while
// being strict about *loss*: anything it cannot express is reported as a finding,
// never dropped silently (the R18.4 principle applied to the flat form).
//
// Tolerances
//   - UTF-8 BOM, CRLF, quoted fields with embedded delimiters/newlines/quotes
//   - `,` `;` or tab delimiters, sniffed from the header row
//   - any column order; header aliases (see HEADERS)
//   - blank rows and blank trailing columns anywhere in the file
//   - junk rows before the header row (reported, not silently skipped)
//   - several rows for one entity — that is how multiple parents are expressed
//
// Metadata that a flat table has nowhere to put (diagram title, theme pin,
// footnote bodies, group ids) comes from `#` directive lines above the header,
// or from `opts.diagram` / `opts.footnotes` / `opts.groups`. Directives win over
// nothing; opts win over directives.
//
// Determinism: every emitted array is ordered by first appearance in the file,
// never by hash-map iteration, so the same register always yields the same model
// bytes and therefore the same modelHash (R11).

import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

/* ------------------------------------------------------------------ *
 * Header aliases. Compared after lower-casing and collapsing every
 * non-alphanumeric run to a single space.
 * ------------------------------------------------------------------ */
export const HEADERS = {
  id: ['id', 'entity id', 'entityid', 'code', 'entity code', 'ref', 'reference', 'key', 'short id'],
  name: ['entity', 'name', 'entity name', 'company', 'company name', 'legal name', 'legal entity',
    'subsidiary', 'entity legal name', 'member'],
  parent: ['parent', 'parent entity', 'parent id', 'parent name', 'immediate parent', 'held by',
    'holder', 'shareholder', 'owner', 'owned by', 'direct parent'],
  pct: ['%', 'pct', 'percent', 'percentage', 'ownership', 'ownership %', 'ownership pct',
    'holding', 'holding %', 'stake', 'stake %', 'shareholding', 'shareholding %', 'interest',
    'owned %', 'economic %', 'equity %'],
  voting_pct: ['voting', 'voting %', 'voting pct', 'voting interest'],
  jurisdiction: ['jurisdiction', 'juris', 'jur', 'country', 'country of incorporation',
    'incorporation', 'place of incorporation', 'domicile', 'coi'],
  tags: ['tags', 'tag', 'role', 'roles', 'classification', 'credit role'],
  kind: ['kind', 'type', 'entity type'],
  short: ['short', 'short name', 'display name', 'abbrev', 'abbreviation'],
  group: ['group', 'groups', 'group box', 'grouping', 'containment'],
  overlay: ['overlay', 'overlays', 'perimeter', 'perimeters'],
  footnote: ['footnote', 'footnotes', 'note', 'notes', 'footnote text'],
  external: ['external', 'third party', 'third party flag'],
  wide: ['wide'],
  other_holders: ['other holders', 'other shareholders', 'minority', 'balance', 'residual holders'],
  style: ['style', 'line style', 'edge style', 'holding style'],
  label: ['label', 'pct label', 'edge label'],
  group_id: ['group id', 'group ref', 'group key'],
};

const KIND_ENUM = ['entity', 'jv', 'person', 'management', 'sponsor', 'branch', 'trust'];
// Role vocabulary the theme service understands (DL-15). Only an exact
// case-insensitive match is re-cased; anything else passes through verbatim.
const ROLE_CANON = ['Borrower', 'Issuer', 'Guarantor', 'Non-Guarantor', 'Sponsor', 'Management',
  'JV Partner', 'Obligor', 'Target'];
const DIAGRAM_KEYS = ['title', 'subtitle', 'as_at', 'theme', 'source', 'label_policy', 'dual_pct', 'comb_max'];
const TARGET_KEYS = ['template', 'layout', 'region', 'slide'];
const EMPTY = new Set(['', '-', '–', '—', 'n/a', 'na', 'none', 'null', 'nil', '#n/a']);

const norm = (s) => String(s ?? '').replace(/\uFEFF/g, '').trim();
const headerKey = (s) => norm(s).toLowerCase().replace(/[^a-z0-9%]+/g, ' ').trim();
const blank = (v) => EMPTY.has(norm(v).toLowerCase());
const cell = (v) => (blank(v) ? '' : norm(v));
/** Multi-value cell: `;` and `|` always separate; `,` separates tag lists only. */
const splitOn = (v, re) => String(v).split(re).map((s) => s.trim()).filter(Boolean);
const splitRefs = (v) => splitOn(v, /[;|]/);
const splitTags = (v) => splitOn(v, /[;|,]/);

export function slug(s) {
  const out = String(s).normalize('NFKD').replace(/[\u0300-\u036F]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return out || 'x';
}

/* ------------------------------------------------------------------ *
 * Delimited-text reader (RFC 4180 + the tolerances above)
 * ------------------------------------------------------------------ */
export function sniffDelimiter(text) {
  for (const raw of text.split(/\r?\n/)) {
    const line = norm(raw);
    if (!line || line.startsWith('#')) continue;
    const counts = [[',', 0], [';', 0], ['\t', 0]];
    let q = false;
    for (const ch of line) {
      if (ch === '"') q = !q;
      else if (!q) for (const c of counts) if (ch === c[0]) c[1]++;
    }
    counts.sort((a, b) => b[1] - a[1]);
    return counts[0][1] > 0 ? counts[0][0] : ',';
  }
  return ',';
}

/** Parse delimited text into rows of strings. Quoted fields may span lines. */
export function parseDelimited(text, delimiter) {
  const src = String(text).replace(/^\uFEFF/, '');
  const d = delimiter || sniffDelimiter(src);
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  let i = 0;
  const push = () => { row.push(field); field = ''; };
  const endRow = () => { push(); rows.push(row); row = []; };
  while (i < src.length) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i += 2; continue; }
        quoted = false; i++; continue;
      }
      field += ch; i++; continue;
    }
    if (ch === '"' && field === '') { quoted = true; i++; continue; }
    if (ch === d) { push(); i++; continue; }
    if (ch === '\r') { i += src[i + 1] === '\n' ? 2 : 1; endRow(); continue; }
    if (ch === '\n') { i++; endRow(); continue; }
    field += ch; i++;
  }
  if (field !== '' || row.length) endRow();
  return rows;
}

/* ------------------------------------------------------------------ *
 * Directives (`# key: value` above the header)
 * ------------------------------------------------------------------ */
const DIRECTIVE_RE = /^([a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)?|(?:footnote|group|overlay)\s+[^:]+?)\s*:\s*(.*)$/i;

// A `#` in the first cell makes the whole row a comment. A spreadsheet will have
// split a prose comment (or a directive value) on every comma it contains, so the
// row is rejoined with the delimiter it was split on before it is read.
function isCommentRow(row) {
  return !!row.length && norm(row[0]).startsWith('#');
}
function commentBody(row, delimiter) {
  const cells = row.slice();
  while (cells.length && norm(cells[cells.length - 1]) === '') cells.pop();
  return cells.join(delimiter || ',').trim().replace(/^#+\s*/, '');
}

/* ------------------------------------------------------------------ *
 * Core: rows -> canonical model
 * ------------------------------------------------------------------ */
export function importRows(rows, opts = {}) {
  const findings = [];
  const add = (code, severity, subject, message) => findings.push({ code, severity, subject, message });

  const diagram = {};
  const footnoteDecl = new Map();   // id -> text
  const groupDecl = [];            // { id, label }
  const overlayDecl = [];          // { id, label, style }

  /* -- directives ------------------------------------------------------ */
  let headerAt = -1;
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    if (row.every((c) => norm(c) === '')) continue;
    if (isCommentRow(row)) {
      const body = commentBody(row, opts.delimiter);
      const m = DIRECTIVE_RE.exec(body);
      if (!m) continue;                                   // prose comment
      const key = m[1].trim();
      const value = m[2].trim();
      const lower = key.toLowerCase();
      if (DIAGRAM_KEYS.includes(lower)) {
        diagram[lower] = lower === 'dual_pct' ? /^(true|yes|1|on)$/i.test(value)
          : lower === 'comb_max' ? Number(value) : value;
      } else if (lower.startsWith('target.') && TARGET_KEYS.includes(lower.slice(7))) {
        diagram.target = diagram.target || {};
        const k = lower.slice(7);
        diagram.target[k] = k === 'slide' ? Number(value) : value;
      } else if (/^footnote\s+/i.test(key)) {
        const id = Number(key.replace(/^footnote\s+/i, '').trim());
        if (!Number.isInteger(id) || id < 1) add('register-bad-directive', 'error', key, `footnote directive "${key}" does not name a positive integer id`);
        else footnoteDecl.set(id, value);
      } else if (/^group\s+/i.test(key)) {
        const id = key.replace(/^group\s+/i, '').trim();
        groupDecl.push({ id, label: value || id });
      } else if (/^overlay\s+/i.test(key)) {
        const id = key.replace(/^overlay\s+/i, '').trim();
        const [label, style] = value.split('|').map((s) => s.trim());
        overlayDecl.push({ id, label: label || id, style: style || undefined });
      } else {
        add('register-unknown-directive', 'warn', key, `directive "${key}" is not recognised and was not applied`);
      }
      continue;
    }
    // first non-comment, non-blank row that looks like a header wins
    const keys = row.map(headerKey);
    if (keys.some((k) => HEADERS.name.includes(k)) || keys.some((k) => HEADERS.id.includes(k))) { headerAt = r; break; }
    add('register-preamble-row', 'warn', `row ${r + 1}`,
      `row ${r + 1} sits above the header row and was not imported: ${row.filter(Boolean).slice(0, 4).join(' | ')}`);
  }
  if (headerAt < 0) {
    add('register-no-header', 'error', '(file)', 'no header row found: expected a column named entity/name (or id)');
    return { ok: false, model: null, findings, stats: { rows: 0, entities: 0, holdings: 0 } };
  }

  /* -- header mapping -------------------------------------------------- */
  const colOf = {};             // field -> column index
  const unknown = [];
  rows[headerAt].forEach((raw, c) => {
    const k = headerKey(raw);
    if (!k) return;
    const field = Object.keys(HEADERS).find((f) => HEADERS[f].includes(k));
    if (!field) { unknown.push({ c, raw: norm(raw) }); return; }
    if (colOf[field] === undefined) colOf[field] = c;
    else add('register-duplicate-column', 'warn', norm(raw), `column "${norm(raw)}" repeats the "${field}" field; the leftmost is used`);
  });
  for (const u of unknown) {
    add('register-unknown-column', 'warn', u.raw,
      `column "${u.raw}" is not a recognised register field and was not imported`);
  }
  if (colOf.name === undefined && colOf.id === undefined) {
    add('register-no-header', 'error', '(file)', 'header row has neither an entity-name nor an id column');
    return { ok: false, model: null, findings, stats: { rows: 0, entities: 0, holdings: 0 } };
  }

  const get = (row, field) => (colOf[field] === undefined ? '' : cell(row[colOf[field]]));
  const rawGet = (row, field) => (colOf[field] === undefined ? '' : norm(row[colOf[field]]));

  /* -- pass 1: entities in first-appearance order ----------------------- */
  const order = [];                     // entity ids in first-appearance order
  const ents = new Map();               // id -> entity object under construction
  const byName = new Map();             // lower name -> id
  const dataRows = [];                  // { row, n (1-based file row), id }
  const bool = (v) => /^(true|yes|y|1|x|on)$/i.test(v);

  const setAttr = (e, key, value, subject, rowNo) => {
    if (value === '' || value === undefined) return;
    if (e[key] === undefined) { e[key] = value; return; }
    const same = Array.isArray(value) ? JSON.stringify(e[key]) === JSON.stringify(value) : e[key] === value;
    if (!same) {
      add('register-conflicting-attribute', 'warn', subject,
        `row ${rowNo} gives ${key}="${Array.isArray(value) ? value.join(', ') : value}" for "${subject}" `
        + `but an earlier row gave "${Array.isArray(e[key]) ? e[key].join(', ') : e[key]}"; the first value is kept`);
    }
  };

  for (let r = headerAt + 1; r < rows.length; r++) {
    const row = rows[r];
    const rowNo = r + 1;
    if (!row.length || row.every((c) => norm(c) === '')) continue;   // blank row
    if (isCommentRow(row)) continue;                                  // comment below the header
    const name = get(row, 'name');
    const idCell = get(row, 'id');
    if (!name && !idCell) {
      add('register-row-without-entity', 'warn', `row ${rowNo}`, `row ${rowNo} names no entity and was not imported`);
      continue;
    }
    let id = idCell || slug(name);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id)) {
      const fixed = slug(id);
      add('register-id-normalised', 'warn', id, `id "${id}" is not a legal model id and was normalised to "${fixed}"`);
      id = fixed;
    }
    let e = ents.get(id);
    if (!e) {
      e = { id, name: name || id };
      ents.set(id, e);
      order.push(id);
      if (name) byName.set(name.toLowerCase(), id);
    } else if (name) {
      setAttr(e, 'name', name, id, rowNo);
      byName.set(name.toLowerCase(), id);
    }

    setAttr(e, 'short', get(row, 'short'), id, rowNo);
    setAttr(e, 'jurisdiction', get(row, 'jurisdiction'), id, rowNo);
    setAttr(e, 'other_holders', get(row, 'other_holders'), id, rowNo);
    const tags = get(row, 'tags');
    if (tags) {
      const list = splitTags(tags).map((t) => ROLE_CANON.find((r2) => r2.toLowerCase() === t.toLowerCase()) || t);
      setAttr(e, 'tags', list, id, rowNo);
    }
    const kind = get(row, 'kind').toLowerCase();
    if (kind) {
      if (!KIND_ENUM.includes(kind)) add('register-bad-kind', 'error', id, `row ${rowNo}: kind "${kind}" is not one of ${KIND_ENUM.join(', ')}`);
      else if (kind !== 'entity') setAttr(e, 'kind', kind, id, rowNo);
    }
    if (get(row, 'external')) { if (bool(get(row, 'external'))) e.external = true; }
    if (get(row, 'wide')) { if (bool(get(row, 'wide'))) e.wide = true; }

    dataRows.push({ row, rowNo, id });
  }

  /* -- pass 2: holdings, groups, overlays, footnotes -------------------- */
  const holdings = [];
  const groupMembers = new Map();       // group id -> ordered member ids
  const groupLabels = new Map();        // group id -> label
  const overlayMembers = new Map();
  const overlayMeta = new Map();
  const footnoteText = new Map();       // id -> text (declared first, then interned)
  const footnoteId = new Map();         // text -> id
  for (const [id, text] of [...footnoteDecl.entries()].sort((a, b) => a[0] - b[0])) {
    footnoteText.set(id, text);
    if (!footnoteId.has(text)) footnoteId.set(text, id);
  }
  let nextFootnote = Math.max(0, ...footnoteText.keys()) + 1;

  for (const d of groupDecl) groupLabels.set(d.id, d.label);
  for (const d of overlayDecl) overlayMeta.set(d.id, d);

  const resolveRef = (raw) => {
    const v = cell(raw);
    if (!v) return null;
    if (ents.has(v)) return v;
    const byN = byName.get(v.toLowerCase());
    if (byN) return byN;
    const s = slug(v);
    if (ents.has(s)) return s;
    return null;
  };

  const parsePct = (raw, subject, rowNo) => {
    const v = cell(raw);
    if (!v) return null;
    const cleaned = v.replace(/%/g, '').replace(/\s/g, '').replace(/,(?=\d{3}\b)/g, '');
    const num = Number(cleaned.replace(',', '.'));
    if (!Number.isFinite(num)) {
      add('register-bad-percentage', 'error', subject, `row ${rowNo}: cannot read "${v}" as a percentage`);
      return null;
    }
    let pct = num;
    if (opts.pct_fraction) pct = num * 100;
    if (pct < 0 || pct > 100) {
      add('register-bad-percentage', 'error', subject, `row ${rowNo}: percentage ${pct} is outside 0-100`);
      return null;
    }
    // 33.333333 -> 33.333: registers carry spreadsheet float noise; the model
    // schema does not care but the hash does, so normalise once, here.
    return Math.round(pct * 1000) / 1000;
  };

  for (const { row, rowNo, id } of dataRows) {
    // parents
    const parentCell = get(row, 'parent');
    if (parentCell) {
      const refs = splitRefs(parentCell);
      for (const ref of refs) {
        let pid = resolveRef(ref);
        if (!pid) {
          pid = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(ref) ? ref : slug(ref);
          ents.set(pid, { id: pid, name: ref });
          order.push(pid);
          byName.set(ref.toLowerCase(), pid);
          add('register-implied-parent', 'warn', pid,
            `row ${rowNo} names parent "${ref}" which has no row of its own; an entity was created for it`);
        }
        const h = { parent: pid, child: id };
        const pct = parsePct(rawGet(row, 'pct'), `${pid}->${id}`, rowNo);
        if (pct !== null && refs.length === 1) h.pct = pct;
        else if (pct !== null && refs.length > 1) {
          add('register-shared-percentage', 'warn', `${pid}->${id}`,
            `row ${rowNo} lists ${refs.length} parents against one percentage; the percentage was not applied to any of them`);
        }
        const vp = parsePct(rawGet(row, 'voting_pct'), `${pid}->${id}`, rowNo);
        if (vp !== null && refs.length === 1) h.voting_pct = vp;
        const style = get(row, 'style').toLowerCase();
        if (style) {
          if (['solid', 'dashed', 'dotted'].includes(style)) { if (style !== 'solid') h.style = style; }
          else add('register-bad-style', 'error', `${pid}->${id}`, `row ${rowNo}: style "${style}" is not solid|dashed|dotted`);
        }
        const label = get(row, 'label');
        if (label) h.label = label;
        const dup = holdings.find((x) => x.parent === h.parent && x.child === h.child);
        if (dup) {
          add('register-duplicate-holding', 'warn', `${pid}->${id}`,
            `row ${rowNo} repeats the holding ${pid}->${id}; the first row is kept`);
        } else holdings.push(h);
      }
    } else if (rawGet(row, 'pct')) {
      add('register-percentage-without-parent', 'warn', id,
        `row ${rowNo} gives a percentage for "${id}" but names no parent; it was not imported`);
    }

    // group / overlay membership. A cell may name a declared id, a declared
    // label, or an undeclared label (id slugged from it), or carry `id: Label`.
    const bindContainer = (rawValue, labels, members) => {
      for (const item of splitRefs(rawValue)) {
        let gid = null, label = item;
        const colon = /^([A-Za-z0-9][A-Za-z0-9._-]*)\s*:\s*(.+)$/.exec(item);
        if (colon) { gid = colon[1]; label = colon[2]; }
        if (!gid) {
          const declared = [...labels.entries()].find(([k, v]) => k === item || String(v).toLowerCase() === item.toLowerCase());
          if (declared) { gid = declared[0]; label = declared[1]; }
        }
        if (!gid) gid = slug(item);
        if (!labels.has(gid)) labels.set(gid, label);
        if (!members.has(gid)) members.set(gid, []);
        if (!members.get(gid).includes(id)) members.get(gid).push(id);
      }
    };
    const groupCell = get(row, 'group');
    const groupIdCell = get(row, 'group_id');
    if (groupCell || groupIdCell) {
      const value = groupIdCell ? `${groupIdCell}: ${groupCell || groupIdCell}` : groupCell;
      bindContainer(value, groupLabels, groupMembers);
    }
    const ovCell = get(row, 'overlay');
    if (ovCell) {
      const labels = new Map([...overlayMeta.entries()].map(([k, v]) => [k, v.label]));
      bindContainer(ovCell, labels, overlayMembers);
      for (const [k, v] of labels) if (!overlayMeta.has(k)) overlayMeta.set(k, { id: k, label: v });
    }

    // footnotes: either a reference to a declared footnote, or the body itself
    const fn = get(row, 'footnote');
    if (fn) {
      const e = ents.get(id);
      for (const item of String(fn).split(';').map((s) => s.trim()).filter(Boolean)) {
        let fid;
        if (/^\d+$/.test(item)) {
          fid = Number(item);
          if (!footnoteText.has(fid)) {
            add('register-dangling-footnote-ref', 'error', id,
              `row ${rowNo} cites footnote ${fid} but no "# footnote ${fid}: ..." directive declares its text`);
            continue;
          }
        } else if (footnoteId.has(item)) {
          fid = footnoteId.get(item);
        } else {
          fid = nextFootnote++;
          footnoteText.set(fid, item);
          footnoteId.set(item, fid);
        }
        e.footnotes = e.footnotes || [];
        if (!e.footnotes.includes(fid)) e.footnotes.push(fid);
      }
    }
  }

  /* -- assemble, with an explicit key order (R11.4) --------------------- */
  const ENTITY_KEYS = ['id', 'name', 'short', 'jurisdiction', 'tags', 'kind', 'external',
    'footnotes', 'other_holders', 'wide', 'rank_hint'];
  const HOLDING_KEYS = ['parent', 'child', 'pct', 'voting_pct', 'style', 'label', 'note'];
  const pick = (o, keys) => {
    const out = {};
    for (const k of keys) if (o[k] !== undefined) out[k] = o[k];
    return out;
  };

  const dg = { ...diagram, ...(opts.diagram || {}) };
  if (dg.target && opts.diagram?.target) dg.target = { ...diagram.target, ...opts.diagram.target };
  if (!dg.title) {
    dg.title = opts.title || 'Entity register';
    add('register-no-title', 'warn', '(diagram)',
      'the register declares no title (use a "# title: ..." directive); "Entity register" was used');
  }
  const DIAGRAM_ORDER = ['title', 'subtitle', 'as_at', 'theme', 'source', 'label_policy', 'dual_pct', 'comb_max', 'target'];
  const diagramOut = {};
  for (const k of DIAGRAM_ORDER) if (dg[k] !== undefined && dg[k] !== '') diagramOut[k] = dg[k];
  if (diagramOut.target) {
    const t = {};
    for (const k of TARGET_KEYS) if (diagramOut.target[k] !== undefined && diagramOut.target[k] !== '') t[k] = diagramOut.target[k];
    diagramOut.target = t;
  }

  const model = { diagram: diagramOut, entities: order.map((id) => pick(ents.get(id), ENTITY_KEYS)), holdings: holdings.map((h) => pick(h, HOLDING_KEYS)) };

  // groups: declared order first (so the register author controls it), then any
  // group that only the table mentions, in first-appearance order.
  const groupOrder = [...groupDecl.map((d) => d.id).filter((gid) => groupMembers.has(gid)),
    ...[...groupMembers.keys()].filter((gid) => !groupDecl.some((d) => d.id === gid))];
  if (groupOrder.length) {
    model.groups = groupOrder.map((gid) => ({ id: gid, label: groupLabels.get(gid) || gid, members: groupMembers.get(gid) }));
  }
  for (const d of groupDecl) {
    if (!groupMembers.has(d.id)) add('register-empty-group', 'warn', d.id, `group "${d.id}" is declared but no row places an entity in it`);
  }
  const overlayOrder = [...overlayDecl.map((d) => d.id).filter((oid) => overlayMembers.has(oid)),
    ...[...overlayMembers.keys()].filter((oid) => !overlayDecl.some((d) => d.id === oid))];
  if (overlayOrder.length) {
    model.overlays = overlayOrder.map((oid) => {
      const meta = overlayMeta.get(oid) || { label: oid };
      const o = { id: oid, label: meta.label || oid, members: overlayMembers.get(oid) };
      if (meta.style) o.style = meta.style;
      return o;
    });
  }
  const cited = new Set(model.entities.flatMap((e) => e.footnotes || []));
  const fnOut = [...footnoteText.entries()].sort((a, b) => a[0] - b[0]).map(([id, text]) => ({ id, text }));
  if (fnOut.length) model.footnotes = fnOut;
  for (const f of fnOut) if (!cited.has(f.id)) add('register-uncited-footnote', 'warn', String(f.id), `footnote ${f.id} is declared but no row cites it`);

  const ok = !findings.some((f) => f.severity === 'error');
  return {
    ok, model, findings,
    stats: {
      rows: dataRows.length, entities: model.entities.length, holdings: model.holdings.length,
      groups: (model.groups || []).length, overlays: (model.overlays || []).length,
      footnotes: fnOut.length,
      multi_parent: [...new Set(model.holdings.map((h) => h.child))]
        .filter((c) => model.holdings.filter((h) => h.child === c).length > 1),
    },
  };
}

/** Import delimited text (CSV/TSV). */
export function importRegister(text, opts = {}) {
  const delimiter = opts.delimiter || sniffDelimiter(String(text).replace(/^\uFEFF/, ''));
  return importRows(parseDelimited(text, delimiter), { ...opts, delimiter });
}

const XLSX_HELPER = fileURLToPath(new URL('./xlsx_rows.py', import.meta.url));

/** Read an .xlsx/.xlsm sheet into rows via openpyxl (no Node XLSX dependency). */
export function xlsxRows(path, opts = {}) {
  const argv = [XLSX_HELPER, '--file', path];
  if (opts.sheet) argv.push('--sheet', String(opts.sheet));
  const r = spawnSync(opts.python || 'python3', argv, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) {
    const err = new Error(`xlsx helper failed: ${(r.stderr || '').trim().split('\n').pop() || r.error?.message || 'unknown error'}`);
    err.code = 'XLSX_HELPER_FAILED';
    throw err;
  }
  const payload = JSON.parse(r.stdout);
  return payload;
}

/** Import a register file; dispatches on extension. */
export function importRegisterFile(path, opts = {}) {
  const ext = extname(path).toLowerCase();
  if (ext === '.xlsx' || ext === '.xlsm' || ext === '.xltx') {
    const payload = xlsxRows(path, opts);
    const res = importRows(payload.rows, opts);
    res.stats.sheet = payload.sheet;
    res.stats.sheets = payload.sheets;
    return res;
  }
  return importRegister(readFileSync(path, 'utf8'), opts);
}

/**
 * Serialise an imported model to YAML. Key order is the explicit order the
 * importer built, so the text form is stable for the same register (R11.4).
 */
export function toYAML(model) {
  return YAML.stringify(model, { lineWidth: 0, defaultStringType: 'QUOTE_DOUBLE', defaultKeyType: 'PLAIN' });
}
