import { strict as assert } from "node:assert";
import { test } from "node:test";
import { enableVerify, lab } from "../fixture.ts";
import { offlineGitHub, page } from "./offline-github.ts";
import { worker, green, review, verification } from "../actors.ts";
import { hold, watchOptions } from "./hold.ts";
import { repairIssue, repairWorkflow, supplySample, assertRepairResult } from "./repair.ts";
import { checkApproval, confirmAssertions } from "./approval.ts";
import { visualWorkflow } from "./visual.ts";
import {
  interruptProjectCheck,
  projectWorkflow,
  projectIssue,
  assertProjectResult,
} from "./project.ts";
import type { Task } from "../../src/model.ts";

const approval = process.argv.includes("--approval");
const integrated = approval || process.argv.includes("--codex");
const project = process.argv.includes("--project");
const repair = process.argv.includes("--repair");
const watch = watchOptions(process.argv);
test(
  approval
    ? "installed gh and Codex isolate a rejected rule edit, bind a fresh owner approval and recheck the merged PR"
    : repair
      ? "installed Codex and gh recover from failed checks and review, preserving the repair limit through missing acceptance data"
      : project
        ? "Ronde runs its own build and test suite before and after an offline Codex and gh rule change"
        : integrated
          ? "real gh and Codex complete a visual choice, maintenance, re-review, evidence and a confirmed merge offline"
          : "installed gh performs GraphQL and REST requests, handles required checks, promotes and withdraws an offline PR",
  async (t) => {
    const f = lab(t, [], { forge: "github", checks: green, remoteChecks: true });
    const provider = repair
      ? await repairWorkflow(t, f)
      : project
        ? await projectWorkflow(t, f)
        : integrated
          ? await visualWorkflow(t, f, approval)
          : undefined;
    if (!provider) {
      enableVerify(f);
      f.setup(worker + review + verification);
    }

    const fixture = await offlineGitHub(
      t,
      f,
      [
        {
          number: 7,
          title: repair
            ? repairIssue.title
            : project
              ? projectIssue.title
              : integrated
                ? "The profile navigation looks out of place"
                : "Document sync",
          body: repair
            ? repairIssue.body
            : project
              ? projectIssue.body
              : integrated
                ? "Give the Home action a clearer visual hierarchy."
                : "Document item 7",
        },
      ],
      provider,
      project ? 900000 : 90000,
    );
    const { errors, json, env, check, pauseOnce } = fixture;
    const row = fixture.rows[0]!;
    const { pr, issue, changes } = row;
    const cli = async (...args: string[]) => (await json(...args))[0]!;
    if (provider && integrated) {
      const decision = await cli("run");
      assert.equal(decision.status, "decision", decision.message);
      assert.equal(row.created, 0);
      assert.deepEqual(provider.calls, ["assess", "assess", "reframe", "sharpen"]);
      await cli("choose", "7", "2", "--version", "1");
    }
    let held: Task | undefined;
    if (repair) {
      held = await cli("run");
      const attempts = provider!.calls.length;
      const again = await cli("run");
      assert.equal(again.status, "incomplete", again.message);
      assert.equal(provider!.calls.length, attempts);
      assert.equal(row.created, 1);
      assert.equal(changes.length, 0);
      supplySample(f, held);
      await cli("retry", "7");
    }
    const decisions = approval ? await confirmAssertions(f, cli, provider!.calls, pr) : undefined;
    const interrupted =
      project && process.argv.includes("--restart")
        ? await interruptProjectCheck(f, fixture)
        : undefined;
    const pending = await cli("run");
    assert.equal(pending.status, "pending", pending.message);
    assert.equal(pending.pull?.draft, true);
    assert.equal(pending.ci?.items.length, 2);
    assert.equal(pending.ci?.items.find((c) => c.name === "external")?.bucket, "pending");
    check("passed");
    const ready = await cli("run");
    assert.equal(ready.status, "ready", ready.message);
    assert.equal(pr.draft, false);
    assert.match(pr.body, /https:\/\/example.invalid\/external/);
    assert.doesNotMatch(pr.body, /optional warning/);
    check("waiting");
    const rechecking = await cli("sync");
    assert.equal(rechecking.status, "pending", rechecking.message);
    assert.equal(rechecking.verification?.dir, ready.verification?.dir);
    assert.equal(pr.draft, true);
    if (!provider && !watch) {
      // Check the conclusions behind gh's broad fail / pending buckets.
      check("passed");
      for (const state of [
        "ACTION_REQUIRED",
        "TIMED_OUT",
        "STALE",
        "STARTUP_FAILURE",
        "CANCELLED",
        "SKIPPED",
        "NEUTRAL",
        "ERROR",
      ]) {
        if (state === "ERROR") fixture.result("SUCCESS", "ERROR");
        else fixture.result(state);
        const blocked = await cli("run");
        assert.equal(blocked.status, "incomplete", state + " · " + blocked.message);
        assert.ok(blocked.message.includes(state), blocked.message);
        assert.equal(blocked.repairs, 0);
        assert.equal(blocked.verification?.dir, ready.verification?.dir);
        assert.equal(pr.draft, true);
        assert.equal(f.requests().length, 4);
        await cli("retry", "7");
      }
      fixture.result("SUCCESS");
      t.diagnostic("8 blocked CI outcomes · original draft retained · no additional sessions");
    }
    check("none");
    const unprotected = await cli("run");
    assert.equal(unprotected.status, "ready", unprotected.message);
    assert.equal(unprotected.ci?.items.length, 0);
    assert.deepEqual(changes, [
      "markPullRequestReadyForReview",
      "convertPullRequestToDraft",
      "markPullRequestReadyForReview",
    ]);
    if (watch)
      await hold(watch, f, env, unprotected, {
        pr,
        changes,
        errors,
        label: (present) => {
          issue.labels = page(present ? [{ name: "pick-me" }] : []);
        },
        check,
        pauseOnce,
      });
    f.git("--git-dir", f.remote, "update-ref", "refs/heads/main", pr.head.sha, ready.base!);
    issue.state = "CLOSED";
    pr.state = "closed";
    pr.merged_at = new Date().toISOString();
    const merged = await cli("sync");
    assert.equal(merged.status, "done", merged.message);
    assert.equal(merged.pull?.number, 42);
    const audited = await json<{ ok: boolean; empty: number; legacyReceipts: number }>("audit");
    assert.equal(audited.ok, true);
    assert.equal(audited.empty + audited.legacyReceipts, 0);
    assert.equal(row.created, 1);
    if (provider) {
      assert.equal(merged.mergeWarning, undefined);
      if (decisions) checkApproval(f, merged, decisions);
      if (held) assertRepairResult(f, merged, held, provider.calls);
      else if (project) assertProjectResult(t, f, merged, provider.calls, interrupted);
      else
        assert.deepEqual(provider.calls, [
          "assess",
          "assess",
          "reframe",
          "sharpen",
          "implement",
          "implement",
          "review",
          "maintain",
          "maintain",
          ...(approval ? ["maintain", "maintain"] : []),
          "review",
          "verify",
          "verify",
        ]);
      assert.equal(merged.tokens, 29 * provider.calls.length);
      assert.equal(merged.unknownUsage, 0);
      if (!repair) assert.equal(merged.maintenance?.candidate, merged.head);
      assert.equal(merged.review?.head, merged.head);
      assert.equal(merged.verification?.head, merged.head);
      if (integrated)
        assert.match(f.git("show", merged.head + ":FEATURE_MAP.md"), /F1. Check selected/);
    } else assert.equal(f.requests().length, 4);
  },
);
