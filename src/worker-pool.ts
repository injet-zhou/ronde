import { Context, Effect, Semaphore } from "effect";
import type { Project } from "./config.ts";

type Permit = { delayed: boolean; release: () => void };
type Waiter = (granted: boolean) => void;

// Each Web controller reserves explicitly requested Issues before the first
// asynchronous poll. SQLite leases still arbitrate across processes.
export const DispatchControl = Context.Reference<
  { issues: ReadonlySet<number>; poll: Semaphore.Semaphore } | undefined
>("ronde/DispatchControl", { defaultValue: () => undefined });

// A process-wide limit on *claimed tasks*. Never occupy a SQLite lease while
// waiting for capacity. A slow poll in one repo cannot delay another repo.
export class WorkerPool {
  // Limit concurrent forge polls separately. A long-running worker must not
  // prevent another repository from joining the ready queue.
  readonly polls = Semaphore.makeUnsafe(8);
  readonly limit: number;
  private used = 0;
  private last?: Project;
  private readonly waiting = new Map<Project, Set<Waiter>>();
  private readonly reserved = new Map<Project, number>();

  constructor(limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw Error("无效的全局并发上限");
    this.limit = limit;
  }
  get active() {
    return this.used;
  }
  private drain() {
    while (this.used < this.limit && this.waiting.size) {
      let project: Project | undefined;
      for (const [candidate, line] of this.waiting) {
        // Reserved slots include explicit requests still waiting in this line.
        if (this.reserved.get(candidate)! - line.size >= candidate.maxWorkers) continue;
        project = candidate;
        if (candidate !== this.last) break;
      }
      if (!project) return;
      const line = this.waiting.get(project)!;
      const next = line.values().next().value!;
      line.delete(next);
      this.waiting.delete(project);
      if (line.size) this.waiting.set(project, line);
      this.used++;
      this.last = project;
      next(true);
    }
  }

  acquire(project: Project, stop: AbortSignal, waitForSlot = false) {
    return Effect.callback<Permit | undefined>((resume) => {
      const count = this.reserved.get(project) ?? 0;
      // A watch poll may overlap a previous dispatch. Bound both waiting
      // fibers and running workers. A distinct, explicit request waits
      // for capacity instead of silently finishing without a dispatch.
      if (
        stop.aborted ||
        project.configChanged.aborted ||
        (!waitForSlot && count >= project.maxWorkers)
      ) {
        resume(Effect.succeed(undefined));
        return;
      }
      this.reserved.set(project, count + 1);
      const release = () => {
        const n = this.reserved.get(project)! - 1;
        if (n) this.reserved.set(project, n);
        else this.reserved.delete(project);
      };
      const line = this.waiting.get(project) ?? new Set<Waiter>();
      const delayed = this.used >= this.limit || count >= project.maxWorkers;
      const signal = AbortSignal.any([stop, project.configChanged]);
      const cancel = () => {
        if (!line.delete(waiter)) return;
        if (!line.size) this.waiting.delete(project);
        waiter(false);
      };
      const waiter = (granted: boolean) => {
        signal.removeEventListener("abort", cancel);
        if (!granted) {
          release();
          resume(Effect.succeed(undefined));
          return;
        }
        resume(
          Effect.succeed({
            delayed,
            release: () => {
              release();
              this.used--;
              this.drain();
            },
          }),
        );
      };
      signal.addEventListener("abort", cancel, { once: true });
      line.add(waiter);
      this.waiting.set(project, line);
      this.drain();
      return Effect.sync(cancel);
    });
  }
}
