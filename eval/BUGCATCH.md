# Bug-catch rate

How many planted bugs `qa:check` catches, and whether the judge model matters.
Runner: `src/cli/bench.ts` (usage in its header). Bugs: `src/bench/mutate.ts`.

## Run 1 — 2026-12-21: 22 bugs, Jev against Haiku 5.5

DVinyl 9b10b5e, seed 20261221, two bugs of each of 11 kinds, one at a time, sampled by
rule and never picked by hand. A plain HTML comparison, independent of auto-tester,
decides whether a bug changes any of the 37 pages the baseline opens. Each judge records its own baseline.

| | Jev (`jev-1.13.0`) | Haiku 5.5 (effort low) |
|---|---|---|
| Caught, of the 10 bugs that change an opened page | **3** (b11, b12, b21) | **3** (the same) |
| Caught, of all 22 | 3 | 3 |
| False alarms on the 12 bugs that change no opened page | 0 | 0 |
| Page visits | 23 | 33 |
| Requests / tokens, 22 checks | 201 / 205k | 198 / 669k |
| Time, 22 checks | 784 s | 1,064 s |

Token counts are not like for like: different tokenizers, and Haiku ran through the Claude
Code CLI, which adds its own prompt.

**Why the other 7 were missed. No judge answer caused any of them:**

- Not linked to any flow (2): b04 a value computed by a loop in `plugins/lego/constants.ts`;
  b16 a partial included through a computed path (`fields/radio-cards.ejs`).
- Page opened, but the baseline holds nothing about what changed (3): b13 a badge text,
  b14 help texts, b17 a decorative bar.
- Page opened, but the matching check was too loose (2): b19 `a[href$='/collection']` is also
  met by another link; b20 `form[action*="/save-"]` still matches `/save--xmusic`.

**Limits:** 10 visible bugs is a small sample, so 3 of 10 is a rough figure. The three catches
are two HTTP 500 pages and one missing page section, so this set hardly tests judge quality;
the labelled commits in REPORT.md would. The HTML comparison does not see what page scripts
do, or bugs that need a click, a write or missing data (part of the other 12).
