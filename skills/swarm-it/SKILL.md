---
name: swarm-it
description: >-
  Install, bootstrap, and invoke swarm-it — the CLI-first AND-OR Frontier multi-agent
  engine with stateless pulses, heterogeneous CLIs, deterministic external Oracles,
  and an optional local Web Console. Activate when the user asks to install,
  configure, or run swarm-it, delegate open-ended engineering/optimization/debugging
  tasks to parallel OR tournaments or AND contract-fission builds, inspect run
  history/diffs, or apply verified branches.
---

# `swarm-it` Skill — Open-Ended Frontier Delegation

`swarm-it` orchestrates heterogeneous coding CLIs (`codex`, `agy`, `dsh`, `pi`) as **stateless ephemeral pulses** over an **AND-OR Frontier Graph**, verified by **External Deterministic Oracles** and persisted to `~/.swarm-it/local.sqlite` for CLI and optional **Web Console** (`http://127.0.0.1:4318`) inspection.

**Never call `--help` speculatively** — every flag below is pre-verified.

---

## 0. Anti-Anchoring Rule (Read Before Every `swarm-it start`)

**Pass open-ended Outcome Briefs — NEVER preset answers.**

External coding agents often weaken `swarm-it` by reading dozens of files first, deciding a single architecture/patch in advance, and handing `swarm-it` a rigid line-by-line edit checklist. That wastes upfront tokens, defeats Gate 0, and collapses `OR` tournaments into duplicate workers implementing the same pre-baked guess.

**Before calling `swarm-it start`:**
- **DO**:
  - Confirm repo path (`-C`), grab raw observed facts/logs/repro/issue links, and find the repo's real deterministic check/test command (`-v`).
  - Preserve the user's actual intent and **only** the hard invariants / exclusions the user explicitly cares about.
  - Draft multi-line briefs with [`references/requirement-template.md`](./references/requirement-template.md) and pass them via `--requirement-file <path>`.
  - Let `swarm-it` run **heterogeneously** (omit `--cli` unless the user asks to pin one).
- **DO NOT**:
  - Pre-solve the task or do deep serial code reading before launching `swarm-it`.
  - Inject speculative file lists, line numbers, helper names, or `"only edit X"` restrictions that the user did not mandate.
  - Add artificial metric targets (e.g. arbitrary LOC reduction quotas) unless explicitly requested.
  - Force `-m and` on brownfield, design, simplification, or debugging tasks just to look parallel — prefer `-m auto` or `-m or`.
  - Pass `--apply` blindly on open-ended `-m or` / high-impact tasks; review `swarm-it diff [run-id] --stat` first (use `--apply` only when the user explicitly asked for auto-patching and `-v` is a strong Oracle).

---

## 1. Zero-to-One Setup (Only When Missing)

If `command -v swarm-it` fails or `swarm-it doctor --json` shows the daemon/CLI is unconfigured:

```bash
# Link binaries + start shared daemon (pass --target <dsh|codex|anti|agents> to avoid installing unwanted host skills):
swarm-it setup --target anti

# Or bootstrap directly from a local checkout:
bash "<SKILL_DIR>/scripts/bootstrap.sh" --target anti
```

> Note: Plain `swarm-it setup` (without `--target`) installs skills to **all** targets (`dsh`, `codex`, `anti`, `agents`). Always pass `--target` if the user only keeps specific host skills.

Verify readiness:

```bash
swarm-it doctor --json
```

---

## 2. Mode Selection (Default to Open Exploration)

| Task Profile | Flag | Why |
| :--- | :--- | :--- |
| **Default / mixed / unclear scope** | `-m auto` (or omit `-m`) | Gate 0 scans repo footprint and picks `SINGLE_DIRECT`, `TEAM_OR`, or `TEAM_AND`. |
| **Open-ended refactor, simplification, architecture, hard bug, perf** | `-m or` | Fans out `K` blind competing contenders across orthogonal lenses & CLIs; external Oracle + cross-testing picks the strongest design. |
| **Multi-module / skeleton build with clear subsystem scope** | `-m and` | Compiles a frozen interface contract (`t0`), splits disjoint slices in parallel worktrees, merges bottom-up, and runs the integration Oracle. |
| **Tiny single-slice task** | `-m leaf` | Runs one isolated worktree pulse gated by external Oracle + Loop Circuit Breaker (auto-escalates `LEAF -> OR` if stuck). |

> **Dirty Working Trees Supported**: Uncommitted edits are snapshotted via an isolated `GIT_INDEX_FILE` (`swarm-base/<run>`) without mutating `.git/index` or `HEAD`.

---

## 3. Standard CLI Workflow (Open Brief → Oracle → Review → Apply)

### A. Launch a Run (Recommended: `--requirement-file`)

1. Write a concise Outcome Brief to `/tmp/swarm-req.md` using [`references/requirement-template.md`](./references/requirement-template.md).
2. Run (auto-starts daemon if stopped):

```bash
swarm-it start \
  -C /absolute/path/to/repo \
  -t "Short outcome-oriented title" \
  -m auto \
  -v "pnpm test" \
  --requirement-file /tmp/swarm-req.md \
  --wait \
  --json
```

For explicit open-ended design / optimization / root-cause tournaments:

```bash
swarm-it start \
  -C /absolute/path/to/repo \
  -t "Open-ended optimization / root-cause title" \
  -m or \
  -k 3 \
  -v "pnpm test" \
  --requirement-file /tmp/swarm-req.md \
  --wait \
  --json
```

Key verified flags:
- `-r, --requirement <text>` / positional / `-` (stdin) / `--requirement-file <path>`
- `-m, --mode <auto|or|and|leaf>` (default: `auto` via Gate 0)
- `-k, --candidates <n>`: OR contenders (default: `3`)
- `-n, --concurrency <n>`: Max parallel pulses (default: `4`)
- `-v, --verify-cmd <command>`: Fast, deterministic external Oracle command
- `--cli <codex|agy|dsh|pi|generic>` / `--workers <c1,c2,...>`: Optional override (omit by default for heterogeneous diversity)
- `--max-tools <n>`: Tool-call budget per pulse (default: `60`)
- `--no-hedging`: Disable speculative straggler hedging
- `--human-approval`: Pause OR adjudication at `AWAITING_HUMAN` for selection in Web Console or `swarm-it adjudicate`
- `-w, --wait, --watch`: Stream progress until completion / `AWAITING_HUMAN`
- `--json`: Emit compact agent-friendly summary JSON (`run`, `winner`, `oracle`, `changedFiles`, `proposals`, `nodes`, `nextSteps`) — pass `--full` only when you need the raw `RunDetailResponse`
- `--apply`: Auto-apply verified branch when `COMPLETED` (implies `--wait`; use only when explicitly desired)
- `--timeout-sec <sec>`: Wait timeout (default: `1800`)

### B. Inspect Results, Diffs & Logs (Before Applying)

Omitting `[run-id]` targets the latest run for the current repository; 8-char prefixes work too:

```bash
swarm-it list                          # or: swarm-it list --here --json
swarm-it status [run-id]               # Frontier tree, proposals, Falsification Ledger, Oracle (--json supported)
swarm-it watch [run-id]                # Follow live events on an active background run
swarm-it logs [run-id] [--member <id-or-name>]
swarm-it diff [run-id] --stat          # Review changed files before touching workspace
swarm-it diff [run-id]                 # Review full unified diff
swarm-it apply [run-id]                # Apply verified branch / 3-way patch onto workspace
swarm-it cancel [run-id]               # Cancel an active run
```

When `--human-approval` pauses an `OR` node at `AWAITING_HUMAN`:

```bash
swarm-it adjudicate --run-id <run-id> --node-id <or-node-id> --winner <proposal-id> --rationale "<evidence>"
```

### C. Open Optional Web Console

```bash
swarm-it ui
```

(Ensures the local daemon is running and opens `http://127.0.0.1:4318` in your default browser; pass `--no-open` to print the URL without opening a browser.)

---

## 4. Skills & Daemon Management

```bash
swarm-it skills status
swarm-it skills install --target anti            # dsh | codex | anti | agents | all (supports --project)
swarm-it skills uninstall --target codex,dsh,agents
swarm-it daemon status                           # ensure | start | stop | restart | status
```

See [`references/requirement-template.md`](./references/requirement-template.md) for the copy-pasteable Outcome Brief template and [`references/cli-playbook.md`](./references/cli-playbook.md) for workflow recipes.
