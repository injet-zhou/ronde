import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { Cause, Effect, Exit } from "effect";
import type { Project } from "./config.ts";
import { messageOf, problem, Problem } from "./errors.ts";
import { groupRepositories } from "./coordinator-center.ts";
import { safe } from "./presentation.ts";
import { auditArchive } from "./audit.ts";
import { hub, mount, type Registry } from "./hub.ts";
import {
  configuration,
  readTask,
  readLog,
  readVersion,
  activity,
  coordinationCenter,
  trialMetrics,
} from "./ui-data.ts";

const host = "127.0.0.1";
const media: Record<string, string> = {
  js: "text/javascript",
  css: "text/css",
  svg: "image/svg+xml",
  html: "text/html",
  woff2: "font/woff2",
};
const shared = ["/icons.js", "/mark.svg"];
const compare = new Set([...shared, "/app.js", "/views.js", "/demo.js", "/app.css", "/views.css"]);
const product = new Set([
  ...shared,
  "/workspace.js",
  "/common.js",
  "/queue.js",
  "/markdown.js",
  "/inspector.js",
  "/dialogs.js",
  "/monitor.js",
  "/coordinator.js",
  "/workspace.css",
  "/inspector.css",
  "/monitor.css",
]);

async function payload(req: IncomingMessage) {
  const limit = 64 * 1024;
  if (Number(req.headers["content-length"]) > limit) throw problem("提交内容超过 64 KiB。");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw problem("提交内容超过 64 KiB。");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw problem("无法读取请求内容。");
  }
}

type UiOptions = {
  manage?: boolean;
  example?: boolean;
  registry?: Registry;
  maxWorkers?: number;
  discover?: string;
};

export function startUi(port: number, single?: Project, options: UiOptions = {}) {
  const global = options.registry
    ? hub(options.registry, !!options.manage, options.maxWorkers, options.discover)
    : undefined;
  const local = single && mount(single, options.manage);
  const service = global?.instance ?? local?.instance ?? randomUUID();
  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const raw = req.url ?? "";
    const scoped = global && /^\/api\/repos\/([a-zA-Z0-9_-]+)\/(.+)$/.exec(raw);
    const view = global && /^\/repos\/([a-zA-Z0-9_-]+)\/$/.exec(raw);
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Referrer-Policy", "no-referrer");
    const address = server.address();
    const origin = "http://" + req.headers.host;
    if (
      !address ||
      typeof address === "string" ||
      ![host + ":" + address.port, "localhost:" + address.port].includes(req.headers.host ?? "") ||
      (req.headers.origin && req.headers.origin !== origin) ||
      (raw !== "/" && ["same-site", "cross-site"].includes(req.headers["sec-fetch-site"] ?? ""))
    ) {
      res.writeHead(403).end();
      return;
    }
    const connection = scoped ? global!.get(scoped[1]!) : local;
    const instance = connection?.instance ?? service;
    const project = connection?.project;
    const operations = connection?.operations;
    const key = connection?.key ?? (!scoped ? global?.key : undefined);
    const path = scoped && connection ? "/api/" + scoped[2] : raw;
    res.setHeader("X-Ronde-Instance", instance);
    const json = (value: unknown, status = 200) => {
      if (value === undefined) {
        status = 404;
        value = { error: "没有找到对应记录。" };
      }
      const data = JSON.stringify(value);
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" }).end(data);
    };
    const batch =
      global && !scoped && (path === "/api/jobs" || path === "/api/repositories") && options.manage;
    if (
      req.method === "POST" &&
      (batch ||
        (operations &&
          (path === "/api/actions" || path === "/api/jobs" || path === "/api/intake-preview")))
    ) {
      if (
        !key ||
        req.headers.origin !== origin ||
        req.headers["x-ronde-key"] !== key ||
        req.headers["content-type"] !== "application/json"
      ) {
        json({ error: "会话已过期，请重新加载网页。" }, 403);
        return;
      }
      try {
        const data = await payload(req);
        if (scoped && connection) global!.assertMounted(scoped[1]!, connection);
        if (batch && path === "/api/repositories") json(global!.change(data, key));
        else if (batch) json(global!.launch(data, key), 202);
        else if (path === "/api/intake-preview") json(operations!.preview(data));
        else if (path === "/api/jobs") json(operations!.launch(data), 202);
        else json(await operations!.change(data));
      } catch (error) {
        json(
          {
            error:
              error instanceof Problem
                ? safe(error.message).slice(0, 2000)
                : "操作失败，请核对本地记录。",
          },
          409,
        );
      }
      return;
    }
    if (req.method !== "GET") {
      res.writeHead(405, { Allow: "GET" }).end();
      return;
    }
    if (path.startsWith("/api/")) {
      try {
        if (global && !connection) {
          if (raw === "/api/coordinator") {
            const unavailable: string[] = [];
            const groups = global.links().flatMap(({ id }) => {
              const item = global.get(id)?.project;
              if (!item?.coordinator) return [];
              try {
                return coordinationCenter(item).groups.map((g) => ({ ...g, repository: id }));
              } catch {
                unavailable.push(id);
                return [];
              }
            });
            return json({ unavailable, groups: groupRepositories(groups) });
          }
          if (raw === "/api/candidates") return json(global.discover());
          if (raw !== "/api/repositories") return json(undefined);
          const { etag, value } = global.snapshot(req.headers["if-none-match"]);
          res.setHeader("ETag", etag);
          if (!value) res.writeHead(304).end();
          else json(value);
          return;
        }
        if (path === "/api/status") {
          if (!connection) {
            json({ demo: true });
            return;
          }
          const { state, job, jobs, etag } = connection.status();
          res.setHeader("ETag", etag);
          if (req.headers["if-none-match"] === etag) {
            res.writeHead(304).end();
            return;
          }
          json({ ...state, instance, job, jobs, diagnosedAt: operations?.diagnostics()?.at });
          return;
        }
        if (!project) {
          json(undefined);
          return;
        }
        if (path === "/api/project") {
          json({
            ...configuration(project),
            repository: scoped?.[1],
            repositories: global?.links(),
            manage: !!operations,
            example: !!options.example,
            key,
            instance,
          });
          return;
        }
        if (path === "/api/diagnostics" && operations) {
          json({ latest: operations.diagnostics() ?? null });
          return;
        }
        if (path === "/api/metrics") {
          json(trialMetrics(project));
          return;
        }
        if (path === "/api/coordinator") return json(coordinationCenter(project));
        const range = /^\/api\/activity\/(1h|24h|7d)$/.exec(path);
        if (range) {
          json(activity(project, range[1]!));
          return;
        }
        const task =
          /^\/api\/tasks\/([1-9]\d*)(?:\/(?:versions\/([1-9]\d*)|logs\/(pending|worker|review|verify|maintain|\d+)|(audit)))?$/.exec(
            path,
          );
        const id = Number(task?.[1]);
        if (task && Number.isSafeInteger(id)) {
          if (task[2]) {
            if (!Number.isSafeInteger(Number(task[2]))) {
              json(undefined);
              return;
            }
            json(readVersion(project, id, Number(task[2])));
          } else if (task[3]) {
            json(readLog(project, id, task[3]));
          } else if (task[4]) {
            project.assertConfig();
            const report = await Effect.runPromiseExit(auditArchive(project, id));
            if (Exit.isFailure(report)) throw Cause.squash(report.cause);
            json(report.value);
          } else json(readTask(project, id));
          return;
        }
        json(undefined);
      } catch (error) {
        const changed = project?.configChanged.aborted;
        if (!changed && error instanceof Problem && error.message.startsWith("没有")) {
          json(undefined);
          return;
        }
        json(
          {
            error: changed
              ? "配置已变更，请核对配置后重启网页服务。"
              : "读取失败，请核对本地数据库后重试。",
          },
          503,
        );
      }
      return;
    }
    const workspace = !!single || !!global;
    const font = /^\/fonts\/(?:fonts\.css|MiSans-[A-Za-z0-9._-]+\.woff2)$/.test(path);
    if (
      path !== "/" &&
      !font &&
      !(view && global!.get(view[1]!)) &&
      !(global && ["/global.css", "/global.js"].includes(path)) &&
      !(workspace ? product : compare).has(path)
    ) {
      res.writeHead(404).end();
      return;
    }
    try {
      const file =
        view || (path === "/" && single)
          ? "/workspace.html"
          : path === "/"
            ? global
              ? "/global.html"
              : "/index.html"
            : path;
      const bytes = readFileSync(new URL("../assets/ui" + file, import.meta.url));
      const type = media[file.split(".").pop()!];
      const mime = file.endsWith(".woff2") ? type : type + "; charset=utf-8";
      res.writeHead(200, { "Content-Type": mime }).end(bytes);
    } catch {
      res.writeHead(500).end();
    }
  });
  server.requestTimeout = 15000;
  server.on("close", () => {
    local?.operations?.shutdown();
    global?.shutdown();
  });
  return server.listen(port, host);
}

export function validatePort(port = "4317") {
  if (!/^\d{1,5}$/.test(port) || Number(port) > 65535) throw problem("端口范围为 0 到 65535");
  return Number(port);
}

export function serveUi(
  project: Project | undefined,
  port: number,
  json = false,
  options: UiOptions = {},
) {
  return Effect.callback<void, Problem>((resume) => {
    const server = startUi(port, project, options);
    server.once("error", (err) => resume(problem(messageOf(err))));
    server.once("listening", () => {
      const address = server.address();
      if (!address || typeof address === "string") return;
      const url = "http://" + host + ":" + address.port + "/";
      const mode = options.registry
        ? "全局工作台 · " + (options.example ? "离线示例" : options.manage ? "本地管理" : "只读")
        : !project
          ? "界面对比"
          : options.example
            ? "离线示例"
            : options.manage
              ? "本地管理"
              : "本地只读";
      console.log(
        json
          ? JSON.stringify({
              url,
              demo: !project && !options.registry,
              registry: typeof options.registry === "string" ? options.registry : undefined,
              maxWorkers: options.maxWorkers,
              example: !!options.example,
              manage: !!options.manage,
              root: project?.root,
            })
          : "Ronde · " +
              mode +
              "  " +
              url +
              "  ·  Ctrl+C 退出" +
              (options.example && project ? "\n临时仓库  " + safe(project.root) : ""),
      );
    });
    return Effect.sync(() => {
      server.close();
      server.closeAllConnections();
    });
  });
}
