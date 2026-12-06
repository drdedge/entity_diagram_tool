#!/usr/bin/env python3
"""FR-1c XLSX reader for src/import/register.mjs.

Deliberately not a Node dependency: openpyxl is already in the toolchain for the
PPTX side, and adding an XLSX parser to the runtime dependency tree would widen
the NFR-1 licence surface for one input format. This helper does nothing but
flatten one worksheet to JSON rows; every register rule lives in register.mjs so
CSV and XLSX cannot drift apart.

Cells are emitted as strings. Dates become ISO-8601 (a register that carries an
`as at` date must hash the same whether it arrived as text or as a date serial),
integral floats lose the trailing `.0` (openpyxl reads 90 as 90.0, and "90.0%"
must not become a different model from "90%"), and merged cells are unmerged
downward so a "Restricted Group" cell spanning five rows lands on all five.

Usage: xlsx_rows.py --file register.xlsx [--sheet Name]
Prints {"sheet": str, "sheets": [str], "rows": [[str, ...], ...]}.
"""
import argparse
import datetime
import json
import sys


def scalar(v):
    if v is None:
        return ""
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, (datetime.datetime, datetime.date)):
        if isinstance(v, datetime.datetime) and (v.hour or v.minute or v.second):
            return v.isoformat(sep=" ")
        return (v.date() if isinstance(v, datetime.datetime) else v).isoformat()
    if isinstance(v, float):
        if v == int(v):
            return str(int(v))
        # 15 significant digits: enough for a percentage, short of float noise
        return repr(round(v, 10))
    return str(v)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--file", required=True)
    ap.add_argument("--sheet")
    args = ap.parse_args()

    try:
        from openpyxl import load_workbook
    except ImportError:
        print("openpyxl is required for XLSX register import (pip install openpyxl)", file=sys.stderr)
        sys.exit(3)

    wb = load_workbook(args.file, data_only=True, read_only=False)
    names = list(wb.sheetnames)
    if args.sheet:
        if args.sheet not in names:
            print(f"sheet {args.sheet!r} not found; sheets are {names}", file=sys.stderr)
            sys.exit(4)
        ws = wb[args.sheet]
    else:
        ws = wb[names[0]]

    rows = [[scalar(c) for c in r] for r in ws.iter_rows(values_only=True)]

    # A merged cell holds its value only in the top-left member; fill the rest so
    # a label spanning a run of rows applies to every row in the run.
    for rng in list(getattr(ws, "merged_cells", []).ranges if hasattr(ws, "merged_cells") else []):
        r0, c0, r1, c1 = rng.min_row, rng.min_col, rng.max_row, rng.max_col
        if r0 - 1 >= len(rows) or c0 - 1 >= len(rows[r0 - 1]):
            continue
        val = rows[r0 - 1][c0 - 1]
        if val == "":
            continue
        for r in range(r0 - 1, min(r1, len(rows))):
            while len(rows[r]) < c1:
                rows[r].append("")
            for c in range(c0 - 1, c1):
                if rows[r][c] == "":
                    rows[r][c] = val

    # Trim wholly empty trailing rows/columns openpyxl invents from formatting.
    while rows and all(c == "" for c in rows[-1]):
        rows.pop()
    width = max((len(r) for r in rows), default=0)
    keep = [c for c in range(width) if any(c < len(r) and r[c] != "" for r in rows)]
    last = (keep[-1] + 1) if keep else 0
    rows = [r[:last] for r in rows]

    print(json.dumps({"sheet": ws.title, "sheets": names, "rows": rows}))


if __name__ == "__main__":
    main()
