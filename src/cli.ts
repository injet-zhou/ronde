#!/usr/bin/env node
import { join, dirname } from "node:path";
import { existsSync } from "node:fs";
import { centerText } from "./coordinator-center.ts";
import { metrics, minutes, record } from "./metrics.ts";
import { snapshotWriter } from "./output.ts";
import { auditArchive, auditText } from "./audit.ts";
import { previewAgents } from "./execution.ts";
import type { Task } from "./model.ts";
import { args, help, version, executionOption } from "./args.ts";
import { Cause, Effect, Exit, Layer } from "effect";
import { initialize, load, locate } from "./config.ts";
import { attempt, problem, messageOf } from "./errors.ts";
import { Forge } from "./forge.ts";
import { depend, sync } from "./sync.ts";
import { answer, choose, revise } from "./planning.ts";
import { retry, run, watch } from "./engine.ts";
import { decideRules } from "./maintenance.ts";
import { diagnose } from "./doctor.ts";
import { demo } from "./demo.ts";
import { writeBrief, reportWriter } from "./reader.ts";
import { Store } from "./store.ts";
import { serveUi, validatePort } from "./ui.ts";
import { register, registryPath } from "./repositories.ts";
import { sendDaemon, type DaemonCommand } from "./daemon.ts";
import { globalRun } from "./global.ts";
import { WorkerPool } from "./worker-pool.ts";
import { authorize, mcpText, parseMcp } from "./mcp-policy.ts";
import {
  briefText,
  executionText,
  detail,
  overview,
  needsAttention,
  localCommand,
  quote,
  safe,
  trialText,
} from "./presentation.ts";

// Worktree selection is explicit. Git hooks export these variables to refer
// to their caller's index and can otherwise redirect a later git -C.
for (const name of [
  "GIT_DIR",
  "GIT_INDEX_FILE",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_PREFIX",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_SHALLOW_FILE",
  // These can override explicit diff context and literal pathspecs.
  "GIT_DIFF_OPTS",
  "GIT_LITERAL_PATHSPECS",
  "GIT_GLOB_PATHSPECS",
  "GIT_NOGLOB_PATHSPECS",
  "GIT_ICASE_PATHSPECS",
])
  delete process.env[name];
// Check out and verify exactly the objects published by the remote. Local
// refs/replace/* are private to the owner and must not enter a task commit.
process.env.GIT_NO_REPLACE_OBJECTS = "1";

const argv = process.argv.slice(2);
const json = argv.includes("--json");
const stop = new AbortController();
const cancel = new AbortController();
let allowDrain = false;
let servingUi = false;
const shutdown = (signal: NodeJS.Signals) => {
  if (!allowDrain || stop.signal.aborted) return cancel.abort(signal);
  stop.abort(signal);
  if (!json && process.stderr.isTTY)
    console.error("ronde · 已停止派发，等待当前操作保存进度。再次按 Ctrl+C 可中断。");
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// A consumer such as head may exit while a worker is in flight. Treat a
// broken pipe like the first stop signal and let the current stage save.
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  stop.abort(error);
  if (error.code !== "EPIPE") {
    process.exitCode = 1;
    const message = safe("标准输出写入失败 · " + error.message);
    if (!process.stderr.destroyed)
      console.error(json ? JSON.stringify({ error: message }) : "ronde · " + message);
  }
});
process.stderr.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code !== "EPIPE") process.exitCode = 1;
});

const main = Effect.gen(function* () {
  const operands = argv.filter((arg) => arg !== "--json");
  if (operands.length === 1 && ["--version", "-V"].includes(operands[0]!))
    return json ? JSON.stringify({ name: "ronde", version }) : version;
  const { values, command, id, value, inputs } = yield* attempt(() => args(argv));
  if (command === "help")
    return values.json ? JSON.stringify({ name: "ronde", version, usage: help }) : help;
  const amount = values["add-minutes"];
  const addedMinutes = amount === undefined ? undefined : yield* attempt(() => minutes(amount));
  allowDrain = command === "run" || command === "demo";
  const location = () => locate(values.cwd ?? process.cwd(), values.config);
  if (command === "repos") {
    const result = yield* attempt(() =>
      register(
        registryPath(values.registry),
        value,
        inputs[0],
        values.cwd ?? process.cwd(),
        values.config,
      ),
    );
    return values.json
      ? JSON.stringify(result, null, 2)
      : safe(
          [
            "仓库注册表  " + result.file,
            ...result.repositories.map(
              ({ id, root, config }) => id + "  " + root + (config ? "  " + config : ""),
            ),
            ...(result.repositories.length
              ? []
              : ["暂无仓库。使用 ronde repos add ID -C 仓库目录 接入。"]),
          ].join("\n"),
        );
  }
  if (command === "ui") {
    const port = yield* attempt(() => validatePort(values.port));
    const maxWorkers = Number(values["max-workers"] ?? 10);
    if (values.global && !values.example) {
      servingUi = true;
      return yield* serveUi(undefined, port, json, {
        registry: registryPath(values.registry),
        discover: values.discover,
        manage: values.manage,
        maxWorkers,
      });
    }
    const configured = yield* attempt(() => {
      if (values.compare || values.example) return;
      // Explicit project requests must never silently switch repositories.
      if (values.live || values.manage || values.cwd !== undefined || values.config !== undefined)
        return load(location());
      let target;
      try {
        target = location();
      } catch (error) {
        if ((error as { status?: number }).status === 128) return;
        throw error;
      }
      if (existsSync(target.configPath)) return load(target);
      return;
    });
    const example = !values.compare && !configured;
    const project = example ? yield* demo(true) : configured;
    if (example && project) {
      yield* run(
        project,
        false,
        stop.signal,
        values.global ? new WorkerPool(maxWorkers) : undefined,
      ).pipe(Effect.provide(Layer.merge(Store.layer(project), Forge.layer(project))));
      if (values.global) {
        const badges = yield* demo("badges");
        yield* sync(badges).pipe(
          Effect.provide(Layer.merge(Store.layer(badges), Forge.layer(badges))),
        );
        servingUi = true;
        return yield* serveUi(undefined, port, json, {
          registry: [
            { id: "inbox", root: project.root },
            { id: "badges", root: badges.root },
          ],
          manage: true,
          example: true,
          maxWorkers,
        });
      }
    }
    servingUi = true;
    return yield* serveUi(project, port, json, { example, manage: example || values.manage });
  }
  if (command === "daemon" && values.global) {
    const response = yield* Effect.promise(() =>
      sendDaemon(dirname(registryPath(values.registry)), {
        op: value === "stop" ? "stop" : "status",
      }),
    );
    if (!response) {
      const result = { running: false };
      return values.json ? JSON.stringify(result) : "Daemon 未运行";
    }
    if (!response.ok) return yield* problem(response.error);
    return JSON.stringify(response);
  }
  if (values.global) {
    if ((command === "run" || command === "sync") && !values.watch) {
      const response = yield* Effect.promise(() =>
        sendDaemon(
          dirname(registryPath(values.registry)),
          {
            op: "command",
            command: {
              kind: "global",
              action: command === "sync" ? "sync" : values.plan ? "plan" : "run",
              planOnly: !!values.plan,
              json: !!values.json,
              report: !!values.report,
              active: !!values.active,
            },
          },
          0,
        ),
      );
      if (response) {
        if (!response.ok) return yield* problem(response.error);
        return "result" in response && typeof response.result === "string"
          ? response.result
          : undefined;
      }
    }
    return yield* globalRun(registryPath(values.registry), command, values, stop.signal);
  }
  if (command === "init") {
    const setup = yield* attempt(() => initialize(location(), values));
    return values.json
      ? JSON.stringify(setup, null, 2)
      : safe(
          [
            "已创建 " + setup.config,
            setup.gitlabUrl ? "GitLab  " + setup.gitlabUrl : "GitHub.com",
            ...(setup.gitlabSshHost ? ["SSH  " + setup.gitlabSshHost] : []),
            setup.repo + " → " + setup.base + " · 标签 " + setup.label,
            "Agent  " + [setup.agent.driver, setup.agent.model].filter(Boolean).join(" · "),
            ...(setup.coordinator ? ["协调模式  " + setup.coordinator] : []),
            "自动识别  " +
              (setup.detectedFrom === "worktree"
                ? "当前工作目录"
                : (setup.detectedFrom ?? "本地没有目标分支，请手动配置")),
            "checks  " + (setup.checks.join("、") || "请添加仓库必需检查"),
            "verifySkill  " + (setup.verifySkill ?? "未配置，将跳过独立验收"),
            "featureMap  " + (setup.featureMap ?? "未设置"),
            "核对上述配置后执行 ronde doctor。",
          ].join("\n"),
        );
  }
  const project = command === "demo" ? yield* demo() : yield* attempt(() => load(location()));
  if (command === "daemon") {
    const response = yield* Effect.promise(() =>
      sendDaemon(project.data, { op: value === "stop" ? "stop" : "status" }),
    );
    if (!response) {
      const result = { running: false };
      return values.json ? JSON.stringify(result) : "Daemon 未运行";
    }
    if (!response.ok) return yield* problem(response.error);
    return values.json ? JSON.stringify(response) : JSON.stringify(response);
  }
  if (command === "audit") {
    const report = yield* auditArchive(project, id);
    if (!report.ok) process.exitCode = 1;
    return values.json ? JSON.stringify(report, null, 2) : safe(auditText(report));
  }
  if (command === "doctor") {
    const report = yield* diagnose(project, values.issue ? Number(values.issue) : undefined);
    if (!report.ok) process.exitCode = 1;
    return values.json
      ? JSON.stringify(report, null, 2)
      : safe(
          [
            report.config,
            ...report.results.map(
              (r) => (r.warning ? "! " : r.ok ? "✓ " : "× ") + r.name + "  " + r.message,
            ),
          ].join("\n"),
        );
  }
  if (command !== "demo" && !(command === "run" && values.watch)) {
    const routed = yield* attempt(() => {
      const start = values.issue
        ? {
            id: Number(values.issue),
            create: values.new,
            execution: executionOption(values),
            revision: values.revision ? Number(values.revision) : undefined,
            mcp: values.mcp === undefined ? undefined : authorize(project, parseMcp(values.mcp)),
          }
        : undefined;
      let payload: DaemonCommand | undefined;
      switch (command) {
        case "pause":
          payload = { kind: "pause", issue: id, revision: values.revision };
          break;
        case "sync":
          payload = { kind: "sync", start };
          break;
        case "run":
          payload = { kind: "run", planOnly: !!values.plan, start };
          break;
        case "retry":
          payload = { kind: "retry", issue: id, addedMinutes, revision: values.revision };
          break;
        case "agent": {
          const change = executionOption(values);
          if (!change) return undefined;
          payload = { kind: "agent", issue: id, change, revision: values.revision };
          break;
        }
        case "mcp":
          payload = { kind: "mcp", issue: id, value, revision: values.revision };
          break;
        case "depend":
          payload = {
            kind: "depend",
            issue: id,
            on: Number(value),
            remove: !!values.remove,
            version: values.version,
            addedMinutes,
            revision: values.revision,
          };
          break;
        case "approve":
        case "reject":
          payload = {
            kind: command,
            issue: id,
            token: value,
            reason: command === "reject" ? values.reason : undefined,
            addedMinutes,
            revision: values.revision,
          };
          break;
        case "choose":
          payload = {
            kind: "choose",
            issue: id,
            index: Number(value),
            version: values.version,
            addedMinutes,
            revision: values.revision,
          };
          break;
        case "revise":
          payload = {
            kind: "revise",
            issue: id,
            reason: value,
            version: values.version,
            addedMinutes,
            revision: values.revision,
          };
          break;
        case "answer":
          payload = {
            kind: "answer",
            issue: id,
            answers: inputs,
            version: values.version,
            question: values.question,
            addedMinutes,
            revision: values.revision,
          };
          break;
        case "record":
          payload = {
            kind: "record",
            issue: id,
            options: {
              revision: values.revision,
              minutes: values.minutes,
              baseline: values.baseline,
              regression: values.regression,
              note: values.note,
            },
            addedMinutes,
          };
          break;
        default:
          return undefined;
      }
      return payload;
    });
    if (routed) {
      const response = yield* Effect.promise(() =>
        sendDaemon(
          project.data,
          { op: "command", command: routed },
          routed.kind === "run" || routed.kind === "sync" ? 0 : 30_000,
        ),
      );
      if (response) {
        if (!response.ok) return yield* problem(response.error);
        if (routed.kind === "agent" && "result" in response && response.result) {
          const t = response.result as Task;
          return json
            ? JSON.stringify(t, null, 2)
            : safe("#" + id + " · " + executionText(project, t));
        }
        if (routed.kind === "mcp" && "result" in response && response.result) {
          const t = response.result as Task;
          return json ? JSON.stringify(t, null, 2) : safe("#" + id + " · " + mcpText(t.mcp));
        }
        return;
      }
    }
  }
  return yield* Effect.gen(function* () {
    const db = yield* Store;
    if (command === "coordinator")
      return yield* attempt(() => {
        if (values.acknowledge) db.coordination.acknowledge(Number(values.acknowledge));
        const center = db.center(id || undefined);
        return json ? JSON.stringify(center, null, 2) : safe(centerText(center));
      });
    const output = (t: Task) => ({ ...t, agentPreview: previewAgents(project, t) });
    const start = values.issue
      ? yield* attempt(() => ({
          id: Number(values.issue),
          create: values.new,
          execution: executionOption(values),
          revision: values.revision ? Number(values.revision) : undefined,
          mcp: values.mcp === undefined ? undefined : authorize(project, parseMcp(values.mcp)),
        }))
      : undefined;
    const { generate: generateReport, refresh: refreshReport } = reportWriter(
      project,
      db,
      values.active,
    );
    const showOutage = () =>
      values.report ? attempt(generateReport).pipe(Effect.ignore) : Effect.void;
    if (command === "report") {
      const result = yield* attempt(generateReport);
      return values.json ? JSON.stringify(result, null, 2) : "本地报告  " + result.url;
    }
    if (command === "agent")
      return yield* attempt(() => {
        const change = executionOption(values);
        if (!change) throw problem("请指定 --agent、--model、--driver-default 或 --clear");
        const t = db.configureAgent(id, change, values.revision);
        return json
          ? JSON.stringify(output(t), null, 2)
          : safe("#" + id + " · " + executionText(project, t));
      });
    if (command === "mcp")
      return yield* attempt(() => {
        const t = db.configureMcp(id, parseMcp(value), values.revision);
        return json ? JSON.stringify(t, null, 2) : safe("#" + id + " · " + mcpText(t.mcp));
      });
    if (command === "pause") yield* attempt(() => db.pause(id, values.revision));
    else if (command === "sync") yield* sync(project, start).pipe(Effect.tapError(showOutage));
    else if (command === "run" && values.watch) {
      const publish = snapshotWriter(process.stdout);
      let announced = false;
      const render = attempt(() => {
        const event = values.report ? db.latestEvent() : 0;
        const tasks = db.views(values.active);
        const health = db.health();
        const content = values.json
          ? JSON.stringify(tasks.map(output))
          : overview(project, tasks, health, values);
        publish(content);
        if (values.report) {
          const report = refreshReport(event, tasks, health);
          if (report && !announced && !values.json) {
            console.log("本地报告  " + report.url);
            announced = true;
          }
        }
      });
      yield* Effect.scoped(
        watch(project, !!values.plan, stop.signal, render, (message) =>
          console.error(
            values.json
              ? JSON.stringify({ error: message, retrying: true })
              : safe("ronde · 轮询异常，下轮重试 · " + message),
          ),
        ),
      );
      return;
    } else if (command === "run" || command === "demo")
      yield* run(project, !!values.plan, stop.signal, undefined, start).pipe(
        Effect.tapError(showOutage),
      );
    else if (command === "depend")
      yield* depend(project, id, Number(value), !!values.remove, values.version, addedMinutes);
    else if (command === "record") yield* record(id, values, addedMinutes);
    else if (command === "metrics")
      return yield* attempt(() => {
        const report = metrics(db.trials());
        return values.json ? JSON.stringify(report, null, 2) : trialText(report);
      });
    else if (command === "retry") yield* retry(project, id, addedMinutes, values.revision);
    else if (command === "approve" || command === "reject")
      yield* decideRules(
        project,
        id,
        value,
        command === "reject" ? values.reason : undefined,
        addedMinutes,
      );
    else if (command === "choose") yield* choose(id, Number(value), values.version, addedMinutes);
    else if (command === "revise") yield* revise(id, value, values.version, addedMinutes);
    else if (command === "answer")
      yield* answer(project, id, inputs, values.version, values.question, addedMinutes);
    else if (command === "show" || command === "history")
      return yield* attempt(() => {
        const t = db.view(id);
        if (!t) throw problem("没有任务 #" + id);
        if (command === "history") {
          const events = db.history(id);
          return values.json
            ? JSON.stringify(events, null, 2)
            : safe(
                events
                  .map(
                    (e) =>
                      e.at +
                      "  v" +
                      e.version +
                      "  " +
                      e.phase +
                      " · " +
                      e.status +
                      "  " +
                      e.detail,
                  )
                  .join("\n"),
              );
        }
        if (values.version || values.html) {
          if (!t.version) throw problem("尚无任务说明，请先完成规划");
          const spec = db.brief(id, Number(values.version ?? t.version));
          if (values.html) {
            const result = writeBrief(project, spec, t.version);
            return values.json
              ? JSON.stringify(result, null, 2)
              : "只读任务说明 · v" + result.version + "  " + result.url;
          }
          return values.json ? JSON.stringify(spec, null, 2) : briefText(spec);
        }
        return values.json ? JSON.stringify(output(t), null, 2) : detail(t, db.health(), project);
      });
    else if (command !== "status") return yield* problem("未知命令");
    const tasks = yield* attempt(() =>
      values.attention ? db.views(true).filter(needsAttention) : db.views(values.active),
    );
    const report =
      command === "demo" || values.report ? yield* attempt(() => generateReport(tasks)) : undefined;
    if (command === "demo") {
      const mergeScript = join(project.root, "..", "merge.mjs");
      const command = localCommand(project);
      return values.json
        ? JSON.stringify(
            { root: project.root, tasks: tasks.map(output), report, mergeScript },
            null,
            2,
          )
        : [
            "离线演示 · 使用固定示例 Agent 和本地 Git 远端",
            "示例目录  " + project.root,
            "",
            overview(project, tasks, db.health(), values),
            "",
            "本地报告  " + report!.url,
            "",
            "查看验收证据",
            command + " show 1",
            "手动合并本地示例 #1 后，运行队列查看 #2",
            "node " + quote(mergeScript) + " 1",
            command + " run --report",
          ].join("\n");
    }
    return values.json
      ? JSON.stringify(tasks.map(output), null, 2)
      : overview(project, tasks, db.health(), values) +
          (report ? "\n\n本地报告  " + report.url : "");
  }).pipe(Effect.provide(Layer.merge(Store.layer(project), Forge.layer(project))));
});

const result = await Effect.runPromiseExit(main, { signal: cancel.signal });
if (Exit.isSuccess(result)) {
  if (result.value !== undefined) console.log(result.value);
} else {
  const interrupted = cancel.signal.aborted && Cause.hasInterruptsOnly(result.cause);
  if (servingUi && interrupted) {
    if (!json && process.stderr.isTTY) console.error("ronde · 本机网页服务已关闭。");
  } else {
    const message = interrupted
      ? "操作已中断。重新运行时将核对进程和执行记录。"
      : safe(messageOf(Cause.squash(result.cause)));
    console.error(json ? JSON.stringify({ error: message }) : "ronde · " + message);
    process.exitCode = interrupted ? (cancel.signal.reason === "SIGTERM" ? 143 : 130) : 1;
  }
}
