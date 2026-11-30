# Sizing a loop run's review

Measurement, 2026-11-29, for JCAB-748. Does the size of a run's change predict what its review
finds, and where should a run stop offering frontier review?

## Answer

Size predicts findings. Over the 31 runs below, the rank correlation (Spearman) of changed lines
with findings filed by the review is 0.81, of files with findings 0.69, and of lines with p0/p1
findings 0.51. Size is not alone in those figures: the tier, the number of lenses and the
project all moved with it, and the table cannot separate them. Lens cost follows lines too (0.82 over the 25 runs whose review sessions were
priced). So the run sizes its change before triage, with these thresholds
(`extensions/loop/src/review.ts`, `Review.size`):

| Size | Lines | Files | Review |
| --- | --- | --- | --- |
| small | under 150 | 15 or fewer | no triage; every lens in one session on the run's model |
| medium | under 400 | any | triage, frontier not offered |
| large | 400 or more | any | triage as before |

Lines lead because files alone mislead: JKAB-20 changed 4 files and its review filed three p0/p1
findings. A file count over 15 keeps a change from small and does nothing else.

By lines alone:

- **Under 150 lines** (11 runs): every review filed something, 1 to 3 findings. One run of the
  11 had a p0/p1 (JPAT-61, on the run's model). None ran at frontier. JCAB-468 is among them by
  lines; its reopen and red gate raise it to medium in the Sized now column.
- **150 to 399 lines** (7 runs): 2 runs had p0/p1 findings (JCAB-670, JCAB-496), both found
  without frontier. One run here had a frontier group (JCAB-467, lens cost 3.19); its 6
  findings had no p0/p1.
- **400 lines or more** (13 runs): 9 runs had p0/p1 findings. 9 of the 13 had a
  frontier group, and every frontier session over $5 is in this band.

## What the table does not show

- **Withholding frontier on medium is not tested by the data.** Only one medium run had frontier,
  so the table cannot say what frontier would have found on the others. The line sits at 400
  rather than higher because JKAB-20 (555 lines) and JCAB-669 (491) both had p0/p1 findings at
  frontier, and nothing here says balanced would have found them.
- **The thresholds barely touch the expensive sessions on this history.** Every frontier lens
  session above $5 is on a change of 491 lines or more, which stays large. On these runs the
  sizes would have dropped the small runs' 10 triage sessions (1.02 across the 8 that were
  priced) and JCAB-467's frontier group. Whether frontier is worth its cost on large changes is the open
  question: JCAB-444 and JCAB-445, over 1000 lines each at balanced or the run's model, filed 12
  and 7 findings with one p0/p1 each; the frontier runs of that size filed 5 to 21. The lenses,
  projects and harnesses differ, so this is a lead, not a result.
- **The hard-work signals cannot be validated.** Five runs had any (the Before review column),
  and their reopens include merge conflicts (JCAB-724's two). Four of the five are large by
  lines already. The code raises a size by one step on them because the brief asks for it, not
  because this table supports it.
- **Done mostly means the fixer closed it.** A finding a human kept as real would be closed done
  rather than cancelled, but the fixer closes what it fixes as done, so the Done column is
  mostly the fixer's verdict. Across the 31 runs, 141 review findings are done, 7 cancelled and
  17 still open.

## Method

- **Runs.** The 40 run directories under `~/.kabane/loops` on the maintainer's device, read
  only. 8 never started a lens session (stopped before review) and are left out: JCAB-505
  `mwjvapqt`, JCAB-521 `mwkpn9v7`, JCAB-706 `mwzaawep`, JKAB-14 `mwwgs4x8`, JPAT-5 `mwoo6xs9`
  and JPAT-72's three runs. JCAB-627 `mwpknsds` is listed but left out of every figure: it
  stopped during its review with nothing filed, on a 16384-line diff. That leaves 31.
- **Diff.** `git diff --numstat` in the run's project, from `base.sha` to the commit the review
  read: the fixer's `head` when the run had a fixer, else the last checkpoint before the first
  review session. Every one of the 32 still resolved; none was dropped for a missing diff.
  JTOK-44's own triage reason says its base diff includes upstream changes, so its line count
  overstates the run's work. JCAB-706 `mwzgfp92` and JPAT-5 `mwoq5rmw` resumed an earlier run's
  worktree; their diff is from the first run's base, which is what their review read.
- **Cost.** `usage[sessionId].cost.amount` of each claim, summed by kind: the triage claim, the
  lens claims, the recheck claims. A dash means a session in that set carried no price: codex
  sessions report none.
- **Findings.** `kabane_add` calls tagged `finding` made by a lens session (rechecks left out),
  read from `events.jsonl`; p0/p1 is the priority tag on the call. Their state today comes from
  `kabane show <id> --json`.
- **Before review.** `reopened`, `continuation` and `gate_failed` events before the first review
  session. The code reads the run record instead: a subtask claimed again after a session of
  its that did not end `interrupted`, a continuation used, a gate that failed with an exit code.
  So a run's raise can differ from this column.
- **Sized now** is what `Review.size` gives these runs today, the signals included, without
  `loop.review.risky`.

## The runs

| Run | Lines | Files | Before review | Plan tiers | Triage $ | Lens $ | Recheck $ | Findings | p0/p1 | Done | Cancelled | Open | Sized now |
| --- | ---: | ---: | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| JCAB-552 `mwlcvngp` | 18 | 5 |  | balanced | 0.13 | 0.71 | 0.33 | 2 | 0 | 2 | 0 | 0 | small |
| JCAB-475 `mwjqmitj` | 24 | 4 |  | balanced | 0.11 | 0.42 | 0.68 | 2 | 0 | 2 | 0 | 0 | small |
| JKAB-14 `mwwgt9r2` | 36 | 1 |  | balanced | 0.15 | 1.00 | 1.11 | 3 | 0 | 2 | 0 | 1 | small |
| JCAB-453 `mwju5w9z` | 59 | 4 |  | balanced | 0.13 | 0.74 | 0.47 | 1 | 0 | 1 | 0 | 0 | small |
| JPAT-67 `mwowutcf` | 75 | 4 |  | run | — | — | — | 2 | 0 | 2 | 0 | 0 | small |
| JCAB-468 `mwjnt6nu` | 78 | 4 | 1 reopened, 1 red gate | balanced | 0.12 | 0.83 | 0.37 | 1 | 0 | 1 | 0 | 0 | medium |
| JPAT-61 `mwow49s6` | 110 | 9 |  | run | — | — | — | 3 | 3 | 3 | 0 | 0 | small |
| JCAB-484 `mwjt2uk1` | 118 | 9 |  | run | 0.12 | 1.34 | 0.49 | 2 | 0 | 2 | 0 | 0 | small |
| JCAB-505 `mwjvo1ow` | 122 | 7 |  | balanced | 0.12 | 1.03 | 0.35 | 3 | 0 | 1 | 2 | 0 | small |
| JCAB-497 `mwjwkfwd` | 124 | 8 |  | balanced | 0.12 | 0.82 | 1.20 | 3 | 0 | 3 | 0 | 0 | small |
| JCAB-534 `mwpjub09` | 134 | 15 |  | run | 0.14 | 1.11 | 0.51 | 2 | 0 | 2 | 0 | 0 | small |
| JCAB-462 `mwjnpdml` | 165 | 4 |  | run | 0.12 | 0.89 | 0.86 | 3 | 0 | 2 | 1 | 0 | medium |
| JCAB-512 `mwjxndso` | 211 | 8 |  | balanced | 0.12 | 0.92 | 0.34 | 2 | 0 | 1 | 0 | 1 | medium |
| JCAB-670 `mwvf6epq` | 217 | 4 |  | run | — | — | — | 3 | 3 | 3 | 0 | 0 | medium |
| JCAB-483 `mwjrr68d` | 235 | 6 |  | balanced | 0.12 | 0.90 | no session | 1 | 0 | 1 | 0 | 0 | medium |
| JCAB-485 `mwjqw8n4` | 257 | 5 |  | balanced | 0.12 | 0.67 | 0.75 | 2 | 0 | 2 | 0 | 0 | medium |
| JCAB-467 `mwjqivei` | 282 | 9 |  | frontier/balanced | 0.14 | 3.19 | 1.50 | 6 | 0 | 6 | 0 | 0 | medium |
| JCAB-496 `mwjt2uyw` | 369 | 10 |  | balanced | 0.12 | 1.43 | 1.69 | 3 | 1 | 3 | 0 | 0 | medium |
| JCAB-669 `mwvfgwoh` | 491 | 14 |  | frontier | 0.21 | 5.20 | no session | 7 | 1 | 6 | 0 | 1 | large |
| JCAB-460 `mwjn1gby` | 497 | 9 |  | run/fast | 0.13 | 1.21 | 0.50 | 4 | 1 | 4 | 0 | 0 | large |
| JKAB-20 `mx0unerv` | 555 | 4 |  | frontier | 0.14 | 10.72 | no session | 10 | 3 | 0 | 0 | 10 | large |
| JCAB-515 `mwk05xga` | 621 | 17 |  | balanced | 0.15 | 1.38 | 1.55 | 3 | 0 | 3 | 0 | 0 | large |
| JCAB-445 `mwjozrg0` | 1026 | 10 |  | balanced/fast | 0.14 | 1.83 | 1.49 | 7 | 1 | 5 | 2 | 0 | large |
| JCAB-724 `mx0ljlp3` | 1205 | 57 | 2 reopened | frontier/balanced | 0.15 | 10.65 | 2.79 | 13 | 0 | 12 | 1 | 0 | large |
| JCAB-444 `mwjlahup` | 2113 | 25 |  | run/run/run/run/fast | 0.15 | 4.82 | 2.59 | 12 | 1 | 11 | 1 | 0 | large |
| JPAT-12 `mworxl8t` | 2265 | 48 | 1 reopened | frontier | — | — | — | 10 | 5 | 10 | 0 | 0 | large |
| JCAB-706 `mwzgfp92` | 2402 | 72 | 1 continued | frontier/balanced | 0.18 | 9.48 | 4.23 | 11 | 0 | 11 | 0 | 0 | large |
| JCAB-521 `mwkpqbyd` | 2517 | 40 |  | frontier | — | — | — | 5 | 3 | 5 | 0 | 0 | large |
| JCAB-585 `mwodonop` | 2637 | 70 | 1 reopened, 1 continued, 1 red gate | frontier/balanced/balanced | 0.17 | 7.84 | 3.05 | 10 | 1 | 9 | 0 | 1 | large |
| JTOK-44 `mwyfakf2` | 2918 | 71 |  | frontier | 0.16 | 6.07 | no session | 8 | 0 | 5 | 0 | 3 | large |
| JPAT-5 `mwoq5rmw` | 3345 | 74 |  | frontier/run | — | — | — | 21 | 12 | 21 | 0 | 0 | large |
| JCAB-627 `mwpknsds` | 16384 | 493 |  | frontier/frontier/balanced | 0.18 | 2.18 | no session | 0 | 0 | 0 | 0 | 0 | left out |

