// Builds the browser edition: node browser/build.mjs [folder]
// The whole app as a folder of files for any web host, with no server of its own: charts are
// drawn, checked and exported in the visitor's browser and kept there. By default it goes to
// dist/browser/. What is in the folder is replaced.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv from 'ajv';
import standalone from 'ajv/dist/standalone/index.js';
import addFormats from 'ajv-formats';
import { build, transform } from 'esbuild';
import { AJV_OPTIONS, MODEL_SCHEMA } from '../src/core/model.mjs';
import { ENGINE_LIBRARIES, licences } from '../desktop/licences.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url)), OUT = resolve(process.argv[2] ?? join(ROOT, 'dist/browser')), MARK = 'version.json';
const read = (file, as) => readFileSync(join(ROOT, file), as);
const { version } = JSON.parse(read('package.json', 'utf8'));

/* What was built before goes; anything else that is in the folder is somebody's, and stops this. */
if (existsSync(OUT) && readdirSync(OUT).length && !existsSync(join(OUT, MARK))) {
  console.error(`${OUT} holds something other than the browser edition. Name an empty folder.`);
  process.exit(1);
}
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
/** Named after what is in it, so that a browser can keep it for good. */
function put(name, ext, data) {
  const file = `${name}-${createHash('sha256').update(data).digest('hex').slice(0, 10)}.${ext}`;
  writeFileSync(join(OUT, file), data);
  return file;
}

/* The files the program reads while it runs. The fonts are only needed for a PDF. */
const inside = ['package.json', 'templates/house-deck.potx', ...['schemas', 'themes', 'samples'].flatMap((dir) => readdirSync(join(ROOT, dir)).map((f) => `${dir}/${f}`))];
const files = {
  files: Object.fromEntries(inside.map((f) => [`/app/${f}`, f === 'package.json' ? Buffer.from(JSON.stringify({ version })).toString('base64') : read(f, 'base64')])),
  remote: Object.fromEntries(['Regular', 'Bold'].map((w) => [`/app/src/render/fonts/LiberationSans-${w}.ttf`, put(`font-${w.toLowerCase()}`, 'ttf', read(`src/render/fonts/LiberationSans-${w}.ttf`))])),
};

/* Schema checks are compiled here, because doing it in the page would need eval. */
function checks() {
  const NESTED = JSON.parse(read('schemas/nested-tree.schema.json', 'utf8')), ajv = new Ajv({ ...AJV_OPTIONS, code: { source: true, esm: true } });
  addFormats(ajv);
  ajv.addSchema([MODEL_SCHEMA, NESTED]);
  return `${standalone(ajv, { model: MODEL_SCHEMA.$id, nested: NESTED.$id })}
export default class { addSchema() {} compile(schema) { return schema.$id === ${JSON.stringify(MODEL_SCHEMA.$id)} ? model : nested; } }`;
}

const NODE = { 'node:fs': 'fs', 'node:fs/promises': 'fs-promises', 'node:path': 'path', 'node:url': 'url', 'node:crypto': 'crypto', 'node:zlib': 'zlib', 'node:module': 'module' };
let worker;
const parts = {
  name: 'browser-edition',
  setup(b) {
    b.onResolve({ filter: /^node:/ }, ({ path }) => (NODE[path] ? { path: join(ROOT, 'browser/node', `${NODE[path]}.mjs`) } : { errors: [{ text: `${path} has no stand-in in browser/node` }] }));
    b.onResolve({ filter: /^\/engine\// }, ({ path }) => ({ path: join(ROOT, 'src', path.slice(8)) }));
    b.onResolve({ filter: /^(structchart:files|ajv|ajv-formats|@resvg\/resvg-wasm)$/ }, ({ path }) => ({ path, namespace: 'made' }));
    b.onLoad({ filter: /./, namespace: 'made' }, ({ path }) => ({ resolveDir: ROOT, contents: {
      'structchart:files': `export const FILES = ${JSON.stringify(files.files)}, REMOTE = ${JSON.stringify(files.remote)}, WORKER = ${JSON.stringify(worker ?? '')};`,
      ajv: checks(), 'ajv-formats': 'export default () => {};',
      '@resvg/resvg-wasm': 'export const initWasm = () => { throw new Error("pictures are made by the page"); }; export const Resvg = null;',
    }[path] }));
    // Modules find their files from where they are, which is a place in the files above.
    b.onLoad({ filter: /[\\/](src|server)[\\/].*\.mjs$/ }, ({ path }) => (path.includes('node_modules') ? null
      : { contents: readFileSync(path, 'utf8').replaceAll('import.meta.url', JSON.stringify(`file:///app/${relative(ROOT, path).split(sep).join('/')}`)) }));
  },
};
const bundle = async (options) => (await build({ bundle: true, minify: true, write: false, platform: 'browser', target: 'es2022', legalComments: 'none', plugins: [parts], absWorkingDir: ROOT, ...options })).outputFiles[0].contents;

worker = put('worker', 'js', await bundle({ entryPoints: ['browser/worker.mjs'], format: 'iife', inject: ['browser/node/globals.mjs'] }));
const page = put('app', 'js', await bundle({ stdin: { contents: "import './browser/page.mjs'; import './web/app.mjs';", resolveDir: ROOT }, format: 'esm' }));
const style = put('style', 'css', (await transform(read('web/style.css', 'utf8'), { loader: 'css', minify: true })).code);

const html = read('web/index.html', 'utf8').replace('href="/style.css"', `href="${style}"`).replace('src="/app.mjs"', `src="${page}"`)
  .replace('</title>', '</title>\n  <meta name="description" content="Draw an ownership chart from a spreadsheet and download it as editable PowerPoint. Everything stays in your browser.">');
if (/(src|href)="\//.test(html)) throw new Error('index.html names a file that is not part of the browser edition');
writeFileSync(join(OUT, 'index.html'), html);
writeFileSync(join(OUT, 'THIRD-PARTY-LICENSES.txt'), `structchart is under the MIT licence:\n\n${read('LICENSE', 'utf8').trim()}\n\n${'-'.repeat(78)}\n\n${licences([...ENGINE_LIBRARIES, 'buffer', 'base64-js', 'ieee754', '@noble/hashes'])}\n${'-'.repeat(78)}\n\nLiberation Sans\n\n${read('src/render/fonts/OFL.txt', 'utf8')}`);
const commit = (() => { try { return execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return undefined; } })();
writeFileSync(join(OUT, MARK), `${JSON.stringify({ name: 'structchart', version, commit }, null, 1)}\n`);
console.log(readdirSync(OUT).map((f) => `${f}  ${Math.round(readFileSync(join(OUT, f)).length / 1024)} KB`).join('\n'));
