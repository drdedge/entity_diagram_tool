// A drawing as a PNG, for readers that cannot look at SVG, AI agents above all. The font is
// bundled, so the picture is the same on every machine; it has Arial's widths, which is what
// the layout measures with. Loaded only when a picture is asked for.
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readFontFile, readPacked } from './fonts.mjs';

let ready;
const start = () => (ready ??= (async () => {
  const { initWasm, Resvg } = await import('@resvg/resvg-wasm');
  await initWasm(readPacked(join(dirname(createRequire(import.meta.url).resolve('@resvg/resvg-wasm')), 'index_bg.wasm')));
  return { Resvg, fonts: ['Regular', 'Bold'].map((w) => new Uint8Array(readFontFile(w))) };
})());

// Everything the bundled font can draw that a company name might hold: Latin, Greek,
// Cyrillic, punctuation, currency and arrows. Anything else would come out blank.
const DRAWABLE = /^[\u0000-\u052F\u1E00-\u1FFF\u2000-\u206F\u20A0-\u20BF\u2100-\u2193]*$/u;
export const undrawable = (svg) => [...new Set([...svg.matchAll(/<text[^>]*>([^<]*)</g)].map((m) => m[1]).filter((t) => !DRAWABLE.test(t)))];

/** `box` ({ x, y, w, h } in the drawing's own units) shows only that part of it. */
export async function toPNG(svg, { width = 1600, box } = {}) {
  const { Resvg, fonts } = await start();
  if (box) svg = svg.replace(/(<svg[^>]*?) width="[^"]*" height="[^"]*" viewBox="[^"]*"/, `$1 width="${box.w}" height="${box.h}" viewBox="${box.x} ${box.y} ${box.w} ${box.h}"`);
  const r = new Resvg(svg, { fitTo: { mode: 'width', value: width }, font: { fontBuffers: fonts, defaultFontFamily: 'Liberation Sans', sansSerifFamily: 'Liberation Sans', loadSystemFonts: false } });
  try {
    const image = r.render();
    try { return Buffer.from(image.asPng()); } finally { image.free(); }
  } finally { r.free(); }
}
