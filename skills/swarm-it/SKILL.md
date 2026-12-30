---
name: swarm-it
description: >-
  Install, bootstrap, and run swarm-it — the CLI-first AND-OR Frontier multi-agent
  engine with stateless pulses, frozen contracts, deterministic external Oracles,
  and Desktop run-history observability. Activate when the user asks to install,
  configure, or use swarm-it (from dsh, codex, or anti/agy), run parallel OR
  tournaments or AND contract-fission builds, inspect run history/diffs, or apply
  verified branches.
---

# `swarm-it` Skill — From Installation to Parallel Frontier Execution

`swarm-it` orchestrates heterogeneous coding CLIs (`dsh`, `codex`, `agy`, `pi`) as **stateless ephemeral pulses** over an **AND-OR Frontier Graph**, verified by **External Deterministic Oracles** and persisted to `~/.swarm-it/local.sqlite` so **Desktop / Web Console** can inspect every live and historical record.

**Never call `--help` speculatively** — every flag below is pre-verified.

---

## 1. Zero-to-One Installation & Self-Bootstrap (Run Automatically If Needed)

Whenever `command -v swarm-it` fails or `swarm-it doctor --json` reports the daemon/CLI is unconfigured, bootstrap automatically without asking the user to run manual steps:

```bash
# Option A: If swarm-it is already on PATH, ensure daemon + skills + binaries in 1 command:
swarm-it setup

# Option B: Bootstrap directly from a local checkout or freshly cloned repo:
bash "<SKILL_DIR>/scripts/bootstrap.sh"
```

What `swarm-it setup` / `bootstrap.sh` guarantees idempotently:
1. Builds `@swarm-it/{protocol,shim,web,daemon}` if `dist/` is missing.
2. Links `swarm-it` and `swarm-it-daemon` into `~/.local/bin` (on `PATH`).
3. Installs/syncs this `swarm-it` skill across **`dsh`** (`~/.dsh/skills/swarm-it`), **`codex`** (`~/.codex/skills/swarm-it`), **`anti` / Antigravity** (`~/.gemini/config/skills/swarm-it`), and universal **`~/.agents/skills/swarm-it`**.
4. Starts the persistent background daemon on `http://127.0.0.1:4318` backed by `~/.swarm-it/local.sqlite` (`~/.swarm-it/daemon.json`), shared seamlessly with the **swarm-it Desktop** app.

Verify readiness anytime with:

```bash
swarm-it doctor --json
```

---

## 2. Choosing the Right Execution Mode (`--mode`)

| Task Profile | Flag | Execution Physics |
| :--- | :--- | :--- |
| **Auto Triage (Default)** | `-m auto` | Gate 0 estimates decomposability $\hat{\lambda}$ and picks `DIRECT_LEAF`, `FISSION_AND`, or `EXPLORE_OR`. |
| **Multi-Module Feature / Refactor** | `-m and` | Compiles a frozen interface contract ($t_0 < 30\text{s}$), bursts into disjoint `allowedPaths` slices in isolated Git worktrees, merges bottom-up, and runs the external Oracle. |
| **Architecture Trade-off / Hard Bug / Perf Optimization** | `-m or` | Fans out $K$ blind competing contenders across orthogonal lenses (and heterogeneous CLIs when installed), benchmarks via external Oracle, archives losers to the Falsification Ledger, and crowns the verified winner. |
| **Focused Single-Slice Task** | `-m leaf` | Runs one isolated worktree pulse gated by external Oracle + Loop Circuit Breaker (auto-escalates `LEAF -> OR` if stuck). |

> **Dirty Working Trees Supported**: `swarm-it` automatically snapshots uncommitted working-tree edits via an isolated `GIT_INDEX_FILE` (`swarm-base/<run>`) without touching your `.git/index` or `HEAD`, and `swarm-it apply` patches only the verified run delta back onto your workspace.

---

## 3. Standard CLI Workflow (Trigger -> Verify -> Apply -> View Records)

### A. Trigger a Frontier Run from CLI (Auto-Starts Daemon)

For agent-driven execution inside `dsh`, `codex`, or `anti`, pass `--wait` (and `--apply` if you want verified changes applied automatically once the external Oracle exits `0`):

```bash
swarm-it start \
  -C /absolute/path/to/repo \
  -t "Short run title" \
  -m and \
  -v "pnpm test" \
  -n 4 \
  --wait \
  --apply \
  --json \
  "Clear requirement with exact target modules, invariants, and acceptance criteria"
```

Useful flags:
- `--requirement-file <path>`: Pass a detailed multi-line specification file cleanly without shell escaping issues.
- `--cli <dsh|codex|agy|pi>` / `--workers codex,agy,dsh`: Pin primary or heterogeneous worker CLIs.
- `-k, --candidates <2..6>`: Number of parallel contenders in `-m or` mode (default `3`).
- `--human-approval`: Pause `OR` adjudication so the user can pick the winner in Desktop UI or via `swarm-it adjudicate`.

### B. Inspect Records, Status, Logs, and Diffs

All commands auto-select the **latest run for the current repository** when `[run-id]` is omitted, and accept 8-character ID prefixes:

```bash
# List run history (shared with Desktop app)
swarm-it list                  # or: swarm-it list --here --json

# Inspect full AND-OR Frontier tree, proposals, Falsification Ledger, and Oracle results
swarm-it status [run-id]       # add --json for structured output

# Stream live events on an active background run
swarm-it watch [run-id]

# Read pulse terminal output & recent events
swarm-it logs [run-id] [--member <member-id-or-name>]

# Review unified Git diff or file stats of the verified integration branch
swarm-it diff [run-id] --stat
swarm-it diff [run-id]

# Apply verified integration branch / patch onto workspace (if not already run with --apply)
swarm-it apply [run-id]

# Cancel a running session
swarm-it cancel [run-id]
```

### C. Open Desktop / Visual Record Console

Desktop and CLI share `~/.swarm-it/local.sqlite` and `~/.swarm-it/daemon.json` automatically:

```bash
swarm-it ui
```

(`swarm-it ui` launches the native Tauri Desktop app if built/installed and attaches it to the active daemon, or opens `http://127.0.0.1:4318` in the browser.)

---

## 4. Managing Skills & Daemon Lifecycle

```bash
# Install/sync skills across dsh, codex, anti, and .agents
swarm-it skills install --target all
swarm-it skills status

# Manage persistent background daemon explicitly if needed
swarm-it daemon status
swarm-it daemon restart
swarm-it daemon stop
```

See [references/cli-playbook.md](./references/cli-playbook.md) for advanced multi-wave and custom-contract recipes.
