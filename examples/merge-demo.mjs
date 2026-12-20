// Copied next to the temporary bare inbox created by 'ronde demo'. This
// standalone helper only advances the local example ref after explicit review.
// It has no URL argument, network client or access to the production adapter.
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, renameSync, writeFileSync, existsSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";

function merge(number) {
  const base = import.meta.dirname;
  if (!/^ronde-demo-/.test(basename(base)) || !/^[1-5]$/.test(number))
    throw new Error("请在本地示例目录运行 merge.mjs，指定已就绪的任务编号 1 到 5。");
  const name = existsSync(join(base, "inbox")) ? "inbox" : "badges";
  const data = join(base, name, ".git", "ronde");
  const origin = join(base, "origin.git");
  if (realpathSync(data) !== data || realpathSync(origin) !== origin)
    throw new Error("示例目录已发生变化。");
  const config = JSON.parse(readFileSync(join(data, "config.json"), "utf8"));
  if (config.forge !== "local" || config.repo !== "local/" + name || config.base !== "main")
    throw new Error("仅支持本地示例仓库。");
  const db = new DatabaseSync(join(data, "state.sqlite"), { readOnly: true });
  let task;
  try {
    const row = db
      .prepare("SELECT document FROM tasks WHERE repo=? AND number=?")
      .get(config.repo, Number(number));
    task = row && JSON.parse(row.document);
  } finally {
    db.close();
  }
  if (task?.status !== "ready") throw new Error("示例任务尚未就绪或已合并。");
  const file = join(data, "forge", "pulls", number + ".json");
  const pull = JSON.parse(readFileSync(file, "utf8"));
  if (
    pull.draft ||
    pull.state !== "open" ||
    pull.head !== task.head ||
    pull.base !== "main" ||
    pull.branch !== "ronde/issue-" + number
  )
    throw new Error("示例 PR 当前不可合并。");
  for (const key in process.env) if (key.startsWith("GIT_")) delete process.env[key];
  process.env.GIT_CONFIG_GLOBAL = process.platform === "win32" ? "NUL" : "/dev/null";
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  const git = (...args) =>
    execFileSync("git", ["--git-dir", origin, ...args], {
      cwd: base,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const target = "refs/heads/main";
  const current = git("rev-parse", target);
  if (
    (current !== task.base && current !== task.head) ||
    git("rev-parse", "refs/heads/" + pull.branch) !== task.head
  )
    throw new Error("示例提交有变化，请先运行 ronde run 刷新就绪状态。");
  git("merge-base", "--is-ancestor", current, task.head);
  git("update-ref", target, task.head, current);
  const tmp = file + "." + randomUUID();
  writeFileSync(
    tmp,
    JSON.stringify({ ...pull, state: "merged", mergedAt: new Date().toISOString() }, null, 2) +
      "\n",
    { mode: 0o600, flush: true },
  );
  renameSync(tmp, file);
  console.log("已在示例裸仓库合并 #" + number + "，执行 ronde run --report 查看下游任务。");
}

try {
  merge(process.argv[2]);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
