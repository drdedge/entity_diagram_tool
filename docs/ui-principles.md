# How much a screen may show

People come here with a deadline and have not used it before. These limits keep each screen
to what they need next. How it is drawn is under [Look](#look), below. The numbers in **bold** are our own judgement, set below what the
research says people cope with; no study gives them. `test/web.e2e.mjs` holds the start
screen and the resting side panel to them.

| Limit | Why |
| --- | --- |
| **One** filled button on a screen or in a dialog. | GOV.UK: [avoid several default buttons on a page](https://design-system.service.gov.uk/components/button/). |
| At most **four** tabs, and **four** ways to begin. A longer set of values goes in a list. | People hold [about four things in mind](https://www.cambridge.org/core/journals/behavioral-and-brain-sciences/article/magical-number-4-in-shortterm-memory-a-reconsideration-of-mental-storage-capacity/44023F1147D4A1D44BDC0AD226838496) at once. That is about memory, not menus, so it is a guide and not a law. |
| Under **60** words on the start screen before there are charts; under **60** in a panel at rest. | On an average visit people read [at most 28% of the words](https://www.nngroup.com/articles/how-little-do-users-read/), and half of them only on pages of 111 words or fewer. |
| No sentence explaining how a panel works. | GOV.UK: needing to explain the interface is [a sign something has gone wrong](https://www.gov.uk/service-manual/design/writing-for-user-interfaces). |
| Help appears when it is needed (while typing, after an action, beside an error), then goes. | In a [test of 70 people](https://www.nngroup.com/articles/mobile-tutorials/), reading a tutorial first did not make them faster or more successful. |
| What is used often is in view. The rest is **one** fold or menu away, never two. | Designs [beyond two levels](https://www.nngroup.com/articles/progressive-disclosure/) are usually hard to use. |
| What can be undone is done at once, with **Undo** beside it. Only what cannot be undone, or would replace someone's work, is asked about first. | People [stop reading questions](https://www.nngroup.com/articles/confirmation-dialog/) that they are asked every time. |
| A fold is named after what is in it, and lists what has been changed inside. | Its label must [say what people will find](https://www.nngroup.com/articles/progressive-disclosure/). |
| One title and at most **four** headings under it in a panel at rest, **five** for a company with a footnote. | Our judgement: more than that and the headings compete with the fields. |
| Text has 4.5:1 contrast; field borders and icons 3:1; targets are 24 by 24 pixels. | WCAG 2.2 AA: [text](https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html), [controls](https://www.w3.org/WAI/WCAG22/Understanding/non-text-contrast.html), [targets](https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html). |

Never hidden, whatever the count: an error and its fix, why a download is blocked, whether
work is saved, and the words on a button. An icon stands alone only for undo, redo, close,
delete, move, zoom and the like, and always has a name for screen readers.

Miller's "seven, plus or minus two" is not used. It is about recall, and
[menus are read, not remembered](https://www.nngroup.com/articles/short-term-memory-and-web-usability/).
Nor is Hick's law, whose use for screens like these is
[disputed](https://archivesic.ccsd.cnrs.fr/INFRES/hal-02867301v1).

Data does not count towards these limits: a company with twenty subsidiaries lists twenty,
and the list of charts shows what is in each of them.

## Look

It is a tool for people who read tables all day, so it is dense, plain and exact.

- **Measures** are multiples of 4: rows of 28 and 48, gaps of 8 and 16. A control is 28 high,
  or 24 inside a row; on a phone they are 36 or more.
- **Type** is 13px. Labels are 12px and a page's name is 15px. What matters is said with weight
  and contrast, not size.
- **A label stands beside its field**, so that a panel reads as a list of properties. A label
  too long for that goes above.
- **Rules divide, boxes do not.** A section starts with a line across the panel. Only what
  floats over the page (a menu, a dialog, the bar for a selection) has a shadow.
- **Colour means something**: what is selected, the one thing to press first, a role on the
  chart, or something wrong. Names that can be pressed are in ink and turn blue under the pointer.
- **A count stands beside what it counts**, as a plain number: folders, tabs, sections.
- **A bar is there to be used.** Roles and countries in the side panel select their companies;
  *1 to fix* in the list of charts opens that chart at the problem.
