#!/usr/bin/env python3
"""PPTX exporter — FR-21/22/23/24.

Everything is a native PowerPoint object: entities are autoshapes with text
frames, connectors are elbow `p:cxnSp` GLUED to those shapes (drag a box and the
line follows), group boxes are autoshapes, perimeters are freeforms, and the
whole chart is wrapped in one `p:grpSp` tagged with the render manifest. No
rasterisation anywhere.

Bus fidelity + glue together: each parent->child edge is one elbow connector
glued bottom-of-parent to top-of-child, with its bend adjustment pinned to the
bus y. Sibling connectors therefore share the horizontal run, so the drawing
reads as one trunk-bus-drop even though every line is independently glued.
"""
import argparse, json, sys, hashlib
from pptx import Presentation
from pptx.util import Emu, Pt
from pptx.dml.color import RGBColor
from pptx.enum.shapes import MSO_SHAPE, MSO_CONNECTOR
from pptx.enum.text import PP_ALIGN, MSO_ANCHOR
from pptx.oxml.ns import qn
from lxml import etree

A = "http://schemas.openxmlformats.org/drawingml/2006/main"
PT = 12700
TAG = "structchart"


def emu(v):
    return Emu(int(round(v * PT)))


def rgb(hexs):
    return RGBColor.from_string(hexs.replace("#", "").upper())


# ---------------------------------------------------------------- helpers
def no_fill(shape):
    shape.fill.background()


def kill_effects(shape):
    """Suppress the template's theme effect style (drop shadows). The SVG master
    has no effects, so the PPTX must not either (R9.8 media agreement)."""
    try:
        spPr = shape._element.spPr
    except AttributeError:
        return
    for old in spPr.findall(qn("a:effectLst")):
        spPr.remove(old)
    spPr.append(etree.SubElement(etree.Element("x"), qn("a:effectLst")))
    style = shape._element.find(qn("p:style"))
    if style is not None:
        ref = style.find(qn("a:effectRef"))
        if ref is not None:
            ref.set("idx", "0")


def set_line(shape, colour, width_pt, dash=None):
    kill_effects(shape)
    ln = shape.line
    ln.color.rgb = rgb(colour)
    ln.width = Pt(width_pt)
    if dash and dash != "none":
        prst = "dash" if " " in str(dash) else "dash"
        el = ln._get_or_add_ln()
        for old in el.findall(qn("a:prstDash")):
            el.remove(old)
        d = etree.SubElement(el, qn("a:prstDash"))
        d.set("val", prst)


def style_text(tf, size, colour, bold=False, align=PP_ALIGN.CENTER, font="Arial"):
    for p in tf.paragraphs:
        p.alignment = align
        pPr = p._pPr if p._pPr is not None else p._p.get_or_add_pPr()
        for tag in ("a:buChar", "a:buAutoNum", "a:buNone"):
            for old in pPr.findall(qn(tag)):
                pPr.remove(old)
        pPr.append(etree.SubElement(etree.Element("x"), qn("a:buNone")))
        pPr.set("indent", "0")
        pPr.set("marL", "0")
        for r in p.runs:
            r.font.size = Pt(size)
            r.font.bold = bold
            r.font.name = font
            r.font.color.rgb = rgb(colour)


def exact_line_spacing(p, pts):
    """Pin a paragraph's line spacing to an exact point value.

    `a:lnSpc` must be the FIRST child of `a:pPr` per CT_TextParagraphProperties,
    and style_text() has already appended `a:buNone`, so it is inserted rather
    than appended.
    """
    pPr = p._pPr if p._pPr is not None else p._p.get_or_add_pPr()
    for old in pPr.findall(qn("a:lnSpc")):
        pPr.remove(old)
    ln = etree.Element(qn("a:lnSpc"))
    sp = etree.SubElement(ln, qn("a:spcPts"))
    sp.set("val", str(int(round(pts * 100))))
    pPr.insert(0, ln)


def elbow_adjust(conn, frac):
    """Pin an elbow connector's bend to a fraction of the vertical span."""
    frac = max(0.02, min(0.98, frac))
    spPr = conn._element.spPr
    geom = spPr.find(qn("a:prstGeom"))
    if geom is None:
        return
    av = geom.find(qn("a:avLst"))
    if av is None:
        av = etree.SubElement(geom, qn("a:avLst"))
    for old in av.findall(qn("a:gd")):
        av.remove(old)
    gd = etree.SubElement(av, qn("a:gd"))
    gd.set("name", "adj1")
    gd.set("fmla", "val %d" % int(round(frac * 100000)))


def find_layout(prs, name):
    for layout in prs.slide_layouts:
        if layout.name == name:
            return layout
    return None


def ph_by_name(slide, layout, wanted):
    """Match a cloned slide placeholder back to its layout placeholder name."""
    idx_for = {}
    for lp in layout.placeholders:
        idx_for[lp.placeholder_format.idx] = lp.name
    for sp in slide.placeholders:
        if idx_for.get(sp.placeholder_format.idx, "").strip().lower() == wanted.lower():
            return sp
    return None


# ---------------------------------------------------------------- manifest
def attach_manifest(prs, manifest):
    """FR-22/NFR-5: the render manifest travels with the deck as a custom XML part."""
    xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        '<structchart xmlns="urn:structchart:manifest:1">'
        + "".join(
            f"<{k}>{v}</{k}>" for k, v in sorted(manifest.items()) if v is not None
        )
        + "</structchart>"
    )
    from pptx.opc.package import Part
    from pptx.opc.packuri import PackURI
    from pptx.opc.constants import RELATIONSHIP_TYPE as RT

    partname = PackURI("/customXml/structchart1.xml")
    part = Part(partname, "application/xml", prs.part.package, xml.encode("utf-8"))
    prs.part.relate_to(part, RT.CUSTOM_XML)
    return part


# ---------------------------------------------------------------- drawing
def draw_chart(shapes, geo, transform):
    s, dx, dy = transform["scale"], transform["dx"], transform["dy"]
    X = lambda v: v * s + dx
    Y = lambda v: v * s + dy
    S = lambda v: v * s

    node_shapes = {}
    out = []

    # group containment boxes first (behind everything)
    for gr in geo["groups"]:
        sh = shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, emu(X(gr["x"])), emu(Y(gr["y"])),
                              emu(S(gr["w"])), emu(S(gr["h"])))
        sh.name = f"{TAG}:group:{gr['id']}"
        sh.adjustments[0] = min(0.5, gr["style"]["radius"] / max(1.0, min(gr["w"], gr["h"])))
        sh.fill.solid()
        sh.fill.fore_color.rgb = rgb(gr["style"]["fill"])
        set_line(sh, gr["style"]["stroke"], gr["style"]["stroke_width"] * s)
        sh.text_frame.text = ""
        out.append(sh)
        lb = gr["label_box"]
        tb = shapes.add_textbox(emu(X(lb["x"])), emu(Y(lb["y"])), emu(S(lb["w"]) + 8), emu(S(lb["h"])))
        tb.name = f"{TAG}:grouplabel:{gr['id']}"
        tb.text_frame.word_wrap = False
        tb.text_frame.margin_left = tb.text_frame.margin_top = 0
        tb.text_frame.margin_right = tb.text_frame.margin_bottom = 0
        tb.text_frame.text = gr["label"]
        style_text(tb.text_frame, lb["font_size"] * s, "#5A5F66", bold=True, align=PP_ALIGN.LEFT)
        out.append(tb)

    # boundary rules (DL-9)
    for r in geo.get("rules", []):
        ln = shapes.add_connector(MSO_CONNECTOR.STRAIGHT, emu(X(r["x0"])), emu(Y(r["y"])),
                                  emu(X(r["x1"])), emu(Y(r["y"])))
        ln.name = f"{TAG}:rule:{r['id']}"
        set_line(ln, r["style"]["stroke"], r["style"]["stroke_width"] * s, r["style"].get("dash"))
        out.append(ln)

    # perimeters (DL-8c) as native freeforms
    for ov in geo["overlays"]:
        pts = ov["points"]
        builder = shapes.build_freeform(X(pts[0]["x"]), Y(pts[0]["y"]), scale=PT)
        builder.add_line_segments([(X(p["x"]), Y(p["y"])) for p in pts[1:]], close=True)
        sh = builder.convert_to_shape()
        sh.name = f"{TAG}:overlay:{ov['id']}"
        no_fill(sh)
        set_line(sh, ov["style"]["stroke"], ov["style"]["stroke_width"] * s, ov["style"].get("dash"))
        out.append(sh)
        lb = ov["label_box"]
        tb = shapes.add_textbox(emu(X(lb["x"]) - 2), emu(Y(lb["y"])), emu(S(lb["w"]) + 10), emu(S(lb["h"])))
        tb.name = f"{TAG}:overlaylabel:{ov['id']}"
        tb.text_frame.word_wrap = False
        tb.text_frame.text = ov["label"]
        style_text(tb.text_frame, lb["font_size"] * s, ov["style"]["stroke"], bold=True, align=PP_ALIGN.RIGHT)
        out.append(tb)

    # side braces (DL-8d)
    for br in geo.get("braces", []):
        d = br["depth"] * (1 if br["side"] == "right" else -1)
        pts = [(br["x"], br["y0"]), (br["x"] + d, br["y0"]), (br["x"] + d, br["y1"]), (br["x"], br["y1"])]
        builder = shapes.build_freeform(X(pts[0][0]), Y(pts[0][1]), scale=PT)
        builder.add_line_segments([(X(px), Y(py)) for px, py in pts[1:]], close=False)
        sh = builder.convert_to_shape()
        sh.name = f"{TAG}:brace:{br['id']}"
        no_fill(sh)
        set_line(sh, br["style"]["stroke"], br["style"]["stroke_width"] * s)
        out.append(sh)
        lb = br["label_box"]
        tb = shapes.add_textbox(emu(X(lb["x"])), emu(Y(lb["y"])), emu(S(lb["w"]) + 10), emu(S(lb["h"])))
        tb.name = f"{TAG}:bracelabel:{br['id']}"
        tb.text_frame.word_wrap = False
        tb.text_frame.text = br["label"]
        style_text(tb.text_frame, lb["font_size"] * s, br["style"]["stroke"], align=PP_ALIGN.LEFT)
        out.append(tb)

    # entity cards — real autoshapes with text frames (FR-23)
    for nd in geo["nodes"]:
        sh = shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, emu(X(nd["x"])), emu(Y(nd["y"])),
                              emu(S(nd["w"])), emu(S(nd["h"])))
        sh.name = f"{TAG}:node:{nd['id']}"
        sh.adjustments[0] = min(0.5, nd["style"]["radius"] / max(1.0, min(nd["w"], nd["h"])))
        sh.fill.solid()
        sh.fill.fore_color.rgb = rgb(nd["style"]["fill"])
        set_line(sh, nd["style"]["stroke"], nd["style"]["stroke_width"] * s, nd["style"].get("dash"))
        tf = sh.text_frame
        tf.word_wrap = False
        tf.vertical_anchor = MSO_ANCHOR.MIDDLE
        tf.margin_left = tf.margin_right = emu(1.5)
        tf.margin_top = tf.margin_bottom = emu(1)
        T = nd["text"]
        tf.text = T["lines"][0]
        for line in T["lines"][1:]:
            tf.add_paragraph().text = line
        style_text(tf, T["font_size"] * s, T["colour"], font=T.get("font", "Arial"))
        if T.get("footnote_marker"):
            p = tf.paragraphs[len(T["lines"]) - 1]
            r = p.add_run()
            r.text = T["footnote_marker"]
            r.font.size = Pt(T["font_size"] * s * 0.7)
            r.font.name = T.get("font", "Arial")
            r.font.color.rgb = rgb(T["colour"])
            r.font._rPr.set("baseline", "30000")
        if T.get("jurisdiction"):
            p = tf.add_paragraph()
            p.text = T["jurisdiction"]["text"]
            p.alignment = PP_ALIGN.CENTER
            for r in p.runs:
                r.font.size = Pt(T["jurisdiction"]["font_size"] * s)
                r.font.name = T.get("font", "Arial")
                r.font.color.rgb = rgb(T["jurisdiction"]["colour"])
        # Put the text block where the MASTER puts it. The SVG's first baseline is
        # `text.top + 0.86*font_size` and every later baseline is one exact
        # `line_height` on; LibreOffice, anchoring the block in the middle at 100%
        # spacing, landed it 1.6-2.1pt low and drifted a further ~0.35pt per line.
        # Since glyph pixels are ~26% of the slide, that offset was the whole of
        # the R9.8c SSIM shortfall (SSIM with the text blanked was already 0.99).
        # Anchor top, compute the inset, and pin each later paragraph's spacing to
        # the master's own baseline delta.
        if T.get("top") is not None:
            SVG_ASC = 0.86
            tf.vertical_anchor = MSO_ANCHOR.TOP
            tf.margin_bottom = 0
            tf.margin_top = emu(max(0.0, (T["top"] - nd["y"]
                                          - T["font_size"] * (1.0 - SVG_ASC)) * s))
            # Exact spacing is pinned only for continuation lines at the SAME size,
            # where LibreOffice reproduces the requested baseline delta to 0.01pt
            # (measured: 18.680pt for a requested 18.679pt). Across a size change —
            # the jurisdiction line — it does not (14.77pt for a requested 13.58pt),
            # so that paragraph is left on inherited spacing, which measures closer.
            lh = T["font_size"] * T.get("line_height", 1.18) * s
            for p in tf.paragraphs[1:len(T["lines"])]:
                exact_line_spacing(p, lh)
        node_shapes[nd["id"]] = sh
        out.append(sh)

        # DL-12 role chips / DL-15 diff cues. The geometry emits nodes[].badges and
        # this loop did not exist, so every ADDED / CHANGED / REMOVED chip the SVG
        # master paints was missing from the deck — and an added or changed card was
        # then distinguished by FILL ALONE in the medium the reader actually opens,
        # which is an R5.4 violation and an R16.4 one (a cue asserted in one medium
        # and invisible in the other). A chip is a real autoshape with a text frame,
        # like every other piece of text in the export: selectable and editable.
        for i, b in enumerate(nd.get("badges") or []):
            chip = shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE,
                                    emu(X(b["x"])), emu(Y(b["y"])),
                                    emu(S(b["w"])), emu(S(b["h"])))
            chip.name = f"{TAG}:badge:{nd['id']}:{i}"
            chip.adjustments[0] = 0.5
            chip.fill.solid()
            chip.fill.fore_color.rgb = rgb(b.get("fill", "#FFFFFF"))
            set_line(chip, b.get("colour", "#5A5F66"), 0.4 * s)
            tf2 = chip.text_frame
            tf2.word_wrap = False
            tf2.vertical_anchor = MSO_ANCHOR.MIDDLE
            tf2.margin_left = tf2.margin_right = tf2.margin_top = tf2.margin_bottom = 0
            tf2.text = b["text"]
            style_text(tf2, b.get("font_size", 6.5) * s, b.get("colour", "#5A5F66"))
            out.append(chip)

    # Connectors — Ruling 4, GLUED HUB SEGMENTS.
    #
    # A one-bend elbow cannot express a multi-row comb ladder or a side-anchored
    # route, so PowerPoint re-routed it and the export diverged from the SVG
    # master by up to 223pt. Instead: walk the edge's orthogonal polyline from the
    # frozen geometry contract and emit ONE straight glued connector per segment,
    # with tiny invisible hub shapes at the interior vertices. A straight
    # connector glued at both ends cannot re-route, so the exported path is the
    # geometry, exactly — and dragging a box still moves its drop, because every
    # segment is glued (FR-23) through the hub chain.
    #
    # Hubs are shared by coordinate, so a riser landing on the previous row's bar
    # reuses that bar's hub and the whole comb stays one connected, draggable
    # structure.
    hubs = {}

    def hub_at(x, y):
        key = (round(x, 2), round(y, 2))
        if key in hubs:
            return hubs[key]
        HUB = 1.0  # pt
        # Every connector glues to a hub at idx 0 — the TOP-CENTRE site — and
        # python-pptx's begin_connect/end_connect MOVE the endpoint onto the site
        # it names. A hub centred on the vertex therefore puts its top site 0.5pt
        # ABOVE the vertex, and the export drew every bus bar and every interior
        # bend 0.5pt high: a systematic 0.5pt error, visible as the largest single
        # band in the R9.8 raster residual and as the 0.165-0.25pt centroid floor.
        # Hanging the hub off the vertex (top edge ON it) makes idx 0 exact.
        sh = shapes.add_shape(MSO_SHAPE.RECTANGLE,
                              emu(x - HUB / 2), emu(y), emu(HUB), emu(HUB))
        sh.name = f"{TAG}:hub:{len(hubs)}"
        no_fill(sh)
        sh.line.fill.background()
        kill_effects(sh)
        hubs[key] = sh
        out.append(sh)
        return sh

    # DrawingML gives rect/roundRect exactly four connection sites — the edge
    # midpoints, in preset order 0 top, 1 left, 2 bottom, 3 right. Which one an
    # edge needs is therefore not a matter of taste but of arithmetic: it is
    # whichever site COINCIDES with the polyline's own first/last point. Deriving
    # it from the drawing rather than from a `side_anchored` flag is what fixes
    # g3 — `bus:x:partner:jv` is flagged side-anchored, but its trunk actually
    # leaves the parent's BOTTOM-centre, so the flag looked for a right-flank
    # start, found none, and sent the chain head to a hub instead of to the
    # parent (and the tail to the child's left flank, 31pt out).
    SITE_ORDER = ("top", "left", "bottom", "right")

    def site_points(sh):
        x, y = sh.left / PT, sh.top / PT
        w, h = sh.width / PT, sh.height / PT
        return ((x + w / 2, y), (x, y + h / 2), (x + w / 2, y + h), (x + w, y + h / 2))

    def nearest_site(sh, pt):
        best, bd = 0, None
        for i, q in enumerate(site_points(sh)):
            d = max(abs(q[0] - pt[0]), abs(q[1] - pt[1]))
            if bd is None or d < bd:
                best, bd = i, d
        return best, bd

    def site_at(sh, pt, tol=0.35):
        """The index of the site `pt` sits on, or None if it sits on none of them."""
        i, d = nearest_site(sh, pt)
        return (i if d <= tol else None), d

    node_style = {nd["id"]: nd["style"] for nd in geo["nodes"]}
    drawn = []  # (is_horizontal, fixed_coord, lo, hi) for every glued leg emitted
    for e in geo["edges"]:
        p_sh = node_shapes.get(e["parent"])
        c_sh = node_shapes.get(e["child"])
        if p_sh is None or c_sh is None:
            continue
        pts = [(X(q["x"]), Y(q["y"])) for q in e["points"]]
        # collapse zero-length steps so a degenerate trunk does not become a hub
        clean = [pts[0]]
        for q in pts[1:]:
            if abs(q[0] - clean[-1][0]) > 1e-6 or abs(q[1] - clean[-1][1]) > 1e-6:
                clean.append(q)
        if len(clean) < 2:
            continue

        # A wrapped comb row starts on the PREVIOUS row's bar, not on the parent
        # box. Gluing that first segment to the parent makes PowerPoint draw a leg
        # from the parent's bottom to the spine that the master does not have, so
        # the head is glued to the parent only when the path genuinely leaves it;
        # otherwise it starts on the shared hub that the earlier row's bar already
        # owns, and the chain reaches the parent through that bar.
        head_site, _ = site_at(p_sh, clean[0])
        tail_site, tail_delta = site_at(c_sh, clean[-1])
        ends = [p_sh if head_site is not None else hub_at(*clean[0])]
        ends += [hub_at(*q) for q in clean[1:-1]]
        ends.append(c_sh if tail_site is not None else hub_at(*clean[-1]))

        style = e["style"]
        legs = []
        for i in range(len(ends) - 1):
            a_idx = head_site if (i == 0 and head_site is not None) else 0
            b_idx = (tail_site if (i == len(ends) - 2 and tail_site is not None) else 0)
            legs.append((ends[i], a_idx, ends[i + 1], b_idx,
                         clean[i], clean[i + 1], style, f"{TAG}:edge:{e['id']}"))

        if tail_site is None:
            # The drop lands ON the child's top edge but NOT at its centre. That is
            # the convention for a multi-parent entity: two parents' drops straddle
            # the centre so they cannot overlap (harness R1.7b allows exactly this,
            # and only this). A roundRect has no connection site there, so the chain
            # is tied into the child's nearest real site by one more glued segment,
            # drawn in the CHILD's own border style along the edge it lands on: at
            # rest it lies exactly on top of that border and adds no ink, and when
            # the box is dragged it is what keeps the chain attached to it.
            # It is named `tie:` and not `edge:` on purpose: it is not part of the
            # logical edge's path, so R9.8's composed-path comparison must not
            # union it in, while R9.4's chain walk must still resolve it and the
            # harness must still prove it lies on the child's border.
            j, _ = nearest_site(c_sh, clean[-1])
            legs.append((hub_at(*clean[-1]), 0, c_sh, j,
                         clean[-1], site_points(c_sh)[j], node_style[e["child"]],
                         f"{TAG}:tie:{e['id']}"))

        for a_sh, a_idx, b_sh, b_idx, (ax, ay), (bx, by), st, nm in legs:
            conn = shapes.add_connector(MSO_CONNECTOR.STRAIGHT,
                                        emu(ax), emu(ay), emu(bx), emu(by))
            conn.name = nm
            conn.begin_connect(a_sh, a_idx)
            conn.end_connect(b_sh, b_idx)
            set_line(conn, st["stroke"], st["stroke_width"] * s, st.get("dash"))
            out.append(conn)
            drawn.append((abs(bx - ax) >= abs(by - ay),
                          ay if abs(bx - ax) >= abs(by - ay) else ax,
                          min(ax, bx) if abs(bx - ax) >= abs(by - ay) else min(ay, by),
                          max(ax, bx) if abs(bx - ax) >= abs(by - ay) else max(ay, by)))

    # Bus primitives no edge polyline traverses.
    #
    # The master draws a comb's bar as ONE line across its whole extent, but an
    # edge's polyline only walks the part of the bar it needs. On a WRAPPED comb the
    # bar runs out to the wrap riser (g2: x0=4) while the leftmost first-row drop is
    # at x=66, so 62pt of bar — 91pt on the slide — belonged to no edge and the
    # export simply did not draw it. Worse, the riser hung off the bar at a point
    # where no hub existed, so the entire second row of the comb was glued to
    # nothing: dragging BidCo left four edges behind, and R9.4's chain walk now says
    # so. Filling the gaps with glued hub-to-hub segments draws the missing ink AND
    # welds the riser into the chain that reaches the parent.
    #
    # Named `busfill:` and not `edge:` because it belongs to no single logical edge —
    # so R9.8's per-edge composed-path comparison must not union it in — and the
    # harness proves each one lies exactly on a bus primitive of its own bus.
    def cover(horiz, fixed, lo, hi, style, bus_id, seq):
        gaps = [(lo, hi)]
        for h, f, a0, a1 in drawn:
            if h != horiz or abs(f - fixed) > 0.02:
                continue
            nxt = []
            for g0, g1 in gaps:
                if a1 <= g0 + 1e-6 or a0 >= g1 - 1e-6:
                    nxt.append((g0, g1))
                    continue
                if a0 > g0 + 1e-6:
                    nxt.append((g0, min(a0, g1)))
                if a1 < g1 - 1e-6:
                    nxt.append((max(a1, g0), g1))
            gaps = nxt
        for g0, g1 in gaps:
            if g1 - g0 < 0.05:
                continue
            p0 = (g0, fixed) if horiz else (fixed, g0)
            p1 = (g1, fixed) if horiz else (fixed, g1)
            conn = shapes.add_connector(MSO_CONNECTOR.STRAIGHT,
                                        emu(p0[0]), emu(p0[1]), emu(p1[0]), emu(p1[1]))
            conn.name = f"{TAG}:busfill:{bus_id}:{next(seq)}"
            conn.begin_connect(hub_at(*p0), 0)
            conn.end_connect(hub_at(*p1), 0)
            set_line(conn, style["stroke"], style["stroke_width"] * s, style.get("dash"))
            out.append(conn)

    import itertools
    for b in geo["buses"]:
        seq = itertools.count()
        st = b["style"]
        tr, ba = b["trunk"], b["bar"]
        cover(False, X(tr["x"]), Y(min(tr["y0"], tr["y1"])), Y(max(tr["y0"], tr["y1"])),
              st, b["id"], seq)
        cover(True, Y(ba["y"]), X(min(ba["x0"], ba["x1"])), X(max(ba["x0"], ba["x1"])),
              st, b["id"], seq)
        for d in b["drops"]:
            cover(False, X(d["x"]), Y(min(d["y0"], d["y1"])), Y(max(d["y0"], d["y1"])),
                  st, b["id"], seq)

    # % labels last, over the lines, with their knockout (DL-4)
    for l in geo["labels"]:
        tb = shapes.add_textbox(emu(X(l["x"])), emu(Y(l["y"])), emu(S(l["w"])), emu(S(l["h"])))
        tb.name = f"{TAG}:label:{l['edge']}"
        tf = tb.text_frame
        tf.word_wrap = False
        tf.margin_left = tf.margin_right = tf.margin_top = tf.margin_bottom = 0
        tf.text = l["text"]
        style_text(tf, l["font_size"] * s, l["colour"])
        if l.get("knockout") and l["knockout"] != "none":
            tb.fill.solid()
            tb.fill.fore_color.rgb = rgb(l["knockout"])
        out.append(tb)

    # DL-13 callouts — the annotation box and its leader (FR-16 note).
    #
    # There was no writer here, so `structchart export` REFUSED any model carrying a
    # callout (`callouts-not-exportable`) rather than shipping a deck with the
    # annotation missing. Refusing was the right call while the writer was absent; the
    # writer is the fix. Two shapes per callout, both native:
    #
    #   structchart:callout:<id>        the box, an autoshape with a real text frame,
    #                                   so the annotation is selectable and editable
    #                                   like any other text in the deck (R9.3);
    #   structchart:calloutleader:<id>  the leader, straight glued connectors along the
    #                                   geometry's own polyline — glued at the target
    #                                   node's connection site at one end and at the
    #                                   box at the other, through the same shared hubs
    #                                   the buses use, so dragging either end keeps the
    #                                   leader attached (FR-23) and PowerPoint cannot
    #                                   re-route it away from the master's path.
    #
    # Text is placed exactly as node text is: top-anchored with the master's own inset
    # arithmetic, left-aligned at the geometry's text_x, so the annotation lands where
    # the SVG puts it rather than where LibreOffice's vertical centring would.
    for c in geo.get("callouts", []):
        b = c["box"]
        st = c["style"]
        box = shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, emu(X(b["x"])), emu(Y(b["y"])),
                               emu(S(b["w"])), emu(S(b["h"])))
        box.name = f"{TAG}:callout:{c['id']}"
        box.adjustments[0] = min(0.5, st.get("radius", 3) / max(1.0, min(b["w"], b["h"])))
        box.fill.solid()
        box.fill.fore_color.rgb = rgb(st.get("fill", "#FFFFFF"))
        set_line(box, st["stroke"], st["stroke_width"] * s, st.get("dash"))
        tf = box.text_frame
        tf.word_wrap = False
        tf.vertical_anchor = MSO_ANCHOR.TOP
        lines = c.get("lines") or []
        tf.text = lines[0] if lines else ""
        for line in lines[1:]:
            tf.add_paragraph().text = line
        style_text(tf, c["font_size"] * s, st.get("colour", "#1A1A1A"), align=PP_ALIGN.LEFT)
        SVG_ASC = 0.86
        tf.margin_left = emu(max(0.0, (c["text_x"] - b["x"]) * s))
        tf.margin_right = emu(0)
        tf.margin_top = emu(max(0.0, (c["text_top"] - b["y"]
                                      - c["font_size"] * (1.0 - SVG_ASC)) * s))
        tf.margin_bottom = emu(0)
        lh = c["font_size"] * c.get("line_height", 1.18) * s
        for p in tf.paragraphs[1:len(lines)]:
            exact_line_spacing(p, lh)
        out.append(box)

        pts = [(X(q["x"]), Y(q["y"])) for q in c.get("leader", [])]
        clean = pts[:1]
        for q in pts[1:]:
            if abs(q[0] - clean[-1][0]) > 1e-6 or abs(q[1] - clean[-1][1]) > 1e-6:
                clean.append(q)
        if len(clean) < 2:
            continue
        t_sh = node_shapes.get(c["target"])
        head_site, _ = site_at(t_sh, clean[0]) if t_sh is not None else (None, None)
        tail_site, _ = site_at(box, clean[-1])
        ends = [t_sh if (t_sh is not None and head_site is not None) else hub_at(*clean[0])]
        ends += [hub_at(*q) for q in clean[1:-1]]
        # The leader must end ON the box, so if its last point is not a connection
        # site the nearest one is used rather than a hub: a leader glued to a hub
        # floating beside the box would not follow the box when it is dragged.
        if tail_site is None:
            tail_site, _ = nearest_site(box, clean[-1])
        ends.append(box)
        for i in range(len(ends) - 1):
            a_idx = head_site if (i == 0 and head_site is not None) else 0
            b_idx = tail_site if i == len(ends) - 2 else 0
            (ax, ay), (bx, by) = clean[i], clean[i + 1]
            conn = shapes.add_connector(MSO_CONNECTOR.STRAIGHT,
                                        emu(ax), emu(ay), emu(bx), emu(by))
            conn.name = f"{TAG}:calloutleader:{c['id']}"
            conn.begin_connect(ends[i], a_idx)
            conn.end_connect(ends[i + 1], b_idx)
            set_line(conn, st["stroke"], st["stroke_width"] * s, st.get("dash"))
            out.append(conn)

    return out, node_shapes


def place_furniture(ph, spec):
    """Move a filled placeholder onto the box the geometry gives it.

    The layout's own coordinates are the template author's guess; the geometry is
    the contract both media are measured against. Leaving the template positions
    put the source line 8.5pt (and, once the placeholder's own insets are counted,
    ~12pt) below where the SVG master draws it — a divergence the R9.8 raster
    clause could see but no centroid check was looking for. With the frame on the
    geometry box, zero insets and a top anchor, LibreOffice's first baseline lands
    at `spec['y'] + font_size`, which is exactly where the SVG generator draws it
    (measured off the PDF text operators: four blocks at four sizes, all within
    0.05pt).
    """
    ph.left, ph.top = emu(spec["x"]), emu(spec["y"])
    ph.width, ph.height = emu(spec["w"]), emu(spec["h"])
    tf = ph.text_frame
    tf.word_wrap = False
    tf.margin_left = tf.margin_right = tf.margin_bottom = tf.margin_top = 0
    tf.vertical_anchor = MSO_ANCHOR.TOP
    bp = tf._txBody.bodyPr
    for tag in ("a:normAutofit", "a:spAutoFit"):
        for old in bp.findall(qn(tag)):
            bp.remove(old)


def fill_placeholders(slide, layout, geo, draft):
    F = geo.get("furniture") or {}
    done = []
    title = slide.shapes.title
    if title is not None and F.get("title"):
        title.text_frame.text = F["title"]["text"] + (" [DRAFT]" if draft else "")
        style_text(title.text_frame, F["title"]["font_size"], F["title"]["colour"], bold=True, align=PP_ALIGN.LEFT)
        place_furniture(title, F["title"])
        done.append("title")
    m = {"As At": F.get("as_at"), "Footnotes": F.get("footnotes"), "Source": F.get("source")}
    for name, spec in m.items():
        ph = ph_by_name(slide, layout, name)
        if ph is None or spec is None:
            continue
        tf = ph.text_frame
        if name == "Footnotes":
            items = spec.get("items", [])
            tf.text = items[0]["text"] if items else ""
            for it in items[1:]:
                tf.add_paragraph().text = it["text"]
            style_text(tf, spec["font_size"], spec["colour"], align=PP_ALIGN.LEFT)
        else:
            tf.text = spec["text"]
            style_text(tf, spec["font_size"], spec["colour"],
                       align=PP_ALIGN.RIGHT if name == "As At" else PP_ALIGN.LEFT)
        place_furniture(ph, spec)
        done.append(name)
    # any placeholder we did not fill must not be left showing prompt text (R9.7)
    for sp in list(slide.placeholders):
        if sp.placeholder_format.idx == 0:
            continue
        nm = None
        for lp in layout.placeholders:
            if lp.placeholder_format.idx == sp.placeholder_format.idx:
                nm = lp.name
        if nm in ("Chart Region",) or nm not in m:
            sp._element.getparent().remove(sp._element)
        elif nm in m and m[nm] is None:
            sp._element.getparent().remove(sp._element)
    return done


def draw_legend(shapes, geo, s=1.0):
    F = geo.get("furniture") or {}
    lg = F.get("legend")
    if not lg:
        return []
    out = []
    fs = lg["font_size"]
    for it in lg["items"]:
        b, t = it["swatch_box"], it["text_box"]
        sw = shapes.add_shape(MSO_SHAPE.RECTANGLE, emu(b["x"]), emu(b["y"]), emu(b["w"]), emu(b["h"]))
        sw.name = f"{TAG}:legendswatch"
        if it["swatch"]["fill"] == "none":
            no_fill(sw)
        else:
            sw.fill.solid()
            sw.fill.fore_color.rgb = rgb(it["swatch"]["fill"])
        set_line(sw, it["swatch"]["stroke"], 0.75, it.get("dash"))
        tb = shapes.add_textbox(emu(t["x"]), emu(t["y"]), emu(t["w"] + 6), emu(t["h"]))
        tb.name = f"{TAG}:legendlabel"
        tb.text_frame.word_wrap = False
        tb.text_frame.margin_left = tb.text_frame.margin_top = 0
        tb.text_frame.margin_right = tb.text_frame.margin_bottom = 0
        tb.text_frame.text = it["label"]
        style_text(tb.text_frame, fs, "#5A5F66", align=PP_ALIGN.LEFT)
        out += [sw, tb]
    return out


def group_and_tag(slide, shapes_list, manifest):
    """Wrap the chart in one tagged p:grpSp so refresh can find and replace it."""
    if not shapes_list:
        return None
    grp = slide.shapes.add_group_shape(shapes_list)
    short = manifest["model_hash"].split(":")[-1][:12]
    grp.name = f"{TAG}:chart:{short}"
    desc = ";".join(f"{k}={v}" for k, v in sorted(manifest.items()) if v is not None)
    grp._element.nvGrpSpPr.cNvPr.set("descr", desc)
    return grp


def remove_tagged(slide):
    removed = 0
    for sh in list(slide.shapes):
        if sh.name.startswith(f"{TAG}:chart:"):
            sh._element.getparent().remove(sh._element)
            removed += 1
    return removed


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--geometry", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--template")
    ap.add_argument("--layout", default="Structure Chart")
    ap.add_argument("--into", help="existing deck to refresh in place (FR-22)")
    ap.add_argument("--slide", type=int, help="1-based slide index for in-place refresh")
    ap.add_argument("--draft", action="store_true")
    args = ap.parse_args()

    geo = json.load(open(args.geometry))
    manifest = dict(geo["manifest"])

    if args.into:
        prs = Presentation(args.into)
        idx = (args.slide or 1) - 1
        if idx >= len(prs.slides):
            print(json.dumps({"ok": False, "reason": f"deck has {len(prs.slides)} slides, slide {idx+1} requested"}))
            sys.exit(2)
        slide = prs.slides[idx]
        layout = slide.slide_layout
        replaced = remove_tagged(slide)
        mode = "refresh"
    else:
        prs = Presentation(args.template) if args.template else Presentation()
        if not args.template:
            prs.slide_width, prs.slide_height = 12192000, 6858000
        layout = find_layout(prs, args.layout) or prs.slide_layouts[6]
        slide = prs.slides.add_slide(layout)
        replaced = 0
        mode = "create"

    filled = fill_placeholders(slide, layout, geo, args.draft)
    body, node_shapes = draw_chart(slide.shapes, geo, geo["canvas"]["transform"])
    body += draw_legend(slide.shapes, geo)
    grp = group_and_tag(slide, body, manifest)
    attach_manifest(prs, manifest)
    prs.save(args.out)

    print(json.dumps({
        "ok": True, "mode": mode, "out": args.out, "slides": len(prs.slides),
        "replaced_tagged_groups": replaced, "placeholders_filled": filled,
        "shapes": len(body), "nodes": len(node_shapes),
        "connectors": sum(1 for x in body if x.name.startswith(f"{TAG}:edge:")),
        "group_name": grp.name if grp is not None else None,
        "manifest": manifest,
    }))


if __name__ == "__main__":
    main()
