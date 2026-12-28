// Builds the Windows package: node desktop/build.mjs [--release-url <address>]
// Writes to dist/: structchart-win-x64.zip (Node, the app and the installer; nothing else is
// downloaded when it is installed), install.ps1 for installing over the network, and
// SHA256SUMS. Runs on any system.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { unzipSync, zipSync } from 'fflate';
import { toPNG } from '../src/render/png.mjs';

// Published at https://nodejs.org/dist/<version>/SHASUMS256.txt
const NODE = { version: 'v22.24.0', sha256: '4263b6f719b291ceec663d4416100e745429f3981e76eb97d362409e635e3366' };
const PARTS = ['package.json', 'package-lock.json', 'LICENSE', 'schemas', 'themes', 'templates', 'samples', 'src', 'server', 'web', 'desktop/desktop.mjs'];
const NOT_NEEDED = /\.(md|map|ts|cts|mts)$/;

const ROOT = fileURLToPath(new URL('..', import.meta.url)), DIST = join(ROOT, 'dist'), STAGE = join(DIST, 'stage');
const at = process.argv.indexOf('--release-url'), releaseUrl = at < 0 ? '' : process.argv[at + 1];
const sha256 = (b) => createHash('sha256').update(b).digest('hex');

rmSync(DIST, { recursive: true, force: true });
mkdirSync(STAGE, { recursive: true });
for (const p of PARTS) { mkdirSync(dirname(join(STAGE, p)), { recursive: true }); cpSync(join(ROOT, p), join(STAGE, p), { recursive: true }); }
execFileSync('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: STAGE, stdio: 'inherit', shell: process.platform === 'win32' });
rmSync(join(STAGE, 'package-lock.json'));

const folder = `node-${NODE.version}-win-x64`, url = `https://nodejs.org/dist/${NODE.version}/${folder}.zip`;
const res = await fetch(url);
if (!res.ok) throw new Error(`${url}: ${res.status}`);
const archive = new Uint8Array(await res.arrayBuffer());
if (sha256(archive) !== NODE.sha256) throw new Error(`${url} is not the file expected: its SHA-256 is ${sha256(archive)}`);
const node = unzipSync(archive, { filter: (f) => f.name === `${folder}/node.exe` || f.name === `${folder}/LICENSE` });
writeFileSync(join(STAGE, 'node.exe'), node[`${folder}/node.exe`]);
writeFileSync(join(STAGE, 'NODE-LICENSE'), node[`${folder}/LICENSE`]);

/** The page's own icon, as a Windows icon file: a small directory followed by PNGs. */
async function icon() {
  const svg = decodeURIComponent(/rel="icon" href="data:image\/svg\+xml,([^"]+)"/.exec(readFileSync(join(ROOT, 'web/index.html'), 'utf8'))[1]);
  const sizes = [16, 32, 48, 256], images = [];
  for (const width of sizes) images.push(await toPNG(svg, { width }));
  const head = Buffer.alloc(6 + 16 * sizes.length);
  head.writeUInt16LE(1, 2); head.writeUInt16LE(sizes.length, 4);
  let offset = head.length;
  sizes.forEach((size, i) => {
    const e = 6 + 16 * i;
    head[e] = head[e + 1] = size % 256;
    head.writeUInt16LE(1, e + 4); head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(images[i].length, e + 8); head.writeUInt32LE(offset, e + 12);
    offset += images[i].length;
  });
  return Buffer.concat([head, ...images]);
}
writeFileSync(join(STAGE, 'desktop/structchart.ico'), await icon());

const files = {};
const add = (dir) => readdirSync(dir, { withFileTypes: true }).forEach((e) => {
  const abs = join(dir, e.name), name = relative(STAGE, abs).split(sep).join('/');
  if (e.isDirectory()) add(abs);
  else if (!(name.startsWith('node_modules/') && NOT_NEEDED.test(name))) files[`app/${name}`] = new Uint8Array(readFileSync(abs));
});
add(STAGE);
const installer = readFileSync(join(ROOT, 'desktop/install.ps1'), 'utf8').replace(/\r?\n/g, '\r\n');
files['install.ps1'] = new Uint8Array(Buffer.from(installer));
const zip = zipSync(files, { level: 9, mtime: new Date('2026-01-01T00:00:00') });
writeFileSync(join(DIST, 'structchart-win-x64.zip'), zip);
writeFileSync(join(DIST, 'install.ps1'), installer.replace("$ReleaseUrl = ''", `$ReleaseUrl = '${releaseUrl.replace(/'/g, '')}'`));
writeFileSync(join(DIST, 'SHA256SUMS'), `${sha256(zip)}  structchart-win-x64.zip\n`);
rmSync(STAGE, { recursive: true });
console.log(JSON.stringify({ files: Object.keys(files).length, megabytes: Math.round(zip.length / 1e5) / 10, sha256: sha256(zip) }));
