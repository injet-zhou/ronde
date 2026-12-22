// A small, dependency-free Markdown renderer for the local workbench.
// Untrusted issue bodies and Agent output are escaped. Only the tags built
// here reach the DOM, so raw HTML is shown as text instead of being executed.
// The parser also softens a few CommonMark edge cases that commonly affect
// Chinese text: emphasis next to full-width punctuation, soft line breaks
// between CJK lines, and Chinese ordered-list markers such as "1、".

const CJK =
  /[\u2E80-\u2FFF\u3000-\u303F\u3040-\u30FF\u3100-\u312F\u31A0-\u31BF\u3200-\u33FF\u3400-\u4DBF\u4E00-\u9FFF\uA000-\uA4CF\uAC00-\uD7AF\uF900-\uFAFF\uFE10-\uFE1F\uFE30-\uFE4F\uFF00-\uFFEF]/;
const ASCII_WORD = /[A-Za-z0-9]/;
const CJK_PUNCTUATION = /[\u3000-\u303F\uFF00-\uFFEF]/;
const ESCAPABLE = /[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/;

const isCjk = (char) => !!char && CJK.test(char);
const isAsciiWord = (char) => !!char && ASCII_WORD.test(char);
const isCjkBoundary = (char) => isCjk(char) || CJK_PUNCTUATION.test(char || "");

export function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function decodeEntity(match) {
  if (match[1]) {
    const code = Number(match[1]);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match[0];
  }
  if (match[2]) {
    const code = parseInt(match[2], 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match[0];
  }
  const name = match[3].toLowerCase();
  return (
    {
      amp: "&",
      lt: "<",
      gt: ">",
      quot: '"',
      apos: "'",
      nbsp: "\u00a0",
    }[name] ?? match[0]
  );
}

function safeUrl(raw) {
  let value = String(raw ?? "").trim();
  if (value.startsWith("<") && value.endsWith(">")) value = value.slice(1, -1).trim();
  value = value.replace(/\\([\\`*_{}[\]()#+\-.!~|<>])/g, "$1");
  if (!value || /[\u0000-\u001f\u007f]/.test(value)) return null;
  if (!/^(?:https?:\/\/|mailto:)/i.test(value)) return null;
  return value;
}

function normalizeLabel(value) {
  return String(value).trim().replace(/\s+/g, " ").toLowerCase();
}

function leadingSpaces(line) {
  const match = /^ */.exec(line);
  return match ? match[0].length : 0;
}

function listMatch(line) {
  let match = /^(\s{0,3})([-*+•])(\s+)(.*)$/.exec(line);
  if (match)
    return {
      ordered: false,
      style: "unordered",
      start: 1,
      indent: match[1].length,
      contentIndent: match[1].length + match[2].length + match[3].length,
      content: match[4],
    };
  match = /^(\s{0,3})(\d{1,9})([.)])(\s+)(.*)$/.exec(line);
  if (match)
    return {
      ordered: true,
      style: "ordered",
      start: Number(match[2]),
      indent: match[1].length,
      contentIndent:
        match[1].length + match[2].length + match[3].length + match[4].length,
      content: match[5],
    };
  match = /^(\s{0,3})(\d{1,9})、( *)(.*)$/.exec(line);
  if (match)
    return {
      ordered: true,
      style: "ordered-cn",
      start: Number(match[2]),
      indent: match[1].length,
      contentIndent: match[1].length + match[2].length + 1 + match[3].length,
      content: match[4],
    };
  match = /^(\s{0,3})[（(](\d{1,9})[）)]( *)(.*)$/.exec(line);
  if (match)
    return {
      ordered: true,
      style: "ordered-paren",
      start: Number(match[2]),
      indent: match[1].length,
      contentIndent: match[1].length + 2 + match[2].length + match[3].length,
      content: match[4],
    };
  return null;
}

function fenceMatch(line) {
  const match = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return null;
  return { char: match[1][0], length: match[1].length, info: match[2].trim() };
}

const horizontalRule = (line) => /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line);
const headingMatch = (line) => /^\s{0,3}(#{1,6})(?:\s+|$)(.*)$/.exec(line);
const setextMatch = (line) => /^\s{0,3}(=+|-+)\s*$/.exec(line);
const blockquoteMatch = (line) => /^\s{0,3}>\s?(.*)$/.exec(line);

function splitTableRow(line) {
  let value = line.trim();
  if (value.startsWith("|")) value = value.slice(1);
  if (value.endsWith("|") && !value.endsWith("\\|")) value = value.slice(0, -1);
  const cells = [];
  let current = "";
  let escaped = false;
  let ticks = 0;
  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (escaped) {
      current += "\\" + char;
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (char === "`") {
      let run = 1;
      while (value[i + run] === "`") run++;
      if (ticks === 0) ticks = run;
      else if (ticks === run) ticks = 0;
      current += "`".repeat(run);
      i += run - 1;
      continue;
    }
    if (char === "|" && ticks === 0) {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  if (escaped) current += "\\";
  cells.push(current.trim());
  return cells;
}

function isTableDelimiter(line) {
  const value = line.trim();
  if (!value || !value.includes("-") || !value.includes("|")) return false;
  const cells = splitTableRow(value);
  return cells.length > 0 && cells.every((cell) => /^:?-{1,}:?$/.test(cell.trim()));
}

function isTableStart(line, next) {
  return !!next && line.includes("|") && isTableDelimiter(next);
}

function tableAlign(cell) {
  const value = cell.trim();
  if (value.startsWith(":") && value.endsWith(":")) return "md-align-center";
  if (value.endsWith(":")) return "md-align-right";
  if (value.startsWith(":")) return "md-align-left";
  return "";
}

function startsBlock(line, next) {
  const trimmed = line.trimStart();
  return (
    !trimmed ||
    fenceMatch(line) !== null ||
    headingMatch(line) !== null ||
    blockquoteMatch(line) !== null ||
    horizontalRule(line) ||
    listMatch(line) !== null ||
    isTableStart(line, next) ||
    trimmed.startsWith("<!--")
  );
}

function collectReferences(lines) {
  const refs = new Map();
  const kept = [];
  let fence = null;
  for (const line of lines) {
    const open = fenceMatch(line);
    if (open) {
      if (!fence) fence = open;
      else if (
        open.char === fence.char &&
        open.length >= fence.length &&
        open.info === ""
      )
        fence = null;
      kept.push(line);
      continue;
    }
    if (fence) {
      kept.push(line);
      continue;
    }
    const match =
      /^\s{0,3}\[([^\]\n]+)\]:\s*(?:<([^>\n]*)>|(\S+))(?:\s+(?:"([^"]*)"|'([^']*)'|\(([^)]*)\)))?\s*$/.exec(
        line,
      );
    if (match) {
      const label = normalizeLabel(match[1]);
      if (!refs.has(label))
        refs.set(label, {
          url: match[2] ?? match[3] ?? "",
          title: match[4] ?? match[5] ?? match[6] ?? "",
        });
      continue;
    }
    kept.push(line);
  }
  return { refs, lines: kept };
}

function findMatchingBracket(text, start) {
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (char === "\\") {
      i++;
      continue;
    }
    if (char === "`") {
      let run = 1;
      while (text[i + run] === "`") run++;
      const fence = "`".repeat(run);
      const end = text.indexOf(fence, i + run);
      if (end >= 0) {
        i = end + run - 1;
        continue;
      }
      i += run - 1;
      continue;
    }
    if (char === "[") depth++;
    else if (char === "]") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parseDestination(text, open) {
  // open points at "("; returns { url, title, end } with end after ")".
  let i = open + 1;
  while (i < text.length && /\s/.test(text[i])) i++;
  let url = "";
  if (text[i] === "<") {
    i++;
    const start = i;
    while (i < text.length && text[i] !== ">") {
      if (text[i] === "\\" && i + 1 < text.length) i += 2;
      else if (text[i] === "\n") return null;
      else i++;
    }
    if (text[i] !== ">") return null;
    url = text.slice(start, i);
    i++;
  } else {
    const start = i;
    let depth = 0;
    while (i < text.length) {
      const char = text[i];
      if (char === "\\" && i + 1 < text.length) {
        i += 2;
        continue;
      }
      if (char === "(") depth++;
      else if (char === ")") {
        if (depth === 0) break;
        depth--;
      } else if (/\s/.test(char)) break;
      i++;
    }
    url = text.slice(start, i);
  }
  while (i < text.length && /\s/.test(text[i])) i++;
  let title = "";
  const quote = text[i];
  if (quote === '"' || quote === "'" || quote === "(") {
    const close = quote === "(" ? ")" : quote;
    i++;
    const start = i;
    while (i < text.length && text[i] !== close) {
      if (text[i] === "\\" && i + 1 < text.length) i += 2;
      else i++;
    }
    if (text[i] !== close) return null;
    title = text.slice(start, i).replace(/\\([\\"'()])/g, "$1");
    i++;
  }
  while (i < text.length && /\s/.test(text[i])) i++;
  if (text[i] !== ")") return null;
  return { url, title, end: i + 1 };
}

function parseLinkAt(text, start, ctx, image) {
  const close = findMatchingBracket(text, start);
  if (close < 0) return null;
  const labelRaw = text.slice(start + 1, close);
  let end = close + 1;
  let url;
  let title = "";
  if (text[end] === "(") {
    const parsed = parseDestination(text, end);
    if (!parsed) return null;
    url = parsed.url;
    title = parsed.title;
    end = parsed.end;
  } else if (text[end] === "[") {
    const refClose = text.indexOf("]", end + 1);
    if (refClose < 0) return null;
    let ref = text.slice(end + 1, refClose);
    if (!ref) ref = labelRaw;
    const def = ctx.refs.get(normalizeLabel(ref));
    if (!def) return null;
    url = def.url;
    title = def.title;
    end = refClose + 1;
  } else return null;
  const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
  if (image) {
    const alt = labelRaw
      .replace(/\\([\\`*_{}[\]()#+\-.!~|<>])/g, "$1")
      .replace(/[*_~`]/g, "")
      .trim();
    const safe = safeUrl(url);
    const textLabel = `[图片${alt ? "：" + alt : ""}]`;
    const html = safe
      ? `<a href="${escapeHtml(safe)}"${titleAttr} target="_blank" rel="noreferrer noopener">${escapeHtml(textLabel)}</a>`
      : `<span class="md-image">${escapeHtml(textLabel)}</span>`;
    return { html, end };
  }
  const label = renderInline(labelRaw, { ...ctx, inLink: true });
  const safe = safeUrl(url);
  if (!safe) return { html: label, end };
  const external = /^https?:/i.test(safe);
  return {
    html: `<a href="${escapeHtml(safe)}"${titleAttr}${external ? ' target="_blank" rel="noreferrer noopener"' : ""}>${label}</a>`,
    end,
  };
}

function findClosingDelimiter(text, start, char, use) {
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let run = 1;
      while (text[i + run] === "`") run++;
      const fence = "`".repeat(run);
      let search = i + run;
      let found = -1;
      while ((search = text.indexOf(fence, search)) >= 0) {
        let end = search;
        while (text[end] === "`") end++;
        if (end - search === run) {
          found = search;
          break;
        }
        search = end;
      }
      if (found >= 0) i = found + run;
      else i += run;
      continue;
    }
    if (ch === "<") {
      const auto = /^<((?:https?:\/\/|mailto:)[^<>\s]+)>/i.exec(text.slice(i));
      if (auto) {
        i += auto[0].length;
        continue;
      }
      const comment = /^<!--[\s\S]*?-->/.exec(text.slice(i));
      if (comment) {
        i += comment[0].length;
        continue;
      }
      i++;
      continue;
    }
    if (ch === "[") {
      const close = findMatchingBracket(text, i);
      if (close > i) {
        const after = text[close + 1];
        if (after === "(") {
          const dest = parseDestination(text, close + 1);
          if (dest) {
            i = dest.end;
            continue;
          }
        }
        if (after === "[") {
          const refEnd = text.indexOf("]", close + 2);
          if (refEnd > close) {
            i = refEnd + 1;
            continue;
          }
        }
      }
      i++;
      continue;
    }
    if (ch === char) {
      let run = 1;
      while (text[i + run] === char) run++;
      const before = text[i - 1] ?? "";
      const after = text[i + run] ?? "";
      const intraword =
        char === "_" && isAsciiWord(before) && isAsciiWord(after);
      const closable = !!before && !/\s/.test(before) && !intraword;
      if (closable && run >= use) {
        // Consume the delimiter from the end of a longer run so inner
        // emphasis can close first: **a *b*** and *a **b*** both work.
        return i + run - use;
      }
      i += run;
      continue;
    }
    i++;
  }
  return -1;
}

function renderInline(text, ctx) {
  let out = "";
  let i = 0;
  const length = text.length;
  while (i < length) {
    const ch = text[i];
    if (ch === "\\") {
      const next = text[i + 1];
      if (next === "\n") {
        out += "<br>";
        i += 2;
        continue;
      }
      if (next && ESCAPABLE.test(next)) {
        out += escapeHtml(next);
        i += 2;
        continue;
      }
      out += "\\";
      i++;
      continue;
    }
    if (ch === "`") {
      let run = 1;
      while (text[i + run] === "`") run++;
      const fence = "`".repeat(run);
      let search = i + run;
      let close = -1;
      while ((search = text.indexOf(fence, search)) >= 0) {
        let end = search;
        while (text[end] === "`") end++;
        if (end - search === run) {
          close = search;
          break;
        }
        search = end;
      }
      if (close >= 0) {
        let code = text.slice(i + run, close).replace(/\n/g, " ");
        if (
          code.length >= 2 &&
          code.startsWith(" ") &&
          code.endsWith(" ") &&
          code.trim() !== ""
        )
          code = code.slice(1, -1);
        out += `<code>${escapeHtml(code)}</code>`;
        i = close + run;
        continue;
      }
      out += escapeHtml(fence);
      i += run;
      continue;
    }
    if (ch === "\n") {
      if (out.endsWith("  ")) {
        out = out.slice(0, -2) + "<br>";
      } else {
        let prev = i - 1;
        while (prev >= 0 && /[ \t]/.test(text[prev])) prev--;
        let next = i + 1;
        while (next < length && /[ \t]/.test(text[next])) next++;
        const before = prev >= 0 ? text[prev] : "";
        const after = next < length ? text[next] : "";
        out += isCjkBoundary(before) || isCjkBoundary(after) ? "<br>" : " ";
      }
      i++;
      continue;
    }
    if (ch === "&") {
      const match =
        /^&(?:#(\d{1,7})|#x([0-9a-fA-F]{1,6})|([a-zA-Z][a-zA-Z0-9]{1,31}));/.exec(
          text.slice(i),
        );
      if (match) {
        out += escapeHtml(decodeEntity(match));
        i += match[0].length;
        continue;
      }
      out += "&amp;";
      i++;
      continue;
    }
    if (ch === "!" && text[i + 1] === "[") {
      const image = parseLinkAt(text, i + 1, ctx, true);
      if (image) {
        out += image.html;
        i = image.end;
        continue;
      }
    }
    if (ch === "[") {
      const link = parseLinkAt(text, i, ctx, false);
      if (link) {
        out += link.html;
        i = link.end;
        continue;
      }
    }
    if (ch === "<") {
      const auto = /^<((?:https?:\/\/|mailto:)[^<>\s]+)>/i.exec(text.slice(i));
      if (auto) {
        const url = safeUrl(auto[1]);
        if (url) {
          const external = /^https?:/i.test(url);
          out += `<a href="${escapeHtml(url)}"${external ? ' target="_blank" rel="noreferrer noopener"' : ""}>${escapeHtml(auto[1])}</a>`;
          i += auto[0].length;
          continue;
        }
      }
      const comment = /^<!--[\s\S]*?-->/.exec(text.slice(i));
      if (comment) {
        i += comment[0].length;
        continue;
      }
      out += "&lt;";
      i++;
      continue;
    }
    if (ch === "*" || ch === "_" || ch === "~") {
      let run = 1;
      while (text[i + run] === ch) run++;
      if (ch === "~") {
        if (run >= 2) {
          const after = text[i + 2];
          if (after && !/\s/.test(after)) {
            const close = findClosingDelimiter(text, i + 2, "~", 2);
            if (close >= 0) {
              out += `<del>${renderInline(text.slice(i + 2, close), ctx)}</del>`;
              i = close + 2;
              continue;
            }
          }
        }
        out += escapeHtml(text.slice(i, i + run));
        i += run;
        continue;
      }
      const use = run >= 3 ? 3 : run >= 2 ? 2 : 1;
      const delim = ch.repeat(use);
      const after = text[i + use] ?? "";
      const before = text[i - 1] ?? "";
      const intraword =
        ch === "_" && isAsciiWord(before) && isAsciiWord(after);
      const canOpen =
        !!after && !/\s/.test(after) && !intraword && text[i + use] !== undefined;
      if (canOpen) {
        const close = findClosingDelimiter(text, i + use, ch, use);
        if (close >= 0) {
          const inner = renderInline(text.slice(i + use, close), ctx);
          out +=
            use === 3
              ? `<em><strong>${inner}</strong></em>`
              : use === 2
                ? `<strong>${inner}</strong>`
                : `<em>${inner}</em>`;
          i = close + use;
          continue;
        }
      }
      out += escapeHtml(text.slice(i, i + run));
      i += run;
      continue;
    }
    if (
      !ctx.inLink &&
      (text.startsWith("http://", i) || text.startsWith("https://", i)) &&
      (i === 0 || !/[A-Za-z0-9._-]/.test(text[i - 1]))
    ) {
      let end = i;
      while (
        end < length &&
        !/[\s<>"'`\u3000-\u303F\uFF00-\uFFEF]/.test(text[end])
      )
        end++;
      let url = text.slice(i, end);
      let trailing = "";
      while (/[.,;:!?)]$/.test(url)) {
        if (url.endsWith(")")) {
          const opens = (url.match(/\(/g) ?? []).length;
          const closes = (url.match(/\)/g) ?? []).length;
          if (closes <= opens) break;
        }
        trailing = url.slice(-1) + trailing;
        url = url.slice(0, -1);
      }
      if (url.length > "https://".length) {
        const external = /^https?:/i.test(url);
        out += `<a href="${escapeHtml(url)}"${external ? ' target="_blank" rel="noreferrer noopener"' : ""}>${escapeHtml(url)}</a>${escapeHtml(trailing)}`;
        i = end;
        continue;
      }
    }
    out += escapeHtml(ch);
    i++;
  }
  return out;
}

export function renderInlineMarkdown(source = "") {
  const text = String(source ?? "").replace(/\r\n?/g, "\n");
  if (!text) return "";
  const { refs } = collectReferences(text.split("\n"));
  return renderInline(text, { refs, inLink: false });
}

function parseTable(lines, start, ctx) {
  const header = splitTableRow(lines[start]);
  const alignments = splitTableRow(lines[start + 1]).map(tableAlign);
  const cell = (tag, value, index) =>
    `<${tag}${alignments[index] ? ` class="${alignments[index]}"` : ""}>${renderInline(value, ctx)}</${tag}>`;
  let html = `<div class="md-table-wrap"><table><thead><tr>${header
    .map((value, index) => cell("th", value, index))
    .join("")}</tr></thead>`;
  const rows = [];
  let i = start + 2;
  while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
    const values = splitTableRow(lines[i]);
    rows.push(
      `<tr>${header
        .map((_, index) => cell("td", values[index] ?? "", index))
        .join("")}</tr>`,
    );
    i++;
  }
  if (rows.length) html += `<tbody>${rows.join("")}</tbody>`;
  html += "</table></div>";
  return { html, next: i };
}

function parseList(lines, start, ctx) {
  const first = listMatch(lines[start]);
  if (!first) return null;
  const ordered = first.ordered;
  const baseIndent = first.indent;
  const startNumber = first.start;
  const items = [];
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      let next = i + 1;
      while (next < lines.length && !lines[next].trim()) next++;
      if (next >= lines.length) break;
      const nextMatch = listMatch(lines[next]);
      const nextIndent = leadingSpaces(lines[next]);
      if (nextMatch && nextMatch.indent === baseIndent) {
        if (nextMatch.ordered !== ordered || nextMatch.style !== first.style) break;
        i = next;
        continue;
      }
      if (nextIndent > baseIndent && items.length) {
        items[items.length - 1].lines.push("");
        i++;
        continue;
      }
      break;
    }
    const match = listMatch(line);
    const indent = leadingSpaces(line);
    if (match && match.indent === baseIndent) {
      if (match.ordered !== ordered || match.style !== first.style) break;
      const task = /^\[([ xX])\]\s+(.*)$/.exec(match.content);
      items.push({
        lines: [task ? task[2] : match.content],
        task: !!task,
        checked: task ? task[1].toLowerCase() === "x" : false,
        contentIndent: match.contentIndent,
      });
      i++;
      continue;
    }
    if (match && match.indent <= baseIndent) break;
    if (!items.length) break;
    if (indent > baseIndent) {
      const item = items[items.length - 1];
      item.lines.push(line.slice(Math.min(indent, item.contentIndent)));
      i++;
      continue;
    }
    // Lazy paragraph continuation directly below a list item.
    if (
      !startsBlock(line, lines[i + 1]) &&
      !horizontalRule(line) &&
      !/^#{1,6}\s/.test(line.trimStart())
    ) {
      items[items.length - 1].lines.push(line.trimStart());
      i++;
      continue;
    }
    break;
  }
  let html = ordered
    ? `<ol${startNumber !== 1 ? ` start="${startNumber}"` : ""}>`
    : "<ul>";
  for (const item of items) {
    while (item.lines.length && !item.lines[item.lines.length - 1].trim())
      item.lines.pop();
    let inner = parseBlocks(item.lines, ctx);
    const hasBlank = item.lines.slice(1).some((line) => !line.trim());
    if (!hasBlank && inner.startsWith("<p>")) {
      const end = inner.indexOf("</p>");
      if (end >= 0) inner = inner.slice(3, end) + inner.slice(end + 4);
    }
    const task = item.task
      ? `<input type="checkbox" disabled${item.checked ? " checked" : ""} aria-label="${item.checked ? "已完成" : "未完成"}">`
      : "";
    html += `<li${item.task ? ' class="md-task-item"' : ""}>${task}${inner}</li>`;
  }
  html += ordered ? "</ol>" : "</ul>";
  return { html, next: i };
}

function parseFence(lines, start) {
  const fence = fenceMatch(lines[start]);
  const content = [];
  let i = start + 1;
  while (i < lines.length) {
    const close = fenceMatch(lines[i]);
    if (
      close &&
      close.char === fence.char &&
      close.length >= fence.length &&
      close.info === ""
    ) {
      i++;
      break;
    }
    content.push(lines[i]);
    i++;
  }
  const lang = fence.info.split(/\s+/)[0] ?? "";
  const safeLang = /^[\w+#.-]+$/.test(lang) ? lang : "";
  return {
    html: `<pre class="md-code"><code${safeLang ? ` class="language-${escapeHtml(safeLang)}"` : ""}>${escapeHtml(content.join("\n"))}</code></pre>`,
    next: i,
  };
}

function parseBlockquote(lines, start, ctx) {
  const inner = [];
  let i = start;
  while (i < lines.length) {
    const match = blockquoteMatch(lines[i]);
    if (match) {
      inner.push(match[1]);
      i++;
      continue;
    }
    if (!lines[i].trim()) {
      // A blank quote line belongs to the quote only when the next line is
      // still quoted.
      if (i + 1 < lines.length && blockquoteMatch(lines[i + 1])) {
        inner.push("");
        i++;
        continue;
      }
      break;
    }
    // Lazy continuation of a quoted paragraph.
    if (inner.length && !startsBlock(lines[i], lines[i + 1])) {
      inner.push(lines[i]);
      i++;
      continue;
    }
    break;
  }
  return { html: `<blockquote>${parseBlocks(inner, ctx)}</blockquote>`, next: i };
}

function parseBlocks(lines, ctx) {
  const html = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    const trimmed = line.trimStart();

    if (trimmed.startsWith("<!--")) {
      let j = i;
      while (j < lines.length && !lines[j].includes("-->")) j++;
      i = Math.min(j + 1, lines.length);
      continue;
    }

    if (fenceMatch(line)) {
      const parsed = parseFence(lines, i);
      html.push(parsed.html);
      i = parsed.next;
      continue;
    }

    const heading = headingMatch(line);
    if (heading) {
      const level = heading[1].length;
      const text = heading[2].replace(/\s+#+\s*$/, "").trim();
      html.push(`<h${level}>${renderInline(text, ctx)}</h${level}>`);
      i++;
      continue;
    }

    if (horizontalRule(line)) {
      html.push("<hr>");
      i++;
      continue;
    }

    if (blockquoteMatch(line)) {
      const parsed = parseBlockquote(lines, i, ctx);
      html.push(parsed.html);
      i = parsed.next;
      continue;
    }

    const list = listMatch(line);
    if (list) {
      const parsed = parseList(lines, i, ctx);
      if (parsed) {
        html.push(parsed.html);
        i = parsed.next;
        continue;
      }
    }

    if (isTableStart(line, lines[i + 1])) {
      const parsed = parseTable(lines, i, ctx);
      html.push(parsed.html);
      i = parsed.next;
      continue;
    }

    if (i + 1 < lines.length && line.trim() && setextMatch(lines[i + 1])) {
      const level = lines[i + 1].trim()[0] === "=" ? 1 : 2;
      html.push(`<h${level}>${renderInline(line.trim(), ctx)}</h${level}>`);
      i += 2;
      continue;
    }

    if (/^(?: {4}|\t)/.test(line)) {
      const code = [];
      let j = i;
      while (j < lines.length) {
        if (/^(?: {4}|\t)/.test(lines[j])) {
          code.push(lines[j].replace(/^(?: {4}|\t)/, ""));
          j++;
        } else if (!lines[j].trim()) {
          code.push("");
          j++;
        } else break;
      }
      while (code.length && !code[code.length - 1]) code.pop();
      html.push(`<pre class="md-code"><code>${escapeHtml(code.join("\n"))}</code></pre>`);
      i = j;
      continue;
    }

    const paragraph = [line.trim()];
    i++;
    while (i < lines.length && lines[i].trim() && !startsBlock(lines[i], lines[i + 1])) {
      paragraph.push(lines[i].trim());
      i++;
    }
    const rendered = renderInline(paragraph.join("\n"), ctx);
    if (rendered.trim()) html.push(`<p>${rendered}</p>`);
  }
  return html.join("\n");
}

export function renderMarkdown(source) {
  const text = String(source ?? "").replace(/\r\n?/g, "\n");
  if (!text.trim()) return "";
  const seen = collectReferences(text.split("\n"));
  const ctx = { refs: seen.refs, inLink: false };
  return parseBlocks(seen.lines, ctx);
}
