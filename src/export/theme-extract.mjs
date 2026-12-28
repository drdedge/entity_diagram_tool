// Turns a PowerPoint template into a versioned theme file.
//
// From the template come the brand values: slide size, colour scheme, fonts and
// the region the chart layout reserves. Geometry tokens are inherited, comments
// and all, from a base theme. The mapping from six accents to our token names is
// fixed, and nothing reads the clock, so one template always gives one file.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import YAML from 'yaml';
import { contrast, luminance } from '../core/theme.mjs';
import { parseXml } from './xml.mjs';
import { readPackage, readRels, related } from './package.mjs';

const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const BASE_THEME = 'themes/house-default@1.0.yaml';
const SLOTS = ['dk1', 'lt1', 'dk2', 'lt2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink'];
const META = new Set(['id', 'version', 'extracted_from', 'extracted_at', 'template_sha256', 'template_modified']);

class ThemeError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ThemeError';
    this.code = code;
  }
}

const round = (v, dp = 3) => Number(v.toFixed(dp));
const points = (emu) => round(Number(emu) / 12700);

/* -------------------------------------------------------------- colour */

const parseHex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
// Ties go to the even value, matching themes generated before.
const nearest = (v) => { const f = Math.floor(v); return v - f === 0.5 ? f + (f % 2) : Math.round(v); };
/** `t` of `a` over `b`. */
const mix = (a, b, t) => {
  const [x, y] = [parseHex(a), parseHex(b)];
  return `#${x.map((v, i) => Math.min(255, Math.max(0, nearest(v * t + y[i] * (1 - t)))).toString(16).padStart(2, '0')).join('').toUpperCase()}`;
};
const saturation = (c) => {
  const v = parseHex(c);
  const max = Math.max(...v);
  return max ? (max - Math.min(...v)) / max : 0;
};
/** Step `from` toward `to` until `ok`; returns the colour and how far it moved. */
function nudge(from, to, ok) {
  let cur = from;
  let moved = 0;
  for (let i = 0; i < 60 && !ok(cur); i++) {
    moved += 0.02;
    cur = mix(to, from, Math.min(1, moved));
  }
  return [cur, round(moved)];
}

/* ------------------------------------------------------------ template */

function colourOf(node) {
  const srgb = node?.child(A, 'srgbClr')?.attr('val');
  if (/^[0-9a-f]{6}$/i.test(srgb || '')) return `#${srgb.toUpperCase()}`;
  const sys = node?.child(A, 'sysClr')?.attr('lastClr');
  if (/^[0-9a-f]{6}$/i.test(sys || '')) return `#${sys.toUpperCase()}`;
  return { black: '#000000', white: '#FFFFFF' }[node?.child(A, 'prstClr')?.attr('val')] ?? null;
}

function readTemplate(bytes, layoutName, regionName, warnings) {
  const parts = readPackage(bytes);
  const main = related(parts, '', 'officeDocument');
  const pres = main && parseXml(parts.get(main)).root;
  const size = pres?.is(P, 'presentation') && pres.child(P, 'sldSz');
  if (!size) throw new ThemeError('not-a-presentation', 'the file is not a PowerPoint template (.potx or .pptx)');
  const master = related(parts, main, 'slideMaster');
  const themePart = (master && related(parts, master, 'theme')) || related(parts, main, 'theme');
  if (!themePart) throw new ThemeError('no-theme', 'the template has no theme part');
  const elements = parseXml(parts.get(themePart)).root.child(A, 'themeElements');

  const scheme = elements?.child(A, 'clrScheme');
  const colours = Object.fromEntries(SLOTS.map((s) => [s, colourOf(scheme?.child(A, s))]));
  const missing = SLOTS.filter((s) => !colours[s]);
  if (missing.length) warnings.push(`colour scheme slots absent or unreadable, defaults used: ${missing.join(', ')}`);

  const face = (which) => elements?.path(A, 'fontScheme', which, 'latin')?.attr('typeface')?.trim() || null;
  const fonts = { majorFont: face('majorFont'), minorFont: face('minorFont') };
  if (!fonts.minorFont) warnings.push('font scheme declares no minor latin typeface; the base font is kept');

  let region = null;
  let layout = null;
  const rels = master ? new Map(readRels(parts, master).map((r) => [r.id, r.target])) : new Map();
  for (const id of master ? parseXml(parts.get(master)).root.child(P, 'sldLayoutIdLst')?.childrenNamed(P, 'sldLayoutId') || [] : []) {
    const part = rels.get(id.attrNS(R, 'id'));
    const cSld = parts.has(part) && parseXml(parts.get(part)).root.child(P, 'cSld');
    if (!cSld || cSld.attr('name') !== layoutName) continue;
    layout = part;
    for (const sp of cSld.descendants()) {
      if (!sp.is(P, 'sp')) continue;
      const off = sp.child(P, 'spPr')?.path(A, 'xfrm', 'off');
      const ext = sp.child(P, 'spPr')?.path(A, 'xfrm', 'ext');
      if (!off || !ext) continue;
      const rect = { x: points(off.attr('x')), y: points(off.attr('y')), w: points(ext.attr('cx')), h: points(ext.attr('cy')) };
      const name = sp.path(P, 'nvSpPr', 'cNvPr')?.attr('name') || '';
      if (name.trim().toLowerCase() === regionName.trim().toLowerCase()) { region = rect; break; }
      // Failing the named one, the largest body placeholder is the content area.
      const ph = sp.path(P, 'nvSpPr', 'nvPr', 'ph');
      if (ph?.attr('idx') && ['body', null].includes(ph.attr('type')) && (!region || rect.w * rect.h > region.w * region.h)) region = rect;
    }
    break;
  }
  if (!layout) warnings.push(`no slide layout named "${layoutName}" in the template; the base region is kept`);
  else if (!region) warnings.push(`layout "${layoutName}" has no "${regionName}" placeholder; the base region is kept`);

  const core = related(parts, '', 'core-properties');
  const dates = core ? [...parseXml(parts.get(core)).root.descendants()] : [];
  const when = (dates.find((e) => e.local === 'modified') ?? dates.find((e) => e.local === 'created'))?.text;
  return {
    slide: { width: points(size.attr('cx')), height: points(size.attr('cy')) }, region, layout, colours, fonts,
    digest: createHash('sha256').update(bytes).digest('hex'),
    modified: /^\d{4}-\d{2}-\d{2}/.exec(when || '')?.[0] ?? null,
  };
}

/* ------------------------------------------------------------- mapping */

function mapColours(c, base, warnings) {
  const ink = c.dk1 || base.colour.ink;
  const canvas = c.lt1 || base.colour.canvas;
  const accents = [1, 2, 3, 4, 5, 6].map((i) => c[`accent${i}`]);
  const adjustments = [];

  // The neutral is the greyest accent that can still carry text; ties go to the
  // darker one, then the earlier one.
  const usable = accents.map((a, i) => ({ a, i })).filter(({ a }) => a && contrast(a, canvas) >= 4.5)
    .map((u) => ({ ...u, sat: round(saturation(u.a), 4), lum: luminance(u.a) }))
    .sort((x, y) => x.sat - y.sat || x.lum - y.lum || x.i - y.i);
  let neutral = usable[0]?.a ?? mix(ink, canvas, 0.62);
  const neutralSrc = usable.length ? `accent${usable[0].i + 1}` : 'derived (no accent clears 4.5:1 on the canvas)';
  if (!usable.length) warnings.push('no accent colour clears 4.5:1 against the canvas; the neutral was derived from dk1');
  let moved;
  [neutral, moved] = nudge(neutral, ink, (x) => contrast(x, canvas) >= 4.5);
  if (moved) adjustments.push({ token: 'colour.ink_soft', reason: 'contrast with canvas < 4.5:1', moved_toward_ink: moved });

  const a1 = accents[0] || neutral;
  const a2 = accents[1] || a1;
  const fill = (key, src, alpha, from) => {
    const [out, by] = nudge(mix(src, canvas, alpha), canvas, (x) => [ink, neutral].every((k) => contrast(k, x) >= 4.5));
    if (by) adjustments.push({ token: `colour.role.${key}`, reason: 'text contrast < 4.5:1 over the tint', lightened_by: by, from });
    return out;
  };
  const role = {
    default: canvas, borrower: fill('borrower', a1, 0.16, 'accent1'), issuer: fill('issuer', a1, 0.16, 'accent1'),
    guarantor: fill('guarantor', a2, 0.16, 'accent2'), non_guarantor: fill('non_guarantor', neutral, 0.07, neutralSrc),
    sponsor: canvas, management: canvas, external: canvas,
  };
  const { group, overlay } = base.colour;
  const dashed = (name, stroke) => ({ stroke, dash: overlay[name].dash, stroke_width: overlay[name].stroke_width, fill: 'none' });
  const colour = {
    ink, ink_soft: neutral, line: neutral, canvas, knockout: canvas, role,
    role_stroke: { default: neutral, borrower: a1, guarantor: a2, non_guarantor: mix(neutral, canvas, 0.65), external: mix(neutral, canvas, 0.45) },
    group: {
      fill: [0.045, 0.022, 0.011].map((t) => mix(neutral, canvas, t)),
      stroke: [0.70, 0.55, 0.40].map((t) => mix(neutral, canvas, t)),
      stroke_width: group.stroke_width, radius: group.radius,
    },
    // Models name these styles, so the names survive whatever colour they take.
    overlay: { 'dashed-accent': dashed('dashed-accent', a1), 'dashed-green': dashed('dashed-green', a2) },
    diff: { added: a2, removed: accents[5] || mix(neutral, canvas, 0.45), changed: accents[3] || a1 },
  };
  const distinct = [...new Set(Object.values(role))].sort();
  if (distinct.length > 4) warnings.push(`${distinct.length} distinct role fills mapped, more than the 4 a reader can tell apart: ${distinct.join(', ')}`);
  const notes = {
    ink: 'dk1', ink_soft: neutralSrc, line: neutralSrc, canvas: 'lt1', knockout: 'lt1',
    borrower: 'accent1 tint 16%', guarantor: 'accent2 tint 16%', non_guarantor: `${neutralSrc} tint 7%`,
    added: 'accent2', removed: accents[5] ? 'accent6' : 'derived', changed: accents[3] ? 'accent4' : 'accent1',
  };
  return { colour, notes, adjustments };
}

/* ---------------------------------------------------------------- file */

const scalar = (v) => {
  if (typeof v !== 'string') return String(v);
  const safe = /^(?:[A-Za-z][\w .\-/]*[\w]|[A-Za-z]|\d+(?: \d+)+)$/.test(v) && !/^(?:true|false|yes|no|on|off|null|y|n)$/i.test(v);
  return safe ? v : `'${v.replace(/'/g, "''")}'`;
};
function dump(key, value, indent = '') {
  if (Array.isArray(value)) return [`${indent}${key}:`, ...value.map((v) => `${indent}- ${scalar(v)}`)];
  if (value && typeof value === 'object') {
    return [`${indent}${key}:`, ...Object.entries(value).flatMap(([k, v]) => dump(k, v, `${indent}  `))];
  }
  return [`${indent}${key}: ${scalar(value)}`];
}

/** Top-level sections with the comments that sit above each. */
function sections(text) {
  const out = [];
  let pending = [];
  let cur = null;
  for (const line of text.split(/\r?\n/)) {
    const key = /^([A-Za-z_][\w-]*):/.exec(line)?.[1];
    if (key) { cur = { key, lead: pending, lines: [line] }; out.push(cur); pending = []; }
    else if (line.startsWith('#') || !cur) pending.push(line);
    else cur.lines.push(line);
  }
  return out;
}

function writeTheme(baseText, { slide, colour, notes, allow, font, meta, base }) {
  const out = [
    '# structchart theme. Generated file: re-run the extraction instead of editing it.',
    `#   structchart theme extract --template ${meta.extracted_from} --id ${meta.id} --version ${meta.version}`,
    '#',
    '# Slide size, chart region, colours and font come from the template. Everything',
    `# else is inherited, with its comments, from ${base}. The token names are`,
    '# fixed; only the values are brand.',
    '',
  ];
  const left = { ...notes };
  let wroteMeta = false;
  for (const { key, lead, lines } of sections(baseText)) {
    if (META.has(key)) {
      if (!wroteMeta) {
        out.push(`id: ${meta.id}`, `version: "${meta.version}"`, `extracted_from: ${scalar(meta.extracted_from)}`,
          `template_sha256: ${meta.template_sha256}`, ...(meta.template_modified ? [`template_modified: "${meta.template_modified}"`] : []), '');
      }
      wroteMeta = true;
      continue;
    }
    let body = lines;
    if (key === 'slide') body = dump('slide', slide);
    else if (key === 'allow') body = dump('allow', allow);
    else if (key === 'type') body = lines.map((l) => l.replace(/^(\s*font:)\s*\S.*$/, (_, k) => `${k} ${scalar(font)}`));
    else if (key === 'colour') {
      // Say where each value came from, on the first line that carries it.
      body = dump('colour', colour).map((l) => {
        const k = /^\s*([\w-]+): \S/.exec(l)?.[1];
        if (!k || !left[k]) return l;
        const note = left[k];
        delete left[k];
        return `${l}    # ${note}`;
      });
    }
    const chunk = [...lead, ...body];
    while (chunk.length && !chunk.at(-1).trim()) chunk.pop();
    out.push(...chunk, '');
  }
  while (!out.at(-1).trim()) out.pop();
  return `${out.join('\n')}\n`;
}

/**
 * Extract a theme from template bytes.
 *
 * `base` is the text of the theme whose geometry is inherited (default: the house
 * theme that ships with the tool) and `source` the template's name, recorded in
 * the file. Returns the YAML text, the same parsed, and a report of what was
 * mapped, adjusted or missing.
 */
export function extractTheme(bytes, { id = 'house', version = '1.0', source = 'template.potx',
  layout = 'Structure Chart', region = 'Chart Region', base, baseName = BASE_THEME } = {}) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new ThemeError('bad-theme-id', `"${id}" cannot name a theme; use lower-case letters, digits and hyphens`);
  if (!/^[0-9]+\.[0-9]+$/.test(version)) throw new ThemeError('bad-theme-version', `"${version}" is not a version; use the form 1.0`);
  const baseText = base ?? readFileSync(new URL(`../../${BASE_THEME}`, import.meta.url), 'utf8');
  const from = YAML.parse(baseText);
  const warnings = [];
  const pkg = readTemplate(bytes, layout, region, warnings);

  const slide = { ...from.slide, ...pkg.slide };
  const sx = slide.width / from.slide.width;
  const sy = slide.height / from.slide.height;
  const b = from.slide.region;
  slide.region = pkg.region ?? { x: round(b.x * sx), y: round(b.y * sy), w: round(b.w * sx), h: round(b.h * sy) };
  if (slide.region.x + slide.region.w > slide.width + 0.5 || slide.region.y + slide.region.h > slide.height + 0.5) {
    warnings.push('the chart region does not fit the slide; check the layout placeholder');
  }
  const { colour, notes, adjustments } = mapColours(pkg.colours, from, warnings);
  const font = pkg.fonts.minorFont || from.type.font;
  const allow = { fonts: [...new Set([font, pkg.fonts.majorFont].filter(Boolean))], colours_extra: [...new Set([colour.canvas, colour.ink])].sort() };
  const meta = { id, version, extracted_from: source, template_sha256: pkg.digest, template_modified: pkg.modified };
  const yaml = writeTheme(baseText, { slide, colour, notes, allow, font, meta, base: baseName });

  // The file has to load, and must not have disturbed what it inherited.
  const theme = YAML.parse(yaml);
  for (const key of Object.keys(from)) {
    if (META.has(key)) continue;
    const kept = !['slide', 'colour', 'allow', 'type'].includes(key);
    if (!(key in theme) || (kept && JSON.stringify(theme[key]) !== JSON.stringify(from[key]))) {
      throw new ThemeError('extract-failed', `the generated theme lost or changed its "${key}" section`);
    }
  }
  const fills = Object.values(colour.role);
  const worst = (ink) => round(Math.min(...fills.map((f) => contrast(ink, f))), 2);
  return { yaml, theme, report: {
    pin: `${id}@${version}`, template: source, template_sha256: pkg.digest, template_modified: pkg.modified,
    layout: pkg.layout, slide, scheme: pkg.colours, fonts: pkg.fonts, provenance: notes, adjustments, warnings,
    contrast: {
      ink_on_canvas: round(contrast(colour.ink, colour.canvas), 2), ink_soft_on_canvas: round(contrast(colour.ink_soft, colour.canvas), 2),
      worst_ink_on_role_fill: worst(colour.ink), worst_ink_soft_on_role_fill: worst(colour.ink_soft),
    },
  } };
}
