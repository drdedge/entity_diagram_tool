// The licences of the libraries that a package contains, as one text to go with it.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULES = fileURLToPath(new URL('../node_modules', import.meta.url));
export const ENGINE_LIBRARIES = ['ajv', 'ajv-formats', 'fast-deep-equal', 'fast-uri', 'fflate', 'json-schema-traverse', 'require-from-string', 'yaml'];

export const licences = (libraries) => libraries.map((lib) => {
  const { version, license, homepage, repository } = JSON.parse(readFileSync(join(MODULES, lib, 'package.json'), 'utf8')), file = readdirSync(join(MODULES, lib)).find((f) => /^licen[cs]e/i.test(f));
  return `${lib} ${version} (${license}) ${homepage ?? repository?.url ?? repository ?? ''}\n\n${file ? readFileSync(join(MODULES, lib, file), 'utf8').trim() : `Licensed under ${license}. The source is at the address above.`}\n`;
}).join(`\n${'-'.repeat(78)}\n\n`);
