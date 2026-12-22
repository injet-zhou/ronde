import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Context } from "effect";
import { problem } from "./errors.ts";
import type { Task, TaskView } from "./model.ts";

// One registry per management controller. Only a live, connected supervisor
// can accept an interruption. Never signal a PID taken from the ledger or logs.
export const StepControl = Context.Reference<StepRegistry | undefined>("ronde/StepControl", {
  defaultValue: () => undefined,
});

type Step = { id: number; revision: number; run: string; terminating: boolean };
type Handle = { step: Step; dir: string; interrupt: () => Promise<boolean> };

export class StepRegistry {
  private readonly active = new Map<number, Handle>();

  snapshot() {
    return Array.from(this.active.values(), ({ step }) => ({ ...step }));
  }

  track(t: Task, dir: string, child: ChildProcess) {
    const id = t.issue.number;
    const step = { id, revision: t.revision, run: randomUUID(), terminating: false };
    let confirm: ((accepted: boolean) => void) | undefined;
    const interrupt = () =>
      new Promise<boolean>((resolve) => {
        // Sending a message alone does not prove that the command was still
        // running. Wait for the supervisor's acknowledgement or disconnection.
        step.terminating = true;
        const timeout = setTimeout(() => resolve(false), 5000);
        confirm = (accepted) => {
          clearTimeout(timeout);
          resolve(accepted);
        };
        child.send("terminate", (error) => {
          if (error) confirm?.(false);
        });
      });
    child.on("message", (message) => {
      if (message === "ready" && child.connected) this.active.set(id, { step, dir, interrupt });
      if (message === "terminating") confirm?.(true);
    });
    child.once("disconnect", () => {
      if (this.active.get(id)?.step === step) this.active.delete(id);
      confirm?.(false);
    });
  }

  async terminate(t: TaskView, run: string) {
    const handle = this.active.get(t.issue.number);
    if (
      !handle ||
      !t.running ||
      t.recovery ||
      t.pending?.dir !== handle.dir ||
      t.revision !== handle.step.revision ||
      run !== handle.step.run ||
      handle.step.terminating
    )
      throw problem("当前步骤已变化、正在终止或不属于本工作台，请刷新后核对。");
    if (!(await handle.interrupt()))
      throw problem("未收到当前步骤的终止确认，请刷新后核对执行记录。");
  }
}
