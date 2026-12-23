import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { initialize, load, locate } from "./config.ts";
import { attempt } from "./errors.ts";
import { writeJson } from "./files.ts";
import { git } from "./git.ts";
import type { Issue } from "./model.ts";

const examples = fileURLToPath(new URL("../examples/", import.meta.url));

function example(number: number, title: string, body: string, dependencies: number[] = []): Issue {
  return { number, title, body, state: "open", labels: ["agent-ready"], dependencies };
}

export const demo = Effect.fn("demo")(function* (workspace: boolean | "badges" = false) {
  const base = yield* attempt(() => mkdtempSync(join(tmpdir(), "ronde-demo-")));
  const badges = workspace === "badges";
  const name = badges ? "badges" : "inbox";
  const root = join(base, name);
  const remote = join(base, "origin.git");
  const check = [process.execPath, "--test", "badge.test.mjs"];
  yield* attempt(() => {
    for (const k of Object.keys(process.env)) if (k.startsWith("GIT_")) delete process.env[k];
    process.env.GIT_CONFIG_GLOBAL = process.platform === "win32" ? "NUL" : "/dev/null";
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    cpSync(join(examples, "merge-demo.mjs"), join(base, "merge.mjs"));
    cpSync(join(examples, "inbox"), root, { recursive: true });
    const skill = join(root, "skills", "verify-inbox");
    mkdirSync(skill, { recursive: true });
    writeJson(join(skill, "SKILL.md"), { check, render: [process.execPath, "inbox.mjs"] });
    if (badges)
      writeFileSync(
        join(root, "README.md"),
        "数量为零时不显示。1 到 99 使用原值，更大的数量显示 99+。\n",
      );
  });
  yield* git(root, "init", "-q", "-b", "main");
  yield* git(root, "config", "user.email", "demo@example.invalid");
  yield* git(root, "config", "user.name", "Ronde Demo");
  yield* git(root, "init", "--bare", "-q", "-b", "main", remote);
  yield* git(root, "remote", "add", "origin", remote);
  yield* git(root, "add", ".");
  yield* git(root, "commit", "-qm", "Set up the example inbox");
  yield* git(root, "push", "-qu", "origin", "main");
  return yield* attempt(() => {
    const location = locate(root);
    initialize(location, { repo: "local/" + name, base: "main" });
    const config = load(location);
    writeJson(location.configPath, {
      repo: config.repo,
      base: config.base,
      label: config.label,
      remote: config.remote,
      forge: "local",
      maxWorkers: config.maxWorkers,
      maxRepairs: config.maxRepairs,
      pollSeconds: config.pollSeconds,
      timeoutSeconds: 60,
      agent: { driver: "json", command: [process.execPath, join(examples, "demo-agent.mjs")] },
      mcp: badges
        ? {
            servers: [
              {
                name: "guide",
                description: "读取任务工作目录中的角标显示规范",
                allowAuto: true,
                command: [process.execPath, join(examples, "readme-mcp.mjs")],
                tools: ["read_overview"],
              },
            ],
          }
        : undefined,
      checks: [{ name: "角标边界测试", command: check }],
      verifySkill: config.verifySkill,
      featureMap: null,
      verificationPaths: ["badge.test.mjs"],
      remoteChecks: false,
    });
    const dir = join(location.data, "forge");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeJson(
      join(dir, "issues.json"),
      badges
        ? [
            example(
              1,
              "按项目规范调整角标上限",
              "依据 README.md 调整 badge.mjs，保留原有的小数值显示。",
            ),
            example(2, "覆盖四位数的角标边界", "在新规则合入后，补充 1200 条消息的回归测试。", [1]),
          ]
        : [
            example(
              1,
              "未读数超过 99 时显示 99+",
              "修改 badge.mjs 中的角标显示规则。保留 0 到 99 的原有行为。",
            ),
            example(
              2,
              "补充四位数未读消息测试",
              "在新角标规则合并后，增加 1200 条消息的回归用例。",
              [1],
            ),
            example(3, "收件箱看起来不太对", "未读角标和写信按钮的气质需要再想想。"),
            ...(workspace
              ? [
                  example(
                    4,
                    "确定空状态提示文案",
                    "为没有邮件和搜索无结果两种状态准备文案，保存在 messages.json 中。",
                  ),
                  example(
                    5,
                    "补充收件箱主题说明",
                    "按钮样式确定后，在 THEME.md 记录当前强调色和页面预览方式。",
                    [3],
                  ),
                ]
              : []),
          ],
    );
    return load(location);
  });
});
