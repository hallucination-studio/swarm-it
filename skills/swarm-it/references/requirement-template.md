# `swarm-it` Open-Ended Requirement Template (Outcome Brief)

Use this template whenever passing a non-trivial task to `swarm-it start --requirement-file <path>`.

> **Core rule**: Hand `swarm-it` the **problem, raw evidence, desired outcome, hard invariants, and an objective verification command** — **NOT** your pre-baked solution. Calling agents must avoid reading dozens of files to invent line-level edit checklists before launch; doing so collapses `OR` tournaments into duplicate implementations, anchors every worker onto one hypothesis, and wastes `swarm-it`'s exploration and fission engine.

---

## Reusable Template (Copy & Fill)

```markdown
# <Short outcome-oriented title>

## Goal & Desired Outcome
<State WHAT outcome must be true and WHY it matters in 2-5 sentences.
Quote or preserve the user's original intent verbatim where helpful.
Do NOT prescribe HOW to implement it.>

## Current State & Observed Evidence
- Repo: `<absolute-path>` (optional ref/commit: `<sha-or-branch>`)
- Observed symptom / current baseline: <raw logs, failing command + exit code, metrics, issue link, or user quote>
- Known prior attempts / ruled-out dead ends (if any): <factual outcomes only, not guesses>

## Hard Invariants & Non-Goals
- Must stay true:
  - <public API / schema / CLI / security / backward-compatibility boundary>
  - <tests or behaviors that must NOT be weakened or bypassed>
- Explicitly NOT required / no preset constraints:
  - No preset solution, architecture, file list, or line-level edit plan.
  - No artificial metric quotas (e.g. arbitrary LOC targets) unless the user explicitly required them.
- Out of scope: <real user-stated exclusions only; omit if none>

## Freedom to Explore
You have full freedom to inspect the repository from first principles, challenge existing assumptions,
compare competing designs, and delete, replace, or reorganize code if a simpler or higher-performing
solution satisfies the goal and invariants.

## Verification Oracle
- Command (`-v`): `<fast deterministic command that exits 0 iff acceptable>`
- Additional acceptance evidence expected in summary:
  - <e.g., before/after benchmark numbers, repro output, edge cases verified>

## User-Specified Constraints (Optional)
- <ONLY include constraints explicitly stated by the user. Delete this section if none.>
```

---

## Bad vs Good Example (Anti-Anchoring)

### Bad — Prescriptive Patch Script (Do NOT Do This)
```markdown
## Exact Changes Required (Only These Files)
1. In `src/events.ts`: delete `classifyReviewTier` and remove `reviewTier` from `formatPrompt`.
2. In `src/ledger.ts` line ~465: change `'未发出'` -> `'NOT_SENT'`.
3. In `src/store.ts` line ~180: change `'已匹配'` -> `'WATCH_MATCHED'`.
4. Do not touch `src/contracts.ts` or any other file.
```
Why this hurts performance:
- The caller burned upfront context doing serial exploration and locked `swarm-it` into one hypothesis.
- Every `OR` contender implements the exact same edit, neutralizing heterogeneous model diversity and falsification.
- Root-cause bugs or simpler cross-cutting deletions outside the caller's list stay untouched.

### Good — Open-Ended Outcome Brief
```markdown
# Eliminate core-layer heuristics and non-machine prose while preserving safety gates

## Goal & Desired Outcome
Align the core runtime with its stated design principles (see `design.md` and `AGENTS.md`):
remove domain heuristics and human-language prose embedded in core control/ledger paths,
and make default allowlists fail-closed without breaking existing verified flows.

## Current State & Observed Evidence
- Repo: `/path/to/repo` (`main` at `<sha>`)
- `npm run lint:guard` currently reports existing debt waivers tracked in `docs/KERNEL_WAIVERS.md`.

## Hard Invariants & Non-Goals
- Must stay true: protected-branch safety checks, independent approval verification, and `npm run check` exit `0`.
- No preset file list or line-level edit checklist — solve from first principles using the guard rules and tests.
- Do not weaken guards or add new waivers.

## Freedom to Explore
Inspect any relevant module, remove obsolete abstractions end-to-end, and update corresponding tests/docs.

## Verification Oracle
- Command (`-v`): `npm run check`
- Summary must report: which waivers/violations were resolved, remaining risks, and exact check output.
```

---

## Quick Mode Selection Presets

| Task Type | Recommended Mode | Tip |
| :--- | :--- | :--- |
| **Open-ended refactor / simplification / architecture** | `-m or` (or `-m auto`) | Omit `--apply`; inspect `swarm-it status` / `diff --stat` across contenders before applying |
| **Hard bug / production failure / perf optimization** | `-m or` | Put the failing repro or benchmark in `-v`; print `throughput=<number>` for 0s Oracle ranking |
| **Unclear scope / mixed task** | `-m auto` | Let Gate 0 inspect repo footprint & pick `SINGLE_DIRECT`, `TEAM_OR`, or `TEAM_AND` |
| **Explicit multi-module / skeleton build** | `-m auto` or `-m and` | State subsystem goals & contracts, **not** line-level patches inside each module |

---

## 5-Second Pre-Launch Check

1. Did I preserve the user's actual goal instead of rewriting it into my own solution?
2. Did I remove speculative file lists, line numbers, and "only touch X" instructions that the user didn't ask for?
3. Are all real invariants (APIs, safety boundaries, user exclusions) clearly separated from preferences?
4. Is `-v` a real, fast, deterministic command (not `echo ok`)?
5. Am I leaving `--cli` / `--workers` open (heterogeneous pool) unless the user asked to pin a CLI?
