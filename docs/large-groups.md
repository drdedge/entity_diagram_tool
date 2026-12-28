# Large groups

How many companies one page can hold, what to do beyond that, and what happens with thousands.
The app works this out for each chart: **Make it fit…** in the *Design* panel, `advise` on the
command line, and the agents' tool of the same name all try the options and offer the ones that
came out readable.

## What a page holds

A page counts as readable when company names print at 7pt or more and nothing on it prints
below 5pt. `npm run scale` draws generated groups of rising size until they stop being so.
These are the largest that passed, for three groups of different shape:

| Page (landscape) | Companies |
| --- | --- |
| PowerPoint slide | 45 to 49 |
| A4 | 52 to 56 |
| A3 | 91 to 105 |
| A2 | 214 to 240 |
| A1 | 408 to 450 |
| A0 | 760 to 852 |

They are plain ownership trees, which can be listed in columns. Group boxes, guarantor outlines,
companies with several owners and long names all take more room: the 44-company example in
`samples/large-group.yaml` has all of them, and needs A2. So treat the table as the most to hope
for, and ask for advice on the chart itself.

## What to do, by size

| Companies | Recommendation |
| --- | --- |
| Up to about 30 | One slide, as a tree. |
| 30 to 50 | One slide. It is drawn in columns when a tree would be too small. |
| 50 to 100 | One A3 page as a PDF. For a slide, group the smaller branches. |
| 100 to 250 | Split it: an overview, and a slide for each part. Or one A2 page. |
| 250 to 850 | For a meeting, group branches onto A3. For a wall, A1 or A0. |
| More | No single sheet up to A0 holds every company. Group onto A3 for the overall picture, and split for the detail. |

**Grouping** draws everything below a company as one line in its box ("+ 42 companies below"),
or several alike companies as one box ("8 companies"). Nothing leaves the chart: checks,
comparisons and a split still cover every company. Checking a finished deck can only cover what
is on its slides, so it says how many companies were grouped. If a hidden company has a role, a
status, a footnote or other holders, the chart says so under its checks. The smallest branches go first, and
what is kept visible is the top of the group. A company that also has an owner or a holding
elsewhere on the chart is never hidden, because that would hide the link.

**Splitting** makes an overview and then a page for each part, and each company that continues
on another page says which one.

## Thousands of companies

| | 1,000 | 3,000 | 5,000 |
| --- | --- | --- | --- |
| Import and draw in the browser | 1.4 s | 3.8 s | 6.6 s |
| Work out what would fit | 1.7 s | 2.8 s | 5.8 s |
| Boxes on A3 once grouped | 169 | 85 | 139 |
| Slides if split | 68 | 208 | 346 |

One run on a four-core Linux machine in December 2026, with a regular tree; the numbers of
boxes and slides depend on the shape of the group. A chart can have up to 6,000 companies
and 12,000 holdings.

Beyond a few hundred companies the chart is best used as a database with pictures: keep every
company in it, group for the page you need, and print the split version as an appendix.
