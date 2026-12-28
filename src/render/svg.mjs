// Geometry to SVG. The same geometry always gives the same bytes: fixed decimal places,
// fixed element order, no timestamps.
import { measure } from '../core/metrics.mjs';
import { outlineOf } from '../core/shapes.mjs';

const n = (v) => {
  const r = Math.round((v + Number.EPSILON) * 1000) / 1000;
  return (Object.is(r, -0) ? 0 : r).toString();
};
// XML has no way to write control characters or half a surrogate pair, so they are dropped.
const esc = (s) => String(s).replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const dashAttr = (d) => (d && d !== 'none' ? ` stroke-dasharray="${esc(d)}"` : '');
const DASH = { dashed: '4 3', dotted: '1 2', solid: 'none' };
const HOP = 3; // radius of the bridge where two lines cross

/** A card, or its likeness in the key: a rectangle unless its kind has a shape of its own. */
function shape(b, st, kind) {
  const pen = `fill="${esc(st.fill)}" stroke="${esc(st.stroke)}" stroke-width="${n(st.stroke_width)}"${dashAttr(st.dash)}`;
  const { points, bars, open } = outlineOf(kind, b);
  if (points) return `<path d="${points.map((p, i) => `${i ? 'L' : 'M'}${n(p.x)} ${n(p.y)}`).join(' ')}${open ? '' : ' Z'}" ${pen}/>`;
  const box = `<rect x="${n(b.x)}" y="${n(b.y)}" width="${n(b.w)}" height="${n(b.h)}"${kind === 'person' || st.radius ? ` rx="${n(kind === 'person' ? b.h / 2 : st.radius)}"` : ''} ${pen}/>`;
  return bars ? box + bars.map((x) => `<line x1="${n(x)}" y1="${n(b.y)}" x2="${n(x)}" y2="${n(b.y + b.h)}" stroke="${esc(st.stroke)}" stroke-width="${n(st.stroke_width)}"/>`).join('') : box;
}

/** The point of an arrow at the end of a line. */
function arrowHead(points) {
  const z = points[points.length - 1], a = points[points.length - 2], d = { x: Math.sign(z.x - a.x), y: Math.sign(z.y - a.y) };
  const at = (along, side) => ({ x: z.x - d.x * along + d.y * side, y: z.y - d.y * along + d.x * side });
  return [at(6, 2.8), at(6, -2.8), at(0.3, 0)];
}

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

  /* ---- title, legend and notes, in slide coordinates ---- */
  const F = furniture || {};
  const block = (b, attrs = '') => (b.lines || [b.text]).forEach((ln, i) => {
    O.push(`<text x="${n(b.x)}" y="${n(b.y + b.font_size + i * (b.line_height || 0))}" font-size="${n(b.font_size)}"${attrs} fill="${esc(b.colour)}">${esc(ln)}</text>`);
  });
  if (F.title) block(F.title, ' font-weight="bold"');
  if (F.as_at) O.push(`<text x="${n(F.as_at.x + F.as_at.w)}" y="${n(F.as_at.y + F.as_at.font_size)}" font-size="${n(F.as_at.font_size)}" fill="${esc(F.as_at.colour)}" text-anchor="end">${esc(F.as_at.text)}</text>`);
  if (F.footnotes) {
    const lh = F.footnotes.line_height || F.footnotes.font_size * 1.35;
    let y = F.footnotes.y + F.footnotes.font_size;
    for (const it of F.footnotes.items) {
      for (const ln of it.lines || [it.text]) {
        O.push(`<text x="${n(F.footnotes.x)}" y="${n(y)}" font-size="${n(F.footnotes.font_size)}" fill="${esc(F.footnotes.colour)}">${esc(ln)}</text>`);
        y += lh;
      }
    }
  }
  if (F.source) block(F.source);
  if (F.legend) {
    const fs = F.legend.font_size;
    for (const it of F.legend.items) {
      const sw = it.swatch_box, tx = it.text_box;
      O.push(shape(sw, { ...it.swatch, stroke_width: 0.75, dash: it.dash }, it.shape));
      O.push(`<text x="${n(tx.x)}" y="${n(tx.y + fs * 0.86)}" font-size="${n(fs)}" fill="#5A5F66">${esc(it.label)}</text>`);
    }
  }

  /* ---- chart space ---- */
  // Not rounded: an error here would be scaled up into every coordinate inside.
  O.push(`<g transform="translate(${t.dx} ${t.dy}) scale(${t.scale})">`);

  for (const gr of groups) {
    O.push(`<rect x="${n(gr.x)}" y="${n(gr.y)}" width="${n(gr.w)}" height="${n(gr.h)}" rx="${n(gr.style.radius)}" fill="${esc(gr.style.fill)}" stroke="${esc(gr.style.stroke)}" stroke-width="${n(gr.style.stroke_width)}"/>`);
    O.push(`<text x="${n(gr.label_box.x)}" y="${n(gr.label_box.y + gr.label_box.font_size)}" font-size="${n(gr.label_box.font_size)}" font-weight="bold" fill="#5A5F66">${esc(gr.label)}</text>`);
  }

  for (const r of rules) {
    O.push(`<line x1="${n(r.x0)}" y1="${n(r.y)}" x2="${n(r.x1)}" y2="${n(r.y)}" stroke="${esc(r.style.stroke)}" stroke-width="${n(r.style.stroke_width)}"${dashAttr(r.style.dash)}/>`);
    O.push(`<text x="${n(r.label_box.x + r.label_box.w)}" y="${n(r.label_box.y + r.label_box.font_size)}" font-size="${n(r.label_box.font_size)}" font-weight="bold" fill="${esc(r.style.stroke)}" text-anchor="end">${esc(r.label)}</text>`);
  }

  for (const ov of overlays) {
    const d = ov.points.map((p, i) => `${i ? 'L' : 'M'}${n(p.x)} ${n(p.y)}`).join(' ') + ' Z';
    O.push(`<path d="${d}" fill="none" stroke="${esc(ov.style.stroke)}" stroke-width="${n(ov.style.stroke_width)}"${dashAttr(ov.style.dash)}/>`);
    const lb = ov.label_box;
    if (lb) O.push(`<text x="${n(lb.x)}" y="${n(lb.y + lb.font_size * 0.92)}" font-size="${n(lb.font_size)}" font-weight="bold" fill="${esc(ov.style.stroke)}">${esc(ov.label)}</text>`);
  }

  const hops = geo.crossings || [];
  for (const b of buses) {
    const s = b.style;
    const flat = b.via?.filter((v) => v.y1 === v.y2) || [];
    const line = (x1, y1, x2, y2, dash = s.dash) => {
      if (x1 === x2 && y1 === y2) return;
      const pen = `stroke="${esc(s.stroke)}" stroke-width="${n(s.stroke_width)}"${dash && dash !== 'none' ? dashAttr(dash) : ' stroke-linecap="square"'}`;
      const over = y1 !== y2 ? [] : hops.filter((c) => c.over === b.id && c.y === y1 && c.x > Math.min(x1, x2) && c.x < Math.max(x1, x2)).sort((p, q) => p.x - q.x);
      if (!over.length) { O.push(`<line x1="${n(x1)}" y1="${n(y1)}" x2="${n(x2)}" y2="${n(y2)}" ${pen}/>`); return; }
      const jumps = over.map((c) => `H${n(c.x - HOP)} a${HOP} ${HOP} 0 0 1 ${2 * HOP} 0`).join(' ');
      O.push(`<path d="M${n(Math.min(x1, x2))} ${n(y1)} ${jumps} H${n(Math.max(x1, x2))}" fill="none" ${pen}/>`);
    };
    const [only] = b.drops;
    if (b.drops.length === 1 && only.x === b.trunk.x && b.bar.x0 === b.bar.x1 && !b.via?.length && (DASH[only.style] ?? s.dash) === s.dash) {
      line(only.x, Math.min(b.trunk.y0, only.y0), only.x, Math.max(b.trunk.y1, only.y1));
      continue;
    }
    for (const v of b.via || []) if (!flat.includes(v)) line(v.x1, v.y1, v.x2, v.y2);
    for (const v of flat) line(v.x1, v.y1, v.x2, v.y2, DASH[v.style] ?? s.dash);
    line(b.trunk.x, b.trunk.y0, b.trunk.x, b.trunk.y1);
    line(b.bar.x0, b.bar.y, b.bar.x1, b.bar.y);
    for (const d of b.drops) line(d.x, d.y0, d.x, d.y1, DASH[d.style] ?? s.dash);
  }
  // A cross-holding runs up the page, so an arrow says which way ownership goes.
  for (const e of geo.edges || []) {
    if (!e.cross_holding) continue;
    const p = e.points[e.points.length - 1];
    O.push(`<path d="M${n(p.x - 2.6)} ${n(p.y - 5.5)} L${n(p.x + 2.6)} ${n(p.y - 5.5)} L${n(p.x)} ${n(p.y - 0.4)} Z" fill="${esc(e.style.stroke)}"/>`);
  }

  for (const l of geo.links || []) {
    O.push(`<path d="${l.points.map((p, i) => `${i ? 'L' : 'M'}${n(p.x)} ${n(p.y)}`).join(' ')}" fill="none" stroke="${esc(l.style.stroke)}" stroke-width="${n(l.style.stroke_width)}"${dashAttr(l.style.dash)}/>`);
    O.push(`<path d="${arrowHead(l.points).map((p, i) => `${i ? 'L' : 'M'}${n(p.x)} ${n(p.y)}`).join(' ')} Z" fill="${esc(l.style.stroke)}"/>`);
    const b = l.label_box;
    if (!b) continue;
    O.push(`<rect x="${n(b.x)}" y="${n(b.y)}" width="${n(b.w)}" height="${n(b.h)}" fill="#FFFFFF"/>`);
    O.push(`<text x="${n(b.x + b.w / 2)}" y="${n(b.y + b.h * 0.76)}" font-size="${n(b.font_size)}" fill="${esc(l.style.stroke)}" text-anchor="middle">${esc(b.text)}</text>`);
  }

  for (const br of braces) {
    const dir = br.side === 'right' ? 1 : -1;
    const d = `M${n(br.x)} ${n(br.y0)} L${n(br.x + dir * br.depth)} ${n(br.y0)} L${n(br.x + dir * br.depth)} ${n(br.y1)} L${n(br.x)} ${n(br.y1)}`;
    O.push(`<path d="${d}" fill="none" stroke="${esc(br.style.stroke)}" stroke-width="${n(br.style.stroke_width)}"/>`);
    O.push(`<text x="${n(br.label_box.align === 'right' ? br.label_box.x + br.label_box.w : br.label_box.x)}" y="${n(br.label_box.y + br.label_box.font_size)}" font-size="${n(br.label_box.font_size)}" fill="${esc(br.style.stroke)}"${br.label_box.align === 'right' ? ' text-anchor="end"' : ''}>${esc(br.label)}</text>`);
  }

  for (const nd of nodes) {
    O.push(shape(nd, nd.style, nd.style.shape));
    const T = nd.text;
    const cx = nd.x + nd.w / 2;
    T.lines.forEach((ln, i) => {
      const base = T.top + i * T.font_size * T.line_height + T.font_size * 0.86;
      O.push(`<text x="${n(cx)}" y="${n(base)}" font-size="${n(T.font_size)}" fill="${esc(T.colour)}" text-anchor="middle">${esc(ln)}</text>`);
      // Placed from measured text, because renderers disagree about baseline shifts.
      if (i === T.lines.length - 1 && T.footnote_marker) {
        const half = measure(ln, T.font_size) / 2;
        O.push(`<text x="${n(cx + half + 0.6)}" y="${n(base - T.font_size * 0.36)}" font-size="${n(T.font_size * 0.68)}" fill="${esc(T.colour)}">${esc(T.footnote_marker)}</text>`);
      }
    });
    let under = T.top + T.lines.length * T.font_size * T.line_height;
    for (const s of T.small ?? []) {
      O.push(`<text x="${n(cx)}" y="${n(under + s.font_size * 0.86)}" font-size="${n(s.font_size)}" fill="${esc(s.colour)}" text-anchor="middle">${esc(s.text)}</text>`);
      under += s.font_size * T.line_height;
    }
    for (const b of (nd.badges || [])) {
      O.push(`<rect x="${n(b.x)}" y="${n(b.y)}" width="${n(b.w)}" height="${n(b.h)}" rx="1.5" fill="#FFFFFF" stroke="${esc(b.colour)}" stroke-width="0.4"/>`);
      O.push(`<text x="${n(b.x + b.w / 2)}" y="${n(b.y + b.h * 0.76)}" font-size="${n(b.font_size)}" fill="${esc(b.colour)}" text-anchor="middle">${esc(b.text)}</text>`);
    }
  }

  for (const l of labels) {
    if (l.knockout && l.knockout !== 'none') O.push(`<rect x="${n(l.x)}" y="${n(l.y)}" width="${n(l.w)}" height="${n(l.h)}" fill="${esc(l.knockout)}"/>`);
    O.push(`<text x="${n(l.x + l.w / 2)}" y="${n(l.y + l.h * 0.76)}" font-size="${n(l.font_size)}" fill="${esc(l.colour)}" text-anchor="middle">${esc(l.text)}</text>`);
  }

  /* ---- callouts: the leader first, then the box over its end ---- */
  for (const c of (callouts || [])) {
    const s = c.style, t = c.leader_style ?? s;
    const L = c.leader;
    for (let i = 1; i < L.length; i++) {
      O.push(`<line x1="${n(L[i - 1].x)}" y1="${n(L[i - 1].y)}" x2="${n(L[i].x)}" y2="${n(L[i].y)}" stroke="${esc(t.stroke)}" stroke-width="${n(t.stroke_width)}"${dashAttr(t.dash)}/>`);
    }
    if (t.dot) O.push(`<circle cx="${n(L[0].x)}" cy="${n(L[0].y)}" r="${n(t.dot)}" fill="${esc(t.stroke)}"/>`);
    const b = c.box;
    O.push(`<rect x="${n(b.x)}" y="${n(b.y)}" width="${n(b.w)}" height="${n(b.h)}" rx="${n(s.radius)}" fill="${esc(s.fill)}" stroke="${esc(s.stroke)}" stroke-width="${n(s.stroke_width)}"${dashAttr(s.dash)}/>`);
    c.lines.forEach((ln, i) => {
      const base = c.text_top + i * c.font_size * c.line_height + c.font_size * 0.86;
      O.push(`<text x="${n(c.text_x)}" y="${n(base)}" font-size="${n(c.font_size)}" fill="${esc(s.colour)}">${esc(ln)}</text>`);
    });
  }

  O.push(`</g>`);
  if (draft) {
    O.push(`<text x="${n(canvas.w / 2)}" y="${n(canvas.h / 2)}" font-size="72" fill="#D00000" fill-opacity="0.14" text-anchor="middle" transform="rotate(-24 ${n(canvas.w / 2)} ${n(canvas.h / 2)})">DRAFT</text>`);
  }
  O.push(`</svg>`);
  return O.join('\n') + '\n';
}
