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

Download `structchart-windows.zip` (1.4 MB) from the [latest release](https://github.com/drdedge/entity_diagram_tool/releases/latest)
and unzip it. Then in PowerShell, in that folder:

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

It installs for you alone and needs no administrator rights. Open **structchart** from the Start
menu. Run the installer of a newer package to upgrade, and remove it from *Installed apps*, or
with `-Uninstall`.

It runs on Node.js. If the computer has version 22 or later, that is used; otherwise the installer
fetches it from nodejs.org (33 MB) and checks it first. `structchart-windows-offline.zip`
(25 MB) has it inside and fetches nothing. If your organisation limits which programs may run, IT
needs to allow `node.exe`, signed by the OpenJS Foundation.

**Charts are saved in `Documents\Org Charts`**, in a folder for each day, and are named after what
they show:

    Documents\Org Charts\2026-03-04\Project Falcon - buyout holding structure.yaml
                                     Project Falcon - buyout holding structure.pptx

PowerPoint files and PDFs go beside their chart. A title that says too little, such as *Group
structure*, has the top company put in front. *Where charts are saved*, on the start screen,
switches to a folder for each top company, or one folder for everything. Install with
`-ChartsDir` to keep them somewhere else, and `-DataDir` to move earlier versions, the bin and
settings, which are in `%LOCALAPPDATA%\structchart`. Upgrading and uninstalling leave both alone.

The app listens to that computer only and asks for a key kept in your own profile, so other
people signed in to the same machine cannot open your charts. In the install folder,
`structchart.cmd status` says where everything is, `stop` stops it, and any command from
[Command line](#command-line) works too.

`node desktop/build.mjs` builds both packages, on any system. The offline one is smallest when
built on Windows.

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

### On a web page

`npm ci && npm run build:browser` makes `dist/browser/`: the whole app as a folder of files for any
web host, with no server behind it. Charts are drawn, checked and exported in the visitor's own
browser and kept there, so clearing the browser's data removes them. Nothing is sent anywhere.
Sharing, the command line, AI agents and *Ask Claude* need one of the other two. The headers to
send with it are in `browser/headers.mjs`. There is a copy to try at
[dave-edgeley.uk/structchart](https://dave-edgeley.uk/structchart/).

## Make a chart

- **Import a spreadsheet.** Drop an Excel or CSV file, or paste cells from Excel. One row
  per holding, with columns for the company, its owner and the percentage. Common column
  names are recognised, and *Download an example spreadsheet* gives you a file to copy.
  What was chosen or left out is listed under *Checks* until you mark it as seen.
- **Start with a blank chart** and build it on the canvas.
- **Start from an example**, such as a holding stack, guarantor group or fund structure.

The list of charts shows what is in each: companies, countries, how many are obligors, and
whether anything needs fixing. Press *1 to fix* to open the chart at the problem. With nothing
selected, the side panel counts roles and countries; press one to select its companies.

Drag a company between two others to change the order, or onto a company to change its
owner. The layout keeps everything apart and in line as you go
([the rules](docs/layout-rules.md)).

Then **Download PowerPoint**. PDF, SVG, PNG and the chart file itself are in the same menu, and
you can refresh a chart inside a deck you already have without touching its other slides.

Besides ownership a chart can show:

- **loans, security and guarantees**, as lines of their own between any two companies;
- **status and registration numbers**, such as dormant, proposed or in liquidation;
- **effective ownership**: what one owner holds in every company through all the chains between;
- people, trusts, branches and joint ventures, each in a shape of its own.

**Large groups.** A slide holds about 45 companies and an A3 page about 100. Beyond that, *Make it
fit…* tries larger paper, grouping the smaller branches and splitting over several pages, and
offers what came out readable. It copes with thousands of companies:
[what fits where](docs/large-groups.md).

**Nothing is lost.** Deleted charts stay in the bin for 30 days. While a chart is being changed an
earlier version is kept every ten minutes; *Earlier versions…* shows what has changed since, or
goes back. *Compare…* does the same with another chart or a spreadsheet, as a list and a slide.

![The list of charts](media/start.png)

### Your own template

Upload your PowerPoint template (`.potx`) in the *Design* panel. Its colours and fonts
become a theme and charts export into it. Name a slide layout *Structure Chart*, with
placeholders called *Chart Region*, *As At*, *Footnotes* and *Source*, to control where those go.
On a server, everyone can use the templates that anyone adds.

## Deploying

The image is Node on Alpine, with no database. It makes no outbound network calls, unless you
turn on *Ask Claude*. It runs
as a non-root user and works with a read-only root filesystem; only `/data` is written.

| Variable | Default | |
|---|---|---|
| `PORT`, `HOST` | `8321`, `0.0.0.0` in the image | Where to listen |
| `ALLOWED_HOSTS` | `localhost,127.0.0.1,[::1]`; without the last in `compose.yaml` | Host names people will use, comma separated |
| `DATA_DIR` | `/data` in the image | Charts, earlier versions, the bin, and any templates you add |
| `CHARTS_DIR` | `charts` in `DATA_DIR` | Charts alone, if they belong elsewhere |
| `FILING` | `date` | How new charts are filed: `date`, `company` (at the top of the chart) or `none` |
| `USER_HEADER` | unset | The header in which your sign-in proxy names the person, below |
| `WORKERS` | up to 2 | Layout threads |
| `JOB_TIMEOUT_MS` | `20000` | Longest a single layout may take |
| `MAX_BODY_MB` | `25` | Largest upload |
| `ACCESS_KEY` | unset | Ask for this key before letting a browser in; the desktop install sets it |
| `ANTHROPIC_API_KEY` | unset | Turns on *Ask Claude*, below |
| `ASSIST_MODEL` | set in `server/assist.mjs` | The model it asks. The default needs an account with 30-day data retention |

`--host`, `--port` and `--data` set the first ones on the command line too, and `npm run dev`
reads the page's files afresh each time. Set `ALLOWED_HOSTS` to the public name, and run one
replica per data volume. `GET /healthz` reports health.

### Several people

**Out of the box there is no login**: anyone who can reach the port can read and change every
chart. There are two ways to give each person charts of their own, with a shared folder beside
them:

- **Behind your single sign-on proxy**, set `USER_HEADER` to the header in which it names the
  person, for example `X-Forwarded-User`. The server believes that header, so make sure that the
  proxy is the only way to reach it and that it overwrites whatever a browser sends.
- **Without one**, make a sign-in link for each person. The link works like a password, so use
  HTTPS and send each to its owner alone:

  ```sh
  docker compose exec structchart node server/users.mjs add alice
  docker compose exec structchart node server/users.mjs list
  docker compose exec structchart node server/users.mjs remove alice
  ```

  Set `PUBLIC_URL` in the environment to have links printed with the server's address.

Charts made before are in the shared folder afterwards. *Move to the shared charts*, in a chart's
menu, lets everyone open and change it.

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
- **advise** says how to show a group that is too large for its page.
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
node src/cli.mjs render register.xlsx --page a3 --out chart.pdf
node src/cli.mjs advise register.xlsx     # how best to show a large group
node src/cli.mjs verify deck.pptx --against register.xlsx
node src/cli.mjs help
```

Every command prints one JSON object and exits 0 only on success. Spreadsheets can be `.xlsx`,
`.xlsm`, `.csv` or `.tsv`.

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
links:
  - { from: fund, to: bidco, type: loan, label: £25m shareholder loan }
footnotes:
  - { id: 1, text: "€350m TLB borrowed at BidCo level." }
```

## Code

    src/       the engine: model and checks, layout, SVG, PowerPoint export, importers, CLI
    server/    the web server, layout workers, chart storage, MCP server
    web/       the browser client, plain ES modules with no build step
    samples/   the examples on the start screen; all names are fictional
    desktop/   the Windows package: launcher, installer and build
    browser/   the edition for a web page: the same handlers and engine in a worker, and its build
    docs/      how charts are arranged (layout-rules.md), what fits a page (large-groups.md) and
               what a screen may show (ui-principles.md)
    themes/  templates/  schemas/  test/

```sh
npm test                 # engine, export, import, server, desktop, agents
npm run audit            # draws 600 generated groups and reports anything that touches
npm run scale            # how many companies each paper size can hold
npm run test:web         # drives the editor in a browser (needs Playwright)
npm run test:browser     # the same, for the edition that runs on a web page
```

MIT licensed. Pictures for agents are drawn by
[resvg](https://github.com/linebender/resvg) (MPL-2.0) with the Liberation Sans font (OFL 1.1).
