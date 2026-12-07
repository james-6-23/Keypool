import { Fragment, memo, useMemo, useState, type ReactNode } from 'react';
import { Check, Copy, ExternalLink } from 'lucide-react';
import { isTauri } from '@/lib/ipc';
import { cn } from '@/lib/utils';

type Alignment = 'left' | 'center' | 'right' | null;

type ListItemNode = {
  text: string;
  checked?: boolean;
  children: BlockNode[];
};

type BlockNode =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'code'; language: string; code: string }
  | { kind: 'blockquote'; blocks: BlockNode[] }
  | { kind: 'list'; ordered: boolean; start: number; items: ListItemNode[] }
  | {
      kind: 'table';
      headers: string[];
      alignments: Alignment[];
      rows: string[][];
    }
  | { kind: 'hr' };

const FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})\s*([^\s`~]*)\s*$/;
const HEADING_RE = /^(#{1,6})\s+(.+?)(?:\s+#+\s*)?$/;
const HR_RE = /^\s*(?:---+|\*\*\*+|___+)\s*$/;
const BLOCKQUOTE_RE = /^\s*>\s?(.*)$/;
const UL_ITEM_RE = /^(\s*)([-*+])\s+(.*)$/;
const OL_ITEM_RE = /^(\s*)(\d+)[.)]\s+(.*)$/;
const TASK_PREFIX_RE = /^\[( |x|X)\]\s+(.*)$/;
const TABLE_SEP_CELL_RE = /^:?-{2,}:?$/;

function openExternalUrl(url: string) {
  if (isTauri()) {
    void import('@tauri-apps/plugin-opener')
      .then(({ openUrl }) => openUrl(url))
      .catch(() => {
        window.open(url, '_blank', 'noopener,noreferrer');
      });
    return;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

function isSafeUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return (
      parsed.protocol === 'https:' ||
      parsed.protocol === 'http:' ||
      parsed.protocol === 'mailto:'
    );
  } catch {
    return false;
  }
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) {
    trimmed = trimmed.slice(0, -1);
  }
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === '\\' && trimmed[i + 1] === '|') {
      current += '|';
      i += 1;
    } else if (ch === '|') {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function parseTableSeparator(line: string): Alignment[] | null {
  if (!line.includes('|') || !line.includes('-')) return null;
  const cells = splitTableRow(line);
  if (cells.length === 0) return null;
  const alignments: Alignment[] = [];
  for (const cell of cells) {
    const compact = cell.replace(/\s+/g, '');
    if (!TABLE_SEP_CELL_RE.test(compact)) return null;
    const left = compact.startsWith(':');
    const right = compact.endsWith(':');
    if (left && right) alignments.push('center');
    else if (right) alignments.push('right');
    else if (left) alignments.push('left');
    else alignments.push(null);
  }
  return alignments;
}

function isTableStart(lines: string[], index: number): boolean {
  if (index + 1 >= lines.length) return false;
  const headerLine = lines[index]!;
  const sepLine = lines[index + 1]!;
  if (!headerLine.includes('|')) return false;
  const sep = parseTableSeparator(sepLine);
  if (!sep) return false;
  const headerCells = splitTableRow(headerLine);
  return headerCells.length > 0 && headerCells.length === sep.length;
}

function isListItemLine(line: string): {
  ordered: boolean;
  indent: number;
  start: number;
  content: string;
} | null {
  const ul = UL_ITEM_RE.exec(line);
  if (ul) {
    return {
      ordered: false,
      indent: ul[1]!.replace(/\t/g, '  ').length,
      start: 1,
      content: ul[3]!,
    };
  }
  const ol = OL_ITEM_RE.exec(line);
  if (ol) {
    return {
      ordered: true,
      indent: ol[1]!.replace(/\t/g, '  ').length,
      start: Number.parseInt(ol[2]!, 10) || 1,
      content: ol[3]!,
    };
  }
  return null;
}

function isBlockBoundary(lines: string[], index: number): boolean {
  const line = lines[index]!;
  if (line.trim() === '') return true;
  if (FENCE_OPEN_RE.test(line)) return true;
  if (HEADING_RE.test(line)) return true;
  if (HR_RE.test(line)) return true;
  if (BLOCKQUOTE_RE.test(line)) return true;
  if (isListItemLine(line) !== null) return true;
  if (isTableStart(lines, index)) return true;
  return false;
}

function parseBlocks(source: string): BlockNode[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const blocks: BlockNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;

    if (line.trim() === '') {
      i += 1;
      continue;
    }

    // 1. Fenced code block (supports unclosed fences while streaming)
    const fenceMatch = FENCE_OPEN_RE.exec(line);
    if (fenceMatch) {
      const fence = fenceMatch[1]!;
      const fenceChar = fence[0]!;
      const fenceLen = fence.length;
      const language = fenceMatch[2] ?? '';
      const closeRe = new RegExp(
        `^\\s*${fenceChar === '`' ? '`' : '~'}{${fenceLen},}\\s*$`,
      );
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !closeRe.test(lines[i]!)) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length && closeRe.test(lines[i]!)) {
        i += 1;
      }
      blocks.push({ kind: 'code', language, code: codeLines.join('\n') });
      continue;
    }

    // 2. ATX Heading
    const headingMatch = HEADING_RE.exec(line);
    if (headingMatch) {
      blocks.push({
        kind: 'heading',
        level: headingMatch[1]!.length,
        text: headingMatch[2]!.trim(),
      });
      i += 1;
      continue;
    }

    // 3. GFM Table
    if (isTableStart(lines, i)) {
      const headers = splitTableRow(lines[i]!);
      const alignments = parseTableSeparator(lines[i + 1]!) ?? [];
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length) {
        const rowLine = lines[i]!;
        if (rowLine.trim() === '' || !rowLine.includes('|')) break;
        if (FENCE_OPEN_RE.test(rowLine) || HEADING_RE.test(rowLine)) break;
        const cells = splitTableRow(rowLine);
        while (cells.length < headers.length) cells.push('');
        rows.push(cells.slice(0, headers.length));
        i += 1;
      }
      blocks.push({ kind: 'table', headers, alignments, rows });
      continue;
    }

    // 4. Horizontal Rule
    if (HR_RE.test(line)) {
      blocks.push({ kind: 'hr' });
      i += 1;
      continue;
    }

    // 5. Blockquote
    if (BLOCKQUOTE_RE.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const m = BLOCKQUOTE_RE.exec(lines[i]!);
        if (!m) break;
        quoteLines.push(m[1]!);
        i += 1;
      }
      blocks.push({
        kind: 'blockquote',
        blocks: parseBlocks(quoteLines.join('\n')),
      });
      continue;
    }

    // 6. Ordered or Unordered List (with nested list support)
    const firstItem = isListItemLine(line);
    if (firstItem) {
      const { ordered, indent: baseIndent, start } = firstItem;
      const items: ListItemNode[] = [];

      while (i < lines.length) {
        const current = isListItemLine(lines[i]!);
        if (
          !current ||
          current.ordered !== ordered ||
          current.indent !== baseIndent
        ) {
          break;
        }

        let itemText = current.content;
        let checked: boolean | undefined;
        if (!ordered) {
          const taskMatch = TASK_PREFIX_RE.exec(itemText);
          if (taskMatch) {
            checked = taskMatch[1]!.toLowerCase() === 'x';
            itemText = taskMatch[2]!;
          }
        }

        i += 1;
        const nestedLines: string[] = [];
        const continuationLines: string[] = [];

        while (i < lines.length) {
          const nextLine = lines[i]!;
          if (nextLine.trim() === '') {
            // Peek ahead: if next non-empty line is deeply indented, keep it as nested content
            let peek = i + 1;
            while (peek < lines.length && lines[peek]!.trim() === '') peek += 1;
            if (peek < lines.length) {
              const peekIndent = lines[peek]!.match(/^(\s*)/)![1]!.replace(
                /\t/g,
                '  ',
              ).length;
              const peekItem = isListItemLine(lines[peek]!);
              if (
                peekItem &&
                peekItem.ordered === ordered &&
                peekItem.indent === baseIndent
              ) {
                i = peek;
                break;
              }
              if (peekIndent > baseIndent) {
                nestedLines.push('');
                i += 1;
                continue;
              }
            }
            break;
          }

          const nextItem = isListItemLine(nextLine);
          if (nextItem) {
            if (nextItem.indent > baseIndent) {
              nestedLines.push(
                nextLine.slice(Math.min(nextLine.length, baseIndent + 2)),
              );
              i += 1;
              continue;
            }
            break;
          }

          const lineIndent = nextLine
            .match(/^(\s*)/)![1]!
            .replace(/\t/g, '  ').length;
          if (lineIndent > baseIndent) {
            if (nestedLines.length > 0 || FENCE_OPEN_RE.test(nextLine)) {
              nestedLines.push(
                nextLine.slice(Math.min(nextLine.length, baseIndent + 2)),
              );
            } else {
              continuationLines.push(nextLine.trim());
            }
            i += 1;
            continue;
          }

          break;
        }

        const fullText =
          continuationLines.length > 0
            ? `${itemText}\n${continuationLines.join('\n')}`
            : itemText;
        const children =
          nestedLines.length > 0 ? parseBlocks(nestedLines.join('\n')) : [];
        items.push({ text: fullText, checked, children });
      }

      blocks.push({ kind: 'list', ordered, start, items });
      continue;
    }

    // 7. Paragraph
    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length && !isBlockBoundary(lines, i)) {
      paraLines.push(lines[i]!);
      i += 1;
    }
    blocks.push({ kind: 'paragraph', text: paraLines.join('\n') });
  }

  return blocks;
}

/**
 * Tokenize inline Markdown safely into React nodes.
 *
 * Intentionally tolerates LLM CJK emphasis edge cases (e.g. `**Qwen（千问） **`
 * or `**Qwen（千问）**，`) while avoiding false matches on math (`2 ** 3`) and
 * snake_case identifiers (`reasoning_effort`).
 */
function renderInline(text: string, keyPrefix = 'in'): ReactNode[] {
  if (!text) return [];
  const tokenRe =
    /\\([\\`*_{}[\]()#+\-.!~|])|(`+)([^`]+?)\2|\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)|\*\*\*((?=\S)(?:[^*]|\*(?!\*\*))+?)\*\*\*|\*\*((?=\S)(?:[^*]|\*(?!\*))+?)\*\*|(?<![\w])__((?=\S)(?:[^_]|_(?!_))+?)__(?![\w])|~~((?=\S)(?:[^~]|~(?!~))+?)~~|\*((?!\s)(?:[^*]|\\\*)+?(?<!\s))\*|(?<![\w])_((?!\s)(?:[^_]|\\_)+?(?<!\s))_(?![\w])|(https?:\/\/[^\s<>()]+)/g;

  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let tokenIdx = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }

    const key = `${keyPrefix}-${tokenIdx++}`;
    const [
      ,
      escapedChar,
      codeTicks,
      codeBody,
      linkLabel,
      linkHref,
      boldItalicBody,
      boldStarBody,
      boldUnderBody,
      strikeBody,
      italicStarBody,
      italicUnderBody,
      bareUrl,
    ] = match;

    if (escapedChar !== undefined) {
      nodes.push(escapedChar);
    } else if (codeTicks !== undefined && codeBody !== undefined) {
      nodes.push(
        <code
          key={key}
          className="rounded bg-foreground/[0.08] px-1 py-0.5 font-mono text-[0.92em] text-foreground"
        >
          {codeBody}
        </code>,
      );
    } else if (linkLabel !== undefined && linkHref !== undefined) {
      if (isSafeUrl(linkHref)) {
        nodes.push(
          <button
            key={key}
            type="button"
            onClick={() => openExternalUrl(linkHref)}
            title={linkHref}
            className="inline-flex items-baseline gap-0.5 text-primary underline underline-offset-2 hover:opacity-85"
          >
            <span>{renderInline(linkLabel, `${key}-l`)}</span>
            <ExternalLink className="inline h-2.5 w-2.5 shrink-0 self-center opacity-75" />
          </button>,
        );
      } else {
        nodes.push(linkLabel);
      }
    } else if (boldItalicBody !== undefined) {
      nodes.push(
        <strong key={key} className="font-semibold text-foreground">
          <em className="italic">
            {renderInline(boldItalicBody.trim(), `${key}-bi`)}
          </em>
        </strong>,
      );
    } else if (boldStarBody !== undefined || boldUnderBody !== undefined) {
      const inner = (boldStarBody ?? boldUnderBody ?? '').trim();
      nodes.push(
        <strong key={key} className="font-semibold text-foreground">
          {renderInline(inner, `${key}-b`)}
        </strong>,
      );
    } else if (strikeBody !== undefined) {
      nodes.push(
        <del key={key} className="line-through opacity-75">
          {renderInline(strikeBody.trim(), `${key}-s`)}
        </del>,
      );
    } else if (italicStarBody !== undefined || italicUnderBody !== undefined) {
      const inner = italicStarBody ?? italicUnderBody ?? '';
      nodes.push(
        <em key={key} className="italic">
          {renderInline(inner, `${key}-i`)}
        </em>,
      );
    } else if (bareUrl !== undefined) {
      const cleanUrl = bareUrl.replace(/[.,;:!?。，；：！？]+$/, '');
      const trailing = bareUrl.slice(cleanUrl.length);
      if (isSafeUrl(cleanUrl)) {
        nodes.push(
          <button
            key={key}
            type="button"
            onClick={() => openExternalUrl(cleanUrl)}
            className="inline-flex items-baseline gap-0.5 break-all text-primary underline underline-offset-2 hover:opacity-85"
          >
            <span>{cleanUrl}</span>
            <ExternalLink className="inline h-2.5 w-2.5 shrink-0 self-center opacity-75" />
          </button>,
        );
        if (trailing) nodes.push(trailing);
      } else {
        nodes.push(bareUrl);
      }
    }

    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return nodes;
}

function renderMultilineInline(text: string, keyPrefix: string): ReactNode {
  const lines = text.split('\n');
  if (lines.length === 1) {
    return renderInline(text, keyPrefix);
  }
  return lines.map((line, idx) => (
    <Fragment key={`${keyPrefix}-ln-${idx}`}>
      {idx > 0 && <br />}
      {renderInline(line, `${keyPrefix}-ln-${idx}`)}
    </Fragment>
  ));
}

function CodeBlock({ language, code }: { language: string; code: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    void navigator.clipboard
      ?.writeText(code)
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      })
      .catch(() => {
        /* clipboard unavailable */
      });
  };

  return (
    <div className="my-1.5 overflow-hidden rounded-lg border border-border/60 bg-background/70">
      <div className="flex items-center justify-between border-b border-border/50 bg-foreground/[0.03] px-2.5 py-1 text-[10.5px] text-muted-foreground">
        <span className="font-mono">{language || 'code'}</span>
        <button
          type="button"
          onClick={handleCopy}
          aria-label="Copy code"
          className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-[10.5px] text-muted-foreground transition-colors hover:bg-foreground/[0.07] hover:text-foreground"
        >
          {copied ? (
            <Check className="h-3 w-3 text-status-active" />
          ) : (
            <Copy className="h-3 w-3" />
          )}
        </button>
      </div>
      <pre className="overflow-x-auto p-2.5 font-mono text-[11px] leading-relaxed text-foreground/95">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function alignmentClass(align: Alignment): string {
  if (align === 'center') return 'text-center';
  if (align === 'right') return 'text-right';
  return 'text-left';
}

function renderBlocks(blocks: BlockNode[], keyPrefix = 'blk'): ReactNode {
  return blocks.map((block, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (block.kind) {
      case 'heading': {
        const sizeClass =
          block.level === 1
            ? 'text-[14px] font-semibold'
            : block.level === 2
              ? 'text-[13px] font-semibold'
              : 'text-[12.5px] font-semibold';
        const Tag = `h${Math.min(6, Math.max(1, block.level))}` as
          'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
        return (
          <Tag
            key={key}
            className={cn(
              sizeClass,
              'mt-2 first:mt-0 leading-snug text-foreground',
            )}
          >
            {renderInline(block.text, key)}
          </Tag>
        );
      }
      case 'paragraph':
        return (
          <p key={key} className="break-words leading-relaxed">
            {renderMultilineInline(block.text, key)}
          </p>
        );
      case 'code':
        return (
          <CodeBlock key={key} language={block.language} code={block.code} />
        );
      case 'blockquote':
        return (
          <blockquote
            key={key}
            className="space-y-1.5 border-l-2 border-primary/40 pl-2.5 text-muted-foreground"
          >
            {renderBlocks(block.blocks, `${key}-q`)}
          </blockquote>
        );
      case 'hr':
        return <hr key={key} className="my-2 border-border/60" />;
      case 'list': {
        const ListTag = block.ordered ? 'ol' : 'ul';
        return (
          <ListTag
            key={key}
            start={block.ordered && block.start !== 1 ? block.start : undefined}
            className={cn(
              'space-y-1 pl-4',
              block.ordered ? 'list-decimal' : 'list-disc',
            )}
          >
            {block.items.map((item, itemIdx) => (
              <li
                key={`${key}-li-${itemIdx}`}
                className={cn(
                  'break-words leading-relaxed marker:text-muted-foreground/70',
                  item.checked !== undefined && 'list-none -ml-4',
                )}
              >
                {item.checked !== undefined ? (
                  <span className="inline-flex items-start gap-1.5">
                    <input
                      type="checkbox"
                      checked={item.checked}
                      readOnly
                      className="mt-1 h-3 w-3 rounded border-border accent-primary"
                    />
                    <span>
                      {renderMultilineInline(item.text, `${key}-li-${itemIdx}`)}
                    </span>
                  </span>
                ) : (
                  renderMultilineInline(item.text, `${key}-li-${itemIdx}`)
                )}
                {item.children.length > 0 && (
                  <div className="mt-1 space-y-1">
                    {renderBlocks(item.children, `${key}-li-${itemIdx}-sub`)}
                  </div>
                )}
              </li>
            ))}
          </ListTag>
        );
      }
      case 'table':
        return (
          <div
            key={key}
            className="my-1.5 overflow-x-auto rounded-lg border border-border/60"
          >
            <table className="w-full border-collapse text-[11.5px]">
              <thead className="bg-foreground/[0.04]">
                <tr>
                  {block.headers.map((header, hIdx) => (
                    <th
                      key={`${key}-th-${hIdx}`}
                      className={cn(
                        'border-b border-border/60 px-2.5 py-1.5 font-semibold text-foreground',
                        alignmentClass(block.alignments[hIdx] ?? null),
                      )}
                    >
                      {renderInline(header, `${key}-th-${hIdx}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-border/40">
                {block.rows.map((row, rIdx) => (
                  <tr key={`${key}-tr-${rIdx}`}>
                    {row.map((cell, cIdx) => (
                      <td
                        key={`${key}-td-${rIdx}-${cIdx}`}
                        className={cn(
                          'px-2.5 py-1.5 align-top',
                          alignmentClass(block.alignments[cIdx] ?? null),
                        )}
                      >
                        {renderInline(cell, `${key}-td-${rIdx}-${cIdx}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
    }
  });
}

export interface MarkdownContentProps {
  content: string;
  className?: string;
}

export const MarkdownContent = memo(function MarkdownContent({
  content,
  className,
}: MarkdownContentProps) {
  const blocks = useMemo(() => parseBlocks(content), [content]);
  if (!content) return null;
  return (
    <div className={cn('space-y-2 break-words', className)}>
      {renderBlocks(blocks)}
    </div>
  );
});
