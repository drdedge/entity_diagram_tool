#!/usr/bin/env python3
"""FR-19 — `structchart theme extract`.

Reads a PowerPoint template (.potx/.pptx), pulls out the three things a template
actually declares about brand — slide size, the theme colour scheme, the theme
font scheme — plus the target region of the structure-chart layout, and writes a
versioned token file that the rest of the tool pins.

What comes from the template (brand):
    slide.width / slide.height        <ppt/presentation.xml> p:sldSz
    slide.region                      the named layout's chart-region placeholder
    colour.*                          the master's a:clrScheme (dk1/lt1/dk2/lt2/accent1-6)
    type.font, allow.fonts            the master's a:fontScheme major/minor latin

What is inherited verbatim from the base token file (geometry, and the token
names themselves, which are the contract):
    grid, box, gaps, bus, type (except font), group_box, brace, overlay_route,
    label, collapse, furniture

The mapping from six accents to structchart's semantic tokens is fixed and
documented below, so two people extracting from the same template get the same
file. Role fills are tints over lt1 and are then lightened, deterministically,
until they clear 4.5:1 against both ink and ink_soft (R5.2) — a brand whose
accent is too dark to carry text is corrected and the correction is reported,
never silently shipped.

Nothing here reads the wall clock: the file records the template's own digest and
revision date so the same template always produces the same bytes (R11).

    python3 py/theme_extract.py --template templates/house-deck.potx \\
        --id house-default --version 1.0 --out themes
"""
import argparse
import hashlib
import json
import os
import re
import sys
import zipfile

import yaml

A = "{http://schemas.openxmlformats.org/drawingml/2006/main}"
PT = 12700.0
SCHEME_SLOTS = ["dk1", "lt1", "dk2", "lt2", "accent1", "accent2", "accent3",
                "accent4", "accent5", "accent6", "hlink", "folHlink"]
# Provenance keys are rewritten as one block wherever the first of them appears;
# the base file's geometry blocks are copied through verbatim.
META_KEYS = ("id", "version", "extracted_from", "extracted_at", "template_sha256",
             "template_modified")


# ----------------------------------------------------------------- colour maths
def parse_hex(h):
    h = str(h).lstrip("#")
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


def to_hex(rgb):
    return "#%02X%02X%02X" % tuple(max(0, min(255, int(round(c)))) for c in rgb)


def _srgb(v):
    v = v / 255.0
    return v / 12.92 if v <= 0.03928 else ((v + 0.055) / 1.055) ** 2.4


def luminance(hex_or_rgb):
    r, g, b = parse_hex(hex_or_rgb) if isinstance(hex_or_rgb, str) else hex_or_rgb
    return 0.2126 * _srgb(r) + 0.7152 * _srgb(g) + 0.0722 * _srgb(b)


def contrast(a, b):
    la, lb = sorted((luminance(a), luminance(b)), reverse=True)
    return (la + 0.05) / (lb + 0.05)


def mix(a, b, t):
    """t of `a` over `b`."""
    ra, rb = parse_hex(a), parse_hex(b)
    return to_hex(tuple(ra[i] * t + rb[i] * (1 - t) for i in range(3)))


def tint(colour, alpha, over):
    return mix(colour, over, alpha)


def saturation(colour):
    r, g, b = (c / 255.0 for c in parse_hex(colour))
    mx, mn = max(r, g, b), min(r, g, b)
    if mx == 0:
        return 0.0
    return (mx - mn) / mx


def lighten_until(fill, inks, over, floor=4.5, step=0.02, limit=60):
    """Lighten `fill` toward `over` until every ink clears `floor`."""
    cur, moved = fill, 0.0
    for _ in range(limit):
        if all(contrast(ink, cur) >= floor for ink in inks):
            return cur, round(moved, 3)
        moved += step
        cur = mix(fill, over, max(0.0, 1.0 - moved))
    return cur, round(moved, 3)


def darken_until(ink, bg, dark, floor=4.5, step=0.02, limit=60):
    cur, moved = ink, 0.0
    for _ in range(limit):
        if contrast(cur, bg) >= floor:
            return cur, round(moved, 3)
        moved += step
        cur = mix(dark, ink, min(1.0, moved))
    return cur, round(moved, 3)


# ----------------------------------------------------------------- package read
def theme_part_name(z):
    """Follow slideMaster1 -> theme relationship rather than guessing theme1.xml."""
    try:
        rels = z.read("ppt/slideMasters/_rels/slideMaster1.xml.rels").decode("utf-8")
        m = re.search(r'Type="[^"]*/theme"\s+Target="([^"]+)"', rels) \
            or re.search(r'Target="([^"]+)"[^>]*Type="[^"]*/theme"', rels)
        if m:
            return os.path.normpath(os.path.join("ppt/slideMasters", m.group(1))).replace(os.sep, "/")
    except KeyError:
        pass
    names = [n for n in z.namelist() if re.match(r"ppt/theme/theme\d+\.xml$", n)]
    return sorted(names)[0] if names else None


def colour_of(node):
    """One clrScheme slot -> #RRGGBB, honouring srgbClr / sysClr / prstClr."""
    if node is None:
        return None
    srgb = node.find(f"{A}srgbClr")
    if srgb is not None and srgb.get("val"):
        return "#" + srgb.get("val").upper()
    sysc = node.find(f"{A}sysClr")
    if sysc is not None and sysc.get("lastClr"):
        return "#" + sysc.get("lastClr").upper()
    prst = node.find(f"{A}prstClr")
    if prst is not None:
        return {"black": "#000000", "white": "#FFFFFF"}.get(prst.get("val"), None)
    return None


def extract_package(path, layout_name, region_name, warnings):
    from lxml import etree

    with zipfile.ZipFile(path) as z:
        blob = open(path, "rb").read()
        digest = hashlib.sha256(blob).hexdigest()

        pres = etree.fromstring(z.read("ppt/presentation.xml"))
        p = "{http://schemas.openxmlformats.org/presentationml/2006/main}"
        sldsz = pres.find(f"{p}sldSz")
        width = round(int(sldsz.get("cx")) / PT, 3)
        height = round(int(sldsz.get("cy")) / PT, 3)

        tname = theme_part_name(z)
        if not tname:
            raise SystemExit("no theme part found in the template package")
        theme_xml = etree.fromstring(z.read(tname))
        scheme = theme_xml.find(f"{A}themeElements/{A}clrScheme")
        colours = {}
        for slot in SCHEME_SLOTS:
            colours[slot] = colour_of(scheme.find(f"{A}{slot}")) if scheme is not None else None
        missing = [k for k, v in colours.items() if v is None]
        if missing:
            warnings.append(f"colour scheme slots absent or unreadable, defaults used: {', '.join(missing)}")

        fonts = {}
        fscheme = theme_xml.find(f"{A}themeElements/{A}fontScheme")
        for which in ("majorFont", "minorFont"):
            latin = fscheme.find(f"{A}{which}/{A}latin") if fscheme is not None else None
            tf = (latin.get("typeface") or "").strip() if latin is not None else ""
            fonts[which] = tf or None
        if not fonts["minorFont"]:
            warnings.append("font scheme declares no minor latin typeface; the base font is kept")

        # target region: the named layout's chart-region placeholder
        region = None
        layout_found = None
        for name in sorted(n for n in z.namelist() if re.match(r"ppt/slideLayouts/slideLayout\d+\.xml$", n)):
            lx = etree.fromstring(z.read(name))
            cs = lx.find(f"{p}cSld")
            if cs is None or (cs.get("name") or "") != layout_name:
                continue
            layout_found = name
            best = None
            for sp in lx.iter(f"{p}sp"):
                cnv = sp.find(f"{p}nvSpPr/{p}cNvPr")
                xfrm = sp.find(f"{p}spPr/{A}xfrm")
                if cnv is None or xfrm is None:
                    continue
                off, ext = xfrm.find(f"{A}off"), xfrm.find(f"{A}ext")
                if off is None or ext is None:
                    continue
                rect = {
                    "x": round(int(off.get("x")) / PT, 3), "y": round(int(off.get("y")) / PT, 3),
                    "w": round(int(ext.get("cx")) / PT, 3), "h": round(int(ext.get("cy")) / PT, 3),
                }
                if (cnv.get("name") or "").strip().lower() == region_name.strip().lower():
                    best = rect
                    break
                ph = sp.find(f"{p}nvSpPr/{p}nvPr/{p}ph")
                if ph is not None and ph.get("type") in ("body", None) and ph.get("idx"):
                    area = rect["w"] * rect["h"]
                    if best is None or area > best["w"] * best["h"]:
                        best = rect
            region = best
            break
        if layout_found is None:
            warnings.append(f'no slide layout named "{layout_name}" in the template; the base region is kept')
        elif region is None:
            warnings.append(f'layout "{layout_name}" has no "{region_name}" placeholder; the base region is kept')

        modified = None
        try:
            core = z.read("docProps/core.xml").decode("utf-8")
            m = re.search(r"<dcterms:modified[^>]*>([^<]+)<", core) or \
                re.search(r"<dcterms:created[^>]*>([^<]+)<", core)
            if m:
                modified = m.group(1)[:10]
        except KeyError:
            pass

    return {
        "digest": digest, "slide": {"width": width, "height": height},
        "region": region, "colours": colours, "fonts": fonts,
        "layout": layout_found, "modified": modified,
    }


# ----------------------------------------------------------------- token mapping
def map_tokens(pkg, base, warnings):
    """The fixed, documented mapping from a theme colour scheme to our tokens."""
    c = dict(pkg["colours"])
    ink = c.get("dk1") or base["colour"]["ink"]
    canvas = c.get("lt1") or base["colour"]["canvas"]
    accents = [c.get(f"accent{i}") for i in range(1, 7)]
    present = [(i + 1, a) for i, a in enumerate(accents) if a]
    adjustments = []

    # Neutral: the least saturated accent that can still carry text on the canvas.
    # Ties break to the darker colour, then to the lower accent index, so the
    # choice is a pure function of the scheme.
    usable = [(i, a) for i, a in present if contrast(a, canvas) >= 4.5]
    if usable:
        idx, neutral = sorted(usable, key=lambda t: (round(saturation(t[1]), 4), luminance(t[1]), t[0]))[0]
        neutral_src = f"accent{idx}"
    else:
        neutral = mix(ink, canvas, 0.62)
        neutral_src = "derived (no accent clears 4.5:1 on the canvas)"
        warnings.append("no accent colour clears 4.5:1 against the canvas; the neutral was derived from dk1")
    neutral, moved = darken_until(neutral, canvas, ink)
    if moved:
        adjustments.append({"token": "colour.ink_soft", "reason": "contrast with canvas < 4.5:1", "moved_toward_ink": moved})

    accent1 = accents[0] or neutral
    accent2 = accents[1] or accent1
    changed = accents[3] or accents[0] or neutral
    removed = accents[5] or mix(neutral, canvas, 0.45)

    inks = [ink, neutral]
    fills = {}
    for key, src, alpha, label in (
        ("borrower", accent1, 0.16, "accent1"), ("issuer", accent1, 0.16, "accent1"),
        ("guarantor", accent2, 0.16, "accent2"), ("non_guarantor", neutral, 0.07, neutral_src),
    ):
        fill, moved = lighten_until(tint(src, alpha, canvas), inks, canvas)
        if moved:
            adjustments.append({"token": f"colour.role.{key}", "reason": "text contrast < 4.5:1 over the tint",
                                "lightened_by": moved, "from": label})
        fills[key] = fill

    colour = {
        "ink": ink,
        "ink_soft": neutral,
        "line": neutral,
        "canvas": canvas,
        "knockout": canvas,
        "role": {
            "default": canvas,
            "borrower": fills["borrower"],
            "issuer": fills["issuer"],
            "guarantor": fills["guarantor"],
            "non_guarantor": fills["non_guarantor"],
            "sponsor": canvas,
            "management": canvas,
            "external": canvas,
        },
        "role_stroke": {
            "default": neutral,
            "borrower": accent1,
            "guarantor": accent2,
            "non_guarantor": mix(neutral, canvas, 0.65),
            "external": mix(neutral, canvas, 0.45),
        },
        "group": {
            "fill": [tint(neutral, 0.045, canvas), tint(neutral, 0.022, canvas), tint(neutral, 0.011, canvas)],
            "stroke": [mix(neutral, canvas, 0.70), mix(neutral, canvas, 0.55), mix(neutral, canvas, 0.40)],
            "stroke_width": base["colour"]["group"]["stroke_width"],
            "radius": base["colour"]["group"]["radius"],
        },
        "overlay": {
            # Token names are the contract: models pin them by name (g3 uses
            # dashed-green), so both survive extraction with brand strokes.
            "dashed-accent": {"stroke": accent1, "dash": base["colour"]["overlay"]["dashed-accent"]["dash"],
                              "stroke_width": base["colour"]["overlay"]["dashed-accent"]["stroke_width"], "fill": "none"},
            "dashed-green": {"stroke": accent2, "dash": base["colour"]["overlay"]["dashed-green"]["dash"],
                             "stroke_width": base["colour"]["overlay"]["dashed-green"]["stroke_width"], "fill": "none"},
        },
        "diff": {"added": accent2, "removed": removed, "changed": changed},
    }

    # R5.5: at most four distinct role fills.
    distinct = sorted(set(colour["role"].values()))
    if len(distinct) > 4:
        warnings.append(f"{len(distinct)} distinct role fills mapped (R5.5 allows 4): {distinct}")

    provenance = {
        "ink": "dk1", "ink_soft": neutral_src, "line": neutral_src, "canvas": "lt1", "knockout": "lt1",
        "role.borrower": "accent1 tint 16%", "role.issuer": "accent1 tint 16%",
        "role.guarantor": "accent2 tint 16%", "role.non_guarantor": f"{neutral_src} tint 7%",
        "role_stroke.borrower": "accent1", "role_stroke.guarantor": "accent2",
        "overlay.dashed-accent": "accent1", "overlay.dashed-green": "accent2",
        "diff.added": "accent2", "diff.removed": "accent6" if accents[5] else "derived",
        "diff.changed": "accent4" if accents[3] else "accent1",
    }
    return colour, adjustments, provenance, neutral


# ----------------------------------------------------------------- file writing
def split_blocks(text):
    """Split a token file into (key, lines) blocks, comments attached downward."""
    blocks, pending, cur_key, cur = [], [], None, []
    for line in text.splitlines():
        m = re.match(r"^([A-Za-z_][A-Za-z0-9_-]*):", line)
        if m:
            if cur_key is not None or cur:
                blocks.append((cur_key, cur))
            cur_key, cur = m.group(1), pending + [line]
            pending = []
        elif cur_key is None and (line.strip().startswith("#") or not line.strip()):
            pending.append(line)
        elif line.strip().startswith("#") and not line.startswith(" "):
            pending.append(line)
        else:
            cur.append(line)
    if cur_key is not None or cur:
        blocks.append((cur_key, cur))
    if pending:
        blocks.append((None, pending))
    return blocks


def whole(v):
    """960.0 -> 960: a token file reads as one an analyst could have written."""
    if isinstance(v, float) and v == int(v):
        return int(v)
    if isinstance(v, dict):
        return {k: whole(x) for k, x in v.items()}
    if isinstance(v, list):
        return [whole(x) for x in v]
    return v


def dump_block(key, value):
    text = yaml.safe_dump({key: whole(value)}, sort_keys=False, allow_unicode=True,
                          default_flow_style=False, width=100)
    return text.rstrip("\n").splitlines()


def annotate(lines, notes):
    """Append `# note` to the first line whose key matches, for provenance."""
    out = []
    for line in lines:
        m = re.match(r"^(\s*)([A-Za-z_][A-Za-z0-9_-]*):", line)
        key = m.group(2) if m else None
        note = notes.pop(key, None) if key else None
        out.append(f"{line}    # {note}" if note and not line.rstrip().endswith(":") else line)
    return out


def build_file(base_text, base, tokens, meta, provenance):
    header = [
        "# structchart theme tokens — FR-19/FR-20. GENERATED FILE: do not hand-edit.",
        f"#   structchart theme extract --template {meta['extracted_from']} --id {meta['id']} --version {meta['version']}",
        "#",
        "# Brand values (slide size, target region, colour, font) come from the template's",
        "# theme part. Every geometry token below is inherited verbatim, with its comments,",
        f"# from {meta['base']} — the token NAMES are the contract, the values are brand.",
        "# There is no extraction timestamp on purpose: the file records the template's own",
        "# digest and revision date so re-extraction is byte-reproducible (R11).",
    ]
    notes = {
        "ink": provenance["ink"], "ink_soft": provenance["ink_soft"], "line": provenance["line"],
        "canvas": provenance["canvas"], "knockout": provenance["knockout"],
        "borrower": provenance["role.borrower"], "guarantor": provenance["role.guarantor"],
        "non_guarantor": provenance["role.non_guarantor"],
        "added": provenance["diff.added"], "removed": provenance["diff.removed"], "changed": provenance["diff.changed"],
    }
    out = header + [""]
    emitted = set()
    for key, lines in split_blocks(base_text):
        if key is None:
            continue                                    # the base header is replaced above
        if key in META_KEYS:
            if "meta" in emitted:
                continue
            emitted.add("meta")
            out += [f"id: {meta['id']}", f'version: "{meta["version"]}"',
                    f"extracted_from: {meta['extracted_from']}",
                    f"template_sha256: {meta['template_sha256']}"]
            if meta.get("template_modified"):
                out += [f'template_modified: "{meta["template_modified"]}"']
            out += [""]
            continue
        # only the comment lines *above* the key belong to the replacement; comments
        # inside a replaced block describe values this tool now generates itself
        cut = 0
        while cut < len(lines) and not re.match(r"^[A-Za-z_]", lines[cut]):
            cut += 1
        lead = lines[:cut]
        if key == "slide":
            chunk = lead + dump_block("slide", tokens["slide"])
            chunk = [l + (f"    # {meta['extracted_from']} p:sldSz" if re.match(r"^  width:", l) else "") for l in chunk]
            chunk = [(f"  # DL-7 target region: the \"{meta['layout_name']}\" layout's "
                      f"\"{meta['region_name']}\" placeholder\n" + l) if re.match(r"^  region:", l) else l
                     for l in chunk]
        elif key == "colour":
            chunk = lead + annotate(dump_block("colour", tokens["colour"]), dict(notes))
        elif key == "allow":
            chunk = lead + dump_block("allow", tokens["allow"])
        elif key == "type":
            chunk = [re.sub(r"^(\s*font:)\s*\S.*$", r"\1 " + tokens["font"], l) for l in lines]
        else:
            chunk = list(lines)
        while chunk and not chunk[-1].strip():
            chunk.pop()
        out += chunk + [""]
        emitted.add(key)
    while out and not out[-1].strip():
        out.pop()
    return "\n".join(out) + "\n"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--template", required=True)
    ap.add_argument("--id", default="house")
    ap.add_argument("--version", default="1.0")
    ap.add_argument("--out", default="themes")
    ap.add_argument("--base", help="token file the geometry tokens are inherited from")
    ap.add_argument("--layout", default="Structure Chart")
    ap.add_argument("--region", default="Chart Region")
    ap.add_argument("--force", action="store_true", help="overwrite an existing pin")
    args = ap.parse_args()

    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    base_path = args.base or os.path.join(root, "themes", "house-default@1.0.yaml")
    if not os.path.exists(args.template):
        print(json.dumps({"ok": False, "stage": "theme-extract", "reason": f"template not found: {args.template}"}))
        sys.exit(2)
    if not os.path.exists(base_path):
        print(json.dumps({"ok": False, "stage": "theme-extract", "reason": f"base token file not found: {base_path}"}))
        sys.exit(2)
    if not re.match(r"^[a-z0-9][a-z0-9-]*$", args.id):
        print(json.dumps({"ok": False, "stage": "theme-extract",
                          "reason": f"--id {args.id!r} must match ^[a-z0-9][a-z0-9-]*$ so a model can pin it"}))
        sys.exit(2)
    if not re.match(r"^[0-9]+\.[0-9]+$", args.version):
        print(json.dumps({"ok": False, "stage": "theme-extract",
                          "reason": f"--version {args.version!r} must be x.y so a model can pin it"}))
        sys.exit(2)

    warnings = []
    base_text = open(base_path, encoding="utf-8").read()
    base = yaml.safe_load(base_text)
    pkg = extract_package(args.template, args.layout, args.region, warnings)

    slide = dict(base["slide"])
    slide["width"], slide["height"] = pkg["slide"]["width"], pkg["slide"]["height"]
    if pkg["region"]:
        slide["region"] = pkg["region"]
    else:
        sx = slide["width"] / base["slide"]["width"]
        sy = slide["height"] / base["slide"]["height"]
        slide["region"] = {k: round(base["slide"]["region"][k] * (sx if k in "xw" else sy), 3) for k in ("x", "y", "w", "h")}
    if slide["region"]["x"] + slide["region"]["w"] > slide["width"] + 0.5 or \
       slide["region"]["y"] + slide["region"]["h"] > slide["height"] + 0.5:
        warnings.append("the extracted chart region does not fit the slide; check the layout placeholder")

    colour, adjustments, provenance, neutral = map_tokens(pkg, base, warnings)
    font = pkg["fonts"]["minorFont"] or base["type"]["font"]
    fonts = [f for f in [font, pkg["fonts"]["majorFont"]] if f]
    allow = {"fonts": sorted(set(fonts), key=fonts.index),
             "colours_extra": sorted({colour["canvas"], colour["ink"]})}

    # py/export.py writes group and legend labels in a literal #5A5F66. Any theme
    # whose ink_soft differs will fail the R9.6 brand lint until that literal
    # reads the theme, so say so here rather than shipping a deck that fails.
    if colour["ink_soft"].upper() != "#5A5F66":
        warnings.append(
            f"py/export.py hard-codes #5A5F66 for group and legend label text; this theme's "
            f"ink_soft is {colour['ink_soft']}, so the FR-18/R9.6 brand lint will report #5A5F66 "
            f"as a non-theme colour until the exporter reads the token")

    tokens = {"slide": slide, "colour": colour, "allow": allow, "font": font}
    meta = {
        "id": args.id, "version": args.version,
        "extracted_from": os.path.relpath(os.path.abspath(args.template), root),
        "template_sha256": pkg["digest"], "template_modified": pkg["modified"],
        "base": os.path.relpath(os.path.abspath(base_path), root),
        "layout_name": args.layout, "region_name": args.region,
    }
    text = build_file(base_text, base, tokens, meta, provenance)

    # the written file must load as a theme, so parse it back before claiming ok
    reparsed = yaml.safe_load(text)
    for section in ("grid", "box", "gaps", "bus", "type", "colour", "slide", "group_box",
                    "brace", "overlay_route", "label", "collapse", "furniture", "allow"):
        if section not in reparsed:
            print(json.dumps({"ok": False, "stage": "theme-extract",
                              "reason": f"generated token file lost the {section!r} section"}))
            sys.exit(3)
    for section in ("grid", "box", "gaps", "bus", "group_box", "brace", "overlay_route", "label",
                    "collapse", "furniture"):
        if reparsed[section] != base[section]:
            print(json.dumps({"ok": False, "stage": "theme-extract",
                              "reason": f"geometry section {section!r} was not inherited verbatim"}))
            sys.exit(3)

    os.makedirs(args.out, exist_ok=True)
    dest = os.path.join(args.out, f"{args.id}@{args.version}.yaml")
    if os.path.exists(dest) and not args.force:
        existing = open(dest, encoding="utf-8").read()
        if existing != text:
            print(json.dumps({
                "ok": False, "stage": "theme-extract", "out": dest,
                "reason": f"{dest} exists and differs; a pinned theme version is immutable (FR-20). "
                          f"Bump --version, or pass --force to overwrite deliberately.",
            }))
            sys.exit(4)
    with open(dest, "w", encoding="utf-8") as fh:
        fh.write(text)

    print(json.dumps({
        "ok": True, "stage": "theme-extract", "out": dest,
        "pin": f"{args.id}@{args.version}",
        "template": meta["extracted_from"], "template_sha256": pkg["digest"],
        "template_modified": pkg["modified"], "base": meta["base"],
        "layout": pkg["layout"], "layout_name": args.layout, "slide": slide,
        "scheme": pkg["colours"], "fonts": pkg["fonts"],
        "mapped": {"ink": colour["ink"], "ink_soft": colour["ink_soft"], "canvas": colour["canvas"],
                   "role": colour["role"], "diff": colour["diff"]},
        "provenance": provenance,
        "contrast": {
            "ink_on_canvas": round(contrast(colour["ink"], colour["canvas"]), 2),
            "ink_soft_on_canvas": round(contrast(colour["ink_soft"], colour["canvas"]), 2),
            "worst_ink_on_role_fill": round(min(contrast(colour["ink"], f) for f in colour["role"].values()), 2),
            "worst_ink_soft_on_role_fill": round(min(contrast(colour["ink_soft"], f) for f in colour["role"].values()), 2),
        },
        "adjustments": adjustments, "warnings": warnings,
        "bytes": len(text),
    }, indent=2))


if __name__ == "__main__":
    main()
