#!/usr/bin/env node
// structchart command line: files in, files out, over the engine in engine.mjs.
// Contract: every run prints exactly one JSON object, and exits 0 only when `ok` is true.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as engine from './engine.mjs';
import { createAssets } from '../server/assets.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const USAGE = [
  'structchart lint     <model.yaml | model.json | register.csv | register.xlsx> [--sheet name]',
  'structchart create   <any input> --out model.yaml [--sheet name] [--no-yaml]',
  'structchart render   <model> --out chart.svg|chart.pdf [--page a4|a3|a2|a1|a0|slide] [--split] [--geometry g.json] [--allow-draft]',
  'structchart advise   <model>     how best to show a large group',
  'structchart verify   <deck.pptx> --against <model> [--slide N]',
  'structchart export   <model> --out chart.pptx [--template t.potx] [--into deck.pptx --slide N [--replace]] [--split] [--allow-draft]',
  'structchart update   <model> --patch patch.json | --patch-json \'{...}\' [--out new.yaml | --in-place] [--no-yaml]',
  'structchart diff     --from a.yaml --to b.yaml [--render --out diff.svg] [--title t] [--theme id@1.0] [--geometry g.json] [--allow-draft]',
  'structchart geometry <model> --out geometry.json [--layout-hint \'{"row_target":2}\']',
  'structchart theme    extract --template t.potx --id house [--version 1.0] [--out themes]',
  'structchart theme    list',
  'structchart mcp      serve the same commands to an AI agent over stdio',
];
const BOOLEAN = new Set(['allow-draft', 'in-place', 'render', 'split', 'no-yaml', 'replace']);
const VALUED = new Set(['sheet', 'out', 'geometry', 'page', 'template', 'into', 'slide', 'patch', 'patch-json', 'from', 'to', 'title', 'theme', 'layout-hint', 'id', 'version', 'against']);

const [cmd, ...rest] = process.argv.slice(2);
const flags = {};
const positional = [];
let unusable;
for (let i = 0; i < rest.length; i++) {
  if (!rest[i].startsWith('--')) { positional.push(rest[i]); continue; }
  const [name, inline] = rest[i].slice(2).split(/=(.*)/s);
  if (BOOLEAN.has(name) && inline === undefined) flags[name] = true;
  else if (!VALUED.has(name)) unusable ??= `there is no option --${name}${BOOLEAN.has(name) ? ` with a value` : ''}`;
  else if ((flags[name] = inline ?? rest[++i]) === undefined) unusable ??= `--${name} needs a value`;
}

const finish = (payload) => {
  process.exitCode = payload.ok ? 0 : 1;
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
};
class Stop extends Error { constructor(code, reason, extra) { super(reason); this.payload = { ok: false, stage: cmd, code, reason, ...extra }; } }

function read(path, what = 'model') {
  if (!path) throw new Stop('missing-argument', `no ${what} given`, { usage: USAGE });
  try { return readFileSync(path); } catch (e) {
    throw new Stop(e.code === 'ENOENT' ? 'file-not-found' : 'file-unreadable', `cannot read ${what} "${path}": ${e.code || e.message}`, { path });
  }
}
function source(path, what) {
  const bytes = read(path, what);
  return { name: basename(path), bytes };
}
function write(path, data) {
  try { mkdirSync(dirname(resolve(path)), { recursive: true }); writeFileSync(path, data); } catch (e) {
    throw new Stop('cannot-write-output', `cannot write "${path}": ${e.code || e.message}`, { path });
  }
  return path;
}
function json(text, what) {
  try { return JSON.parse(text); } catch (e) { throw new Stop('malformed-json', `${what} is not valid JSON: ${e.message}`); }
}

const assets = createAssets({ root: ROOT, dataDir: resolve(process.env.DATA_DIR ?? join(ROOT, 'data')) });
const base = { sheet: flags.sheet, page: flags.page, loadTheme: assets.theme };
const model = positional[0];
async function checked(raw, bytes, slide) {
  const { verifyDeck } = await import('./verify.mjs');
  const v = verifyDeck(raw, new Uint8Array(bytes), { slide: slide === undefined ? undefined : Number(slide) });
  return { ok: !v.differences.length, stage: 'verify', code: v.differences.length ? 'deck-differs' : undefined, reason: v.differences[0]?.message, ...v };
}

const commands = {
  async lint() { return (await engine.lint(source(model), base)).payload; },

  async create() {
    const r = await engine.create(source(model), base);
    if (!r.yaml) return r.payload;
    return { ...r.payload, out: flags.out && write(flags.out, r.yaml), yaml: flags['no-yaml'] ? undefined : r.yaml };
  },

  async geometry() {
    const hint = flags['layout-hint'] === undefined ? undefined : json(flags['layout-hint'], '--layout-hint');
    const r = await engine.geometry(source(model), { ...base, layoutHint: hint });
    if (!r.geometry) return r.payload;
    return { ...r.payload, out: write(flags.out ?? 'out/geometry.json', `${JSON.stringify(r.geometry, null, 2)}\n`) };
  },

  async render() {
    const opts = { ...base, draft: flags['allow-draft'], split: flags.split };
    if (extname(flags.out ?? '').toLowerCase() === '.pdf') {
      const r = await engine.exportPdf(source(model), opts);
      return r.bytes ? { ...r.payload, out: write(flags.out, r.bytes) } : r.payload;
    }
    if (flags.split) throw new Stop('bad-arguments', 'pages can be written to a .pdf, or exported to a .pptx');
    const r = await engine.render(source(model), opts);
    if (!r.svg) return r.payload;
    if (flags.geometry) write(flags.geometry, `${JSON.stringify(r.geometry, null, 2)}\n`);
    return { ...r.payload, out: write(flags.out ?? 'out/chart.svg', r.svg) };
  },

  async advise() { return (await engine.advise(source(model), base)).payload; },

  async verify() {
    const r = await engine.create(source(flags.against, 'model to check against (--against)'), base);
    if (!r.model) return r.payload;
    return checked(r.model, read(model, 'deck'), flags.slide);
  },

  async export() {
    const r = await engine.exportDeck(source(model), { ...base, draft: flags['allow-draft'], split: flags.split,
      template: (name) => (flags.template ? read(flags.template, 'template') : assets.template(name)),
      into: flags.into && read(flags.into, 'deck'), replace: flags.replace, slide: flags.slide === undefined ? undefined : Number(flags.slide) });
    if (!r.bytes) return r.payload;
    // Read the finished file back before calling it done.
    const { differences } = await checked(r.model, r.bytes, flags.into && r.payload.exporter.first_slide);
    return { ...r.payload, out: write(flags.out ?? 'out/chart.pptx', r.bytes), verified: { ok: !differences.length, differences } };
  },

  async update() {
    if (!flags.patch && !flags['patch-json']) throw new Stop('missing-argument', 'no patch given', { usage: USAGE });
    const patch = json(flags['patch-json'] ?? read(flags.patch, 'patch').toString('utf8'), 'the patch');
    const src = source(model);
    const inPlace = flags['in-place'] && !flags.out;
    const r = await (inPlace ? engine.amend : engine.update)(src, patch, base);
    if (!r.yaml) return r.payload;
    const out = r.refused ? undefined : flags.out ? write(flags.out, r.yaml) : inPlace ? write(model, r.yaml) : undefined;
    return { ...r.payload, out, yaml: flags['no-yaml'] ? undefined : r.yaml };
  },

  async diff() {
    const r = await engine.diff(source(flags.from, 'the --from model'), source(flags.to, 'the --to model'),
      { ...base, render: flags.render, draft: flags['allow-draft'], title: flags.title, theme: flags.theme });
    if (!r.svg) return r.payload;
    if (flags.geometry) write(flags.geometry, `${JSON.stringify(r.geometry, null, 2)}\n`);
    return { ...r.payload, out: write(flags.out ?? 'out/diff.svg', r.svg) };
  },

  async theme() {
    if (model === 'list') return { ok: true, stage: 'theme', themes: assets.themes() };
    if (model !== 'extract') throw new Stop('unknown-command', 'use: theme extract, or theme list', { usage: USAGE });
    const { extractTheme } = await import('./export/theme-extract.mjs');
    const id = flags.id ?? 'house', version = flags.version ?? '1.0';
    const { yaml } = extractTheme(read(flags.template, 'template'), { id, version, source: basename(flags.template) });
    return { ok: true, stage: 'theme', theme: `${id}@${version}`, out: write(join(flags.out ?? 'themes', `${id}@${version}.yaml`), yaml) };
  },
};

if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
  process.stdout.write(`structchart ${engine.VERSION}\n\n  ${USAGE.join('\n  ')}\n\nEach command reads YAML, JSON, CSV or Excel and prints one JSON object;\n--sheet picks the sheet of a workbook, and --no-yaml leaves the model out of what is printed.\n`);
} else if (cmd === 'mcp') {
  await import('../server/mcp.mjs');
} else if (!Object.hasOwn(commands, cmd)) {
  finish({ ok: false, stage: 'cli', code: 'unknown-command', reason: `unknown command "${cmd}"`, usage: USAGE });
} else if (unusable) {
  finish({ ok: false, stage: cmd, code: 'bad-arguments', reason: unusable, usage: USAGE });
} else {
  try { finish(await commands[cmd]()); } catch (e) {
    finish(e instanceof Stop ? e.payload : { ok: false, stage: cmd, code: e.code ?? 'internal-error', reason: e.message });
  }
}
