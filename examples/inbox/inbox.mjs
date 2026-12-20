import { badge } from "./badge.mjs";
import theme from "./theme.json" with { type: "json" };

export function renderInbox({ accent = theme.accent, unread = 42 } = {}) {
  if (!/^#[0-9a-f]{6}$/i.test(accent)) throw new Error("Use a six-digit hex accent color");
  if (!Number.isSafeInteger(unread) || unread < 0) throw new Error("Invalid unread count");
  const count = badge(unread);
  const title = theme.title
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  return `<svg viewBox="0 0 460 270" xmlns="http://www.w3.org/2000/svg">
    <rect width="460" height="270" fill="#ffffff"/>
    <g font-family="system-ui, sans-serif" fill="#182f30">
      <text x="28" y="49" font-size="24" font-weight="700">${title}</text>
      <rect x="360" y="23" width="70" height="32" rx="7" fill="${accent}"/>
      <text x="395" y="44" text-anchor="middle" font-size="14" fill="white">写信</text>
      <path d="M28 77H430 M28 163H430" stroke="#dae3de"/>
      ${count ? `<circle cx="35" cy="111" r="5" fill="${accent}"/>` : ""}
      <text x="55" y="117" font-size="17" font-weight="650">十二月设计评审</text>
      <text x="55" y="143" font-size="14" fill="#506463">明天上午十点，会议室 2</text>
      ${
        count
          ? `<rect x="383" y="103" width="45" height="25" rx="12.5" fill="${accent}"/>
      <text x="405" y="121" font-size="14" text-anchor="middle" fill="white">${count}</text>`
          : ""
      }
      <text x="55" y="203" font-size="17">本周更新摘要</text>
      <text x="55" y="229" font-size="14" fill="#506463">共归档 12 封邮件</text>
    </g></svg>`;
}
if (import.meta.main) process.stdout.write(renderInbox() + "\n");
