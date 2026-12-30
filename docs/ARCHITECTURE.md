# `swarm-it` v2 Architecture — AND-OR Frontier Engine & Stateless Pulse Wrapper

`swarm-it` v2 replaces centralized `Lead -> Worker` chat orchestration and `resume`-based conversational loops with a **Stigmergic AND-OR Frontier Graph** backed by **Stateless Ephemeral CLI Pulses**, **External Deterministic Oracles**, and an immutable **Falsification Ledger**.

---

## 1. Architectural Diagnosis & Core Invariants

Centralized multi-agent wrappers (`1 Lead + N chatty Workers` or serial roleplay pipelines) fail Universal Scalability Law ($C(N) = \frac{N}{1 + \alpha(N-1) + \beta N(N-1)}$) past $N \approx 5$ and cannot escape autoregressive attention loops because:
1. **Single-Brain & Single-Branch Contention ($\alpha$)**: Routing decomposition, peer chatter, and sequential main-branch merges through one Lead context window saturates context capacity and serializes throughput.
2. **Uncoupled Shared State ($\beta$)**: Concurrent edits without frozen interface contracts and disjoint `allowedPaths` cause quadratic merge friction.
3. **Autoregressive Context Rot**: Resuming (`exec resume` / `--conversation`) a session polluted by failed attempts traps future token generation inside the same local minimum.

### Five Foundational Invariants of `swarm-it` v2

| Invariant | Mechanism in `swarm-it` |
| --- | --- |
| **1. Unified AND-OR Frontier Graph** | Uncertain problems execute as **`OR` Nodes** ($K$ blind competing schemes/spikes -> adjudication). Decided schemes execute as **`AND` Nodes** (frozen contract -> $M$ parallel `LEAF` slices + wave DAG -> bottom-up hierarchical Git merge). |
| **2. Stateless Micro-Burst Pulses** | Underlying CLIs (`codex`, `agy`, `pi`, `generic`) run as short, disposable processes fed a compact **Node Capsule** (Node Goal + Frozen Contract + Relevant Falsification Rules). Memory lives in the Graph & Ledger, never in accumulated chat history. |
| **3. External Deterministic Oracle** | Pulses never self-certify completion. On `swarm-it deliver` (or pulse exit), the Daemon audits Git file scope (`allowedPaths` / `forbiddenPaths`) and executes `verifyCommand` externally. Non-zero exit codes reject delivery and record failure evidence. |
| **4. Loop Circuit Breaker & `LEAF → OR` Auto-Escalation** | `PreToolUse` / `PostToolUse` hooks enforce `readOnly`, `allowedPaths`, `maxToolCalls`, edit-thrashing limits, and `maxErrorStreak`. Tripping kills the poisoned PTY, logs a `FalsificationEntry`, retries once in a fresh context, and on persistent failure **automatically mutates the stuck `LEAF` into a parallel `OR` breakout tournament** where the first Oracle-passing contender immediately preempts slower siblings. |
| **5. Immutable Falsification Ledger** | Rejected `OR` schemes, Oracle failures, scope violations, merge conflicts, and circuit breaks append concise `constraintRule` entries injected into downstream capsules so no two pulses repeat the same dead end. |

---

## 2. Data Model & State Machines (`@swarm-it/protocol` & `SwarmDatabase`)

### 2.1 Core Entities

- **`TeamRun`**: Top-level session storing `mode` (`EXPLORE_OR` | `FISSION_AND` | `DIRECT_LEAF`), `maxConcurrency` ($N$), `candidateCount` ($K$), `workerClis`, `verifyCommand`, `requireHumanApproval`, `integrationBranch`, node/pulse counters, `circuitBreakCount`, `autoEscalationCount`, `falsificationCount`, and monotonic `TokenUsage`.
- **`FrontierNode`**: Graph vertex with `kind` (`OR` | `AND` | `LEAF`), `status` (`PENDING` | `READY` | `RUNNING` | `AWAITING_ADJUDICATION` | `INTEGRATING` | `COMPLETED` | `FAILED` | `SUPERSEDED`), `dependsOnNodeIds`, `ContractSpec` (`interfaceSpec`, `allowedPaths`, `forbiddenPaths`, `verifyCommand`, `readOnly`, `maxToolCalls`, `maxErrorStreak`), isolated Git `worktreePath` / `branchName` / `commitSha`, and `lastOracle`.
- **`NodeProposal`**: Candidate artifact on an `OR` node capturing `lens`, `cliType`, `title`, `summary`, `contractSpec`, `verifyCommand`, `couplingScore` ($0..10$), `proposedSlices`, Git spike `changedFiles` / `diffSummary`, `oracleResult`, `judgeScore`, and `status` (`SUBMITTED` | `SELECTED` | `REJECTED`).
- **`FalsificationEntry`**: Append-only negative-evidence record (`ORACLE_FAILURE` | `CIRCUIT_BREAKER` | `OR_REJECTION` | `MERGE_CONFLICT` | `SCOPE_VIOLATION` | `AGENT_REPORT`) with `hypothesis`, `evidence`, and `constraintRule`.
- **`RunMember`**: Ephemeral stateless pulse execution bound to `(runId, nodeId, pulseKind)` (`EXPLORE` | `ADJUDICATE` | `FISSION` | `IMPLEMENT` | `INTEGRATE`).

### 2.2 Recursive State Transitions

```
[EXPLORE_OR Root]
  OR (READY) ──(fan out K blind EXPLORE pulses)──▶ OR (RUNNING)
    ├─(Breakout verifyCommand passes first)──▶ Preempt siblings ──▶ OR (COMPLETED)
    └─(All K finish)──▶ AWAITING_ADJUDICATION (Blind Judge pulse or Human UI pick)
          ├── Archive K-1 losers to Falsification Ledger
          └── Freeze Contract & spawn M child LEAF/AND slices (wave DAG via dependsOn)

[AND / LEAF Construction & Auto-Breakout]
  LEAF (READY) ──(spawn IMPLEMENT pulse in isolated worktree)──▶ LEAF (RUNNING)
    ├─(swarm-it fission)──▶ Mutates to AND (RUNNING) + spawns sub-slices
    ├─(swarm-it deliver + Daemon Oracle exit 0)──▶ LEAF (COMPLETED)
    └─(Oracle fail / Circuit Breaker tripped)
          ├─(attempt < maxAttempts)──▶ Record Falsification ──▶ Clean-Context Retry
          └─(attempt >= maxAttempts)──▶ Auto-Escalate LEAF ──▶ Local OR Breakout Tournament!

[Hierarchical Bottom-Up Integration]
  All children of AND node COMPLETED ──▶ AND (INTEGRATING)
    ├── Merge child branches into parent integration worktree
    ├── Run parent subsystem Oracle command externally
    ├─(Pass)──▶ AND (COMPLETED) ──▶ Unblocks parent / completes Run
    └─(Conflict / Fail)──▶ Record Falsification + spawn INTEGRATE repair pulse
```

---

## 3. REST & WebSocket Contract

- `POST /api/runs` — Initialize an AND-OR Frontier run (`EXPLORE_OR`, `FISSION_AND`, or `DIRECT_LEAF`)
- `GET /api/runs/:id` — `{ run, nodes, proposals, ledger, members, events, insights }`
- `POST /api/runs/:id/nodes/:nodeId/proposals` — Submit competing `OR` proposal & spike diff (`swarm-it propose`)
- `POST /api/runs/:id/nodes/:nodeId/adjudicate` — Select `OR` winner, archive losers, spawn `AND` slices (`swarm-it adjudicate` & Web UI)
- `POST /api/runs/:id/nodes/:nodeId/fission` — Split node into parallel `AND` slices (`swarm-it fission`)
- `POST /api/runs/:id/nodes/:nodeId/escalate` — Mutate blocked `LEAF` into local `OR` tournament (`swarm-it escalate` & Web UI)
- `POST /api/runs/:id/nodes/:nodeId/deliver` — Synchronous scope audit + external Oracle verification (`swarm-it deliver`)
- `GET /api/runs/:id/ledger` & `POST /api/runs/:id/ledger` — Falsification Ledger access (`swarm-it ledger`)
- `GET /api/runs/:id/diff` & `POST /api/runs/:id/apply` — Inspect and merge verified integration branch into workspace
- `POST /api/webhooks/lifecycle/:memberId` & `POST /api/webhooks/ingest` — Real-time CLI hook guardrails & telemetry ingestion
