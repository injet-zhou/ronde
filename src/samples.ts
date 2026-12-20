import { SaxesParser, type SaxesTagNS } from "saxes";
import { problem } from "./errors.ts";
import { digest } from "./files.ts";
import type { Proposal } from "./protocol.ts";

const namespace = "http://www.w3.org/2000/svg";
const shapes = new Set([
  "rect",
  "circle",
  "ellipse",
  "path",
  "line",
  "polygon",
  "polyline",
  "text",
]);
const containers = new Set([
  "svg",
  "g",
  "title",
  "desc",
  "tspan",
  "defs",
  "linearGradient",
  "radialGradient",
  "stop",
  "mask",
  "clipPath",
  "pattern",
  "filter",
  "marker",
  "style",
]);

const definitions = new Set(["defs", "clipPath", "mask", "pattern", "marker"]);

const descriptions = new Set(["title", "desc"]);
function usableLength(value: string | undefined) {
  if (value === undefined || value === "auto") return true;
  const length =
    /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)(?:%|px|em|ex|rem|cm|mm|in|pt|pc|ch|vw|vh|vmin|vmax)?$/i.exec(
      value,
    );
  return !!length && Number.isFinite(Number(length[1])) && Number(length[1]) > 0;
}

function viewport({ attributes }: SaxesTagNS) {
  const raw = attributes.viewBox?.value.trim();
  const dimensions = [attributes.width?.value.trim(), attributes.height?.value.trim()];
  if (!dimensions.every(usableLength)) throw problem("页面样例的画布宽高必须为正数");
  const box = raw?.split(/\s*,\s*|\s+/);
  if (
    box &&
    (box.length !== 4 ||
      !box.every(
        (n) =>
          /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(n) && Number.isFinite(Number(n)),
      ) ||
      Number(box[2]) <= 0 ||
      Number(box[3]) <= 0)
  )
    throw problem("页面样例需要有效的 viewBox 和正数宽高");
  return JSON.stringify([box?.map(Number), ...dimensions]);
}

// Check decoded XML and CSS values. Only references to a definition in
// this same drawing (for example a gradient) are useful in a sample.
function staticStyle(value: string) {
  const css = value
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/url\(\s*(["']?)#[\w.:-]+\1\s*\)/gi, "");
  if (
    /\\|@|\b(?:url|(?:-webkit-)?image-set)\s*\(|(?:animation|transition)(?:-[\w-]+)?\s*:/i.test(css)
  )
    throw problem("页面样例只支持静态样式和图内引用");
}

function inspect(svg: string) {
  const parser = new SaxesParser({ xmlns: true });
  const forbidden = (): never => {
    throw problem("候选页面需要独立的静态 SVG 样例，仅使用本地形状与文字");
  };
  const parts: unknown[] = [];
  let frame: string | undefined;
  let hidden = 0;
  // Titles, descriptions and ARIA labels are useful, but cannot be the
  // only differences between two alternatives shown as images.
  let description = 0;
  let visible = false;
  let style: string | undefined;
  parser.on("doctype", forbidden);
  parser.on("processinginstruction", forbidden);
  parser.on("error", () => {
    throw problem("页面样例的 SVG 格式不完整，请核对标签和转义字符");
  });
  parser.on("opentag", (tag) => {
    const name = tag.local;
    if (
      tag.uri !== namespace ||
      style !== undefined ||
      (!shapes.has(name) && !containers.has(name) && !/^fe[A-Z]/.test(name))
    )
      forbidden();
    const root = frame === undefined;
    if (root) {
      if (name !== "svg") forbidden();
      frame = viewport(tag);
    }
    if (name === "style") style = "";
    if (definitions.has(name)) hidden++;
    if (descriptions.has(name)) description++;
    if (!hidden && !description && shapes.has(name)) visible = true;
    const attrs = Object.keys(tag.attributes)
      .sort()
      .map((key) => {
        const attr = tag.attributes[key]!;
        if (/^(?:on|href$|src$|base$)/i.test(attr.local)) forbidden();
        if (attr.local === "style" || /\burl\s*\(|\\|\/\*/i.test(attr.value))
          staticStyle(attr.value);
        return [key, root && key === "viewBox" ? frame : attr.value] as const;
      })
      .filter(([key]) => !key.startsWith("aria-") && key !== "role" && key !== "title");
    if (!description) parts.push([name, attrs]);
  });
  const text = (value: string) => {
    if (style !== undefined) style += value;
    if (!description && value.trim()) parts.push(value.trim());
  };
  parser.on("text", text);
  parser.on("cdata", text);
  parser.on("closetag", ({ local: name }) => {
    if (name === "style") {
      staticStyle(style!);
      style = undefined;
    }
    if (definitions.has(name)) hidden--;
    if (!description) parts.push(null);
    if (descriptions.has(name)) description--;
  });
  parser.write(svg).close();
  if (!visible) throw problem("页面样例缺少可见图形或文字");
  return { frame, code: digest(parts) };
}

export function validateSamples(
  options: Proposal["directions"],
  previous?: Proposal["directions"],
) {
  if (
    options.length < 2 ||
    options.length > 4 ||
    new Set(options.map((d) => d.label.trim().toLowerCase())).size !== options.length
  )
    throw problem("视觉方向需要 2 到 4 个标签不同的同页样例");
  const samples = options.map((option) => inspect(option.svg));
  if (new Set(samples.map((s) => s.frame)).size !== 1)
    throw problem("同一页面的候选样例需要使用相同的视口和画布尺寸");
  if (new Set(samples.map((s) => s.code)).size !== samples.length)
    throw problem("候选样例重复，请提供不同的视觉方向");
  if (previous) {
    const prior = new Set(previous.map((d) => inspect(d.svg).code));
    if (samples.every((s) => prior.has(s.code)))
      throw problem("请按调整意见提供同一页面的新候选样例");
  }
}
