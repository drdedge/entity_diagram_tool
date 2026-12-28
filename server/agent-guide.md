# Drawing ownership charts with structchart

You supply who owns whom. structchart works out the layout, checks it and writes native
PowerPoint. You never place boxes: to change the picture, change the data.

## The loop

1. **create** a model from the user's spreadsheet (`path`), or from `text` you write.
2. **facts** gives every company, owner and percentage back as statements. Compare them with
   the source line by line. Read `findings`: which sheet and percentage column were read,
   and which columns, rows and owners were not.
3. **render** returns a picture. Look at it: is every company there, is the right one at the
   top, do the outlines enclose the right companies? On a large chart, use `focus`.
4. **update** to correct, then repeat 2 and 3.
5. **export**. The file is read back after writing; `verified.ok` must be true.
6. **open_in_app** when the user will want to look or edit. Give them the address. To pick up
   their changes later, use the `app:` name it returned.

A chart too full for its page is refused, with `too-dense`. Call **advise**: it tries larger
paper, grouping and splitting, and gives the `patch` for each option that worked. Tell the user
what each would mean and let them choose. Grouping hides nothing
from facts, diff or a split; verify can only compare what is on the slide, and gives the number
of companies that are not as `not_shown`.

**render** writes a PDF when `out` ends in `.pdf`; `page` picks the paper (slide, a4 to a0).
**export** always makes slides. `split: true` spreads a large group over several, in either.

To refresh a chart inside an existing deck, export with `into`. If that slide holds a different
chart you are told; set `replace_other` only if the user says so.

**verify** compares any deck with its data, for example last quarter's slide with this
quarter's register.

## Rules

- Never make up, round or scale a percentage so that a check passes. If owners add up to 90%
  or 110%, tell the user which figures and ask.
- If the source is unclear about who owns what, say so. Do not guess a parent.
- Keep names exactly as the source has them. `short` is for the card; `name` stays complete.
- What a chart leaves out matters: tell the user about findings you did not resolve.

## A spreadsheet

One row per holding: company, owner, percentage. Useful columns: Company, Parent, Ownership %,
Voting %, Country, Role, Notes. A company with two owners has two rows; an owner at the top
needs no row of its own. If several columns could be the ownership percentage, the current and
direct one is used, or you are asked to name it "Ownership %". `sheet` picks a sheet.

    Company,Parent,Ownership %,Country,Role
    Falcon TopCo Limited,Example Fund IV SCSp,90,GB,
    Falcon TopCo Limited,Management,10,,
    Falcon BidCo Limited,Falcon TopCo Limited,100,GB,Borrower

## A model

    diagram: { title: Project Falcon, as_at: 2026-06-30, source: Company register }
    entities:
      - { id: fund,  name: Example Fund IV SCSp, jurisdiction: LU, tags: [Sponsor] }
      - { id: mgmt,  name: Management, external: true }
      - { id: topco, name: Falcon TopCo Limited, jurisdiction: GB }
      - { id: bidco, name: Falcon BidCo Limited, jurisdiction: GB, tags: [Borrower], footnotes: [1] }
      - { id: opco,  name: Falcon Operations Limited, jurisdiction: GB, tags: [Guarantor] }
    holdings:
      - { parent: fund,  child: topco, pct: 90 }
      - { parent: mgmt,  child: topco, pct: 10 }
      - { parent: topco, child: bidco, pct: 100 }
      - { parent: bidco, child: opco,  pct: 100, voting_pct: 100 }
    groups:                      # a shaded box behind companies
      - { id: restricted, label: Restricted Group, members: [bidco, opco] }
    overlays:                    # a dashed outline round companies
      - { id: guarantors, label: Guarantor Group, members: [bidco, opco] }
    footnotes:
      - { id: 1, text: "Borrower of the €350m term loan." }

- `external: true` marks a third party; a holding with `style: dashed` is drawn dashed.
- `other_holders: "10% held by others"` on a company says why its owners stop short of 100%.
- `diagram.dual_pct: true` shows voting percentages beside economic ones.
- `diagram.effective: <id>` prints the share that company or person holds in every other,
  through all the chains between them. It is worked out; never type one in.
- `status` is active, dormant, proposed, in-liquidation, in-administration or dissolved.
  `number` is the registration number, printed when `diagram.show_numbers` is true.
- `kind` sets the shape: entity, jv, person, trust, branch, sponsor or management.
- `links` are relationships other than ownership, drawn from one party to the other: lender to
  borrower, giver of security to holder, guarantor to the party guaranteed.
  `{ from: topco, to: bidco, type: loan, label: "£25m shareholder loan" }`; `type` is loan,
  security, guarantee or other.
- `callouts: [{ target: opco, text: "To be sold in Q3" }]` puts a note beside a company.
- `collapse: [{ below: opco }]` hides what is under a company and says how many;
  `[{ label: Dormant companies, members: [a, b, c] }]` draws alike companies as one box.
- Companies under the same owner are drawn in the order they are listed.

## A change

    {"holdings": [{"parent": "fund", "child": "topco", "pct": 85}],
     "entities": [{"id": "opco", "jurisdiction": "IE"}],
     "remove_entities": ["old-co"]}

List entries are added, or merged into the one with the same id (for a holding, the same
parent and child; for a link, the same two parties and type). A field set to null is removed.
Every list has a `remove_` of its own: `remove_holdings: [{parent, child}]`, `remove_links:
[{from, to, type}]`, `remove_collapse: ["below:opco"]`, and ids for the rest.
`rename_entities: [{from: old-id, to: new-id}]` changes an id everywhere it is used, and `move_entities:
[{id, before}]` changes the order along a row.
