// Headless SVG renderer — the vector master (FR-24). Byte-stable output (FR-7):
// fixed decimal places, fixed element order, no timestamps, no randomness.
import { measure } from '../core/metrics.mjs';

const n = (v) => {
  const r = Math.round((v + Number.EPSILON) * 1000) / 1000;
  return (Object.is(r, -0) ? 0 : r).toString();
};
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const dashAttr = (d) => (d && d !== 'none' ? ` stroke-dasharray="${d}"` : '');

export function renderSVG(geo, opts = {}) {
  const { canvas, nodes, buses, labels, groups, overlays, braces, rules, callouts, furniture } = geo;
  const t = canvas.transform || { scale: 1, dx: 0, dy: 0 };
  const O = [];
  const font = nodes[0]?.text?.font || 'Arial';
  const draft = !!opts.draft;

  O.push(`<?xml version="1.0" encoding="UTF-8"?>`);
  O.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${n(canvas.w)}pt" height="${n(canvas.h)}pt" viewBox="0 0 ${n(canvas.w)} ${n(canvas.h)}" font-family="${esc(font)}">`);
  O.push(`<metadata>structchart ${esc(geo.manifest.engine)} theme=${esc(geo.manifest.theme)} model=${esc(geo.manifest.model_hash)}</metadata>`);
  O.push(`<rect x="0" y="0" width="${n(canvas.w)}" height="${n(canvas.h)}" fill="#FFFFFF"/>`);

  /* ---- furniture in slide space (DL-14) ---- */
  const F = furniture || {};
  if (F.title) O.push(`<text x="${n(F.title.x)}" y="${n(F.title.y + F.title.font_size)}" font-size="${n(F.title.font_size)}" font-weight="bold" fill="${F.title.colour}">${esc(F.title.text)}</text>`);
  if (F.as_at) O.push(`<text x="${n(F.as_at.x + F.as_at.w)}" y="${n(F.as_at.y + F.as_at.font_size)}" font-size="${n(F.as_at.font_size)}" fill="${F.as_at.colour}" text-anchor="end">${esc(F.as_at.text)}</text>`);
  if (F.footnotes) {
    const lh = F.footnotes.line_height || F.footnotes.font_size * 1.35;
    let y = F.footnotes.y + F.footnotes.font_size;
    for (const it of F.footnotes.items) {
      O.push(`<text x="${n(F.footnotes.x)}" y="${n(y)}" font-size="${n(F.footnotes.font_size)}" fill="${F.footnotes.colour}">${esc(it.text)}</text>`);
      y += lh;
    }
  }
  if (F.source) O.push(`<text x="${n(F.source.x)}" y="${n(F.source.y + F.source.font_size)}" font-size="${n(F.source.font_size)}" fill="${F.source.colour}">${esc(F.source.text)}</text>`);
  if (F.legend) {
    const fs = F.legend.font_size;
    for (const it of F.legend.items) {
      const sw = it.swatch_box, tx = it.text_box;
      O.push(`<rect x="${n(sw.x)}" y="${n(sw.y)}" width="${n(sw.w)}" height="${n(sw.h)}" fill="${it.swatch.fill === 'none' ? 'none' : it.swatch.fill}" stroke="${it.swatch.stroke}" stroke-width="0.75"${dashAttr(it.dash)}/>`);
      O.push(`<text x="${n(tx.x)}" y="${n(tx.y + fs * 0.86)}" font-size="${n(fs)}" fill="#5A5F66">${esc(it.label)}</text>`);
    }
  }

  /* ---- chart space ---- */
  // Full precision, deliberately not n(): rounding the transform scales the error
  // up into every child coordinate (measured at 0.19pt on g1, and it was the whole
  // remaining R9.8 centroid residual). Drawn coordinates still round via n().
  O.push(`<g transform="translate(${t.dx} ${t.dy}) scale(${t.scale})">`);

  for (const gr of groups) {
    O.push(`<rect x="${n(gr.x)}" y="${n(gr.y)}" width="${n(gr.w)}" height="${n(gr.h)}" rx="${n(gr.style.radius)}" fill="${gr.style.fill}" stroke="${gr.style.stroke}" stroke-width="${n(gr.style.stroke_width)}"/>`);
    O.push(`<text x="${n(gr.label_box.x)}" y="${n(gr.label_box.y + gr.label_box.font_size)}" font-size="${n(gr.label_box.font_size)}" font-weight="bold" fill="#5A5F66">${esc(gr.label)}</text>`);
  }

  for (const r of rules) {
    O.push(`<line x1="${n(r.x0)}" y1="${n(r.y)}" x2="${n(r.x1)}" y2="${n(r.y)}" stroke="${r.style.stroke}" stroke-width="${n(r.style.stroke_width)}"${dashAttr(r.style.dash)}/>`);
    O.push(`<text x="${n(r.label_box.x + r.label_box.w)}" y="${n(r.label_box.y + r.label_box.font_size)}" font-size="${n(r.label_box.font_size)}" font-weight="bold" fill="${r.style.stroke}" text-anchor="end">${esc(r.label)}</text>`);
  }

  for (const ov of overlays) {
    const d = ov.points.map((p, i) => `${i ? 'L' : 'M'}${n(p.x)} ${n(p.y)}`).join(' ') + ' Z';
    O.push(`<path d="${d}" fill="none" stroke="${ov.style.stroke}" stroke-width="${n(ov.style.stroke_width)}"${dashAttr(ov.style.dash)}/>`);
    const lb = ov.label_box;
    O.push(`<rect x="${n(lb.x - 2)}" y="${n(lb.y)}" width="${n(lb.w + 4)}" height="${n(lb.h)}" fill="#FFFFFF"/>`);
    O.push(`<text x="${n(lb.x)}" y="${n(lb.y + lb.font_size * 0.92)}" font-size="${n(lb.font_size)}" font-weight="bold" fill="${ov.style.stroke}">${esc(ov.label)}</text>`);
  }

  for (const b of buses) {
    const s = b.style;
    const seg = (x1, y1, x2, y2) => `<line x1="${n(x1)}" y1="${n(y1)}" x2="${n(x2)}" y2="${n(y2)}" stroke="${s.stroke}" stroke-width="${n(s.stroke_width)}"${dashAttr(s.dash)}/>`;
    if (b.trunk.y1 !== b.trunk.y0) O.push(seg(b.trunk.x, b.trunk.y0, b.trunk.x, b.trunk.y1));
    if (b.bar.x1 !== b.bar.x0) O.push(seg(b.bar.x0, b.bar.y, b.bar.x1, b.bar.y));
    for (const d of b.drops) {
      const ds = d.style === 'dashed' ? '4 3' : d.style === 'dotted' ? '1 2' : s.dash;
      O.push(`<line x1="${n(d.x)}" y1="${n(d.y0)}" x2="${n(d.x)}" y2="${n(d.y1)}" stroke="${s.stroke}" stroke-width="${n(s.stroke_width)}"${dashAttr(ds)}/>`);
    }
  }

  for (const br of braces) {
    const dir = br.side === 'right' ? 1 : -1;
    const d = `M${n(br.x)} ${n(br.y0)} L${n(br.x + dir * br.depth)} ${n(br.y0)} L${n(br.x + dir * br.depth)} ${n(br.y1)} L${n(br.x)} ${n(br.y1)}`;
    O.push(`<path d="${d}" fill="none" stroke="${br.style.stroke}" stroke-width="${n(br.style.stroke_width)}"/>`);
    O.push(`<text x="${n(br.label_box.align === 'right' ? br.label_box.x + br.label_box.w : br.label_box.x)}" y="${n(br.label_box.y + br.label_box.font_size)}" font-size="${n(br.label_box.font_size)}" fill="${br.style.stroke}"${br.label_box.align === 'right' ? ' text-anchor="end"' : ''}>${esc(br.label)}</text>`);
  }

  for (const nd of nodes) {
    O.push(`<rect x="${n(nd.x)}" y="${n(nd.y)}" width="${n(nd.w)}" height="${n(nd.h)}" rx="${n(nd.style.radius)}" fill="${nd.style.fill}" stroke="${nd.style.stroke}" stroke-width="${n(nd.style.stroke_width)}"${dashAttr(nd.style.dash)}/>`);
    const T = nd.text;
    const cx = nd.x + nd.w / 2;
    T.lines.forEach((ln, i) => {
      const base = T.top + i * T.font_size * T.line_height + T.font_size * 0.86;
      O.push(`<text x="${n(cx)}" y="${n(base)}" font-size="${n(T.font_size)}" fill="${T.colour}" text-anchor="middle">${esc(ln)}</text>`);
      // Footnote marker is positioned from measured text, not baseline-shift: the
      // superscript must land after the glyphs in every renderer.
      if (i === T.lines.length - 1 && T.footnote_marker) {
        const half = measure(ln, T.font_size) / 2;
        O.push(`<text x="${n(cx + half + 0.6)}" y="${n(base - T.font_size * 0.36)}" font-size="${n(T.font_size * 0.68)}" fill="${T.colour}">${esc(T.footnote_marker)}</text>`);
      }
    });
    if (T.jurisdiction) {
      const jb = T.top + T.lines.length * T.font_size * T.line_height + T.jurisdiction.font_size * 0.86;
      O.push(`<text x="${n(cx)}" y="${n(jb)}" font-size="${n(T.jurisdiction.font_size)}" fill="${T.jurisdiction.colour}" text-anchor="middle">${esc(T.jurisdiction.text)}</text>`);
    }
    for (const b of (nd.badges || [])) {
      O.push(`<rect x="${n(b.x)}" y="${n(b.y)}" width="${n(b.w)}" height="${n(b.h)}" rx="1.5" fill="#FFFFFF" stroke="${b.colour}" stroke-width="0.4"/>`);
      O.push(`<text x="${n(b.x + b.w / 2)}" y="${n(b.y + b.h * 0.76)}" font-size="${n(b.font_size)}" fill="${b.colour}" text-anchor="middle">${esc(b.text)}</text>`);
    }
  }

  for (const l of labels) {
    if (l.knockout && l.knockout !== 'none') O.push(`<rect x="${n(l.x)}" y="${n(l.y)}" width="${n(l.w)}" height="${n(l.h)}" fill="${l.knockout}"/>`);
    O.push(`<text x="${n(l.x + l.w / 2)}" y="${n(l.y + l.h * 0.76)}" font-size="${n(l.font_size)}" fill="${l.colour}" text-anchor="middle">${esc(l.text)}</text>`);
  }

  /* ---- callouts (DL-13): thin leader, then the annotation box over it ---- */
  // Leader first so the box's knockout fill covers the stub under its own border;
  // text is left-aligned inside the box, which is what an annotation reads as.
  for (const c of (callouts || [])) {
    const s = c.style;
    const L = c.leader;
    for (let i = 1; i < L.length; i++) {
      O.push(`<line x1="${n(L[i - 1].x)}" y1="${n(L[i - 1].y)}" x2="${n(L[i].x)}" y2="${n(L[i].y)}" stroke="${s.stroke}" stroke-width="${n(s.stroke_width)}"${dashAttr(s.dash)}/>`);
    }
    const b = c.box;
    O.push(`<rect x="${n(b.x)}" y="${n(b.y)}" width="${n(b.w)}" height="${n(b.h)}" rx="${n(s.radius)}" fill="${s.fill}" stroke="${s.stroke}" stroke-width="${n(s.stroke_width)}"${dashAttr(s.dash)}/>`);
    c.lines.forEach((ln, i) => {
      const base = c.text_top + i * c.font_size * c.line_height + c.font_size * 0.86;
      O.push(`<text x="${n(c.text_x)}" y="${n(base)}" font-size="${n(c.font_size)}" fill="${s.colour}">${esc(ln)}</text>`);
    });
  }

  O.push(`</g>`);
  if (draft) {
    O.push(`<text x="${n(canvas.w / 2)}" y="${n(canvas.h / 2)}" font-size="72" fill="#D00000" fill-opacity="0.14" text-anchor="middle" transform="rotate(-24 ${n(canvas.w / 2)} ${n(canvas.h / 2)})">DRAFT</text>`);
  }
  O.push(`</svg>`);
  return O.join('\n') + '\n';
}
