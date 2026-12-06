// structchart editor — the local server (spec §9 v1.1, FR-1 path 2).
//
// Architecture, and the reason this file is small: the canvas is a VIEW of the
// geometry document and an EDITOR of the model. It is never a second layout
// engine. Every model operation below shells to `node src/cli.mjs`, so the one
// engine that exists is the one the editor uses, and the CLI's payload contract
// (docs/cli.md) is the editor's API contract — the same JSON objects, unaltered,
// exactly as py/mcp_server.py does for the MCP surface (Ruling 6's shape).
//
// Dependencies: none. node:http and the engine's own modules. The editor package
// keeps its runtime tree at ZERO packages so structchart's CLI/export tree stays
// at four direct dependencies and tools/licence-gate.mjs reports both trees
// (NFR-3). No runtime network beyond the loopback it serves on (NFR-1): the
// server binds 127.0.0.1 and the client fetches only same-origin.
//
// Verification note the client relies on: /api/geometry runs `structchart
// geometry`, NEVER `render` — render's gate-failure payload has no `assertions`
// key, and a reader treating a missing key as an empty list reports zero
// violations for a chart with ten (CHECKPOINT-4 §1a). The geometry file is
// written even on assertion failure, so the canvas can draw the offending chart
// and pin the errors to the elements they name.
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { join, resolve, extname, dirname, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const EDITOR = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(EDITOR, '..');
const PORT = Number(process.argv.includes('--port') ? process.argv[process.argv.indexOf('--port') + 1] : 8321);
const OUT = join(ROOT, 'out/editor');
mkdirSync(OUT, { recursive: true });

const MIME = {
  '.html': 'text/html; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.yaml': 'text/plain; charset=utf-8', '.yml': 'text/plain; charset=utf-8',
};

/* ------------------------------------------------------------------ helpers -- */
const sha8 = (s) => createHash('sha256').update(s).digest('hex').slice(0, 8);

/** A model path must resolve inside the repository — the editor is not a file
 * manager for the rest of the disk. */
function safePath(p) {
  if (typeof p !== 'string' || !p) return null;
  const abs = resolve(ROOT, p);
  if (abs !== ROOT && !abs.startsWith(ROOT + sep)) return null;
  return abs;
}

/** Repo-relative display path, separator-safe. */
const rel = (abs) => abs.startsWith(ROOT + sep) ? abs.slice(ROOT.length + 1) : abs;

/** Run the engine's CLI; hand back its one-JSON-object payload verbatim. */
function cli(args) {
  const r = spawnSync(process.execPath, [join(ROOT, 'src/cli.mjs'), ...args],
    { cwd: ROOT, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  let payload = null;
  try { payload = JSON.parse(r.stdout); } catch { /* handled below */ }
  if (!payload) {
    return { exit_status: r.status ?? -1, payload: { ok: false, code: 'cli-no-json',
      reason: 'the CLI wrote something other than one JSON object to stdout',
      stdout_tail: (r.stdout || '').slice(-600), stderr_tail: (r.stderr || '').slice(-600) } };
  }
  return { exit_status: r.status ?? -1, payload };
}

const send = (res, status, body, type = 'application/json; charset=utf-8') => {
  const buf = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(buf);
};

function readBody(req) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let n = 0;
    req.on('data', (c) => { n += c.length; if (n > 32 * 1024 * 1024) { reject(new Error('body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      try { resolveBody(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch { reject(new Error('body is not JSON')); }
    });
    req.on('error', reject);
  });
}

/* ---------------------------------------------------------------- handlers -- */

/** `structchart geometry` + the document it wrote. On `assertions-failed` the
 * file is still written (docs/cli.md), so the canvas renders the failing chart
 * WITH its violations rather than a blank pane.
 *
 * An optional `layout_hint` object in the body is passed through as
 * `--layout-hint '<json>'` — the CLI renders that candidate EPHEMERALLY
 * (nothing is written to the model; the flag overrides any layout_hint the
 * model carries). Hinted runs write to a DISTINCT `-hint` output file so a
 * preview can never clobber the canonical geometry cache for the same model. */
function apiGeometry(body) {
  const abs = safePath(body.path);
  if (!abs) return { status: 400, out: { ok: false, code: 'bad-path', reason: 'path must resolve inside the repository' } };
  const hinted = body.layout_hint && typeof body.layout_hint === 'object' && !Array.isArray(body.layout_hint);
  const gout = join(OUT, `${sha8(abs)}${hinted ? '-hint' : ''}.geometry.json`);
  // The unhinted call keeps this exact literal: harness/ext-editor.mjs builds
  // its live negative control by patching `cli(['geometry', abs, '--out',
  // gout])` into a render call, and a control that cannot find its target
  // never goes red.
  const { exit_status, payload } = hinted
    ? cli(['geometry', abs, '--out', gout, '--layout-hint', JSON.stringify(body.layout_hint)])
    : cli(['geometry', abs, '--out', gout]);
  let geometry = null;
  if (existsSync(gout)) {
    try { geometry = JSON.parse(readFileSync(gout, 'utf8')); } catch { geometry = null; }
  }
  // The contract the lint panel depends on: `assertions` must be an ARRAY on
  // every geometry payload. If it is ever missing, that is the render-shaped
  // false negative — say so loudly instead of defaulting to [].
  const contract_warning = Array.isArray(payload.assertions) ? undefined
    : 'payload carried no assertions array — this is the render-shaped payload the editor must never read (CHECKPOINT-4 §1a)';
  return { status: 200, out: { exit_status, payload, geometry, geometry_path: rel(gout), contract_warning } };
}

function apiOpen(body) {
  const abs = safePath(body.path);
  if (!abs) return { status: 400, out: { ok: false, code: 'bad-path', reason: 'path must resolve inside the repository' } };
  if (!existsSync(abs)) return { status: 404, out: { ok: false, code: 'file-not-found', path: body.path } };
  const text = readFileSync(abs, 'utf8');
  return { status: 200, out: { ok: true, path: body.path, text, bytes: Buffer.byteLength(text) } };
}

/** `structchart update --in-place`: the canvas writing back to the model. The
 * patched model is schema-checked by the CLI before anything is written, so a
 * bad patch changes nothing and the failure payload comes back whole. */
function apiUpdate(body) {
  const abs = safePath(body.path);
  if (!abs) return { status: 400, out: { ok: false, code: 'bad-path', reason: 'path must resolve inside the repository' } };
  if (!body.patch || typeof body.patch !== 'object') {
    return { status: 400, out: { ok: false, code: 'empty-patch', reason: 'patch must be a JSON object' } };
  }
  const { exit_status, payload } = cli(['update', abs, '--patch-json', JSON.stringify(body.patch), '--in-place']);
  // On success, hand back the file's new bytes so the client need not re-read
  // them in a second round trip (its conflict guard tracks exact bytes).
  const text = payload?.ok && existsSync(abs) ? readFileSync(abs, 'utf8') : undefined;
  return { status: 200, out: { exit_status, payload, text } };
}

/** Byte-exact restore — the undo path. The text comes from a snapshot the client
 * took of the file's own bytes, so drag → undo returns the original model hash
 * exactly (the round-trip bar in harness/ext-editor.mjs). */
function apiWrite(body) {
  const abs = safePath(body.path);
  if (!abs) return { status: 400, out: { ok: false, code: 'bad-path', reason: 'path must resolve inside the repository' } };
  if (typeof body.text !== 'string') return { status: 400, out: { ok: false, code: 'bad-body', reason: 'text must be a string' } };
  if (!['.yaml', '.yml', '.json'].includes(extname(abs))) {
    return { status: 400, out: { ok: false, code: 'bad-path', reason: 'only model files (.yaml/.yml/.json) may be written' } };
  }
  writeFileSync(abs, body.text);
  return { status: 200, out: { ok: true, path: body.path, bytes: Buffer.byteLength(body.text) } };
}

function apiLint(body) {
  const abs = safePath(body.path);
  if (!abs) return { status: 400, out: { ok: false, code: 'bad-path', reason: 'path must resolve inside the repository' } };
  const { exit_status, payload } = cli(['lint', abs]);
  return { status: 200, out: { exit_status, payload } };
}

function apiExport(body) {
  const abs = safePath(body.path);
  if (!abs) return { status: 400, out: { ok: false, code: 'bad-path', reason: 'path must resolve inside the repository' } };
  const outPath = body.out ? safePath(body.out) : join(OUT, `${sha8(abs)}.pptx`);
  if (!outPath) return { status: 400, out: { ok: false, code: 'bad-path', reason: 'out must resolve inside the repository' } };
  const args = ['export', abs, '--out', outPath];
  if (body.template) {
    const t = safePath(body.template);
    if (!t) return { status: 400, out: { ok: false, code: 'bad-path', reason: 'template must resolve inside the repository' } };
    args.push('--template', t);
  }
  const { exit_status, payload } = cli(args);
  return { status: 200, out: { exit_status, payload, out_path: rel(outPath) } };
}

/** `structchart create` — for a register or nested tree the editor cannot write
 * back to in place, this is the documented road to a canonical YAML twin. */
function apiCreate(body) {
  const abs = safePath(body.path);
  const outAbs = safePath(body.out);
  if (!abs || !outAbs) return { status: 400, out: { ok: false, code: 'bad-path', reason: 'path and out must resolve inside the repository' } };
  const { exit_status, payload } = cli(['create', abs, '--out', outAbs, '--no-yaml']);
  return { status: 200, out: { exit_status, payload } };
}

/** The parsed canonical model, via the engine's own loader — what the inspector
 * edits and the pin logic accumulates against. Engine code, not a re-parse.
 * A nested tree is converted through the engine's importer (FR-27b) and marked
 * `editable: false`: the canvas renders it, but in-place `update` would rewrite
 * the nested source as canonical YAML — the documented road is `create`, which
 * the client offers. A register is the same story (FR-1c). */
async function apiModel(body) {
  const abs = safePath(body.path);
  if (!abs) return { status: 400, out: { ok: false, code: 'bad-path', reason: 'path must resolve inside the repository' } };
  if (!existsSync(abs)) return { status: 404, out: { ok: false, code: 'file-not-found', path: body.path } };
  if (/\.(csv|tsv|xlsx|xlsm)$/.test(abs)) {
    return { status: 200, out: { ok: false, code: 'not-in-place-editable', format: 'register',
      reason: 'a register renders but cannot be edited in place; convert with create' } };
  }
  try {
    const { loadModel, modelHash } = await import(pathToFileURL(join(ROOT, 'src/core/model.mjs')).href);
    const { detectFormat, importNestedTree } = await import(pathToFileURL(join(ROOT, 'src/import/json.mjs')).href);
    const raw = loadModel(abs);
    if (detectFormat(raw) === 'nested-tree') {
      const conv = importNestedTree(readFileSync(abs, 'utf8'));
      if (!conv.ok || !conv.model) {
        return { status: 200, out: { ok: false, code: 'nested-tree-invalid', findings: conv.findings } };
      }
      return { status: 200, out: { ok: true, model: conv.model, model_hash: modelHash(conv.model),
        format: 'nested-tree', editable: false,
        reason: 'nested-tree source: the canvas renders it, but in-place editing needs a canonical model — use create' } };
    }
    return { status: 200, out: { ok: true, model: raw, model_hash: modelHash(raw), format: 'canonical', editable: true } };
  } catch (e) {
    return { status: 200, out: { ok: false, code: 'malformed-model', reason: String(e.message || e) } };
  }
}

/** Theme tokens, via the engine's own loader — the canvas reads tokens, it never
 * hardcodes a colour or a gap. `yaml` here resolves from the ENGINE's runtime
 * tree (editor/ declares no dependencies of its own). */
async function apiTheme(pin) {
  const { loadTheme } = await import(pathToFileURL(join(ROOT, 'src/core/theme.mjs')).href);
  try {
    const theme = loadTheme(pin || undefined, join(ROOT, 'themes'));
    return { status: 200, out: { ok: true, theme } };
  } catch (e) {
    return { status: 404, out: { ok: false, code: 'theme-not-found', reason: String(e.message || e) } };
  }
}

/* ------------------------------------------------------------- AI assist -- */
/** Ask Claude to explain a finding and, where possible, propose a `structchart
 * update` patch. Opt-in: only active when ANTHROPIC_API_KEY is set in the
 * server's environment (this is the one deliberate exception to NFR-1's
 * loopback-only rule, and it is off by default). Raw HTTP on purpose — the
 * editor's runtime tree stays at zero packages (NFR-3), so no SDK. */
const ASSIST_MODEL = 'claude-opus-5';
const ASSIST_SCHEMA = {
  type: 'object',
  required: ['explanation', 'patch_json'],
  additionalProperties: false,
  properties: {
    explanation: { type: 'string', description: 'Two or three plain sentences: what the finding means for THIS model and how to resolve it.' },
    patch_json: { type: 'string', description: 'A JSON object for `structchart update --patch-json` that resolves the finding, or an empty string when no safe automatic patch exists.' },
  },
};
const ASSIST_SYSTEM = `You help users of the structchart editor resolve lint findings on entity-structure chart models (YAML/JSON).
The model schema: top-level keys diagram{title,as_at,source,theme,label_policy,comb_max,dual_pct,density,pct_position}, entities[{id,name,short,jurisdiction,kind,tags,footnotes,external,wide,rank_hint,other_holders}], holdings[{parent,child,pct,voting_pct,style,label,note}], groups[{id,label,members,device,side,parent,density}], footnotes[{id,text}], pins[{id,dx,dy,model_hash}], routes[{parent,row,bar_shift,corridor,model_hash}].
A patch for \`structchart update\` upserts by key: {entities:[{id,...}]} merges fields onto the entity with that id (null removes a field); {holdings:[{parent,child,...}]} likewise by parent+child; remove_* lists delete: {remove_entities:["id"]}, {remove_holdings:[{parent,child}]}, {remove_pins:["id"]}, {remove_routes:[{parent,row}]}, {remove_footnotes:[ids]}, {remove_groups:["id"]}.
Only propose a patch when it genuinely resolves the finding without guessing at facts you cannot know (e.g. never invent an ownership percentage — explain instead). Keep patches minimal.`;

async function apiAssist(body) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) {
    return { status: 200, out: { ok: false, code: 'no-api-key',
      reason: 'AI assist is off: set ANTHROPIC_API_KEY in the environment and restart the server to enable it' } };
  }
  const abs = safePath(body.path);
  if (!abs || !existsSync(abs)) return { status: 400, out: { ok: false, code: 'bad-path', reason: 'path must resolve inside the repository' } };
  const modelText = readFileSync(abs, 'utf8').slice(0, 60_000);
  const f = body.finding || {};
  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'server-side-fallback-2026-07-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: ASSIST_MODEL,
        max_tokens: 8000,
        fallbacks: 'default',
        output_config: { effort: 'low', format: { type: 'json_schema', schema: ASSIST_SCHEMA } },
        system: ASSIST_SYSTEM,
        messages: [{ role: 'user', content:
          `Model file ${body.path}:\n\`\`\`\n${modelText}\n\`\`\`\n\nFinding to resolve: ${JSON.stringify({ code: f.code, severity: f.severity, subject: f.subject, message: f.message })}` }],
      }),
    });
    const data = await res.json();
    if (!res.ok) return { status: 200, out: { ok: false, code: data?.error?.type || 'api-error', reason: data?.error?.message || `HTTP ${res.status}` } };
    if (data.stop_reason === 'refusal') {
      return { status: 200, out: { ok: false, code: 'refusal', reason: data.stop_details?.explanation || 'the model declined this request' } };
    }
    const textOut = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
    let parsed = null;
    try { parsed = JSON.parse(textOut); } catch { /* reported below */ }
    if (!parsed || typeof parsed.explanation !== 'string') {
      return { status: 200, out: { ok: false, code: 'bad-ai-output', reason: textOut.slice(0, 300) || 'empty response' } };
    }
    let patch = null;
    if (parsed.patch_json) { try { patch = JSON.parse(parsed.patch_json); } catch { patch = null; } }
    return { status: 200, out: { ok: true, explanation: parsed.explanation, patch, model: data.model } };
  } catch (e) {
    return { status: 200, out: { ok: false, code: 'assist-unreachable', reason: String(e.message || e) } };
  }
}

/** Model files the picker offers: goldens plus anything the user dropped in
 * out/editor. Listing, not discovery — the open box takes any repo path. */
function apiFiles() {
  const dirs = ['goldens/models', 'goldens/json', 'goldens/register', 'out/editor'];
  const files = [];
  for (const d of dirs) {
    const abs = join(ROOT, d);
    if (!existsSync(abs)) continue;
    for (const f of readdirSync(abs).sort()) {
      const p = join(abs, f);
      if (statSync(p).isFile() && /\.(yaml|yml|json|csv|tsv|xlsx)$/.test(f) && !/\.geometry\.json$/.test(f)) {
        files.push(join(d, f));
      }
    }
  }
  return { status: 200, out: { ok: true, files } };
}

/* ------------------------------------------------------------------ server -- */
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  try {
    if (req.method === 'GET') {
      if (url.pathname === '/' ) return send(res, 200, readFileSync(join(EDITOR, 'public/index.html')), MIME['.html']);
      if (url.pathname.startsWith('/public/')) {
        const p = resolve(EDITOR, url.pathname.slice(1));
        if (!p.startsWith(join(EDITOR, 'public'))) return send(res, 403, { ok: false, code: 'forbidden' });
        if (!existsSync(p)) return send(res, 404, { ok: false, code: 'not-found' });
        return send(res, 200, readFileSync(p), MIME[extname(p)] || 'application/octet-stream');
      }
      // The reference renderer, served to the browser UNMODIFIED. This mount is
      // the design: the canvas view IS src/render/svg.mjs, so canvas-vs-SVG
      // agreement is byte-identity by construction, not a measured approximation.
      // Only the two pure modules the page imports are exposed.
      if (url.pathname === '/engine/render/svg.mjs' || url.pathname === '/engine/core/metrics.mjs') {
        return send(res, 200, readFileSync(join(ROOT, url.pathname.replace('/engine/', 'src/'))), MIME['.mjs']);
      }
      if (url.pathname === '/api/files') { const r = apiFiles(); return send(res, r.status, r.out); }
      if (url.pathname === '/api/theme') { const r = await apiTheme(url.searchParams.get('pin')); return send(res, r.status, r.out); }
      if (url.pathname === '/api/assist') { return send(res, 200, { ok: true, enabled: !!process.env.ANTHROPIC_API_KEY, model: ASSIST_MODEL }); }
      return send(res, 404, { ok: false, code: 'not-found' });
    }
    if (req.method === 'POST') {
      const body = await readBody(req);
      const route = {
        '/api/open': apiOpen, '/api/geometry': apiGeometry, '/api/update': apiUpdate,
        '/api/write': apiWrite, '/api/lint': apiLint, '/api/export': apiExport,
        '/api/create': apiCreate, '/api/model': apiModel, '/api/assist': apiAssist,
      }[url.pathname];
      if (!route) return send(res, 404, { ok: false, code: 'not-found' });
      const r = await route(body);
      return send(res, r.status, r.out);
    }
    return send(res, 405, { ok: false, code: 'method-not-allowed' });
  } catch (e) {
    return send(res, 500, { ok: false, code: 'internal-error', reason: String(e.message || e) });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  // --port 0 asks the OS for an ephemeral port (the harness does this); the
  // answer is in the payload, so a caller parses one line and knows the URL.
  const port = server.address().port;
  process.stdout.write(JSON.stringify({ ok: true, stage: 'editor-server', port, url: `http://127.0.0.1:${port}/`, root: ROOT }) + '\n');
});
