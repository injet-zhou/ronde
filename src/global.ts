import { Effect, Layer, FiberSet, Queue } from "effect";
import { run, watch, untilStopped, pollRepository } from "./engine.ts";
import { attempt, problem } from "./errors.ts";
import { Forge } from "./forge.ts";
import { connections, summary, type Connection } from "./hub.ts";
import { snapshotWriter } from "./output.ts";
import { safe } from "./presentation.ts";
import { reportWriter } from "./reader.ts";
import { Store } from "./store.ts";
import { WorkerPool } from "./worker-pool.ts";
import { startDaemon, type DaemonCommand } from "./daemon.ts";
import { watch as watchDir } from "node:fs";
import { dirname } from "node:path";

type Options = {
  json?: boolean;
  watch?: boolean;
  report?: boolean;
  active?: boolean;
  attention?: boolean;
  plan?: boolean;
  "max-workers"?: string;
};

function display(state: ReturnType<typeof summary>, json?: boolean) {
  if (json) return JSON.stringify(state);
  const { totals, repositories, tasks } = state;
  const byRepository = Map.groupBy(tasks, (t) => t.repository);
  return safe(
    [
      `Ronde · 全局  ${repositories.length} 个仓库 · ${totals.tasks} 项 · ${totals.queued} 排队中 · ${totals.running} 运行中 · ${totals.attention} 需关注 · ${totals.ready} 待合并 · ${totals.done} 已合并`,
      `本进程并发 ${state.active} / ${state.maxWorkers} · 已记录 ${totals.tokens} tokens` +
        (totals.missing ? ` · ${totals.missing} 次会话未上报` : ""),
      ...repositories.flatMap((r) => [
        "",
        `${r.id}  ${r.repo ?? ""} ${r.base ? "→ " + r.base : ""}`,
        ...(r.error ? ["  " + r.error] : []),
        ...("warning" in r && r.warning ? ["  " + r.warning] : []),
        ...(byRepository.get(r.id) ?? []).map(
          (t) =>
            `  ${r.id}#${t.id}  ${t.label} · ${t.phase}  ${t.title}` +
            (t.mcp ? "  " + t.mcp.label : ""),
        ),
        ...(r.report ? ["  本地报告  " + r.report] : []),
      ]),
      ...(!repositories.length ? ["暂无仓库。请使用 ronde repos add ID -C 仓库目录 接入。"] : []),
    ].join("\n"),
  );
}

export const globalRun = Effect.fn("globalRun")(function* (
  file: string,
  command: string,
  options: Options,
  stop: AbortSignal,
) {
  const slots = new WorkerPool(Number(options["max-workers"] ?? 10));
  const registry = connections(file, slots);
  const publish = snapshotWriter(process.stdout);
  const snapshot = () => summary(registry.mounts, slots, options);
  let dirty = true;
  const execute = (
    entry: Connection,
    override?: {
      command?: string;
      plan?: boolean;
      active?: boolean;
      report?: boolean;
      watch?: boolean;
    },
  ) => {
    const p = entry.connection?.project;
    if (!p) return Effect.void;
    const watchMode = override?.watch ?? options.watch;
    const signal = watchMode
      ? AbortSignal.any([stop, (entry.retire = new AbortController()).signal])
      : stop;
    const effectiveCommand = override?.command ?? command;
    const planOnly = override?.plan ?? !!options.plan;
    const active = override?.active ?? options.active;
    const wantReport = override?.report ?? options.report;
    const processRepo = Effect.gen(function* () {
      const store = yield* Store;
      const reports = reportWriter(p, store, active);
      const render = attempt(() => {
        dirty = true;
        if (wantReport) {
          const report = reports.refresh();
          if (report) entry.report = report.url;
        }
      });
      if (watchMode) {
        return yield* Effect.scoped(
          watch(
            p,
            planOnly,
            signal,
            render,
            (message) => {
              entry.error = safe(message);
              dirty = true;
            },
            slots,
            () => {
              delete entry.error;
            },
          ),
        );
      }
      const job =
        effectiveCommand === "sync"
          ? Effect.asVoid(pollRepository(p, stop, slots))
          : run(p, planOnly, stop, slots);
      yield* job.pipe(Effect.tapError(() => render.pipe(Effect.ignore)));
      yield* render;
    });
    return processRepo.pipe(
      Effect.provide(Layer.merge(Store.layer(p), Forge.layer(p))),
      Effect.catch((e) =>
        Effect.sync(() => {
          entry.error = safe(e.message);
          dirty = true;
        }),
      ),
    );
  };
  if (options.watch) {
    yield* Effect.scoped(
      Effect.gen(function* () {
        const daemonStop = new AbortController();
        const combined = AbortSignal.any([stop, daemonStop.signal]);
        const daemon = yield* Effect.tryPromise({
          try: () =>
            startDaemon(dirname(file), {
              active: () => slots.active,
              limit: () => slots.limit,
              stop: () => daemonStop.abort("daemon-stop"),
              command: async (daemonCommand: DaemonCommand) => {
                if (daemonCommand.kind !== "global") throw Error("全局 Daemon 仅接受全局调度指令");
                await Effect.runPromise(attempt(registry.reload));
                const entries = [...registry.mounts.values()].filter((entry) => !!entry.connection);
                if (
                  daemonCommand.action === "sync" ||
                  daemonCommand.action === "run" ||
                  daemonCommand.action === "plan"
                ) {
                  await Effect.runPromise(
                    Effect.forEach(
                      entries,
                      (entry) =>
                        execute(entry, {
                          command: daemonCommand.action === "sync" ? "sync" : "run",
                          plan: daemonCommand.planOnly,
                          active: daemonCommand.active,
                          report: daemonCommand.report,
                          watch: false,
                        }),
                      { concurrency: "unbounded", discard: true },
                    ),
                  );
                }
                const result = snapshot();
                if (result.repositories.some((r) => r.error)) process.exitCode = 1;
                if (daemonCommand.json) return JSON.stringify(result);
                return display(result);
              },
            }),
          catch: (e) => problem(e instanceof Error ? e.message : String(e)),
        });
        yield* Effect.addFinalizer(() => Effect.promise(() => daemon.close()));
        const changed = yield* Queue.dropping<void>(1);
        const watcher = yield* Effect.acquireRelease(
          Effect.sync(() => {
            try {
              const handle = watchDir(dirname(file), () => {
                Queue.offerUnsafe(changed, undefined);
              });
              handle.unref();
              return handle;
            } catch {
              return undefined;
            }
          }),
          (handle) => Effect.sync(() => handle?.close()),
        );
        void watcher;
        const running = yield* FiberSet.make<void, never>();
        while (!combined.aborted) {
          daemon.touch();
          const added = yield* attempt(registry.reload).pipe(
            Effect.tapError(() => FiberSet.awaitEmpty(running)),
          );
          if (added) {
            dirty = true;
            for (const entry of added) yield* FiberSet.run(running, execute(entry));
          }
          // Coalesce concurrent progress notifications across repositories.
          if (dirty) {
            publish(display(snapshot(), options.json));
            dirty = false;
          }
          yield* Effect.raceFirst(
            Queue.take(changed),
            Effect.raceFirst(Effect.sleep(5000), untilStopped(combined)),
          );
        }
        yield* FiberSet.awaitEmpty(running);
      }),
    );
  } else {
    const entries = yield* attempt(registry.reload);
    if (command !== "status") {
      if (!registry.mounts.size) return yield* problem("没有登记仓库，请先执行 ronde repos add ID");
      yield* Effect.forEach(entries ?? [], (entry) => execute(entry), {
        concurrency: "unbounded",
        discard: true,
      });
    }
  }
  const result = snapshot();
  if (result.repositories.some((r) => r.error)) process.exitCode = 1;
  const output = display(result, options.json);
  if (options.watch) {
    publish(output);
    return;
  }
  return output;
});
