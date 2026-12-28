// Builds the Windows packages: node desktop/build.mjs [--release-url <address>]
// Writes to dist/:
//   structchart-windows.zip          the app. The installer uses the Node that is on the
//                                    computer, or fetches it from nodejs.org.
//   structchart-windows-offline.zip  the same with Node inside, for computers that cannot.
//   install.ps1                      for installing over the network
//   SHA256SUMS
// Runs on any system, but only Windows can compress Node as far as it will go.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants } from 'node:zlib';
import { build, transform } from 'esbuild';
import { unzipSync, zipSync } from 'fflate';
import { toPNG } from '../src/render/png.mjs';

// Published at https://nodejs.org/dist/<version>/SHASUMS256.txt
const NODE = { version: 'v22.24.0', sha256: '4263b6f719b291ceec663d4416100e745429f3981e76eb97d362409e635e3366' };
const PARTS = ['LICENSE', 'schemas', 'themes', 'templates', 'samples', 'src', 'server', 'web', 'desktop/desktop.mjs'];

const ROOT = fileURLToPath(new URL('..', import.meta.url)), DIST = join(ROOT, 'dist'), STAGE = join(DIST, 'stage'), MODULES = join(ROOT, 'node_modules');
const at = process.argv.indexOf('--release-url'), releaseUrl = at < 0 ? '' : process.argv[at + 1].replace(/'/g, '');
const sha256 = (b) => createHash('sha256').update(b).digest('hex');
const put = (file, data) => { mkdirSync(dirname(join(STAGE, file)), { recursive: true }); writeFileSync(join(STAGE, file), data); };
const pack = (b) => brotliCompressSync(b, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_LGWIN]: 24, [constants.BROTLI_PARAM_SIZE_HINT]: b.length } });
const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));

rmSync(DIST, { recursive: true, force: true });
mkdirSync(join(STAGE, 'desktop'), { recursive: true });
for (const p of PARTS) cpSync(join(ROOT, p), join(STAGE, p), { recursive: true });
const { name, version, type } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
put('package.json', JSON.stringify({ name, version, type }));

// The app's own files keep their places, because they find each other and their data by them.
await Promise.all(walk(STAGE).map(async (file) => {
  const ext = extname(file);
  if (ext === '.ttf') { writeFileSync(`${file}.br`, pack(readFileSync(file))); rmSync(file); }
  if (ext === '.mjs' || ext === '.css') writeFileSync(file, (await transform(readFileSync(file, 'utf8'), { loader: ext === '.css' ? 'css' : 'js', format: ext === '.css' ? undefined : 'esm', target: ext === '.css' ? undefined : 'es2022', minify: true, legalComments: 'none' })).code);
  if (ext === '.json') writeFileSync(file, JSON.stringify(JSON.parse(readFileSync(file, 'utf8'))));
}));

// The libraries, each reduced to one file with only what is used of it.
const library = async (into, contents) => {
  const { outputFiles: [out] } = await build({ stdin: { contents, resolveDir: ROOT }, bundle: true, minify: true, write: false, platform: 'node', format: 'esm', target: 'node22', legalComments: 'none',
    banner: { js: "import{createRequire as __r}from'node:module';const require=__r(import.meta.url);" } });
  put(`node_modules/${into}/index.mjs`, out.contents);
  put(`node_modules/${into}/package.json`, JSON.stringify({ name: into, type: 'module', main: './index.mjs' }));
};
await Promise.all([
  library('ajv', "export { default } from 'ajv'; export { default as formats } from 'ajv-formats';"),
  library('fflate', "export { zlibSync, zipSync, unzipSync } from 'fflate/node';"),
  library('yaml', "import * as YAML from 'yaml'; export default YAML;"),
  library('@resvg/resvg-wasm', "export { initWasm, Resvg } from '@resvg/resvg-wasm';"),
]);
put('node_modules/ajv-formats/package.json', JSON.stringify({ name: 'ajv-formats', type: 'module', main: './index.mjs' }));
put('node_modules/ajv-formats/index.mjs', "export { formats as default } from 'ajv';");
put('node_modules/@resvg/resvg-wasm/index_bg.wasm.br', pack(readFileSync(join(MODULES, '@resvg/resvg-wasm/index_bg.wasm'))));

const LIBRARIES = ['ajv', 'ajv-formats', 'fast-deep-equal', 'fast-uri', 'fflate', 'json-schema-traverse', 'require-from-string', 'yaml', '@resvg/resvg-wasm'];
put('THIRD-PARTY-LICENSES.txt', LIBRARIES.map((lib) => {
  const { version: v, license, homepage, repository } = JSON.parse(readFileSync(join(MODULES, lib, 'package.json'), 'utf8')), file = readdirSync(join(MODULES, lib)).find((f) => /^licen[cs]e/i.test(f));
  return `${lib} ${v} (${license}) ${homepage ?? repository?.url ?? repository ?? ''}\n\n${file ? readFileSync(join(MODULES, lib, file), 'utf8').trim() : `Licensed under ${license}. The source is at the address above.`}\n`;
}).join(`\n${'-'.repeat(78)}\n\n`));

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
put('desktop/structchart.ico', await icon());

const files = Object.fromEntries(walk(STAGE).map((abs) => [`app/${relative(STAGE, abs).split(sep).join('/')}`, new Uint8Array(readFileSync(abs))]));
const installer = readFileSync(join(ROOT, 'desktop/install.ps1'), 'utf8').replace(/\r?\n/g, '\r\n')
  .replace("$NodeVersion = ''", `$NodeVersion = '${NODE.version}'`).replace("$NodeHash = ''", `$NodeHash = '${NODE.sha256}'`);
files['install.ps1'] = new Uint8Array(Buffer.from(installer));
const sums = [], sizes = {};
function write(zipName, contents) {
  const zip = zipSync(Object.fromEntries(Object.entries(contents).map(([f, b]) => [f, [b, { level: /\.(br|cab)$/.test(f) ? 0 : 9 }]])), { mtime: new Date('2026-01-01T00:00:00') });
  writeFileSync(join(DIST, zipName), zip);
  sums.push(`${sha256(zip)}  ${zipName}\n`);
  sizes[zipName] = `${Math.round(zip.length / 1e5) / 10} MB, ${Object.keys(contents).length} files`;
}
write('structchart-windows.zip', files);

const folder = `node-${NODE.version}-win-x64`, url = `https://nodejs.org/dist/${NODE.version}/${folder}.zip`;
const res = await fetch(url);
if (!res.ok) throw new Error(`${url}: ${res.status}`);
const archive = new Uint8Array(await res.arrayBuffer());
if (sha256(archive) !== NODE.sha256) throw new Error(`${url} is not the file expected: its SHA-256 is ${sha256(archive)}`);
const node = unzipSync(archive, { filter: (f) => f.name === `${folder}/node.exe` || f.name === `${folder}/LICENSE` });
const runtime = { 'app/NODE-LICENSE.txt': node[`${folder}/LICENSE`] };
if (process.platform === 'win32') {
  // A cabinet takes a third less room than a zip, and every Windows can open one.
  writeFileSync(join(DIST, 'node.exe'), node[`${folder}/node.exe`]);
  execFileSync('makecab', ['/D', 'CompressionType=LZX', '/D', 'CompressionMemory=21', join(DIST, 'node.exe'), join(DIST, 'node.cab')], { stdio: 'ignore' });
  runtime['node.cab'] = new Uint8Array(readFileSync(join(DIST, 'node.cab')));
  for (const f of ['node.exe', 'node.cab']) rmSync(join(DIST, f));
} else runtime['app/node.exe'] = node[`${folder}/node.exe`];
write('structchart-windows-offline.zip', { ...files, ...runtime });

writeFileSync(join(DIST, 'install.ps1'), installer.replace("$ReleaseUrl = ''", `$ReleaseUrl = '${releaseUrl}'`));
writeFileSync(join(DIST, 'SHA256SUMS'), sums.join(''));
rmSync(STAGE, { recursive: true });
console.log(JSON.stringify(sizes, null, 1));
