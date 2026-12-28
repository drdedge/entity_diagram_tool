// structchart as a desktop program. Started from the Start menu it makes sure the server is
// running, opens the browser and leaves. The server listens to this computer only, and asks
// for a key that is kept in the user's own folder, so nobody else signed in to the same
// machine can open the charts.
//
//   structchart                open the app
//   structchart stop           stop it
//   structchart status         say where it is and whether it is running
//   structchart connect        connect Claude Code and Codex, whichever are installed
//   structchart mcp            serve an AI agent (they start this themselves)
//   structchart <command> ...  the command line: create, render, export, verify, ...
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP = fileURLToPath(new URL('..', import.meta.url));
// Installed, each version has a folder of its own and `current` points at the one in use, so
// what is written into an agent's settings must go through `current` to survive an upgrade.
const CURRENT = join(APP, '..', 'current');
const HERE = existsSync(join(CURRENT, 'desktop', 'desktop.mjs')) ? CURRENT : APP;
const windows = process.platform === 'win32';
const setting = (() => { try { return JSON.parse(readFileSync(join(APP, '..', 'settings.json'), 'utf8').replace(/^\uFEFF/, '')); } catch { return {}; } })();
const DATA = resolve(process.env.DATA_DIR ?? setting.dataDir ?? (windows ? join(process.env.LOCALAPPDATA ?? homedir(), 'structchart') : join(homedir(), '.structchart')));
const FIRST_PORT = Number(process.env.PORT) || 8321;
mkdirSync(DATA, { recursive: true });

function accessKey() {
  const file = join(DATA, 'access-key');
  try { const k = readFileSync(file, 'utf8').trim(); if (/^[0-9a-f]{64}$/.test(k)) return k; } catch { /* the first run */ }
  const k = randomBytes(32).toString('hex');
  writeFileSync(file, k, { mode: 0o600 });
  return k;
}
const key = accessKey();
const pause = (ms) => new Promise((r) => { setTimeout(r, ms); });

const at = (port, path) => `http://127.0.0.1:${port}${path}`;
const ask = (port, path, init) => fetch(at(port, path), { ...init, headers: { cookie: `structchart=${key}`, 'content-type': 'application/json' }, signal: AbortSignal.timeout(2000) });
/** 'ours', 'other' (something else has the port) or 'free'. */
async function who(port) {
  try { return (await ask(port, '/api/theme')).status === 200 ? 'ours' : 'other'; } catch (e) { return e.name === 'TimeoutError' ? 'other' : 'free'; }
}
/** The port the server is on, and otherwise the first one it could have. */
async function find() {
  let free;
  for (let port = FIRST_PORT; port < FIRST_PORT + 20; port++) {
    const is = await who(port);
    if (is === 'ours') return { port, running: true };
    if (is === 'free') free ??= port;
  }
  return { port: free, running: false };
}

async function start() {
  const { port, running } = await find();
  if (running) return port;
  if (!port) throw new Error('no free port was found');
  const log = openSync(join(DATA, 'server.log'), 'w');
  spawn(process.execPath, [join(APP, 'server/index.mjs')], { detached: true, windowsHide: true, stdio: ['ignore', log, log], cwd: DATA,
    env: { ...process.env, NODE_ENV: 'production', HOST: '127.0.0.1', PORT: String(port), DATA_DIR: DATA, ACCESS_KEY: key, ALLOWED_HOSTS: '127.0.0.1,localhost' } }).unref();
  closeSync(log);
  for (let i = 0; i < 100; i++) {
    if (await who(port) === 'ours') { writeFileSync(join(DATA, 'app.json'), JSON.stringify({ url: at(port, '/') })); return port; }
    await pause(100);
  }
  throw new Error(`the server did not start; see ${join(DATA, 'server.log')}`);
}

function browse(url) {
  const [cmd, args] = windows ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url]];
  const p = spawn(cmd, args, { detached: true, stdio: 'ignore' });
  p.on('error', () => console.log('Open this in a browser:', url));
  p.unref();
}

async function stop() {
  const { port, running } = await find();
  if (!running) return console.log('structchart is not running.');
  await ask(port, '/api/quit', { method: 'POST', body: '{}' });
  for (let i = 0; i < 80 && await who(port) === 'ours'; i++) await pause(100);
  return console.log('structchart has stopped.');
}

/* --------------------------------------------------------------- agents -- */

/** Run a program that may be a .cmd file, which Windows only starts through its shell. */
const run = (cmd, args, quiet) => spawnSync(windows ? [cmd, ...args].map((a) => (/^[\w:./\\-]+$/.test(a) ? a : `"${a}"`)).join(' ') : cmd, windows ? [] : args,
  { shell: windows, stdio: quiet ? 'ignore' : 'inherit', windowsHide: true }).status === 0;
function connect() {
  const node = join(HERE, 'node.exe');
  const serve = [existsSync(node) ? node : process.execPath, join(HERE, 'desktop', 'desktop.mjs'), 'mcp'];
  const quoted = serve.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
  const done = [];
  if (run('claude', ['--version'], true)) {
    run('claude', ['mcp', 'remove', '--scope', 'user', 'structchart'], true);
    if (run('claude', ['mcp', 'add', '--scope', 'user', 'structchart', '--', ...serve])) done.push('Claude Code');
  }
  if (run('codex', ['--version'], true) && run('codex', ['mcp', 'add', 'structchart', '--', ...serve])) done.push('Codex');
  console.log(done.length ? `\nConnected to ${done.join(' and ')}. Start a new session and ask it to draw a chart.` : '\nNeither Claude Code nor Codex was found on this computer.');
  console.log(`
To connect by hand:
  claude mcp add --scope user structchart -- ${quoted}
  codex mcp add structchart -- ${quoted}

For the Claude desktop app, add this under "mcpServers" in Settings > Developer > Edit Config:
  "structchart": ${JSON.stringify({ command: serve[0], args: serve.slice(1), env: { STRUCTCHART_ROOT: join(homedir(), 'Documents') } })}

An agent sends what it reads to the company that runs it. Check that this is allowed for your charts.`);
}

/* ---------------------------------------------------------------- main -- */

const [cmd, ...rest] = process.argv.slice(2);
try {
  if (!cmd || cmd === 'open') browse(`${at(await start(), '/')}?key=${key}${rest[0] ? `#/charts/${encodeURIComponent(rest[0])}` : ''}`);
  else if (cmd === 'start') console.log(at(await start(), '/'));
  else if (cmd === 'stop') await stop();
  else if (cmd === 'status') { const { port, running } = await find(); console.log(JSON.stringify({ running, url: running ? at(port, '/') : null, data: DATA, app: APP })); }
  else if (cmd === 'connect') connect();
  else { process.env.DATA_DIR = DATA; await import('../src/cli.mjs'); }
} catch (e) {
  console.error(`structchart could not do that: ${e.message}`);
  process.exitCode = 1;
}
