# structchart

Corporate structure charts from ownership data, exported as editable PowerPoint.

Give it a list of companies and who owns them. It works out the layout, draws the
percentages, guarantor groups, joint ventures and footnotes to the conventions of a
finance deck, and exports native PowerPoint shapes: drag a box and its lines follow.

![The editor](media/editor.png)

**You don't draw; you describe.** Edit a name, a percentage or an owner and the chart
lays itself out again. If something is wrong with the data or the chart won't be
readable, it says so in plain English.

## Run it

### On a Windows computer

Unzip `structchart-windows.zip`, then in PowerShell, in that folder:

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

It installs for you alone, needs no administrator rights and downloads nothing: Node is in
the package. Open **structchart** from the Start menu. Run the installer of a newer package to
upgrade, and remove it from *Installed apps*. Charts are kept apart from the program, in
`%LOCALAPPDATA%\structchart`, and stay when it is removed. That folder is not backed up; use
`-DataDir` to choose another.

The app listens to that computer only and asks for a key kept in your own profile, so other
people signed in to the same machine cannot open your charts. If your organisation limits
which programs may run, IT needs to allow `node.exe`, signed by the OpenJS Foundation.

`node desktop/build.mjs` builds the package, on any system.

### In a container

```sh
docker compose up --build
```

Open <http://localhost:8321>. Charts are kept in the `charts` volume.

Without Docker, with Node 20.11 or later:

```sh
npm ci --omit=dev
npm start
```

## Make a chart

- **Import a spreadsheet.** Drop an Excel or CSV file, or paste cells from Excel. One row
  per holding, with columns for the company, its owner and the percentage. Common column
  names are recognised, and *Download an example spreadsheet* gives you a file to copy.
  What was chosen or left out is listed under *Checks* until you mark it as seen.
- **Start with a blank chart** and build it on the canvas.
- **Start from an example**, such as a holding stack, guarantor group or fund structure.

Drag a company between two others to change the order, or onto a company to change its
owner. The layout keeps everything apart and in line as you go
([the rules](docs/layout-rules.md)).

Then **Download PowerPoint**. SVG, PNG and the chart file itself are in the same menu, and
you can refresh a chart inside a deck you already have without touching its other slides.
A group too big for one readable slide can be split across several. **Compare
with another version** shows what changed since, as a list and a slide.

![Importing and starting](media/start.png)

### Your own template

Upload your PowerPoint template (`.potx`) in the *Design* panel. Its colours and fonts
become a theme and charts export into it. Name a slide layout *Structure Chart*, with
placeholders called *As At*, *Footnotes* and *Source*, to control where those go.

## Deploying

The image is Node on Alpine: no Python, no database, no outbound network calls. It runs
as a non-root user and works with a read-only root filesystem; only `/data` is written.

| Variable | Default | |
|---|---|---|
| `PORT`, `HOST` | `8321`, `0.0.0.0` in the image | Where to listen |
| `ALLOWED_HOSTS` | `localhost,127.0.0.1,[::1]` | Host names people will use, comma separated |
| `DATA_DIR` | `/data` in the image | Charts, and any templates you add |
| `WORKERS` | up to 2 | Layout threads |
| `JOB_TIMEOUT_MS` | `20000` | Longest a single layout may take |
| `MAX_BODY_MB` | `25` | Largest upload |
| `ACCESS_KEY` | unset | Ask for this key before letting a browser in; the desktop install sets it |
| `ANTHROPIC_API_KEY` | unset | Turns on *Ask Claude*, below |

**There is no login.** Anyone who can reach the port can read and change every chart. Put
it behind your single sign-on proxy, set `ALLOWED_HOSTS` to the public name, and run one
replica per data volume. `GET /healthz` reports health.

*Ask Claude* suggests fixes for problems in a chart. It is the only feature of the app that sends
chart contents elsewhere (to Anthropic), and it doesn't exist in the interface unless you
set the key.

## AI agents

Claude Code, Codex and other agents can draw a chart, look at it, check it and hand it to you.
On Windows, `structchart.cmd connect` in the install folder sets up whichever you have. From a
copy of this repository:

```sh
claude mcp add --scope user structchart -- node /path/to/structchart/src/cli.mjs mcp
codex mcp add structchart -- node /path/to/structchart/src/cli.mjs mcp
```

Then ask, for example, *"Draw the group in register.xlsx, check it against the file and open it
in structchart."* What makes that dependable:

- **render** returns a picture the agent can see, whole or close up on one company.
- **facts** returns every owner and percentage as data, with what each ultimate owner holds
  through every route, to compare with the source.
- **export** reads the finished PowerPoint file back and compares it with the data. **verify**
  does the same for any deck, so it also finds hand edits and slides that are out of date.
- **open_in_app** puts the chart in the app. If either of you changes it, the other sees it.

Agents can use only the folder they are started in, and the app's charts.
[Their instructions](server/agent-guide.md) tell them never to adjust a figure to make a check
pass. **An agent sends what it reads to the company that runs it**, so check that this is
allowed for your charts.

## Command line

```sh
node src/cli.mjs export samples/holdco-stack.yaml --out chart.pptx
node src/cli.mjs create register.xlsx --out model.yaml
node src/cli.mjs diff --from june.yaml --to september.yaml --render --out changes.svg
node src/cli.mjs help
```

Every command prints one JSON object and exits 0 only on success.

## The chart file

Charts are YAML, so they can be versioned and compared.
[`schemas/model.schema.json`](schemas/model.schema.json) defines every field.

```yaml
diagram: { title: Project Falcon, as_at: 2026-06-30 }
entities:
  - { id: fund,  name: Example Credit Fund IV SCSp, jurisdiction: LU, tags: [Sponsor] }
  - { id: bidco, name: Falcon BidCo Limited, jurisdiction: GB, tags: [Borrower], footnotes: [1] }
holdings:
  - { parent: fund, child: bidco, pct: 100 }
overlays:
  - { id: guarantors, label: Guarantor Group, members: [bidco] }
footnotes:
  - { id: 1, text: "€350m TLB borrowed at BidCo level." }
```

## Code

    src/       the engine: model and checks, layout, SVG, PowerPoint export, importers, CLI
    server/    the web server, layout workers, chart storage, MCP server
    web/       the browser client, plain ES modules with no build step
    samples/   the examples on the start screen; all names are fictional
    desktop/   the Windows package: launcher, installer and build
    docs/      how charts are arranged (layout-rules.md) and what a screen may show (ui-principles.md)
    themes/  templates/  schemas/  test/

```sh
npm test                 # engine, export, import, server
npm run audit            # draws 600 generated groups and reports anything that touches
node test/web.e2e.mjs    # drives the editor in a browser (needs Playwright)
```

MIT licensed. Pictures for agents are drawn by
[resvg](https://github.com/linebender/resvg) (MPL-2.0) with the Liberation Sans font (OFL 1.1).
