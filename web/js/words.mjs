// The words used for the engine's vocabulary.
export const ROLES = [
  ['', 'None'], ['Borrower', 'Borrower'], ['Guarantor', 'Guarantor'], ['Non-Guarantor', 'Non-guarantor'], ['Issuer', 'Issuer'],
  ['Sponsor', 'Sponsor'], ['Management', 'Management'], ['JV Partner', 'JV partner'],
];
export const ROLE_NAMES = ROLES.slice(1).map(([v]) => v);
export const roleOf = (e) => ROLE_NAMES.find((r) => (e?.tags ?? []).includes(r)) ?? '';
export const roleWord = (role) => ROLES.find(([v]) => v === role)?.[1] ?? role;
/** A role from whatever was typed or pasted: "non guarantor" → Non-Guarantor. */
export function roleFrom(text) {
  const k = String(text ?? '').toLowerCase().replace(/[^a-z]/g, '');
  return ROLE_NAMES.find((r) => r.toLowerCase().replace(/[^a-z]/g, '') === k) ?? null;
}
const ROLE_THEME = { Borrower: 'borrower', Issuer: 'issuer', Guarantor: 'guarantor', 'Non-Guarantor': 'non_guarantor', Sponsor: 'sponsor', Management: 'management', 'JV Partner': 'external' };
export function roleSwatch(role, theme) {
  const c = theme?.colour, k = ROLE_THEME[role] ?? 'default';
  return [c?.role?.[k] ?? c?.role?.default ?? '#fff', c?.role_stroke?.[k] ?? c?.role_stroke?.default ?? '#5a5f66'];
}
export const STATUSES = [['', 'Active'], ['dormant', 'Dormant'], ['proposed', 'Proposed'], ['in-liquidation', 'In liquidation'], ['in-administration', 'In administration'], ['dissolved', 'Dissolved']];
export const statusWord = (status) => STATUSES.find(([v]) => v === status)?.[1] ?? status;
export const LINK_TYPES = [['loan', 'Loan'], ['security', 'Security'], ['guarantee', 'Guarantee'], ['other', 'Other']];
/** What the two ends of each are called: from, to. */
export const LINK_ENDS = { loan: ['Lender', 'Borrower'], security: ['Given by', 'Given to'], guarantee: ['Guarantor', 'Guaranteed'], other: ['From', 'To'] };
export const PAGES = [['slide', 'Slide'], ['a4', 'A4'], ['a3', 'A3'], ['a2', 'A2'], ['a1', 'A1'], ['a0', 'A0']];
export const pageWord = (page) => PAGES.find(([v]) => v === (page ?? 'slide'))[1];
export const KINDS = [['', 'Company'], ['sponsor', 'Fund or sponsor'], ['jv', 'Joint venture'], ['management', 'Management'], ['person', 'Individual'], ['trust', 'Trust'], ['branch', 'Branch']];

const CODES = 'AD AE AR AT AU BE BG BM BR BS CA CH CL CN CO CY CZ DE DK EE EG ES FI FR GB GG GI GR HK HR HU ID IE IL IM IN IS IT JE JP KR KW KY LI LT LU LV MA MC MT MU MX MY NG NL NO NZ PA PE PH PL PT QA RO RS SA SE SG SI SK TH TR TW UA US VG VN ZA'.split(' ');
const regions = new Intl.DisplayNames(['en'], { type: 'region' });
export const COUNTRIES = CODES.map((c) => [c, regions.of(c)]);
export const countryName = (code) => COUNTRIES.find(([c]) => c === code)?.[1] ?? code;

/** "50", "50%", "33,3 %" → a number from 0 to 100; '' → null; anything else → undefined. */
export function parsePct(text) {
  const t = String(text ?? '').replace(/[%\s]/g, '').replace(',', '.');
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 && n <= 100 ? Math.round(n * 10000) / 10000 : undefined;
}
/** 2026-06-30 → 30 June 2026, whatever the browser's own date order. */
export function longDate(iso) {
  const d = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? String(iso ?? '') : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}
export const pctText = (n) => (typeof n === 'number' ? `${n}%` : '');
export const listNames = (names, max = 3) => (names.length <= max ? names.join(', ').replace(/, ([^,]*)$/, ' and $1') : `${names.slice(0, max).join(', ')} and ${names.length - max} more`);
/** Shares that add up to exactly 100, to two decimals. */
export function equalShares(n) {
  const each = Math.floor(10000 / n) / 100;
  return Array.from({ length: n }, (_, i) => (i ? each : Math.round((100 - each * (n - 1)) * 100) / 100));
}
