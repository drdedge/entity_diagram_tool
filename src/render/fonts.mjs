// Reading the bundled fonts and the picture engine. In the desktop package these large files
// are stored compressed (file.br), which takes a third off the download.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { brotliDecompressSync } from 'node:zlib';

export function readPacked(file) {
  try { return readFileSync(file); } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    return brotliDecompressSync(readFileSync(`${file}.br`));
  }
}
/** The bytes of Liberation Sans, 'Regular' or 'Bold'. */
export const readFontFile = (weight) => readPacked(fileURLToPath(new URL(`./fonts/LiberationSans-${weight}.ttf`, import.meta.url)));
