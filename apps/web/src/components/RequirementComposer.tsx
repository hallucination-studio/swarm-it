import { useState } from "react";
import {
  CliTypeSchema,
  type CliType,
  type CreateRunRequest,
  type CreateRunResponse,
  type RunMode,
} from "@swarm-it/protocol";
import { errorText, Icon } from "./Controls";

const PRESET_PROMPTS: Array<{ label: string; mode: RunMode; prompt: string; verify?: string }> = [
  {
    label: "头脑风暴 + 裂变构建 (OR → AND)",
    mode: "EXPLORE_OR",
    prompt: "为当前系统设计一套零全局锁的高并发状态分片与缓存方案，先跑最小原型对比耦合度，再拆解模块并行实现并通过测试。",
  },
  {
    label: "契约冻结 + 多模块并行开发 (AND)",
    mode: "FISSION_AND",
    prompt: "冻结模块边界与类型契约，将冗余逻辑清理与边界测试加固拆分为互不重叠的文件域并行完成。",
  },
  {
    label: "深水区死循环 Bug 对抗突围",
    mode: "EXPLORE_OR",
    prompt: "排查并修复高并发场景下的竞态条件与资源泄漏隐患，要求给出可复现验证与无回归补丁。",
  },
];

type Props = {
  compact?: boolean;
  disabled?: boolean;
  onClose?: () => void;
  onSubmit: (request: CreateRunRequest) => Promise<CreateRunResponse>;
};

export function RequirementComposer({ compact = false, disabled = false, onClose, onSubmit }: Props) {
  const [requirement, setRequirement] = useState("");
  const [repoPath, setRepoPath] = useState("");
  const [cliType, setCliType] = useState<CliType>("codex");
  const [mode, setMode] = useState<RunMode>("EXPLORE_OR");
  const [maxConcurrency, setMaxConcurrency] = useState(4);
  const [candidateCount, setCandidateCount] = useState(3);
  const [verifyCommand, setVerifyCommand] = useState("");
  const [requireHumanApproval, setRequireHumanApproval] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [launchHint, setLaunchHint] = useState("");

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    const trimmed = requirement.trim();
    if (!trimmed) return;
    setBusy(true);
    setError("");
    setLaunchHint("");
    try {
      const response = await onSubmit({
        requirement: trimmed,
        ...(repoPath.trim() ? { repoPath: repoPath.trim() } : {}),
        cliType,
        mode,
        maxConcurrency,
        ...(mode === "EXPLORE_OR" ? { candidateCount, requireHumanApproval } : {}),
        ...(verifyCommand.trim() ? { verifyCommand: verifyCommand.trim() } : {}),
      });
      setRequirement("");
      if (response.launchCommand && response.run.status === "QUEUED") {
        setLaunchHint(response.launchCommand);
      } else {
        onClose?.();
      }
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel space-y-4 border-[#D8CFC0] bg-[#FAF9F5]">
      <div className="bar border-b border-[#C6613F]/35 pb-3">
        <div>
          <span className="caption text-[#C6613F]">AND-OR Frontier Compiler</span>
          <h2 className="mt-0.5 text-2xl">
            {compact ? "Launch Frontier Run" : "Describe a Requirement"}
          </h2>
        </div>
        <div className="row">
          {!compact && (
            <span className="hidden text-xs text-[#6E6A61] sm:inline">
              OR Tournament picks decoupled scheme · AND Fission builds parallel verified slices
            </span>
          )}
          {onClose && (
            <button type="button" className="ghost px-2.5 py-1 text-xs" onClick={onClose}>
              Close
            </button>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[11px] font-medium text-[#7C786F]">Templates:</span>
        {PRESET_PROMPTS.map(preset => (
          <button
            key={preset.label}
            type="button"
            className="ghost rounded-full px-3 py-1 text-[11px]"
            onClick={() => {
              setRequirement(preset.prompt);
              setMode(preset.mode);
              if (preset.verify) setVerifyCommand(preset.verify);
            }}
          >
            {preset.label}
          </button>
        ))}
      </div>

      <form onSubmit={handleSubmit} className="space-y-3">
        <fieldset disabled={busy || disabled} className="space-y-3">
          <label className="grid gap-1.5">
            <span className="sr-only">Requirement</span>
            <textarea
              aria-label="Requirement"
              name="requirement"
              rows={compact ? 2 : 3}
              required
              value={requirement}
              onChange={e => setRequirement(e.target.value)}
              onKeyDown={e => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  e.currentTarget.form?.requestSubmit();
                }
              }}
              placeholder="Describe an open-ended architecture goal, multi-module feature, or stubborn bug… (Cmd+Enter to launch)"
              className="w-full resize-y bg-[#FFFFFF] text-sm leading-relaxed"
            />
          </label>

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <label className="grid gap-1">
              <span className="text-[11px] text-[#6E6A61]">Frontier strategy</span>
              <select
                aria-label="Execution mode"
                name="mode"
                value={mode}
                onChange={e => setMode(e.target.value as RunMode)}
                className="bg-[#FFFFFF]"
              >
                <option value="EXPLORE_OR">OR Tournament → AND Fission</option>
                <option value="FISSION_AND">AND Contract Fission Direct</option>
                <option value="DIRECT_LEAF">Single-Slice Verified Pulse</option>
              </select>
            </label>

            <label className="grid gap-1">
              <span className="text-[11px] text-[#6E6A61]">Primary CLI wrapper</span>
              <select
                aria-label="CLI runner"
                name="cliType"
                value={cliType}
                onChange={e => setCliType(e.target.value as CliType)}
                className="bg-[#FFFFFF]"
              >
                {CliTypeSchema.options.map(cli => (
                  <option key={cli} value={cli}>{cli}</option>
                ))}
              </select>
            </label>

            <label className="grid gap-1">
              <span className="text-[11px] text-[#6E6A61]">Max parallel pulses (N)</span>
              <input
                aria-label="Max concurrency"
                type="number"
                min={1}
                max={32}
                value={maxConcurrency}
                onChange={e => setMaxConcurrency(Math.max(1, Math.min(32, Number(e.target.value) || 1)))}
                className="bg-[#FFFFFF]"
              />
            </label>

            {mode === "EXPLORE_OR" && (
              <label className="grid gap-1">
                <span className="text-[11px] text-[#6E6A61]">OR competing schemes (K)</span>
                <input
                  aria-label="OR candidates"
                  type="number"
                  min={2}
                  max={12}
                  value={candidateCount}
                  onChange={e => setCandidateCount(Math.max(2, Math.min(12, Number(e.target.value) || 2)))}
                  className="bg-[#FFFFFF]"
                />
              </label>
            )}
          </div>

          <div className="flex flex-wrap items-end gap-3">
            <label className="grid min-w-52 flex-1 gap-1">
              <span className="text-[11px] text-[#6E6A61]">Workspace path</span>
              <input
                aria-label="Workspace path"
                name="repoPath"
                value={repoPath}
                onChange={e => setRepoPath(e.target.value)}
                placeholder="/Users/murphy/code/project (optional)"
                className="bg-[#FFFFFF]"
              />
            </label>

            <label className="grid min-w-52 flex-1 gap-1">
              <span className="text-[11px] text-[#6E6A61]">External Oracle verify command</span>
              <input
                aria-label="Verify command"
                name="verifyCommand"
                value={verifyCommand}
                onChange={e => setVerifyCommand(e.target.value)}
                placeholder="pnpm test (optional deterministic gate)"
                className="bg-[#FFFFFF] font-mono text-xs"
              />
            </label>

            {mode === "EXPLORE_OR" && (
              <label className="flex h-[36px] cursor-pointer items-center gap-2 rounded-lg border border-[#DFDBD0] bg-[#FFFFFF] px-3 text-xs text-[#3D3C38]">
                <input
                  type="checkbox"
                  aria-label="Human checkpoint on OR winner"
                  checked={requireHumanApproval}
                  onChange={e => setRequireHumanApproval(e.target.checked)}
                />
                Human pick on OR schemes
              </label>
            )}

            <button type="submit" className="primary h-[36px] px-5">
              <Icon name="play" />
              {busy ? "Starting…" : "Start Run"}
            </button>
          </div>
        </fieldset>

        {error && <div role="alert" className="warning text-xs">{error}</div>}
        {launchHint && (
          <div role="status" className="rounded-xl border border-[#C6613F]/30 bg-[#FBF0EC] px-3 py-2 text-xs text-[#7D361D]">
            Run queued for external CLI execution: <code className="ml-1 font-mono">{launchHint}</code>
          </div>
        )}
      </form>
    </section>
  );
}
