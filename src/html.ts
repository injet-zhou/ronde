import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Project } from "./config.ts";
import { customConfig, localCommand, safe } from "./presentation.ts";
import type { Brief } from "./protocol.ts";

// Plain values are always text, including values received from an Agent or
// GitHub. Only templates in the application create markup.
class Fragment {
  readonly value: string;
  constructor(value: string) {
    this.value = value;
  }
}
type Part = Fragment | string | number | boolean | undefined | null | readonly Part[];
function escape(part: Part): string {
  if (part instanceof Fragment) return part.value;
  if (part === false || part == null) return "";
  if (Array.isArray(part)) return part.map(escape).join("");
  return safe(String(part))
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function html(source: TemplateStringsArray, ...parts: Part[]) {
  return new Fragment(source.reduce((body, text, i) => body + escape(parts[i - 1]) + text, ""));
}

// Keep the document and workspace tags paired while streaming an
// arbitrary number of articles. Dynamic values follow the same escaping
// rules as html(), including values inside nested layouts.
export function* layout(
  source: TemplateStringsArray,
  ...parts: (Part | Generator<Fragment>)[]
): Generator<Fragment> {
  yield new Fragment(source[0]!);
  for (const [i, part] of parts.entries()) {
    if (part && typeof part === "object" && "next" in part) yield* part;
    else yield new Fragment(escape(part));
    yield new Fragment(source[i + 1]!);
  }
}

const paths = {
  chevron: "M6 9l6 6 6-6",
  copy: "M9 9h11v11H9z M15 6V4H4v11h2",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0z M15 15l6 6",
  branch:
    "M6 3v12 M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0z M21 6a3 3 0 1 1-6 0 3 3 0 0 1 6 0z M18 9c0 6-9 3-11 6",
  external: "M13 4h7v7 M20 4L9 15 M9 4H4v16h16v-5",
  time: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z M12 7v5l3 2",
  check: "M5 12l4 4L19 6",
  arrow: "M4 12h15m-6-6 6 6-6 6",
  request:
    "M5 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zm0 0v6m0 0a3 3 0 1 0 0 6 3 3 0 0 0 0-6z M19 15a3 3 0 1 0 0 6 3 3 0 0 0 0-6zm0 0v-4a5 5 0 0 0-5-5h-3m3-3-3 3 3 3",
  folder: "M3 6h6l2 2h10v11H3z",
};
export const icon = (name: keyof typeof paths) =>
  html`<svg
    class="icon"
    width="18"
    height="18"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d="${paths[name]}" />
  </svg>`;

export const wordmark = html`<div class="wordmark">
  <svg viewBox="0 0 36 36" width="34" height="34" fill="none" aria-hidden="true">
    <path
      d="M12 29A13 13 0 1 1 28 26"
      stroke="currentColor"
      stroke-width="5.2"
      stroke-linecap="round"
    />
    <path
      d="M13 19a5 5 0 1 1 9 3l-5 8"
      stroke="currentColor"
      stroke-width="5.2"
      stroke-linecap="round"
    /></svg
  >Ronde
</div>`;

export const copy = (value: string) =>
  html`<button class="copy" type="button" data-copy="${value}">
    <code>${value}</code><span>${icon("copy")}<span>复制</span></span>
  </button>`;

export const effortField = html`<div class="effort">
  <label
    >${icon("time")}本次用时
    <input type="text" inputmode="decimal" autocomplete="off" placeholder="选填" /> 分钟
  </label>
  <span role="alert" hidden>请填写非负十进制数或留空</span>
</div>`;

export function form(label: string | readonly string[], command: string) {
  const fields = typeof label === "string" ? [label] : label;
  return html`<div class="answer" data-prefix="${command}">
    ${fields.map((field) => html`<label>${field}<textarea rows="2" autocomplete="off" spellcheck="false"></textarea></label>`)}
    ${copy(command)}
  </div>`;
}

export function comparison(
  number: number,
  version: number,
  design: NonNullable<Brief["design"]>,
  { choice, readOnly = false }: { choice?: Brief["choice"]; readOnly?: boolean } = {},
) {
  return html`<section class="comparison">
    <div class="section-title">
      <h2>${readOnly ? "候选页面" : choice ? "已选方向" : "选择页面方向"}</h2>
      <code>${design.page}</code>
    </div>
    <p>${design.proposal}。${design.comparison}</p>
    <div class="options">
      ${design.directions.map((direction, i) =>
        !readOnly && choice && choice.index !== i + 1
          ? null
          : html` <figure>
              <button
                type="button"
                class="sample"
                aria-label="放大 ${design.page} · ${direction.label}"
                aria-haspopup="dialog"
              >
                <img
                  src="data:image/svg+xml;base64,${Buffer.from(direction.svg).toString("base64")}"
                  alt="${design.page} · ${direction.label}"
                />
              </button>
              <figcaption>
                <div class="legend">
                  <b>${i + 1}</b>
                  <h3>${direction.label}</h3>
                  ${readOnly && choice?.index === i + 1 && html`<span class="selected-direction">${icon("check")}已选</span>`}
                </div>
                <p>${direction.rationale}</p>
                ${!readOnly && !choice && copy("ronde choose " + number + " " + (i + 1) + " --version " + version)}
              </figcaption>
            </figure>`,
      )}
    </div>
    ${
      !readOnly &&
      !choice &&
      html`<details class="revise">
        <summary>要求调整方案</summary>
        <div class="expand">
          <p>会保留当前版本和已确认的要求。收到新样例后再选择。</p>
          ${form("说明希望怎样调整，并复制命令", "ronde revise " + number + " --version " + version + " --")}
        </div>
      </details>`
    }
  </section>`;
}

export function projectButton(p: Project, issue?: number) {
  return html`<button
    type="button"
    class="project"
    aria-haspopup="dialog"
    aria-controls="terminal-tools"
    title="终端命令"
    aria-label="${p.repo} · ${issue ? "#" + issue : p.base} · 终端命令"
  >
    <b>${p.repo}</b
    >${!issue && icon("branch")}<code>${issue ? "#" + issue : p.base}</code>${icon("chevron")}
  </button>`;
}

function terminalTools(p: Project, activeOnly: boolean, readOnly: boolean) {
  const active = activeOnly ? " --active" : "";
  return html`<dialog
    id="terminal-tools"
    aria-labelledby="terminal-title"
    data-launch="${localCommand(p)}"
    data-short="${localCommand(p, true)}"
  >
    <div class="dialog-header">
      <h2 id="terminal-title">终端命令</h2>
      <button type="button" class="close">关闭</button>
    </div>
    <dl>
      <dt>仓库</dt>
      <dd><code>${p.repo} · ${p.base}</code></dd>
      <dt>目录</dt>
      <dd><code>${p.root}</code></dd>
      <dt>配置</dt>
      <dd><code>${p.configPath}</code></dd>
    </dl>
    <label class="command-option">
      <input type="checkbox" id="full-commands" ${customConfig(p) && html`checked`} />
      <span>在本页命令中使用完整路径</span>
    </label>
    <p>
      ${customConfig(p) ? "已将自定义配置路径保留在两种写法中。" : "在其他目录或未安装全局命令时开启。"}复制后在本机终端执行。
    </p>
    <h3>查看状态</h3>
    ${copy("ronde status" + active)}
    <h3>只看需要你处理或合并的任务</h3>
    ${copy("ronde status --attention")}
    <h3>从本地记录更新报告</h3>
    ${copy("ronde report" + active)}
    ${
      !readOnly &&
      html`<h3>运行一轮任务并更新报告</h3>
        ${copy("ronde run --report" + active)}`
    }
  </dialog>`;
}

let style: string | undefined;
let script: string | undefined;
export function* documentPage(
  p: Project,
  title: string,
  body: Fragment | Generator<Fragment>,
  { activeOnly = false, readOnly = false }: { activeOnly?: boolean; readOnly?: boolean } = {},
) {
  style ??= readFileSync(new URL("../assets/reader.css", import.meta.url), "utf8");
  script ??= readFileSync(new URL("../assets/reader.js", import.meta.url), "utf8");
  const nonce = randomBytes(18).toString("base64");
  const page = layout`<!doctype html>
    <html lang="zh-CN">
      <head>
        <meta charset="UTF-8" />
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        <meta
          http-equiv="Content-Security-Policy"
          content="default-src 'none'; img-src data:; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'"
        />
        <meta name="referrer" content="no-referrer" />
        <title>${title} · Ronde</title>
        <style nonce="${nonce}">
          ${new Fragment(style)}
        </style>
      </head>
      <body>
        ${body} ${terminalTools(p, activeOnly, readOnly)}
        <dialog id="large-sample" aria-labelledby="sample-heading">
          <div class="dialog-header">
            <h2 id="sample-heading"></h2>
            <button type="button" class="close">关闭</button>
          </div>
          <div class="large-image"></div>
        </dialog>
        <div id="notice" role="status" aria-live="polite" hidden></div>
        <script nonce="${nonce}">
          ${new Fragment(script)};
        </script>
      </body>
    </html>`;
  for (const piece of page) yield piece.value;
}
