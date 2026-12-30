# swarm-it (v2 — CLI-First AND-OR Frontier Engine, Agent Skills & Desktop Observatory)

`swarm-it` orchestrates heterogeneous coding CLIs (`dsh`, `codex`, `agy` / `anti`, `pi`, `generic`) as **stateless ephemeral pulses** over a **non-centralized AND-OR Frontier Graph**—governed by **Frozen Interface Contracts**, **External Deterministic Oracles**, **Loop Circuit Breakers**, and an immutable **Falsification Ledger**.

Runs are **triggered from the command line or via Agent Skills** (`dsh`, `codex`, `anti`), while **Desktop & Web Console** attach to the same shared SQLite store (`~/.swarm-it/local.sqlite` + `~/.swarm-it/daemon.json`) to inspect live and historical runs, AND-OR trees, proposals, terminal replays, and verified branch diffs.

See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for the AND-OR Frontier specification, [`skills/swarm-it/SKILL.md`](skills/swarm-it/SKILL.md) for the Agent Skill specification, and [`skills/swarm-it/references/requirement-template.md`](skills/swarm-it/references/requirement-template.md) for the open-ended Outcome Brief template.

---

## Quickstart: One-Command Setup (CLI + Agent Skills + Shared Daemon)

Requires Node.js `>=24.0.0` and `pnpm`:

```sh
pnpm install
pnpm build

# Link `swarm-it` into ~/.local/bin, install Skills for dsh / codex / anti / .agents,
# and start the shared persistent background daemon (~/.swarm-it/local.sqlite):
bash skills/swarm-it/scripts/bootstrap.sh

# Check CLI, skill targets, Desktop binary, and daemon health:
swarm-it doctor
```

Once `setup` completes, you can trigger `swarm-it` either **directly in your terminal** or **by asking `dsh`, `codex`, or `anti` (Antigravity)** in natural language (they load the installed `swarm-it` skill automatically).

---

## CLI Control Plane (`swarm-it`)

All CLI commands auto-connect to (or auto-start) the shared background daemon on `http://127.0.0.1:4318`:

```sh
# 1. Recommended: pass an open-ended Outcome Brief (copied from skills/swarm-it/references/requirement-template.md)
#    Default mode (-m auto) lets Gate 0 pick SINGLE_DIRECT / TEAM_OR / TEAM_AND without pre-baking a patch:
swarm-it start \
  -m auto \
  -v "pnpm test" \
  --requirement-file /tmp/swarm-req.md \
  --wait

# 2. Trigger an OR competing-hypotheses tournament across heterogeneous CLIs (review diff before apply):
swarm-it start \
  -m or \
  -k 3 \
  --workers codex,agy,dsh \
  -v "pnpm test" \
  --wait \
  "Maximize cache throughput and simplify the hot path without breaking existing contracts"

# 3. Inspect historical & live records (shared with Desktop app):
swarm-it list                  # List recorded runs (--here filters current repo)
swarm-it status [run-id]       # Full AND-OR tree, proposals, Falsification Ledger & pulses
swarm-it watch [run-id]        # Follow live Frontier events
swarm-it logs [run-id]         # Read pulse PTY outputs & recent lifecycle events
swarm-it diff [run-id] --stat  # Inspect verified branch diff relative to workspace snapshot
swarm-it apply [run-id]        # Apply verified branch / 3-way patch onto workspace
swarm-it cancel [run-id]       # Cancel an active run

# 4. Launch Desktop Record Observatory (or Web Console fallback):
swarm-it ui

# 5. Manage Agent Skills & Background Daemon:
swarm-it skills status
swarm-it skills install --target all   # dsh | codex | anti | agents (supports --project)
swarm-it daemon status                 # ensure | start | stop | restart | status
```

> **Dirty Working Trees Supported**: When triggered inside a repository with uncommitted edits, `swarm-it` snapshots your working tree via an isolated `GIT_INDEX_FILE` (`swarm-base/<run>`) without mutating `.git/index` or `HEAD`, and `swarm-it apply` cleanly patches only the verified run delta back onto your working tree.

---

## Agent Skills Integration (`dsh` · `codex` · `anti`)

`swarm-it skills install` (and `swarm-it setup`) installs [`skills/swarm-it/SKILL.md`](skills/swarm-it/SKILL.md), [`references/requirement-template.md`](skills/swarm-it/references/requirement-template.md), [`references/cli-playbook.md`](skills/swarm-it/references/cli-playbook.md), and `scripts/bootstrap.sh` into:

| Host Agent | Skill Installation Path | Project-Scoped (`--project`) |
| --- | --- | --- |
| **DeepSeek Harness (`dsh`)** | `~/.dsh/skills/swarm-it/SKILL.md` | `<repo>/.dsh/skills/swarm-it/SKILL.md` |
| **Codex CLI (`codex`)** | `~/.codex/skills/swarm-it/SKILL.md` | `<repo>/.codex/skills/swarm-it/SKILL.md` |
| **Antigravity (`anti` / `agy`)** | `~/.gemini/config/skills/swarm-it/SKILL.md` | `<repo>/.agents/skills/swarm-it/SKILL.md` |
| **Universal `.agents`** | `~/.agents/skills/swarm-it/SKILL.md` | `<repo>/.agents/skills/swarm-it/SKILL.md` |

> Tip: Use `--target <dsh|codex|anti|agents>` with `swarm-it setup` or `swarm-it skills install` if you only want the skill installed for specific host agents.

### Open-Ended Requirement Template

When invoking `swarm-it` from another agent (or writing a brief yourself), start from [`skills/swarm-it/references/requirement-template.md`](skills/swarm-it/references/requirement-template.md): pass the **goal, raw evidence, hard invariants, and objective `-v` Oracle command** — avoid pre-prescribing file lists, line numbers, or step-by-step patches so Gate 0, `OR` contenders, and `FISSION` can explore from first principles.

---

## Workspace Packages

| Workspace package | Responsibility |
| --- | --- |
| [`@swarm-it/protocol`](packages/protocol) | Zod schemas for `FrontierNode` (`OR` / `AND` / `LEAF`), `ContractSpec`, `OracleResult`, `NodeProposal`, `FalsificationEntry`, `TeamRun`, `RunMember` (`codex` / `agy` / `dsh` / `pi` / `generic`), REST DTOs, and WebSocket envelopes. |
| [`@swarm-it/shim`](packages/shim) | User & Agent CLI control plane (`setup`, `doctor`, `skills`, `daemon`, `start`, `list`, `status`, `watch`, `logs`, `diff`, `apply`, `cancel`, `ui`) + internal pulse primitives (`propose`, `adjudicate`, `fission`, `escalate`, `deliver`, `ledger`, `hook`, `run`, `emit`). |
| [`@swarm-it/daemon`](packages/daemon) | Fastify + WebSocket + `node:sqlite` (prepared-statement cached, `O(1)` insight aggregation) Frontier Scheduler, External Deterministic Oracle, Dirty-Workspace Snapshot `WorktreeManager`, TTL-cached Adaptive Router, and 16ms micro-batched `PtySupervisor`. |
| [`@swarm-it/web`](apps/web) | React, Vite & Tailwind Record Observatory: searchable/filterable Session Archive, AND-OR tree visualizer, 1-click OR adjudication, CLI companion command bar, Falsification Ledger, PTY terminals, and verified branch diffs. |
| [`@swarm-it/desktop`](apps/desktop) | Tauri native desktop app that automatically discovers & attaches to the active local daemon (`~/.swarm-it/daemon.json` / `:4318` / `~/.swarm-it/local.sqlite`). |

## Verification

```sh
pnpm build
pnpm typecheck
pnpm test
```
