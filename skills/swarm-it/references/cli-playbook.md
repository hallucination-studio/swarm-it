# `swarm-it` Agent Playbook

## 1. Hand Off Outcomes, Not Pre-Baked Patches

`swarm-it` runs stateless pulses in isolated Git worktrees and evaluates them with an external deterministic Oracle. To unlock full performance:

1. **Keep the brief open-ended**: start from [`requirement-template.md`](./requirement-template.md). State the goal, observed evidence, hard invariants, and verification command (`-v`).
2. **Avoid pre-prescribing answers**: do **not** read dozens of files to draft a line-by-line edit list, force `"only touch file X"`, or invent artificial targets (such as arbitrary LOC quotas) unless the user explicitly required them.
3. **Default to `-m auto` or `-m or`**: let Gate 0 decide decomposability, or run an `OR` tournament whenever multiple valid designs, optimizations, simplifications, or root causes could exist.
4. **Always provide a real, fast `-v` command** when one exists so the Daemon's External Oracle judges candidates objectively instead of relying on agent self-reports.
5. **Review before applying on open-ended tasks**: omit `--apply` by default, inspect `swarm-it status [run-id]` and `swarm-it diff [run-id] --stat`, then run `swarm-it apply [run-id]` once satisfied.

### Recommended Spec File Pattern

Write the Outcome Brief to `/tmp/swarm-req.md` from [`requirement-template.md`](./requirement-template.md), then launch:

```bash
swarm-it start \
  -C /path/to/repo \
  -t "Open-ended goal title" \
  -m auto \
  -v "pnpm test" \
  --requirement-file /tmp/swarm-req.md \
  --wait \
  --json
```

## 2. Open-Ended Design, Simplification, Debug & Perf Tournaments (`-m or`)

Use `-m or` when you want uncorrelated hypotheses explored from first principles without anchoring:
- Leave `--cli` unset (or explicitly pass multiple `--workers codex,agy,dsh`) so heterogeneous models explore distinct directions.
- For performance work, include a benchmark command in `-v "<cmd>"` that prints `throughput=<number>`: `swarm-it`'s Oracle fast-track ranks passing contenders by highest throughput, fastest verification duration, then decoupling score.
- Pass `--human-approval` when the trade-off between passing designs needs human judgment (architecture taste, UX, migration risk).

```bash
swarm-it start \
  -C /path/to/repo \
  -t "SQLite ingestion throughput tournament" \
  -m or \
  -k 3 \
  -v "pnpm --filter @swarm-it/daemon test" \
  --requirement-file /tmp/swarm-req.md \
  --wait \
  --json
```

## 3. When to Use `-m and` (Multi-Module / Skeleton Builds)

Use `-m and` (or let `-m auto` choose `TEAM_AND`) when building genuinely separable modules or filling in an existing multi-file skeleton:
- State **subsystem goals, public contracts, and shared invariants** in the Outcome Brief.
- Let `swarm-it`'s `FISSION` pulse inspect the layout and assign disjoint `allowedPaths` itself — still avoid pre-writing line-level implementation checklists inside each slice.

```bash
swarm-it start \
  -C /path/to/repo \
  -t "Implement independent service slices" \
  -m and \
  -v "pnpm test" \
  --requirement-file /tmp/swarm-req.md \
  --wait \
  --json
```

## 4. Reviewing, Adjudicating, and Applying

```bash
# Inspect proposals, Oracle results, and Falsification Ledger
swarm-it status [run-id]
swarm-it diff [run-id] --stat
swarm-it diff [run-id]

# Apply verified branch only after review (when --apply was omitted)
swarm-it apply [run-id]
```

If `--human-approval` paused an `OR` run at `AWAITING_HUMAN`:
1. Either open the Web Console (`swarm-it ui`) and pick the winner visually, OR
2. Inspect proposals with `swarm-it status <run-id> --json` and adjudicate via CLI:

```bash
swarm-it adjudicate \
  --run-id <run-id> \
  --node-id <or-node-id> \
  --winner <proposal-id> \
  --rationale "Highest verified throughput and cleanest design boundary"
swarm-it watch <run-id>
```
