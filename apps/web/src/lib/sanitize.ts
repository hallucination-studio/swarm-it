// Strips ANSI CSI, OSC, DCS/APC, Kitty keyboard protocol sequences, and raw escape fragments.
const FULL_ANSI_OSC_PATTERN =
  // eslint-disable-next-line no-control-regex
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[P^_][^\x1b]*\x1b\\|\x1b\[[0-9;?>=!]*[ -/]*[@-~]|\x1b[@-_]/g;

// Catches orphaned Kitty/OSC fragments when ESC byte was split across PTY ring-buffer boundaries.
const ORPHAN_ESCAPE_FRAGMENTS =
  /\[>[0-9;]*[mu]|\](?:10|11|0|2);[^\s\\]*(?:\s*\\)?/g;

export function stripTerminalNoise(raw?: string): string {
  if (!raw) return "";
  return raw
    .replace(FULL_ANSI_OSC_PATTERN, "")
    .replace(ORPHAN_ESCAPE_FRAGMENTS, "")
    // Resolve carriage-return spinner overwrites on the same line
    .split("\n")
    .map(line => {
      const parts = line.split("\r").filter(seg => seg.trim().length > 0);
      return parts.length > 0 ? parts[parts.length - 1]! : "";
    })
    .join("\n")
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

export function cleanTerminalPreviewLines(raw?: string, maxLines = 2): string[] {
  const cleaned = stripTerminalNoise(raw);
  if (!cleaned) return [];
  const rawLines = cleaned
    .split("\n")
    .map(l => l.trim())
    .filter(l => l.length > 0 && !/^[─━│┃┌┐└┘├┤┬┴┼╭╮╯╰═║╔╗╚╝•·\s]+$/.test(l));

  // Filter out Codex CLI trailing "tokens used / 12,345" boilerplate already shown in token bars
  const filtered: string[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]!;
    if (/^tokens used$/i.test(line)) {
      if (i + 1 < rawLines.length && /^[\d,.\s]+$/.test(rawLines[i + 1]!)) {
        i += 1;
      }
      continue;
    }
    filtered.push(line);
  }
  return filtered.slice(-maxLines);
}

export function stripInlineMarkdown(text: string): string {
  return text.replace(/\*\*([^*]+)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1");
}

export function cleanEventSummary(kind: string, summary: string): string {
  const prefix = `${kind}:`;
  if (summary.toLowerCase().startsWith(prefix.toLowerCase())) {
    const rest = summary.slice(prefix.length).trim();
    if (rest.length > 0) return rest;
  }
  return summary;
}
