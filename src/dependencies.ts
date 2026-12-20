import type { Issue, Snapshot } from "./model.ts";

function stripComments(raw: string, hidden: boolean) {
  // Inline code can contain a literal comment marker. Pair exact-width
  // backtick runs in one pass so an unmatched run still allows comments.
  const marks = [...raw.matchAll(/\x60+|<!--|-->/g)];
  const next = new Map<number, number>();
  const closing = new Map<number, number>();
  for (let i = marks.length - 1; i >= 0; i--) {
    const token = marks[i]![0];
    if (token[0] !== "\x60") continue;
    const end = next.get(token.length);
    if (end !== undefined) closing.set(i, end);
    next.set(token.length, i);
  }
  let line = "";
  let start = 0;
  for (let i = 0; i < marks.length; i++) {
    const { 0: token, index } = marks[i]!;
    if (hidden) {
      if (token === "-->") {
        hidden = false;
        start = index + 3;
      }
      continue;
    }
    let backslashes = 0;
    while (raw[index - backslashes - 1] === "\\") backslashes++;
    if (backslashes % 2) continue;
    if (token === "<!--") {
      line += raw.slice(start, index);
      hidden = true;
    } else {
      i = closing.get(i) ?? i;
    }
  }
  if (!hidden) line += raw.slice(start);
  return { line, hidden };
}

// Only interpret stand-alone declarations. Examples, quoted discussions,
// indented code and hidden template notes are not instructions to schedule work.
function* lines(body: string) {
  let fence = "";
  let indent = 0;
  let hidden = false;
  for (const raw of body.split(/\r\n?|\n/)) {
    if (fence) {
      const end = /^( *)(\x60{3,}|~{3,})[ \t]*$/.exec(raw);
      if (end && end[1]!.length <= indent + 3 && end[2]!.startsWith(fence)) fence = "";
      continue;
    }
    if (!hidden) {
      const opening = /^( {0,3}(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)?)(\x60{3,}|~{3,})(.*)$/.exec(raw);
      if (opening && !(opening[2]!.startsWith("\x60") && opening[3]!.includes("\x60"))) {
        indent = opening[1]!.trim() ? opening[1]!.length : 0;
        fence = opening[2]!;
        continue;
      }
      if (/^(?: {4}| {0,3}[\t>])/.test(raw)) continue;
    }
    if (!hidden && !raw.includes("<!--")) {
      if (raw.trim()) yield raw;
      continue;
    }
    const visible = stripComments(raw, hidden);
    hidden = visible.hidden;
    if (visible.line.trim()) yield visible.line;
  }
}

const short = /^(?:([\w.-]+(?:\/[\w.-]+)+))?#(\d+)$/;
const githubLink = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)\/?$/i;
const gitlabLink = /^\/([\w.-]+(?:\/[\w.-]+)+)\/-\/(?:issues|work_items)\/(\d+)\/?$/i;

// Only unwrap a Markdown link when its visible Issue reference agrees
// with its target. Leave conflicts intact for the malformed-list guard.
function unwrapLinks(value: string, link: (text: string) => RegExpExecArray | null) {
  return value.replace(
    /\[([^[\]]+)\]\(([^\s()]+)\)|<([^<>\s]+)>/g,
    (
      full: string,
      label: string | undefined,
      url: string | undefined,
      auto: string | undefined,
    ) => {
      const target = url ?? auto!;
      const actual = link(target);
      if (!actual) return full;
      if (label) {
        const visible = short.exec(label.trim()) ?? link(label.trim());
        if (
          visible
            ? visible[2] !== actual[2] ||
              (visible[1] && visible[1].toLowerCase() !== actual[1]!.toLowerCase())
            : mentionsRef.test(label)
        )
          return full;
      }
      return target;
    },
  );
}

const startsWithRef =
  /^(?:(?:[\w.-]+(?:\/[\w.-]+)+)?#\d|https?:\/\/[^\s]+\/(?:issues|work_items)\/\d)/i;
const mentionsRef = /#\d|\/(?:issues|work_items)\//i;
const field = /^(?:depends on|blocked by|dependencies|依赖)\s*([:：]?)$/i;

// Issue forms often put the answer under an ATX heading. A stand-alone
// field only consumes contiguous reference rows, not the rest of the body.
function* dependencyFields(body: string) {
  let listing = false;
  for (const line of lines(body)) {
    const plain = line
      .trim()
      .replace(/^(?:[-+*]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/, "")
      .replace(/^(\*\*|__)(.+)\1$/, "$2")
      .replace(/^(\*\*|__)(depends on|blocked by|dependencies|依赖)[ \t]*([:：]?)\1/i, "$2$3");
    const heading = /^#{1,6}\s+(.+)$/.exec(plain);
    if (heading) {
      listing = field.test(heading[1]!.replace(/\s+#+$/, "").trim());
      continue;
    }
    if (field.exec(plain)?.[1]) {
      listing = true;
      continue;
    }
    const declaration = /^(?:depends on|blocked by|dependencies|依赖)(\s*[:：]\s*|\s+)(.+)$/i.exec(
      plain,
    );
    const value = (declaration?.[2] ?? plain).trim().replace(/[。.;；]$/, "");
    const reference =
      startsWithRef.test(value) || (/^[<\[]/.test(value) && mentionsRef.test(value));
    if (declaration) {
      listing = false;
      yield { value, strict: reference || !!declaration[1]!.trim() };
    } else if (listing && reference) yield { value, strict: true };
    else listing = false;
  }
}

export function declarations(issue: Issue, repo: string, gitlabUrl?: string): Issue {
  const link = (text: string) =>
    !gitlabUrl
      ? githubLink.exec(text)
      : text.startsWith(gitlabUrl + "/")
        ? gitlabLink.exec(text.slice(gitlabUrl.length))
        : null;
  const deps = new Set(issue.dependencies);
  const blockers = new Set(issue.blockers);
  for (const { value, strict } of dependencyFields(issue.body)) {
    const refs = unwrapLinks(value, link)
      .replace(/([,，、;；\s])and(?=\s)/gi, "$1")
      .split(/[,，、;；和与\s]+/)
      .map((id) => short.exec(id) ?? link(id));
    if (refs.some((r) => !r)) {
      if (strict && mentionsRef.test(value))
        blockers.add("依赖声明无法解析 " + value.slice(0, 200));
      continue;
    }
    for (const ref of refs) {
      const [, owner, id] = ref!;
      const n = Number(id);
      if (owner && owner.toLowerCase() !== repo.toLowerCase())
        blockers.add("不支持跨仓库依赖 " + owner + "#" + id);
      else if (!Number.isSafeInteger(n) || n < 1 || n > 2147483647)
        blockers.add("依赖编号无效 #" + id);
      else deps.add(n);
    }
  }
  return {
    ...issue,
    dependencies: [...deps].sort((a, b) => a - b),
    ...(blockers.size ? { blockers: [...blockers] } : {}),
  };
}

export function dependencies(issue: Issue, confirmed: readonly number[] = []) {
  return [...new Set([...issue.dependencies, ...confirmed])].sort((a, b) => a - b);
}

// The full original text remains available even for lists that are not
// recognized. IDs follow document order for stable and auditable evidence.
export function explicitCriteria(body: string, allowLabels = true) {
  const isTitle = (raw: string) => {
    let label = raw.trim();
    if (label.endsWith("#")) label = label.replace(/#+$/, "").trimEnd();
    const title = allowLabels
      ? label
          .replace(/[:：]$/, "")
          .trimEnd()
          .replace(/^(\*\*|__)(.+)\1$/, "$2")
          .trim()
      : label;
    return /^(?:验收条件|验收标准|验收清单|acceptance criteria|definition of done)(?:\s*[:：])?$/i.test(
      title,
    );
  };
  let section = 0;
  let listing = false;
  const items: string[] = [];
  for (const line of lines(body)) {
    const heading = /^ {0,3}(#{1,6})\s+(.+)$/.exec(line);
    if (heading && (!section || heading[1]!.length <= section)) {
      section = isTitle(heading[2]!) ? heading[1]!.length : 0;
    }
    const item = /^ {0,3}(?:[-+*]|\d+[.)])\s+(.+)$/.exec(line)?.[1];
    if (!item) {
      // A field in plain text scopes only the following list. An actual
      // heading owns its full section, including lower-level headings.
      listing = allowLabels && !heading && isTitle(line);
      continue;
    }
    const check = /^\[[ xX]\]\s+(.+)$/.exec(item)?.[1];
    if (check || section || listing) items.push((check ?? item).trim());
  }
  return items;
}

// Keep just one active path, and use explicit exit frames. A long chain of
// unlabelled dependencies must not bring down polling for independent work.
export function dependencyState(
  n: number,
  snapshot: Pick<Snapshot, "issues" | "issueErrors" | "merged">,
  base: string,
  confirmed: ReadonlyMap<number, number[]>,
  requestName = "PR",
) {
  const reasons: string[] = [];
  let problem = false;
  const seen = new Set<number>();
  const active = new Set<number>();
  const path: number[] = [];
  const stack: Array<number | undefined> = [n];
  while (stack.length) {
    const id = stack.pop();
    if (id === undefined) {
      active.delete(path.pop()!);
      continue;
    }
    const report = (why: string, expectedWait = false) => {
      if (!expectedWait) problem = true;
      reasons.push([...path, id].map((x) => "#" + x).join(" → ") + " " + why);
    };
    if (active.has(id)) {
      report("循环依赖");
      continue;
    }
    if (seen.has(id)) continue;
    seen.add(id);
    const issue = snapshot.issues.get(id);
    if (!issue) {
      report(snapshot.issueErrors?.get(id) ?? "引用缺失");
      continue;
    }
    if (issue.blockers?.length) report(issue.blockers.join("，"));
    const remaining = dependencies(issue, confirmed.get(id)).filter(
      (d) => !snapshot.merged?.has(d),
    );
    if (!remaining.length) {
      if (path.length && !issue.blockers?.length)
        report("等待前置 " + requestName + " 合入 " + base, true);
      continue;
    }
    path.push(id);
    active.add(id);
    stack.push(undefined);
    for (let i = remaining.length - 1; i >= 0; i--) stack.push(remaining[i]!);
  }
  return { message: reasons.join("\n"), problem };
}

export function blockers(...args: Parameters<typeof dependencyState>) {
  return dependencyState(...args).message;
}
