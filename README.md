# structchart

**Live:** https://dave-edgeley.uk/#playground/structure · **Write-up:** https://dave-edgeley.uk/#projects/structure · **Status:** active

Model-first corporate group / holding-structure charts, generated from data,
laid out to the conventions of the genre, exported as native editable
PowerPoint shapes into a branded template — with a local canvas editor on top.

![The canvas editor: a guarantor-perimeter and JV chart with the inspector open](media/editor-hero.png)

Not a diagramming tool. It knows what an ownership chart is: ranks come from
ownership depth, sibling edges bundle into one trunk-bus-drop, many children wrap
into centred rows, guarantor perimeters route around member geometry, and a chart
that cannot be made legible in its target slide region refuses to export and
proposes a page split instead.

**You never move a box.** You edit the model and re-render. The only manual
placement anywhere is a *pin* (a recorded delta on a card) or a *route hint*
(a recorded shift on a connector bundle) — both stored in the model, re-applied
on every layout, and validated against the same bars as everything else.

## Getting started

Prerequisites: Node ≥ 20; Python ≥ 3.10 + `pip` only for PPTX export, XLSX
register import, and MCP.

```sh
git clone https://github.com/drdedge/entity_diagram_tool.git
cd entity_diagram_tool

npm install                        # 4 direct deps, 8 packages
pip install -r py/requirements.txt # python-pptx + fastmcp (optional: export/MCP only)
```

### 1. Render your first chart

```sh
node src/cli.mjs lint    goldens/models/g1-holdco-stack.yaml
node src/cli.mjs render  goldens/models/g1-holdco-stack.yaml --out out/g1.svg
node src/cli.mjs export  goldens/models/g1-holdco-stack.yaml --out out/g1.pptx \
    --template templates/house-deck.potx
```

Every command prints exactly one JSON payload; exit 0 means `ok: true`. A refused
render is the tool working — read `findings` and fix the model, or pass
`--allow-draft` for a watermarked draft.

### 2. Run the canvas editor

```sh
node editor/server.mjs                # → http://127.0.0.1:8321/
```

Open a model from the picker (start with the goldens), or click **New** for a
fresh one. Drag a card to pin it — the engine re-lays out and the card lands
where the engine puts it. Ctrl-click, shift-click or marquee to multiselect;
group a selection (Ctrl+G); press `n` to add an entity, `a` to draw an arrow;
click a container for its form and Compression slider; click an arrow to select
its whole bundle and shift it; the Findings panel shows every lint finding and
drawing violation against the element it names, with one-click fixes where a
safe one exists (set `ANTHROPIC_API_KEY` before starting the server to add
"Ask Claude" fix suggestions).

### 3. Write your own model

A chart is a YAML document validated by JSON Schema — an unknown key is an
error, never a silent no-op:

```yaml
diagram:
  title: Project Falcon — Group Structure
  as_at: 2026-06-30
  theme: house-default@1.0        # pinned; bumping the pin is what re-renders
  label_policy: grey-100          # show | grey-100 | suppress-100
  density: comfortable            # comfortable | compact | dense | 0..1

entities:
  - { id: fund,  name: Example Credit Fund IV SCSp, short: Fund IV, jurisdiction: LU, tags: [Sponsor] }
  - { id: bidco, name: Falcon BidCo Limited, jurisdiction: GB, tags: [Borrower], footnotes: [1] }
holdings:
  - { parent: fund, child: bidco, pct: 90 }
groups:
  - { id: restricted, label: Restricted Group, members: [bidco] }
overlays:
  - { id: guarantors, label: Guarantor Group, members: [bidco], style: dashed-green }
footnotes:
  - { id: 1, text: "€350m TLB and €60m RCF borrowed at BidCo level." }
```

Canonical JSON, nested-tree JSON and CSV/XLSX entity registers all import too —
`schemas/model.schema.json` is the source of truth for every field, and the
sample models under `goldens/models/` show the idioms.

### 4. Drive it from an agent (MCP)

```sh
python3 py/mcp_server.py     # stdio; six tools: create update lint render diff export
```

Configure any MCP host with
`{"command": "python3", "args": ["py/mcp_server.py"], "cwd": "<repo root>"}`.
Every tool shells out to `src/cli.mjs` and returns the CLI's own JSON payload
unchanged, so the MCP surface cannot drift from the command line.

## What it looks like

**Deck-grade output, derived entirely from data.** Buses bundle sibling edges
into one trunk-bar-drops device, guarantor perimeters route around member
geometry, roles read as fills *and* chips, and the legend lists exactly the
styles painted:

![A rendered chart: guarantor perimeter, nested silos, a 50/50 JV, side-anchored third party](media/chart-g3.png)

**Pick among the engine's own layouts.** The compaction search scores thousands
of configurations; the Alternatives panel renders its top candidates for real
and records your pick in the model:

![The Alternatives panel: real engine-rendered thumbnails of the top layout candidates](media/layout-alternatives.png)

**Compress containers hierarchically — honestly.** Each container has a
compression slider (scoped density, innermost group wins); when a request can't
be honoured without breaking legibility floors, the engine says so instead of
pretending:

![A division container selected, compression slider and the engine's honest scope notice](media/container-compression.png)

**Reroute a whole bundle at once.** Selecting one arrow lights the entire
parent→children bus; the Route section shifts the shared bar in grid steps,
validated by the same connector bars as everything else:

![An arrow selected with its whole bus bundle lit and the Route section open](media/route-section.png)

**Violations are surfaced, never swallowed.** A drag that breaks an alignment
bar still renders — with the error badged on the offending card, listed in
Findings, and named in full:

![A breaking pin: the chart still drawn, the violation badged and named](media/breaking-pin.png)

**Built for real complexity.** A fictional credit manager, Quillfield Partners,
split across pages: page 2 puts its private credit and special situations fund
families in containers, with per-division compression and importance-driven sizing:

![Page 2 of a fictional credit manager's structure, open in the editor](media/meridian-page2.png)

## Layout of the repository

    schemas/     model.schema.json (source of truth) + geometry.schema.json (the frozen v1.1 contract)
    src/core/    model + lints, metrics/text engine, theme service, ordering, layout + compaction search
    src/render/  headless SVG renderer — the vector master, also served unmodified to the editor canvas
    editor/      the local canvas editor: zero-dependency node:http server + vanilla JS client
    py/          PPTX exporter (native shapes, glued connectors, in-place refresh) + the FastMCP server
    themes/      versioned design-token files; every chart pins one
    goldens/     sample models (YAML, JSON, nested-tree, CSV/XLSX registers) for the picker
    harness/     assertions.mjs — the drawing-rule assertions the CLI runs on every geometry

## Licences and network

MIT. Node runtime: four direct dependencies (`elkjs`, `yaml`, `ajv`,
`ajv-formats`), eight packages total. Editor runtime: **zero** packages. Python
runtime: `python-pptx` + `fastmcp`. No runtime network calls beyond the loopback
the editor serves on — with one opt-in exception: setting `ANTHROPIC_API_KEY`
enables the editor's "Ask Claude" finding-resolution calls to api.anthropic.com.
