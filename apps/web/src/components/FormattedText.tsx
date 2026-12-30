import type { ReactNode } from "react";

function renderInline(text: string): ReactNode[] {
  const tokens = text.split(/(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\))/g);
  return tokens.map((part, idx) => {
    if (part.startsWith("`") && part.endsWith("`") && part.length >= 2) {
      return (
        <code
          key={idx}
          className="rounded border border-[#DFDBD0] bg-[#EFECE3] px-1.5 py-0.5 font-mono text-[12px] text-[#8B3E22]"
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    if (part.startsWith("**") && part.endsWith("**") && part.length >= 4) {
      return (
        <strong key={idx} className="font-semibold text-[#141413]">
          {renderInline(part.slice(2, -2))}
        </strong>
      );
    }
    const linkMatch = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(part);
    if (linkMatch) {
      const label = linkMatch[1]!;
      const href = linkMatch[2]!;
      const safeExternal = /^https?:\/\//i.test(href);
      return safeExternal ? (
        <a
          key={idx}
          href={href}
          target="_blank"
          rel="noreferrer"
          className="font-medium text-[#9E4527] underline decoration-[#C6613F]/50 underline-offset-2"
        >
          {label}
        </a>
      ) : (
        <code
          key={idx}
          className="rounded border border-[#DFDBD0] bg-[#EFECE3] px-1.5 py-0.5 font-mono text-[12px] text-[#4A4740]"
          title={href}
        >
          {label}
        </code>
      );
    }
    return part;
  });
}

function parseTableCells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map(c => c.trim());
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return false;
  const cells = parseTableCells(trimmed);
  return cells.length > 0 && cells.every(c => /^:?-{2,}:?$/.test(c));
}

function renderProseLines(lines: string[], keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (!trimmed) {
      out.push(<div key={`${keyPrefix}-sp-${i}`} className="h-1" />);
      i++;
      continue;
    }

    // Markdown pipe table
    if (trimmed.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
      const headers = parseTableCells(trimmed);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.trim().includes("|") && !isTableSeparator(lines[i]!)) {
        rows.push(parseTableCells(lines[i]!));
        i++;
      }
      out.push(
        <div key={`${keyPrefix}-tbl-${i}`} className="my-2 overflow-x-auto rounded-lg border border-[#DFDBD0] bg-[#FFFFFF]">
          <table className="w-full whitespace-normal text-left text-xs">
            <thead>
              <tr>
                {headers.map((h, hIdx) => (
                  <th key={hIdx} className="border-b border-[#DFDBD0] bg-[#EFECE3] px-3 py-1.5 font-semibold text-[#3D3C38]">
                    {renderInline(h)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, rIdx) => (
                <tr key={rIdx} className="odd:bg-[#FFFFFF] even:bg-[#FAF9F5]">
                  {headers.map((_, cIdx) => (
                    <td key={cIdx} className="border-b border-[#ECE8DD] px-3 py-1.5 align-top leading-relaxed text-[#2C2B28]">
                      {renderInline(r[cIdx] ?? "")}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Headings (#, ##, ###, ####)
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const content = headingMatch[2]!;
      const cls = level === 1
        ? "mt-2 text-base font-semibold text-[#141413]"
        : level === 2
          ? "mt-2 text-sm font-semibold text-[#141413]"
          : "mt-1.5 text-[13px] font-semibold text-[#3D3C38]";
      out.push(
        <div key={`${keyPrefix}-h-${i}`} className={cls}>
          {renderInline(content)}
        </div>,
      );
      i++;
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,})$/.test(trimmed)) {
      out.push(<hr key={`${keyPrefix}-hr-${i}`} className="my-2 border-[#E2DDD0]" />);
      i++;
      continue;
    }

    // Bullet or numbered list item
    const bulletMatch = /^([-*•]|\d+\.)\s+(.+)$/.exec(trimmed);
    if (bulletMatch) {
      const marker = bulletMatch[1]!;
      const itemBody = bulletMatch[2]!;
      out.push(
        <div key={`${keyPrefix}-li-${i}`} className="flex items-start gap-2 pl-1 leading-relaxed">
          <span className="mt-0.5 shrink-0 font-mono text-xs text-[#9E4527]">
            {/\d+\./.test(marker) ? marker : "•"}
          </span>
          <div className="min-w-0 flex-1">{renderInline(itemBody)}</div>
        </div>,
      );
      i++;
      continue;
    }

    out.push(
      <div key={`${keyPrefix}-p-${i}`} className="leading-relaxed">
        {renderInline(line)}
      </div>,
    );
    i++;
  }

  return out;
}

export function FormattedText({ text, className = "" }: { text: string; className?: string }) {
  const blocks = text.split(/(```[\s\S]*?```)/g).filter(Boolean);
  return (
    <div className={`space-y-1.5 ${className}`}>
      {blocks.map((block, bIdx) => {
        if (block.startsWith("```") && block.endsWith("```")) {
          const inner = block.replace(/^```[^\n]*\n?/, "").replace(/```$/, "").trimEnd();
          return (
            <pre
              key={bIdx}
              className="overflow-x-auto rounded-lg border border-[#DFDBD0] bg-[#191816] p-3 font-mono text-xs text-[#F3F1E9]"
            >
              <code>{inner}</code>
            </pre>
          );
        }
        return (
          <div key={bIdx} className="space-y-1">
            {renderProseLines(block.split("\n"), `b${bIdx}`)}
          </div>
        );
      })}
    </div>
  );
}
