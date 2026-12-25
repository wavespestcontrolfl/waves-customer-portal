/**
 * Plain-markdown reader (offer letter, signed copy, applicant offer page,
 * Knowledge articles on tech and admin screens).
 * Returns React nodes only (no dangerouslySetInnerHTML): headings, bullet and
 * numbered lists (with one nested level), pipe tables (with <br> cell breaks),
 * rules, paragraphs, **bold**, *italic*, `inline code` and [label](https://...)
 * links. Any other link target stays literal text, and raw HTML shows as text.
 * A trailing heading anchor ` {#anchor}` is dropped. No app-specific imports.
 */
import React from "react";

const INLINE_RE = /`([^`\n]+)`|\[([^\]\n]+)\]\((https:\/\/[^\s)]+)\)|\*\*([^*\n]+)\*\*|\*(?!\s)([^*\n]*[^\s*])\*/g;
const EMPHASIS_INNER_RE = /`([^`\n]+)`|\[([^\]\n]+)\]\((https:\/\/[^\s)]+)\)/g;
const TABLE_BR_TOKEN_RE = /`[^`\n]+`|<br\s*\/?>/gi;
const ANCHOR_RE = /\s+\{#[^}]*\}\s*$/;

const CODE_CLASS =
  "rounded px-1 py-0.5 text-[0.9em] font-mono bg-[var(--safe-md-soft,#F1F7FA)] text-[var(--safe-md-navy,#04395E)]";
const LINK_CLASS =
  "underline text-[var(--safe-md-navy,#04395E)] decoration-[var(--safe-md-link-rule,#F0A500)] underline-offset-2";
const STRONG_CLASS = "font-semibold text-[var(--safe-md-navy,#04395E)]";

function renderInline(value, allowEmphasis = true, prefix = "i") {
  const text = String(value);
  const re = allowEmphasis ? INLINE_RE : EMPHASIS_INNER_RE;
  const out = [];
  let last = 0;
  let idx = 0;
  re.lastIndex = 0;
  for (let match = re.exec(text); match; match = re.exec(text)) {
    if (match.index > last) out.push(text.slice(last, match.index));
    const key = `${prefix}-${idx}`;
    if (match[1] !== undefined) out.push(<code key={key} className={CODE_CLASS}>{match[1]}</code>);
    else if (match[2] !== undefined) {
      out.push(<a key={key} href={match[3]} target="_blank" rel="noopener noreferrer" className={LINK_CLASS}>{match[2]}</a>);
    } else if (match[4] !== undefined) {
      out.push(<strong key={key} className={STRONG_CLASS}>{renderInline(match[4], false, `${key}b`)}</strong>);
    } else {
      out.push(<em key={key}>{renderInline(match[5], false, `${key}e`)}</em>);
    }
    last = match.index + match[0].length;
    idx += 1;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function splitTableCellBreaks(value) {
  const text = String(value);
  const parts = [];
  let last = 0;
  TABLE_BR_TOKEN_RE.lastIndex = 0;
  for (let match = TABLE_BR_TOKEN_RE.exec(text); match; match = TABLE_BR_TOKEN_RE.exec(text)) {
    if (match[0][0] === "`") continue;
    parts.push(text.slice(last, match.index));
    last = match.index + match[0].length;
  }
  parts.push(text.slice(last));
  return parts;
}

function renderTableCell(value) {
  const segments = splitTableCellBreaks(value);
  if (segments.length === 1) return renderInline(segments[0]);
  return segments.map((seg, idx) => <React.Fragment key={idx}>{idx > 0 && <br />}{renderInline(seg)}</React.Fragment>);
}

const HEADING_RE = /^(#{1,6})\s+(.*)$/;
const TOP_BULLET_RE = /^[-*]\s+(.*)$/;
const NESTED_BULLET_RE = /^(?: {2,}|\t+)[-*]\s+(.*)$/;
// A numbered item keeps its own number (up to 9 digits, as in CommonMark).
const TOP_NUMBER_RE = /^(\d{1,9})[.)]\s+(.*)$/;
const NESTED_NUMBER_RE = /^(?: {2,}|\t+)(\d{1,9})[.)]\s+(.*)$/;
const RULE_RE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const TABLE_SEP_RE = /^\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?$/;
const MAX_TABLE_COLS = 12;
const MAX_TABLE_ROWS = 200;
const MAX_TABLE_CELLS = 1000;

function parseListLine(line) {
  if (RULE_RE.test(line)) return null;
  let match = NESTED_BULLET_RE.exec(line);
  if (match) return { nested: true, type: "ul", text: match[1] };
  match = NESTED_NUMBER_RE.exec(line);
  if (match) return { nested: true, type: "ol", number: Number(match[1]), text: match[2] };
  match = TOP_BULLET_RE.exec(line);
  if (match) return { nested: false, type: "ul", text: match[1] };
  match = TOP_NUMBER_RE.exec(line);
  if (match) return { nested: false, type: "ol", number: Number(match[1]), text: match[2] };
  return null;
}

function appendSublistItem(parentItem, parsed) {
  const lastSub = parentItem.sublists[parentItem.sublists.length - 1];
  const entry = parsed.type === "ol" ? { text: parsed.text, number: parsed.number } : { text: parsed.text };
  if (lastSub && lastSub.type === parsed.type) lastSub.items.push(entry);
  else parentItem.sublists.push({ type: parsed.type, items: [entry] });
}

function splitTableCells(line) {
  const trimmed = line.trim();
  const inner = trimmed.startsWith("|") ? trimmed.slice(1) : trimmed;
  const cells = [];
  let current = "";
  let endedWithUnescapedPipe = false;
  for (let i = 0; i < inner.length; i += 1) {
    if (inner[i] === "\\" && inner[i + 1] === "|") {
      current += "|";
      endedWithUnescapedPipe = false;
      i += 1;
    } else if (inner[i] === "|") {
      cells.push(current.trim());
      current = "";
      endedWithUnescapedPipe = true;
    } else {
      current += inner[i];
      endedWithUnescapedPipe = false;
    }
  }
  if (!endedWithUnescapedPipe) cells.push(current.trim());
  return cells;
}

function tryParseTable(lines, startIndex, remainingCells) {
  if (startIndex + 1 >= lines.length) return null;
  if (!lines[startIndex].includes("|") || !TABLE_SEP_RE.test(lines[startIndex + 1].trim())) return null;
  const headers = splitTableCells(lines[startIndex]);
  if (headers.length < 2 || headers.length > MAX_TABLE_COLS) return null;
  const rows = [];
  let cursor = startIndex + 2;
  while (cursor < lines.length && lines[cursor].includes("|") && lines[cursor].trim()) {
    if (rows.length >= MAX_TABLE_ROWS) return null;
    const cells = splitTableCells(lines[cursor]);
    if (cells.length > headers.length) return null;
    rows.push(cells);
    cursor += 1;
  }
  const cells = headers.length * (rows.length + 1);
  if (cells > remainingCells) return null;
  return { headers, rows, cells, nextIndex: cursor };
}

function pushListEntry(currentList, parsed, flushList) {
  if (parsed.nested && currentList && currentList.items.length > 0) {
    appendSublistItem(currentList.items[currentList.items.length - 1], parsed);
    return currentList;
  }
  let list = currentList;
  if (list && list.type !== parsed.type) {
    flushList();
    list = null;
  }
  list = list || { type: parsed.type, items: [] };
  // "1. Hours", a blank line, then "2. Pay" are two lists; each item shows its own number, so Pay still reads 2.
  const entry = parsed.type === "ol"
    ? { text: parsed.text, number: parsed.number, sublists: [] }
    : { text: parsed.text, sublists: [] };
  list.items.push(entry);
  return list;
}

export function parseBlocks(markdown) {
  const blocks = [];
  const lines = String(markdown || "").replace(/\r/g, "").split("\n");
  let para = [];
  let list = null;
  let renderedCells = 0;
  const flushPara = () => {
    if (para.length) blocks.push({ type: "p", text: para.join("\n") });
    para = [];
  };
  const flushList = () => {
    if (list) blocks.push(list);
    list = null;
  };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const table = tryParseTable(lines, i, MAX_TABLE_CELLS - renderedCells);
    if (table) {
      flushPara();
      flushList();
      blocks.push({ type: "table", headers: table.headers, rows: table.rows });
      renderedCells += table.cells;
      i = table.nextIndex - 1;
      continue;
    }
    const heading = HEADING_RE.exec(line);
    const listLine = heading ? null : parseListLine(line);
    if (!line.trim() || RULE_RE.test(line) || heading) {
      flushPara();
      flushList();
      if (heading) blocks.push({ type: "h", level: heading[1].length, text: heading[2].replace(ANCHOR_RE, "") });
      else if (line.trim()) blocks.push({ type: "hr" });
    } else if (listLine) {
      flushPara();
      list = pushListEntry(list, listLine, flushList);
    } else {
      flushList();
      para.push(line);
    }
  }
  flushPara();
  flushList();
  return blocks;
}

function TableBlock({ block }) {
  return (
    <div className="my-3 overflow-x-auto rounded-md border border-[var(--safe-md-rule,#D5DEE5)]">
      <table className="w-full border-collapse text-14 text-[var(--safe-md-ink,#1E293B)] [overflow-wrap:normal] break-normal">
        <thead>
          <tr className="bg-[var(--safe-md-soft,#F1F7FA)] border-b-2 border-[var(--safe-md-accent,#04395E)]">
            {block.headers.map((header, idx) => (
              <th key={idx} className="px-3 py-2 text-left font-bold text-[var(--safe-md-navy,#04395E)]">
                {renderTableCell(header)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {block.rows.map((row, rowIdx) => (
            <tr key={rowIdx} className="border-b border-[var(--safe-md-rule,#D5DEE5)] last:border-b-0">
              {block.headers.map((_, colIdx) => (
                <td key={colIdx} className="px-3 py-2 align-top">
                  {renderTableCell(row[colIdx] ?? "")}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function headingClassForLevel(level) {
  const base = "font-bold text-[var(--safe-md-navy,#04395E)] first:mt-0";
  if (level <= 1) return `text-[18px] ${base} mt-5 mb-2 border-b border-[var(--safe-md-rule,#D5DEE5)] pb-1`;
  if (level === 2) return `text-[16px] ${base} mt-4 mb-1.5 border-b border-[var(--safe-md-rule,#D5DEE5)] pb-1`;
  return `text-[15px] ${base} mt-3.5 mb-1`;
}

function Sublists({ sublists }) {
  if (!sublists?.length) return null;
  return sublists.map((sub, subIdx) => {
    const SubList = sub.type === "ol" ? "ol" : "ul";
    return (
      <SubList key={subIdx} className={`mt-1 mb-0.5 pl-5 space-y-1 ${sub.type === "ol" ? "list-decimal" : "list-[circle]"}`}>
        {sub.items.map((item, idx) => <li key={idx} value={item.number}>{renderInline(item.text)}</li>)}
      </SubList>
    );
  });
}

function Block({ block }) {
  if (block.type === "hr") return <hr className="border-hairline border-[var(--safe-md-rule,#D5DEE5)] my-4" />;
  if (block.type === "table") return <TableBlock block={block} />;
  if (block.type === "h") {
    return (
      <div className={headingClassForLevel(block.level)} role="heading" aria-level={Math.min(block.level + 2, 6)}>
        {renderInline(block.text)}
      </div>
    );
  }
  if (block.type === "p") {
    return <p className="text-[15px] leading-relaxed text-[var(--safe-md-ink,#1E293B)] mb-2.5 last:mb-0 whitespace-pre-line">{renderInline(block.text)}</p>;
  }
  const List = block.type === "ol" ? "ol" : "ul";
  return (
    <List className={`text-[15px] leading-relaxed text-[var(--safe-md-ink,#1E293B)] mb-2.5 last:mb-0 pl-5 space-y-1 ${block.type === "ol" ? "list-decimal" : "list-disc"}`}>
      {block.items.map((item, i) => (
        <li key={i} value={item.number}>
          {renderInline(item.text)}
          <Sublists sublists={item.sublists} />
        </li>
      ))}
    </List>
  );
}

// The points of a list one by one, a numbered one with its number. Anything else is one point.
function pointsOf(block, at) {
  if (!block.items) return [<Block key={at} block={block} />];
  return block.items.map((item, i) => (
    <React.Fragment key={`${at}-${i}`}>
      <Block block={{ type: "p", text: item.number ? `${item.number}. ${item.text}` : item.text }} />
      <Sublists sublists={item.sublists} />
    </React.Fragment>
  ));
}

/** The text cut at its headings, for a screen that gives each its own card: [heading, [point, ...]]. Text before the first heading has none. */
export function markdownSections(markdown) {
  const sections = [["", []]];
  parseBlocks(markdown).forEach((block, at) => {
    if (block.type === "h") sections.push([block.text.replace(/[*`]/g, ""), []]);
    else if (block.type !== "hr") sections[sections.length - 1][1].push(...pointsOf(block, at));
  });
  return sections.filter(([heading, points]) => heading || points.length);
}

export default function SafeMarkdown({ markdown, className = "", style }) {
  const blocks = parseBlocks(markdown);
  return (
    <div className={`[overflow-wrap:anywhere] ${className}`.trim()} style={style}>
      {blocks.map((block, i) => (
        <Block key={i} block={block} />
      ))}
    </div>
  );
}
