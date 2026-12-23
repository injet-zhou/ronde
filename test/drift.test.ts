import { strict as assert } from "node:assert";
import { test } from "node:test";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { green, review, verification, worker } from "./actors.ts";
import { enableVerify, entrypoint, lab, ticket } from "./fixture.ts";

test("a human commit on the local task branch withdraws readiness until checked and published", (t) => {
  const f = lab(t, [ticket(44)], { checks: green });
  enableVerify(f);
  f.setup(worker + review + verification);
  const [initial] = JSON.parse(f.cli("run", "--json"));
  assert.equal(initial.status, "ready", initial.message);
  appendFileSync(join(initial.worktree, "README.md"), "additional case\n");
  f.git("-C", initial.worktree, "commit", "-qam", "extra case");
  const head = f.git("-C", initial.worktree, "rev-parse", "HEAD");
  const [queued] = JSON.parse(f.cli("sync", "--json"));
  assert.equal(queued.status, "queued", queued.message);
  assert.equal(queued.pull.draft, true);
  assert.equal(queued.phase, "check");
  assert.equal(queued.review, undefined);
  assert.equal(queued.verification, undefined);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.equal(ready.pull.number, initial.pull.number);
  assert.equal(ready.pull.head, head);
  assert.equal(ready.review.head, head);
  assert.equal(ready.verification.head, head);
  assert.equal(f.requests().filter((r) => r.stage === "implement").length, 1);
});

test("uncommitted human edits pause a ready task without publishing or overwriting them", (t) => {
  const f = lab(t, [ticket(51)], { checks: green });
  enableVerify(f);
  f.setup(worker + review + verification);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  const path = join(ready.worktree, "new.txt");
  writeFileSync(path, "keep me");
  const [blocked] = JSON.parse(f.cli("run", "--json"));
  assert.equal(blocked.status, "incomplete", blocked.message);
  assert.equal(blocked.pull.draft, true);
  assert.match(blocked.message, /new\.txt/);
  assert.equal(readFileSync(path, "utf8"), "keep me");
  assert.equal(f.git("--git-dir", f.remote, "rev-parse", ready.branch), ready.head);
  assert.equal(f.requests().length, 4);
  f.git("-C", ready.worktree, "add", "new.txt");
  f.git("-C", ready.worktree, "commit", "-qm", "keep me");
  f.cli("retry", "51");
  const [again] = JSON.parse(f.cli("run", "--json"));
  assert.equal(again.status, "ready", again.message);
  assert.equal(f.git("--git-dir", f.remote, "show", ready.branch + ":new.txt"), "keep me");
});

test("when both checkout and ref are missing the saved unpublished commit is still the recovery point", (t) => {
  const f = lab(t, [ticket(52)]);
  enableVerify(f);
  f.setup(worker + review + verification);
  const [saved] = JSON.parse(f.cli("run", "--json"));
  assert.equal(saved.phase, "check");
  f.git("worktree", "remove", saved.worktree);
  f.git("branch", "-D", saved.branch);
  f.configure({ checks: green });
  f.cli("retry", "52");
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.status, "ready", task.message);
  assert.equal(task.head, saved.head);
  assert.equal(
    f.git("--git-dir", f.remote, "show", task.branch + ":README.md"),
    "initial\nitem 52",
  );
  assert.equal(f.requests().filter((r) => r.stage === "implement").length, 1);
});

test("a reviewer that commits a change cannot accidentally authorize the new head", (t) => {
  const f = lab(t, [ticket(53)], { checks: green, parallelVerify: false });
  enableVerify(f);
  f.setup(
    worker +
      `
    if(stage==="review"){
      appendFileSync("README.md","another line");
      (await import("node:child_process")).execFileSync("git",["commit","-qam","during review"],{stdio:"ignore"});
    }
 ` +
      review +
      verification,
  );
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.status, "incomplete", task.message);
  assert.match(
    task.message,
    /HEAD/,
    task.message.includes("stderr.log")
      ? readFileSync(task.message.split(" · ").at(-1), "utf8")
      : task.message,
  );
  assert.equal(task.pull.draft, true);
  assert.equal(task.review, undefined);
  assert.equal(f.requests().filter((r) => r.stage === "verify").length, 0);
  f.setup(worker + review + verification);
  f.cli("retry", "53");
  const [fixed] = JSON.parse(f.cli("run", "--json"));
  assert.equal(fixed.status, "ready", fixed.message);
  assert.notEqual(fixed.head, task.head);
  assert.equal(fixed.review.head, fixed.head);
});

for (const draft of [false, true])
  test(
    "a merge between the PR snapshot and base fetch preserves the evidence of a " +
      (draft ? "paused draft" : "ready PR"),
    (t) => {
      const f = lab(t, [ticket(67)], { checks: green });
      enableVerify(f);
      f.setup(worker + review + verification);
      const [ready] = JSON.parse(f.cli("run", "--json"));
      assert.equal(ready.status, "ready", ready.message);
      if (draft) {
        f.update([ticket(67, { state: "closed" })]);
        const [paused] = JSON.parse(f.cli("sync", "--json"));
        assert.equal(paused.status, "paused");
        assert.equal(paused.pull.draft, true);
        assert.equal(paused.verification.dir, ready.verification.dir);
        ready.pull = paused.pull;
      }
      f.git("merge", "--ff-only", ready.branch);
      f.git("push", "-q", "origin", "main");
      const file = join(f.forge, "pulls", "67.json");
      writeFileSync(
        file + ".merged",
        JSON.stringify({ ...ready.pull, state: "merged", mergedAt: new Date().toISOString() }),
      );
      const git = join(f.root, "git");
      f.env.TEST_PATH = f.env.PATH;
      f.env.TEST_PR = file;
      f.env.PATH = f.root + ":" + f.env.PATH;
      writeFileSync(
        git,
        '#!/bin/sh\nexport PATH="$TEST_PATH"\nif test "$1" = fetch && test -e "$TEST_PR.merged"; then mv "$TEST_PR.merged" "$TEST_PR"; fi\nexec git "$@"\n',
        { mode: 0o700 },
      );
      f.cli("sync");
      const pr = JSON.parse(readFileSync(file, "utf8"));
      assert.equal(pr.state, "merged");
      assert.equal(pr.draft, draft);
      const [task] = JSON.parse(f.cli("sync", "--json"));
      assert.equal(task.status, "done", task.message);
      if (draft) assert.match(task.mergeWarning, /未能确认/);
      else assert.equal(task.mergeWarning, undefined);
      assert.equal(task.review.dir, ready.review.dir);
      assert.equal(task.verification.dir, ready.verification.dir);
      assert.equal(task.checks.items[0].dir, ready.checks.items[0].dir);
      assert.equal(f.requests().length, 4);
    },
  );

test("a malformed local PR is isolated from other issues in the queue", (t) => {
  const f = lab(t, [ticket(77)], { checks: green });
  enableVerify(f);
  f.setup(worker + review + verification);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  writeFileSync(join(f.forge, "pulls", "77.json"), "{");
  f.update([ticket(77), ticket(78)]);
  const [paused, other] = JSON.parse(f.cli("run", "--json"));
  assert.equal(paused.status, "paused", paused.message);
  assert.equal(other.status, "ready", other.message);
  assert.equal(
    f.requests().filter((r) => r.stage === "implement" && r.issue.number === 77).length,
    1,
  );
});

test("a missing remote source branch prevents an open local PR from remaining ready", (t) => {
  const f = lab(t, [ticket(79)], { checks: green });
  enableVerify(f);
  f.setup(worker + review + verification);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  f.git("--git-dir", f.remote, "update-ref", "-d", "refs/heads/" + ready.branch);
  const [paused] = JSON.parse(f.cli("sync", "--json"));
  assert.equal(paused.status, "paused", paused.message);
  assert.match(paused.message, /分支/);
  assert.equal(f.requests().length, 4);
});

test("the first push never advances somebody else's branch even if git would accept a fast-forward", (t) => {
  const f = lab(t, [ticket(85)], { checks: green });
  enableVerify(f);
  const ref = "refs/heads/ronde/issue-85";
  f.git("push", "-q", "origin", "main:" + ref);
  const original = f.git("rev-parse", "HEAD");
  f.setup(worker + review + verification);
  const [task] = JSON.parse(f.cli("run", "--json"));
  assert.equal(task.status, "incomplete", task.message);
  assert.match(task.message, /分支/);
  assert.equal(task.pull, undefined);
  assert.equal(f.git("--git-dir", f.remote, "rev-parse", ref), original);
  assert.ok(!f.requests().some((r) => r.stage === "review"));
});

test("a branch with no remaining code change cannot replace the reviewed patch", (t) => {
  const f = lab(t, [ticket(86)], { checks: green });
  enableVerify(f);
  f.setup(worker + review + verification);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  f.git("-C", ready.worktree, "revert", "--no-edit", "HEAD");
  const [paused] = JSON.parse(f.cli("run", "--json"));
  assert.equal(paused.status, "incomplete", paused.message);
  assert.match(paused.message, /可交付/);
  assert.equal(paused.pull.draft, true);
  assert.equal(f.git("--git-dir", f.remote, "rev-parse", ready.branch), ready.head);
});

test("a remote merge at a different head completes the Issue but cannot inherit the old acceptance evidence", (t) => {
  const f = lab(t, [ticket(93)], { checks: green });
  enableVerify(f);
  f.setup(worker + review + verification);
  const [prior] = JSON.parse(f.cli("run", "--json"));
  assert.equal(prior.status, "ready", prior.message);
  appendFileSync(join(prior.worktree, "README.md"), "different patch\n");
  f.git("-C", prior.worktree, "commit", "-qam", "external patch");
  const head = f.git("-C", prior.worktree, "rev-parse", "HEAD");
  f.git("-C", prior.worktree, "push", "-q", "origin", prior.branch, head + ":refs/heads/main");
  writeFileSync(
    join(f.forge, "pulls", "93.json"),
    JSON.stringify({ ...prior.pull, head, state: "merged", mergedAt: new Date().toISOString() }),
  );
  const [merged] = JSON.parse(f.cli("sync", "--report", "--json"));
  assert.equal(merged.status, "done", merged.message);
  assert.equal(merged.pull.head, head);
  assert.equal(merged.verification, undefined);
  assert.equal(merged.review, undefined);
  assert.equal(merged.checks, undefined);
  assert.match(merged.mergeWarning, /HEAD/);
  assert.ok(f.cli("show", "93").includes(head));
  assert.ok(f.cli("status").includes(merged.mergeWarning));
  const metrics = JSON.parse(f.cli("metrics", "--json"));
  assert.equal(metrics.tasks[0].mergeWarning, merged.mergeWarning);
  const html = readFileSync(join(f.data, "reports", "overview.html"), "utf8");
  assert.ok(html.includes(merged.mergeWarning));
  assert.ok(html.includes(head));
  assert.ok(existsSync(join(prior.verification.dir, "report.json")));
});

test("the normal archived task keeps the reviewed report and has no merge warning", (t) => {
  const f = lab(t, [ticket(94)], { checks: green });
  enableVerify(f);
  f.setup(worker + review + verification);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  writeFileSync(
    join(f.forge, "pulls", "94.json"),
    JSON.stringify({ ...ready.pull, state: "merged", mergedAt: new Date().toISOString() }),
  );
  const [merged] = JSON.parse(f.cli("sync", "--json"));
  assert.equal(merged.status, "done");
  assert.equal(merged.verification.head, ready.head);
  assert.equal(merged.mergeWarning, undefined);
  assert.equal(JSON.parse(f.cli("metrics", "--json")).tasks[0].mergeWarning, null);
});

test("a rewritten base cannot quietly reintroduce discarded upstream changes through the task PR", (t) => {
  const f = lab(t, [ticket(115)], { checks: green });
  enableVerify(f);
  const before = f.git("rev-parse", "HEAD");
  writeFileSync(join(f.repo, "upstream-only.txt"), "not part of this Issue\n");
  f.git("add", "upstream-only.txt");
  f.git("commit", "-qm", "advance upstream");
  f.git("push", "-q", "origin", "main");
  f.setup(worker + review + verification);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  const old = ready.base;
  assert.notEqual(before, old);
  // Simulate the upstream owner rolling back the throwaway bare remote.
  f.git("--git-dir", f.remote, "update-ref", "refs/heads/main", before, old);
  const [blocked] = JSON.parse(f.cli("run", "--json"));
  assert.equal(blocked.status, "incomplete", blocked.message);
  assert.match(blocked.message, /目标分支.*重写/);
  assert.equal(blocked.pull.draft, true);
  assert.equal(blocked.checks, undefined);
  assert.equal(blocked.review, undefined);
  assert.equal(blocked.verification, undefined);
  assert.equal(blocked.repairs, 0);
  assert.equal(f.requests().length, 4);
  assert.equal(f.git("--git-dir", f.remote, "rev-parse", ready.branch), ready.head);
  f.git("--git-dir", f.remote, "update-ref", "refs/heads/main", old, before);
  f.cli("retry", "115");
  const [restored] = JSON.parse(f.cli("run", "--json"));
  assert.equal(restored.status, "ready", restored.message);
  assert.equal(restored.pull.number, ready.pull.number);
  assert.equal(restored.review.base, old);
  assert.notEqual(restored.review.dir, ready.review.dir);
  assert.equal(f.requests().filter((r) => r.stage === "implement").length, 1);
});

test("switching the configured Agent rechecks the same PR and keeps the accepted plan", (t) => {
  const f = lab(t, [ticket(130)], { checks: green });
  enableVerify(f);
  f.setup(worker + review + verification);
  const [initial] = JSON.parse(f.cli("run", "--json"));
  assert.equal(initial.status, "ready", initial.message);
  const { agent } = f.readConfig();
  f.configure({
    agent: { ...agent, command: [agent.command[0], "--no-warnings", ...agent.command.slice(1)] },
  });
  const [queued] = JSON.parse(f.cli("sync", "--json"));
  assert.equal(queued.status, "queued", queued.message);
  assert.equal(queued.phase, "check");
  assert.deepEqual(queued.spec, initial.spec);
  assert.equal(queued.pull.draft, true);
  assert.equal(queued.checks, undefined);
  assert.equal(queued.review, undefined);
  assert.equal(queued.verification, undefined);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.equal(ready.pull.number, initial.pull.number);
  assert.equal(ready.head, initial.head);
  assert.notEqual(ready.checks.items[0].dir, initial.checks.items[0].dir);
  assert.notEqual(ready.review.dir, initial.review.dir);
  assert.notEqual(ready.verification.dir, initial.verification.dir);
  assert.deepEqual(
    f.requests().map((r) => r.stage),
    ["assess", "implement", "review", "verify", "review", "verify"],
  );
});

test("a scheduler rechecks labels on revisions observed only by another controller", (t) => {
  const f = lab(t, [
    ticket(133, { labels: ["alternate"] }),
    ticket(134),
    ticket(135, { labels: ["alternate", "pick-me"] }),
  ]);
  const other = join(f.root, "alternate.json");
  writeFileSync(other, JSON.stringify({ ...f.readConfig(), label: "alternate" }));
  f.env.TEST_PATH = f.env.PATH;
  f.env.TEST_NODE = process.execPath;
  f.env.TEST_CLI = entrypoint;
  f.env.TEST_ALTERNATE = other;
  f.env.TEST_ISSUES = join(f.forge, "issues.json");
  writeFileSync(
    f.env.TEST_ISSUES + ".updated",
    JSON.stringify([
      ticket(133, { labels: ["alternate"] }),
      ticket(134),
      ticket(135, { labels: [] }),
    ]),
  );
  f.env.PATH = f.root + ":" + f.env.PATH;
  // Another scheduler completes sync after this process queries the forge, but
  // before it lists local tasks to dispatch. Only #134 belongs to this run.
  writeFileSync(
    join(f.root, "git"),
    '#!/bin/sh\nexport PATH="$TEST_PATH"\nif test "$1" = fetch; then "$TEST_NODE" "$TEST_CLI" --config "$TEST_ALTERNATE" sync >/dev/null || exit 2; mv "$TEST_ISSUES.updated" "$TEST_ISSUES"; fi\nexec git "$@"\n',
    { mode: 0o700 },
  );
  const [otherTask, ownTask, withdrawn] = JSON.parse(f.cli("run", "--plan", "--json"));
  assert.equal(otherTask.issue.number, 133);
  assert.equal(otherTask.version, 0, "the other scheduler's issue must not start a read session");
  assert.equal(existsSync(otherTask.worktree), false);
  assert.equal(ownTask.version, 1);
  assert.equal(withdrawn.status, "paused");
  assert.equal(existsSync(withdrawn.worktree), false);
  assert.deepEqual(
    f.requests().map((r) => r.issue.number),
    [134],
  );
  f.env.PATH = f.env.TEST_PATH;
  f.cli("--config", other, "run", "--plan");
  assert.deepEqual(
    f.requests().map((r) => r.issue.number),
    [134, 133],
  );
});

test("a relative local Git remote is resolved from the project both for queries and pushes", (t) => {
  const f = lab(t, [ticket(165)], { checks: green });
  enableVerify(f);
  f.git("remote", "set-url", "origin", "../remote.git");
  f.setup(worker + review + verification);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.equal(f.git("--git-dir", f.remote, "rev-parse", ready.branch), ready.head);
  assert.equal(f.git("status", "--porcelain"), "");
  assert.equal(f.git("branch", "--show-current"), "main");
  assert.equal(f.git("remote", "get-url", "origin"), "../remote.git");
});

test("a local remote with a separate push destination is rejected before the task is claimed", (t) => {
  const f = lab(t, [ticket(166)], { checks: green });
  enableVerify(f);
  f.setup(worker + review + verification);
  const stray = join(f.root, "stray.git");
  f.git("init", "--bare", "-q", stray);
  f.git("remote", "set-url", "--push", "origin", stray);
  const result = f.invoke("run");
  assert.equal(result.status, 1, result.stdout.slice(0, 120));
  assert.match(result.stderr, /本地.*推送/);
  assert.equal(f.requests().length, 0);
  assert.equal(f.git("--git-dir", stray, "for-each-ref"), "");
  assert.equal(f.git("--git-dir", f.remote, "for-each-ref", "refs/heads/ronde"), "");
});

for (const action of ["remove", "rewind", "rewind before PR read", "rewind after push"] as const) {
  test("a concurrent " + action + " of the PR branch during publication is preserved", (t) => {
    const f = lab(t, [ticket(171)], { checks: green });
    enableVerify(f);
    f.setup(worker + review + verification);
    const [ready] = JSON.parse(f.cli("run", "--json"));
    assert.equal(ready.status, "ready", ready.message);
    appendFileSync(join(ready.worktree, "README.md"), "new work\n");
    f.git("-C", ready.worktree, "commit", "-qam", "new local case");
    const current = f.git("-C", ready.worktree, "rev-parse", "HEAD");
    f.cli("sync");
    const ref = "refs/heads/" + ready.branch;
    f.env.TEST_PATH = f.env.PATH;
    f.env.PATH = f.root + ":" + f.env.PATH;
    f.env.TEST_REMOTE = f.remote;
    f.env.TEST_REF = ref;
    f.env.TEST_HEAD = ready.head;
    f.env.TEST_BASE = ready.base;
    writeFileSync(
      join(f.root, "git"),
      [
        "#!/bin/sh",
        'export PATH="$TEST_PATH"',
        action === "rewind before PR read"
          ? 'if test "$1" = ls-remote && test "$4" = "$TEST_REF" && test ! -f "$TEST_REMOTE/changed"; then : > "$TEST_REMOTE/changed"'
          : 'if test "$1" = push; then',
        action === "rewind after push"
          ? '  git "$@" && git --git-dir "$TEST_REMOTE" update-ref "$TEST_REF" "$TEST_BASE"; exit $?'
          : action === "remove"
            ? '  git --git-dir "$TEST_REMOTE" update-ref -d "$TEST_REF" "$TEST_HEAD" || exit 55'
            : '  git --git-dir "$TEST_REMOTE" update-ref "$TEST_REF" "$TEST_BASE" "$TEST_HEAD" || exit 55',
        "fi",
        'exec git "$@"',
        "",
      ].join("\n"),
      { mode: 0o700 },
    );
    const [paused] = JSON.parse(f.cli("run", "--json"));
    assert.equal(paused.status, "incomplete", paused.message);
    assert.equal(paused.pull.draft, true);
    assert.equal(paused.pull.number, ready.pull.number);
    const draft = JSON.parse(readFileSync(join(f.forge, "pulls", "171.json"), "utf8"));
    assert.ok(!draft.body.includes(current), "must not attach a draft for a different commit");
    assert.equal(
      f.git("ls-remote", "--heads", f.remote, ref),
      action === "remove" ? "" : ready.base + "\t" + ref,
    );
    assert.equal(f.git("-C", ready.worktree, "rev-parse", "HEAD"), current);
    assert.equal(f.requests().filter((r) => r.stage === "review").length, 1);
  });
}

test("publishing a task never exports private annotated tags from a followTags-enabled repository", (t) => {
  const f = lab(t, [ticket(172)], { checks: green });
  enableVerify(f);
  f.setup(worker + review + verification);
  f.git("tag", "-a", "private-baseline", "-m", "not ready to share");
  f.git("config", "push.followTags", "true");
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.equal(f.git("ls-remote", "--tags", f.remote), "");
  assert.equal(f.git("tag", "--list"), "private-baseline");
  assert.equal(f.git("config", "--get", "push.followTags"), "true");
  assert.equal(f.git("--git-dir", f.remote, "rev-parse", ready.branch), ready.head);
});

test("sync does not prune a private tag when the owner opted into automatic Git tag pruning", (t) => {
  const f = lab(t, [ticket(173)]);
  f.git("tag", "private-sandbox");
  f.git("config", "fetch.prune", "true");
  f.git("config", "fetch.pruneTags", "true");
  const [queued] = JSON.parse(f.cli("sync", "--json"));
  assert.equal(queued.status, "queued");
  assert.equal(f.git("tag", "--list"), "private-sandbox");
  assert.equal(f.git("config", "--get", "fetch.pruneTags"), "true");
});

test("a worktree URL rewrite cannot redirect the local adapter's absolute push destination", (t) => {
  const f = lab(t, [ticket(175)], { checks: green });
  enableVerify(f);
  f.setup(worker + review + verification);
  f.git("config", "extensions.worktreeConfig", "true");
  const [plan] = JSON.parse(f.cli("run", "--plan", "--json"));
  const other = join(f.root, "other.git");
  f.git("init", "--bare", "-b", "main", other);
  const key = "url." + other + ".pushInsteadOf";
  f.git("-C", plan.worktree, "config", "--worktree", key, f.remote);
  assert.equal(f.git("remote", "get-url", "--push", "origin"), f.remote);
  assert.equal(f.git("-C", plan.worktree, "remote", "get-url", "--push", "origin"), other);
  const [held] = JSON.parse(f.cli("run", "--json"));
  assert.equal(f.git("ls-remote", "--heads", other), "");
  assert.equal(held.status, "incomplete");
  assert.match(held.message, /推送.*(地址|远端)/);
  assert.equal(held.pull, undefined);
  f.git("-C", plan.worktree, "config", "--worktree", "--unset", key);
  f.cli("retry", "175");
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  assert.equal(ready.head, held.head);
});

test("synchronizing a base and refreshing a PR never applies extra fetch mappings to personal branches", (t) => {
  const f = lab(t, [ticket(193)], { checks: green });
  enableVerify(f);
  f.setup(worker + review + verification);
  const start = f.git("rev-parse", "main");
  f.git("branch", "personal-base", start);
  f.git("branch", "personal-review", start);
  f.git("commit", "--allow-empty", "-qm", "base advance");
  f.git("push", "-q", "origin", "main");
  const mappings = [
    "+refs/heads/main:refs/heads/personal-base",
    "+refs/heads/ronde/issue-193:refs/heads/personal-review",
  ];
  for (const value of mappings) f.git("config", "--add", "remote.origin.fetch", value);
  const original = f.git("config", "--get-all", "remote.origin.fetch");
  const [first] = JSON.parse(f.cli("run", "--json"));
  assert.equal(first.status, "ready", first.message);
  assert.equal(first.base, f.git("rev-parse", "main"));
  appendFileSync(join(first.worktree, "README.md"), "owner follow-up\n");
  f.git("-C", first.worktree, "commit", "-qam", "follow-up");
  const [again] = JSON.parse(f.cli("run", "--json"));
  assert.equal(again.status, "ready", again.message);
  assert.equal(again.pull.number, first.pull.number);
  assert.equal(f.git("rev-parse", "personal-base"), start);
  assert.equal(f.git("rev-parse", "personal-review"), start);
  assert.equal(f.git("config", "--get-all", "remote.origin.fetch"), original);
});

test("a trailing space in a local remote path never redirects a push to another repository", (t) => {
  const f = lab(t, [ticket(187)], { checks: green });
  enableVerify(f);
  f.setup(worker + review + verification);
  const intended = f.remote + " ";
  f.git("clone", "-q", "--bare", f.remote, intended);
  f.git("remote", "set-url", "origin", intended);
  const [result] = JSON.parse(f.cli("run", "--json"));
  assert.equal(f.git("--git-dir=" + f.remote, "branch", "--list", result.branch), "");
  assert.equal(result.status, "ready", result.message);
  assert.equal(f.git("--git-dir=" + intended, "rev-parse", result.branch), result.head);
});

test("fetch and push paths that differ by a trailing space cannot be treated as the same local remote", (t) => {
  const f = lab(t, [ticket(188)], { checks: green });
  enableVerify(f);
  const elsewhere = f.remote + " ";
  f.git("clone", "--bare", "-q", f.remote, elsewhere);
  f.git("remote", "set-url", "--push", "origin", elsewhere);
  const result = f.invoke("sync", "--json");
  assert.equal(result.status, 1);
  assert.match(JSON.parse(result.stderr).error, /同一个 Git 远端/);
  assert.deepEqual(JSON.parse(f.cli("status", "--json")), []);
});

test("when another watcher wins a tracking ref race, sync retries against the current remote", (t) => {
  const f = lab(t, [ticket(193)]);
  const old = f.git("rev-parse", "HEAD");
  f.git("commit", "--allow-empty", "-qm", "peer advances main");
  const next = f.git("rev-parse", "HEAD");
  f.git("push", "-q", "origin", "main");
  f.git("update-ref", "refs/remotes/origin/main", old);
  f.env.TEST_PATH = f.env.PATH;
  f.env.TEST_CALLS = join(f.root, "calls");
  f.env.PATH = f.root + ":" + f.env.PATH;
  writeFileSync(
    join(f.root, "git"),
    `#!/bin/sh
export PATH="$TEST_PATH"
if test "$1" = fetch; then
  if ! test -e "$TEST_CALLS"; then
    echo race >> "$TEST_CALLS"
    echo "error: cannot lock ref 'refs/remotes/origin/main': is at ${next} but expected ${old}" >&2
    exit 1
  fi
  echo fetch >> "$TEST_CALLS"
fi
exec git "$@"
`,
    { mode: 0o700 },
  );
  const [task] = JSON.parse(f.cli("sync", "--json"));
  assert.equal(task.issue.number, 193);
  assert.equal(f.git("rev-parse", "origin/main"), next);
  assert.equal(readFileSync(f.env.TEST_CALLS, "utf8"), "race\nfetch\n");
});

test("a persistent tracking lock stays intact, and unrelated Git errors are never retried", (t) => {
  const f = lab(t, [ticket(194)]);
  f.env.TEST_PATH = f.env.PATH;
  f.env.TEST_CALLS = join(f.root, "calls");
  f.env.PATH = f.root + ":" + f.env.PATH;
  writeFileSync(
    join(f.root, "git"),
    `#!/bin/sh
export PATH="$TEST_PATH"
if test "$1" = fetch; then
  echo fetch >> "$TEST_CALLS"
  if test -n "$TEST_ERROR"; then echo "$TEST_ERROR" >&2; exit 1; fi
fi
exec git "$@"
`,
    { mode: 0o700 },
  );
  f.git("commit", "--allow-empty", "-qm", "advance");
  f.git("push", "-q", f.remote, "main");
  const lock = join(f.repo, ".git/refs/remotes/origin/main.lock");
  writeFileSync(lock, "another controller");
  const result = f.invoke("sync", "--json");
  assert.equal(result.status, 1);
  assert.match(JSON.parse(result.stderr).error, /cannot lock ref/);
  assert.equal(readFileSync(lock, "utf8"), "another controller");
  assert.equal(readFileSync(f.env.TEST_CALLS, "utf8"), "fetch\nfetch\nfetch\n");
  f.env.TEST_ERROR = "fatal: remote transport failed";
  const failed = f.invoke("sync", "--json");
  assert.equal(failed.status, 1);
  assert.match(JSON.parse(failed.stderr).error, /remote transport failed/);
  assert.equal(readFileSync(f.env.TEST_CALLS, "utf8"), "fetch\nfetch\nfetch\nfetch\n");
  assert.deepEqual(JSON.parse(f.cli("status", "--json")), []);
});

test("symbolic tracking refs never move personal branches when fetching the base and an existing PR", (t) => {
  const f = lab(t, [ticket(192)], { checks: green });
  enableVerify(f);
  f.setup(worker + review + verification);
  const start = f.git("rev-parse", "main");
  f.git("branch", "my-base", start);
  f.git("branch", "my-task", start);
  // Create a new commit known only to the bare remote. Fetching the
  // object is necessary even though its usual tracking ref is off limits.
  const remote = (...args: string[]) =>
    f.git(
      "--git-dir=" + f.remote,
      "-c",
      "user.name=Tests",
      "-c",
      "user.email=tests@example.invalid",
      ...args,
    );
  const upstream = remote("commit-tree", start + "^{tree}", "-p", start, "-m", "Advance baseline");
  remote("update-ref", "refs/heads/main", upstream, start);
  const base = "refs/remotes/origin/main";
  const pr = "refs/remotes/origin/ronde/issue-192";
  f.git("symbolic-ref", base, "refs/heads/my-base");
  f.git("symbolic-ref", pr, "refs/heads/my-task");
  const [first] = JSON.parse(f.cli("run", "--json"));
  assert.equal(first.status, "ready", first.message);
  assert.equal(first.base, upstream);
  assert.equal(f.git("rev-parse", "main"), start);
  appendFileSync(join(first.worktree, "README.md"), "Owner follow-up\n");
  f.git("-C", first.worktree, "commit", "-qam", "Follow up");
  const [second] = JSON.parse(f.cli("run", "--json"));
  assert.equal(second.status, "ready", second.message);
  assert.equal(second.pull.number, first.pull.number);
  assert.equal(second.head, f.git("--git-dir=" + f.remote, "rev-parse", first.branch));
  assert.equal(f.git("rev-parse", "my-base"), start);
  assert.equal(f.git("rev-parse", "my-task"), start);
  assert.equal(f.git("symbolic-ref", base), "refs/heads/my-base");
  assert.equal(f.git("symbolic-ref", pr), "refs/heads/my-task");
});

function moveDuringWithdrawal(
  f: ReturnType<typeof lab>,
  ready: { branch: string; head: string },
  target: string,
) {
  const ref = "refs/heads/" + ready.branch;
  f.env.TEST_PATH = f.env.PATH;
  f.env.PATH = f.root + ":" + f.env.PATH;
  f.env.TEST_REMOTE = f.remote;
  f.env.TEST_REF = ref;
  f.env.TEST_TARGET = target;
  f.env.TEST_HEAD = ready.head;
  writeFileSync(
    join(f.root, "git"),
    [
      "#!/bin/sh",
      'export PATH="$TEST_PATH"',
      'if test "$1" = ls-remote && test "$4" = "$TEST_REF" && test ! -f "$TEST_REMOTE/changed"; then',
      '  git --git-dir "$TEST_REMOTE" update-ref "$TEST_REF" "$TEST_TARGET" "$TEST_HEAD" || exit 55',
      '  : > "$TEST_REMOTE/changed"',
      "fi",
      'exec git "$@"',
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  const [draft] = JSON.parse(f.cli("sync", "--json"));
  assert.equal(draft.pull.draft, true);
  assert.equal(draft.pull.head, target);
  f.env.PATH = f.env.TEST_PATH;

  assert.equal(draft.incoming, target);
  assert.equal(draft.checks, undefined);
  assert.equal(draft.review, undefined);
  assert.equal(draft.verification, undefined);
  assert.doesNotMatch(draft.pull.body, /待人工合并/);
  assert.ok(draft.pull.body.includes(target));
  return draft;
}

test("a PR branch rewound during draft withdrawal stays rewound across a restart", (t) => {
  const f = lab(t, [ticket(193)], { checks: green });
  enableVerify(f);
  f.setup(worker + review + verification);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  appendFileSync(join(ready.worktree, "README.md"), "Local follow-up\n");
  f.git("-C", ready.worktree, "commit", "-qam", "Local work");
  const local = f.git("-C", ready.worktree, "rev-parse", "HEAD");
  const ref = "refs/heads/" + ready.branch;
  moveDuringWithdrawal(f, ready, ready.base);
  const [next] = JSON.parse(f.cli("run", "--json"));
  assert.equal(
    f.git("--git-dir", f.remote, "rev-parse", ref),
    ready.base,
    "must preserve the owner's rewind",
  );
  assert.equal(f.git("-C", ready.worktree, "rev-parse", "HEAD"), local);
  assert.equal(next.status, "incomplete", next.message);
  assert.match(next.message, /回退/);
  assert.equal(next.pull.number, ready.pull.number);
  assert.equal(next.pull.draft, true);
  assert.equal(f.requests().length, 4);
});

test("a PR advancing during draft withdrawal keeps the hold and rechecks the new commit when consent returns", (t) => {
  const f = lab(t, [ticket(194)], { checks: green });
  enableVerify(f);
  f.setup(worker + review + verification);
  const [ready] = JSON.parse(f.cli("run", "--json"));
  assert.equal(ready.status, "ready", ready.message);
  const newHead = f.git(
    "--git-dir=" + f.remote,
    "-c",
    "user.name=Owner",
    "-c",
    "user.email=owner@example.invalid",
    "commit-tree",
    ready.head + "^{tree}",
    "-p",
    ready.head,
    "-m",
    "Owner follow-up",
  );
  f.update([ticket(194, { labels: [] })]);
  const draft = moveDuringWithdrawal(f, ready, newHead);
  assert.equal(draft.status, "paused", draft.message);
  assert.equal(draft.phase, "check");
  const [paused] = JSON.parse(f.cli("run", "--json"));
  assert.equal(paused.status, "paused", paused.message);
  assert.equal(f.requests().length, 4);
  assert.equal(f.git("-C", ready.worktree, "rev-parse", "HEAD"), ready.head);
  f.update([ticket(194)]);
  const [next] = JSON.parse(f.cli("run", "--json"));
  assert.equal(next.status, "ready", next.message);
  assert.equal(next.pull.number, ready.pull.number);
  assert.equal(next.pull.head, newHead);
  assert.equal(next.checks.head, newHead);
  assert.equal(next.review.head, newHead);
  assert.equal(next.verification.head, newHead);
  assert.equal(next.incoming, undefined);
  assert.equal(next.repairs, 0);
  assert.equal(f.requests().length, 6);
});

for (const flag of ["assume-unchanged", "skip-worktree"]) {
  test(
    "a changed tracked file hidden by " +
      flag +
      " cannot retain readiness and its flags stay intact",
    (t) => {
      const f = lab(t, [ticket(211)], { checks: green });
      enableVerify(f);
      f.setup(worker + review + verification);
      const [first] = JSON.parse(f.cli("run", "--json"));
      assert.equal(first.status, "ready", first.message);
      const git = (...args: string[]) => f.git("-C", first.worktree, ...args);
      const name = "README.md";
      git("update-index", "--" + flag, "--", name);
      const flags = git("ls-files", "-v", "--", name);
      const [unchanged] = JSON.parse(f.cli("sync", "--json"));
      assert.equal(unchanged.status, "ready", unchanged.message);
      appendFileSync(join(first.worktree, name), "only on this machine\n");
      assert.equal(git("status", "--porcelain"), "");
      const [held] = JSON.parse(f.cli("sync", "--json"));
      assert.equal(held.status, "incomplete", held.message);
      assert.ok(held.message.includes(flag), held.message);
      assert.match(held.message, /README.md/);
      assert.equal(held.pull.draft, true);
      assert.equal(held.repairs, 0);
      assert.equal(git("ls-files", "-v", "--", name), flags);
      assert.match(readFileSync(join(first.worktree, name), "utf8"), /only on this machine/);
      git("update-index", "--no-" + flag, "--", name);
      writeFileSync(join(first.worktree, name), git("show", "HEAD:" + name) + "\n");
      f.cli("retry", "211");
      const [restored] = JSON.parse(f.cli("run", "--json"));
      assert.equal(restored.status, "ready", restored.message);
      assert.equal(restored.pull.number, first.pull.number);
    },
  );
}

test("a hidden Worker edit cannot be tested alongside a partial commit that leaves it out", (t) => {
  const f = lab(t, [ticket(212)], { checks: green });
  enableVerify(f);
  f.setup(
    `
 if(stage==="implement"){
   const {execFileSync}=await import("node:child_process");
   execFileSync("git",["update-index","--assume-unchanged","--","README.md"],{stdio:"ignore"});
   appendFileSync("README.md","only present on disk\\n");
   writeFileSync("new.md","visible change\\n");
   reply({summary:"Added both files",gaps:[]});
 }
 ` +
      review +
      verification,
  );
  const [held] = JSON.parse(f.cli("run", "--json"));
  assert.equal(held.status, "incomplete", held.message);
  assert.match(held.message, /assume-unchanged/);
  assert.equal(held.pull, undefined);
  assert.equal(held.checks, undefined);
  assert.equal(held.repairs, 0);
  assert.equal(f.git("rev-parse", held.branch), held.base);
  assert.match(readFileSync(join(held.worktree, "README.md"), "utf8"), /only present on disk/);
  assert.ok(existsSync(join(held.worktree, "new.md")));
  assert.deepEqual(
    f.requests().map((r) => r.stage),
    ["assess", "implement"],
  );
});
