#!/usr/bin/env python3
"""structchart MCP server — spec §7, Python FastMCP over the CLI (RUBRIC.md Ruling 6).

Ruling 6 reverted the MCP surface to what the spec asked for: a Python FastMCP
server that WRAPS THE COMMAND LINE. `@modelcontextprotocol/sdk` and its ~85-package
transitive tail (express, hono, zod, …) are gone from the Node tree, whose direct
runtime dependencies are back to elkjs, yaml, ajv and ajv-formats.

The design rule here is one sentence: this file adds no behaviour. Every tool
shells out to `node src/cli.mjs <command>` and hands back the CLI's own JSON object,
untouched. There is no second implementation of lint, layout, rendering, export or
diff, so the MCP surface cannot drift from the command line — and the CLI's payload
contract (docs/cli.md) is the MCP contract for free.

FAILURES ARE RESULTS, NOT EXCEPTIONS. A tool that swallows a
`{"ok": false, "code": …}` is a defect: the agent then believes a refused render
succeeded. So every tool returns the CLI's payload verbatim, whether ok is true or
false, and only marks the MCP result as an error when the CLI said so. The exit
status and the argv are attached to a failure as well, so a caller can reproduce it.

    python3 py/mcp_server.py                    # stdio, for any MCP host
    STRUCTCHART_ROOT=/path python3 py/mcp_server.py

Client configuration:
    {"command": "python3", "args": ["py/mcp_server.py"], "cwd": "<project root>"}
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

from fastmcp import FastMCP
from fastmcp.exceptions import ToolError
from fastmcp.tools.tool import ToolResult

ENGINE = "1.0.0"
ROOT = Path(os.environ.get("STRUCTCHART_ROOT", Path(__file__).resolve().parent.parent)).resolve()
CLI = ROOT / "src" / "cli.mjs"
NODE = os.environ.get("STRUCTCHART_NODE", "node")
TIMEOUT = float(os.environ.get("STRUCTCHART_TIMEOUT", "600"))

INSTRUCTIONS = """\
structchart generates corporate group / holding-structure charts from a model and
exports native PowerPoint. Work model-first: create (from YAML, JSON, nested-tree
JSON or a CSV/XLSX register), lint, render, then export. Nothing positional is
authored by hand — layout is derived, so to change the picture you change the model.
render and export refuse a chart that cannot be made legible in its target slide
region and tell you why; pass allow_draft only when you want a watermarked draft.
Every result is the CLI's own JSON payload: ok, stage, code on failure, and findings
with a severity. A result with ok=false is a real answer, not an error to retry."""


def _fail(stage: str, code: str, reason: str, **extra: Any) -> dict:
    return {"ok": False, "stage": stage, "code": code, "reason": reason, **extra}


def run_cli(argv: list[str], *, stage: str) -> dict:
    """Run the CLI and return its JSON payload, success or failure, unaltered.

    The only payloads this function invents are for the cases where the CLI could not
    speak at all — node missing, killed by a timeout, or stdout that is not one JSON
    object. Anything the CLI did say is passed through exactly as it said it, so an
    agent reading the MCP result is reading the CLI's contract.
    """
    if not CLI.exists():
        return _fail(stage, "cli-not-found", f"{CLI} does not exist; set STRUCTCHART_ROOT "
                                             f"to the project root (currently {ROOT})")
    if shutil.which(NODE) is None:
        return _fail(stage, "node-unavailable", f"cannot run {NODE!r}: not on PATH")
    cmd = [NODE, str(CLI), *argv]
    try:
        p = subprocess.run(cmd, cwd=str(ROOT), capture_output=True, text=True, timeout=TIMEOUT)
    except subprocess.TimeoutExpired:
        return _fail(stage, "cli-timeout", f"the CLI did not finish within {TIMEOUT:g}s",
                     argv=argv)
    except OSError as e:                                     # pragma: no cover - environment
        return _fail(stage, "cli-unavailable", f"cannot run the CLI: {e}", argv=argv)
    try:
        payload = json.loads(p.stdout)
    except json.JSONDecodeError:
        return _fail(stage, "cli-no-json",
                     f"the CLI wrote no JSON object to stdout (exit {p.returncode})",
                     argv=argv, exit_status=p.returncode,
                     stdout=p.stdout[-600:], stderr=p.stderr[-600:])
    if not isinstance(payload, dict):
        return _fail(stage, "cli-no-json", "the CLI's stdout is JSON but not an object",
                     argv=argv, exit_status=p.returncode)
    # The CLI's contract: ok is false exactly when the exit status is non-zero. If
    # those two ever disagree the disagreement is surfaced, never smoothed over.
    if payload.get("ok") is not (p.returncode == 0):
        payload = dict(payload)
        payload["contract_warning"] = (f"the CLI exited {p.returncode} with ok="
                                       f"{payload.get('ok')!r}; exit status and ok must agree")
    payload = dict(payload)
    payload["exit_status"] = p.returncode
    payload["argv"] = argv
    return payload


def result(payload: dict) -> ToolResult:
    """The CLI's payload as an MCP result: verbatim, and flagged when it says ok=false.

    Both halves matter. The payload travels as structured content AND as the JSON text
    a text-only host will show, so nothing is lost; and `is_error` mirrors the CLI's
    own verdict, so a host that only looks at the protocol flag still learns that the
    render was refused. What is NOT done here is turning ok=false into an exception:
    that would throw the findings away and leave the agent with "the tool failed",
    which is how a refused export gets mistaken for a successful one.
    """
    return ToolResult(content=json.dumps(payload, indent=2), structured_content=payload,
                      is_error=payload.get("ok") is False)


def _model_args(path: str | None, sheet: str | None = None) -> list[str]:
    if not path or not str(path).strip():
        raise ToolError("no model given: pass `path` — a .yaml/.json model, nested-tree JSON, "
                        "or a .csv/.tsv/.xlsx register, relative to the project root")
    argv = [str(path)]
    if sheet:
        argv += ["--sheet", str(sheet)]
    return argv


def _opt(argv: list[str], flag: str, value: Any) -> None:
    if value is None or value is False or value == "":
        return
    if value is True:
        argv.append(flag)
    else:
        argv += [flag, str(value)]


mcp = FastMCP(name="structchart", version=ENGINE, instructions=INSTRUCTIONS)


@mcp.tool
def lint(path: str, sheet: str | None = None) -> ToolResult:
    """Validate a model and run the FR-15/FR-17 data lints.

    Checks the model against schemas/model.schema.json and reports ownership sums,
    orphans, duplicate ids, dangling footnotes, unlabelled edges and role coherence.
    Nothing is laid out or rendered, so it is instant. `path` may be a YAML or JSON
    model, nested-tree JSON, or a CSV/TSV/XLSX entity register — the format that was
    detected comes back in `format`.

    Returns the CLI's lint payload: ok, model_hash, format, severity and findings.
    ok=false with code lint-errors means the model has error-severity findings.
    """
    return result(run_cli(["lint", *_model_args(path, sheet)], stage="lint"))


@mcp.tool
def create(path: str, out: str | None = None, sheet: str | None = None,
           include_yaml: bool = True) -> ToolResult:
    """Turn any accepted input into a canonical, linted model.

    Reads YAML, canonical JSON, nested-tree JSON (FR-27b) or a CSV/XLSX entity
    register (FR-1c), validates it, lints it, hashes it and serialises it back to
    canonical YAML. Use this to get from a register or a draft into a model the other
    tools accept. With `out` the YAML is written there, relative to the project root.

    Returns ok, format, model_hash, counts, findings and (unless include_yaml is
    false) the canonical YAML text.
    """
    argv = ["create", *_model_args(path, sheet)]
    _opt(argv, "--out", out)
    if not include_yaml:
        argv.append("--no-yaml")
    return result(run_cli(argv, stage="create"))


@mcp.tool
def update(path: str, patch: dict, out: str | None = None, in_place: bool = False,
           include_yaml: bool = True) -> ToolResult:
    """Apply a structural patch to a model and re-lint it.

    `patch` is a mapping: diagram, entities, holdings, groups, overlays, footnotes,
    callouts, collapse, pins, and remove_<list> arrays. Lists are upserted by
    identity (entities/groups/overlays/footnotes by id, holdings by parent+child); a
    field set to null is removed; remove_entities also drops the holdings and
    memberships that referenced the entity, so a patch cannot leave a dangling
    reference behind. The patched model is schema-checked before anything is written.

    Returns model_hash_before, model_hash, what was applied, a change summary and the
    new findings. With `out` or in_place the YAML is written.
    """
    if not isinstance(patch, dict) or not patch:
        raise ToolError("patch must be a non-empty object, e.g. "
                        '{"entities": [{"id": "opco-fr", "jurisdiction": "FR"}]}')
    argv = ["update", *_model_args(path, sheet=None), "--patch-json", json.dumps(patch)]
    _opt(argv, "--out", out)
    if in_place:
        argv.append("--in-place")
    if not include_yaml:
        argv.append("--no-yaml")
    return result(run_cli(argv, stage="update"))


@mcp.tool
def render(path: str, out: str | None = None, geometry_out: str | None = None,
           allow_draft: bool = False, sheet: str | None = None,
           include_svg: bool = False) -> ToolResult:
    """Lay the model out and render the SVG master.

    Runs the R1-R7 geometry assertions and the FR-16 legibility gate: a chart that
    cannot be made legible in its target region is REFUSED with the reasons, exit
    non-zero and ok=false, unless allow_draft is set (then it is watermarked DRAFT).
    A refusal is the correct answer, not a failure to retry — read `findings`.

    Returns ok, out, draft, format, model_hash, compaction, findings and assertions;
    with include_svg the SVG text is read back from `out` into the payload.
    """
    argv = ["render", *_model_args(path, sheet)]
    _opt(argv, "--out", out)
    _opt(argv, "--geometry", geometry_out)
    if allow_draft:
        argv.append("--allow-draft")
    payload = run_cli(argv, stage="render")
    if include_svg and payload.get("ok") and payload.get("out"):
        p = ROOT / str(payload["out"])
        if p.exists():
            payload["svg"] = p.read_text()
    return result(payload)


@mcp.tool
def diff(from_path: str, to_path: str, render: bool = False, out: str | None = None,
         geometry_out: str | None = None, title: str | None = None,
         allow_draft: bool = False) -> ToolResult:
    """Compare two revisions, and optionally render what changed.

    Reports entities added/removed/renamed, ownership percentages changed, holdings
    added/released, attribute changes and group/perimeter membership, with a
    slide-ready change table. Either side may be a model, nested-tree JSON or a
    register. With render=true it also produces the FR-26 diff chart — added
    entities highlighted, removed ghosted, percentages badged "72.4% → 68.1%" — in
    the same geometry contract, and against the same assertions, as any other chart.
    """
    argv = ["diff", "--from", str(from_path), "--to", str(to_path)]
    if render:
        argv.append("--render")
    _opt(argv, "--out", out)
    _opt(argv, "--geometry", geometry_out)
    _opt(argv, "--title", title)
    if allow_draft:
        argv.append("--allow-draft")
    return result(run_cli(argv, stage="diff"))


@mcp.tool
def export(path: str, out: str | None = None, template: str | None = None,
           into: str | None = None, slide: int | None = None,
           allow_draft: bool = False, sheet: str | None = None) -> ToolResult:
    """Export native PowerPoint into a branded template.

    Entities become autoshapes with text frames, connectors are glued cxnSp, groups
    are grouped objects, callouts are autoshapes with a glued leader, nothing is
    rasterised, and the render manifest travels with the deck. Refuses a chart that
    fails the FR-16 gate unless allow_draft. With `into` and `slide` it refreshes the
    tagged chart in an existing deck in place, touching no other slide (FR-22).

    Returns ok, out, the geometry document written beside it, and the exporter's own
    report (shape and connector counts, group name). ok=false carries the exporter's
    stderr and exit status.
    """
    argv = ["export", *_model_args(path, sheet)]
    _opt(argv, "--out", out)
    _opt(argv, "--template", template)
    _opt(argv, "--into", into)
    _opt(argv, "--slide", slide)
    if allow_draft:
        argv.append("--allow-draft")
    return result(run_cli(argv, stage="export"))


TOOL_NAMES = ["lint", "create", "update", "render", "diff", "export"]

if __name__ == "__main__":
    sys.stderr.write(f"structchart MCP server {ENGINE} (FastMCP) on stdio; root {ROOT}; "
                     f"tools: {', '.join(TOOL_NAMES)}\n")
    mcp.run()
