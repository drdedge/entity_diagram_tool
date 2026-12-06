// Theme service: token loading, pinning, role resolution, contrast (FR-19/20, R5.2, R9.6).
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

export const THEME_DIR = fileURLToPath(new URL('../../themes/', import.meta.url));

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
  const t = YAML.parse(readFileSync(file, 'utf8'));
  t.__pin = pin;
  t.__file = file;
  return t;
}

const ROLE_ORDER = ['Borrower', 'Issuer', 'Guarantor', 'Non-Guarantor', 'Sponsor', 'Management', 'JV Partner'];
const ROLE_KEY = {
  Borrower: 'borrower', Issuer: 'issuer', Guarantor: 'guarantor',
  'Non-Guarantor': 'non_guarantor', Sponsor: 'sponsor', Management: 'management',
};

/**
 * DL-15: fill encodes role; meaning is never colour-only, so every non-default
 * role also carries a badge. External parties are muted grey (DL-10).
 */
export function resolveNodeStyle(entity, theme) {
  const c = theme.colour;
  if (entity.external) {
    return {
      fill: c.role.external, stroke: c.role_stroke.external,
      // DL-10/DL-15: a third party reads as third party without relying on fill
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
  const tag = ROLE_ORDER.find((r) => (entity.tags || []).includes(r));
  const key = tag ? ROLE_KEY[tag] || 'default' : 'default';
  return {
    fill: c.role[key] ?? c.role.default,
    stroke: c.role_stroke[key] ?? c.role_stroke.default,
    stroke_width: theme.box.stroke_width, dash: 'none',
    radius: theme.box.radius, role: key,
  };
}

/** Badge text shown inside the card, so role is never colour-only (R5.4). */
export function resolveBadges(entity) {
  const out = [];
  if (entity.external) out.push('External');
  else if (entity.kind === 'jv') out.push('JV');
  const tag = ROLE_ORDER.find((r) => (entity.tags || []).includes(r));
  if (tag) {
    const short = { Borrower: 'Borrower', Issuer: 'Issuer', Guarantor: 'Guarantor', 'Non-Guarantor': 'Non-Guarantor', Sponsor: 'Sponsor', Management: 'Mgmt', 'JV Partner': 'JV Partner' }[tag];
    if (short && !out.includes(short)) out.push(short);
  }
  return out.slice(0, 2);
}

/* ---- contrast (R5.2 / NFR-4) ---- */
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

/** FR-18 / R9.6: the set of colours an export is permitted to contain. */
export function brandAllowList(theme) {
  const s = new Set(theme.allow?.colours_extra || []);
  const walk = (o) => {
    for (const v of Object.values(o || {})) {
      if (typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v)) s.add(v.toUpperCase());
      else if (Array.isArray(v)) v.forEach((x) => (typeof x === 'string' ? /^#[0-9a-fA-F]{6}$/.test(x) && s.add(x.toUpperCase()) : walk(x)));
      else if (v && typeof v === 'object') walk(v);
    }
  };
  walk(theme.colour);
  return s;
}
