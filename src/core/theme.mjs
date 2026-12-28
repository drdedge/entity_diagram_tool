// Themes: loading, checking, role colours, contrast.
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { SHAPE_NAME } from './shapes.mjs';

const THEME_DIR = fileURLToPath(new URL('../../themes/', import.meta.url));

/** Resolve a pin like `house-default@1.0` to its token file. */
export function loadTheme(pin, dir = THEME_DIR) {
  if (!pin) pin = 'house-default@1.0';
  const file = join(dir, `${pin}.yaml`);
  if (!existsSync(file)) {
    const have = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.yaml')).map((f) => f.replace(/\.yaml$/, '')) : [];
    const err = new Error(`theme pin not found: ${pin}. Available: ${have.join(', ') || '(none)'}`);
    err.code = 'THEME_PIN_NOT_FOUND';
    throw err;
  }
  const t = checkTheme(YAML.parse(readFileSync(file, 'utf8')));
  t.__pin = pin;
  t.__file = file;
  return t;
}

const HEX = /^#[0-9a-f]{6}$/i;
const DASH = /^(?:none|\d+(?:\.\d+)?(?: \d+(?:\.\d+)?)*)$/;

/**
 * Theme files come from people, and their values are written into SVG and PPTX, so
 * every colour and dash pattern must be exactly that. Throws naming the bad token.
 */
export function checkTheme(theme) {
  const bad = (path, v, want) => { throw new Error(`theme token ${path} is ${JSON.stringify(v)}, which is not ${want}`); };
  const walk = (o, path) => {
    for (const [k, v] of Object.entries(o ?? {})) {
      const at = `${path}.${k}`;
      if (v && typeof v === 'object') walk(v, at);
      else if (k === 'dash') { if (!DASH.test(String(v))) bad(at, v, 'a dash pattern'); }
      else if (typeof v === 'number') { if (!Number.isFinite(v)) bad(at, v, 'a number'); }
      else if (v !== 'none' && !HEX.test(String(v))) bad(at, v, 'a colour such as "#1A1A1A"');
    }
  };
  if (!theme || typeof theme !== 'object') throw new Error('the theme file is empty');
  walk(theme.colour, 'colour');
  if (!/^[\p{L}\p{N} ,._'-]+$/u.test(String(theme.type?.font ?? 'Arial'))) bad('type.font', theme.type.font, 'a font name');
  return theme;
}

/** The roles there are, the one that decides a company's colour first. */
export const ROLES = ['Borrower', 'Issuer', 'Guarantor', 'Non-Guarantor', 'Sponsor', 'Management', 'JV Partner'];
const ROLE_KEY = {
  Borrower: 'borrower', Issuer: 'issuer', Guarantor: 'guarantor',
  'Non-Guarantor': 'non_guarantor', Sponsor: 'sponsor', Management: 'management',
};

/**
 * Fill encodes role, but meaning is never carried by colour alone: every non-default
 * role also carries a badge, and a third party also has a dotted outline.
 */
export function resolveNodeStyle(entity, theme) {
  const look = roleStyle(entity, theme);
  return SHAPE_NAME[entity.kind] ? { ...look, shape: entity.kind } : look;
}
function roleStyle(entity, theme) {
  const c = theme.colour;
  if (entity.external) {
    return {
      fill: c.role.external, stroke: c.role_stroke.external,
      stroke_width: theme.box.stroke_width, dash: '2 2',
      radius: theme.box.radius, role: 'external',
    };
  }
  if (entity.kind === 'jv') {
    return {
      fill: c.role.default, stroke: c.role_stroke.default,
      stroke_width: theme.box.stroke_width, dash: '4 3',
      radius: theme.box.radius, role: 'jv',
    };
  }
  const tag = ROLES.find((r) => (entity.tags || []).includes(r));
  const key = tag ? ROLE_KEY[tag] || 'default' : 'default';
  return {
    fill: c.role[key] ?? c.role.default,
    stroke: c.role_stroke[key] ?? c.role_stroke.default,
    stroke_width: theme.box.stroke_width, dash: 'none',
    radius: theme.box.radius, role: key,
  };
}

/** Role text shown inside the card. */
export function resolveBadges(entity) {
  const out = [];
  if (entity.external) out.push('External');
  else if (entity.kind === 'jv') out.push('JV');
  const tag = ROLES.find((r) => (entity.tags || []).includes(r));
  if (tag) {
    const short = { Borrower: 'Borrower', Issuer: 'Issuer', Guarantor: 'Guarantor', 'Non-Guarantor': 'Non-Guarantor', Sponsor: 'Sponsor', Management: 'Mgmt', 'JV Partner': 'JV Partner' }[tag];
    if (short && !out.includes(short)) out.push(short);
  }
  return out.slice(0, 2);
}

const srgb = (v) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
export function luminance(hex) {
  const h = hex.replace('#', '');
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
  return 0.2126 * srgb(r) + 0.7152 * srgb(g) + 0.0722 * srgb(b);
}
export function contrast(a, b) {
  const [l1, l2] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
}

/** How each outline is drawn. Two outlines never look alike: one that would match an
 * earlier one gets a longer or shorter dash, so the legend can tell them apart. */
export function outlineLooks(raw, theme) {
  const seen = new Map();
  return (raw.overlays || []).map((o) => {
    const look = theme.colour.overlay[o.style || 'dashed-accent'] || theme.colour.overlay['dashed-accent'];
    const n = seen.get(look.stroke) ?? 0;
    seen.set(look.stroke, n + 1);
    return n ? { ...look, dash: ['9 3', '1.5 2.5', '9 3 1.5 3'][(n - 1) % 3] } : look;
  });
}
