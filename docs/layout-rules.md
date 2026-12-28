# Layout rules

How a chart is arranged, and what it will never do. The order matters: when two rules
pull in different directions, the earlier one wins.

## Arrangement

1. **Owners are above what they own.** Lines run straight down or straight across.
2. **Containers and outlines are true.** A company is inside one only if it is a member.
   Members are kept together, and an outline parts into two before it closes round an outsider.
3. **As few crossings as possible.** Where two lines must cross, one hops over the other.
4. **Your order is kept.** Siblings run left to right in the order they were entered. They
   move only to avoid a crossing or to keep a container or outline together, never just to
   save width.
5. **One generation per row.** A row is stacked only when the names would otherwise be too small.
6. **Owners are centred over their companies.** Companies with several owners sit between
   them, and share the space evenly when there is not enough of it.
7. **Small edits stay small.** Renaming a company or changing a percentage does not move
   other companies about.

A pin or a layout setting you choose overrides rules 4 to 6.

When a tree would print too small, the lower levels are listed in columns under their owners
instead. That keeps rules 1 and 4 and gives up rule 6. A company can appear in only one column,
so its other owners are named in its box. Containers and outlines cannot be drawn round a
column, so a chart that has them stays a tree unless you choose *Columns*. How much each page
holds, and what to do beyond that: [large-groups.md](large-groups.md).

## Spacing

Every pair of things that can be drawn has a row in one table, `RULES` in
[`src/core/layout/clearance.mjs`](../src/core/layout/clearance.mjs). Each row has two distances:

- **touch**: closer than this and something is hidden or misread. The chart is refused if it
  could mislead (a line through a company, a percentage on another percentage), and has a
  warning otherwise.
- **near**: closer than this looks cramped. The layout avoids it where it can.

Strokes may cross at right angles, but may not run along each other.

| Item | How it finds its place |
| --- | --- |
| Outline | One ring per connected group of members. Rings that share members nest. Two that would look the same get different dashes. |
| Outline name | Beside its own ring, clear of everything. Smaller if need be, and left to the legend if there is no room. |
| Container heading | Beside the line that comes in at the top. The container widens to fit it. |
| Percentage | Beside its own line, or on the edge of the box, clear of the company's name. |
| Note | Beside its company if there is room. Otherwise its connector takes the route with the fewest crossings. |
| Loan or security | Through the clear space between boxes, on the route with the fewest crossings. Its words sit on its own line. |
| Bracket | Clear of the edge of any container it reaches past. |

## Changing the layout

`npm run audit` draws every sample and fixture and 600 generated groups, and lists anything
that touches, is cramped or is refused. `npm test` includes a smaller run that fails if
anything touches. To see groups the layout has not been tuned on:

```bash
node test/audit.mjs 600 --from 50000
```

If you draw a new kind of item, add it to `inventory()` and give it a row for each kind it can
meet. A test fails if a pair is missing.
