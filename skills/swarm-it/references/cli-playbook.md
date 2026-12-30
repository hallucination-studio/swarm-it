# `swarm-it` Agent Playbook (`dsh` / `codex` / `anti`)

## 1. Crafting High-Signal Requirements for `swarm-it start`

Because `swarm-it` executes stateless zero-history pulses in isolated Git worktrees, the requirement passed to `swarm-it start` should include:
1. **Concrete target files or subsystems** (so `FISSION` compiles disjoint `allowedPaths` in under 30 seconds).
2. **Invariants & backward-compatibility constraints** (what must NOT break).
3. **A fast, deterministic `--verify-cmd`** (e.g., `pnpm --filter @pkg test` or `cargo test --lib`) so the Daemon's External Oracle can objectively accept or reject every slice in seconds.

### Multi-line Spec File Pattern (Recommended for Complex Runs)

Write your spec to `/tmp/swarm-req.md` and run:

```bash
swarm-it start \
  -C /path/to/repo \
  -t "Parallel cache + router optimization" \
  -m and \
  -v "pnpm test" \
  --requirement-file /tmp/swarm-req.md \
  --wait \
  --apply \
  --json
```

## 2. Competing-Hypotheses Performance / Bug Tournament (`-m or`)

When optimizing hot-path performance or debugging a subtle failure:
- Include a benchmark or reproduction command in `-v "<cmd>"` (if the command prints `throughput=<number>`, `swarm-it`'s 0-second Oracle Fast-Track automatically ranks passing contenders by highest measured throughput, then fastest verification duration, then decoupling score!).

```bash
swarm-it start \
  -C /path/to/repo \
  -t "SQLite ingestion throughput tournament" \
  -m or \
  -k 3 \
  -v "pnpm --filter @swarm-it/daemon test" \
  --wait \
  --json \
  "Maximize event ingestion and insight query throughput without breaking schema compatibility"
```

## 3. Human-in-the-Loop Adjudication

If `--human-approval` was set on an `OR` run, `swarm-it start --wait` returns once the run reaches `AWAITING_HUMAN`:
1. Either open Desktop (`swarm-it ui`) and click **Select Winner & Freeze Contract**, OR
2. Inspect proposals via `swarm-it status <run-id> --json` and adjudicate from CLI:
   ```bash
   swarm-it adjudicate --run-id <run-id> --node-id <or-node-id> --winner <proposal-id> --rationale "Highest verified throughput and cleanest module boundary"
   swarm-it watch <run-id>
   ```
