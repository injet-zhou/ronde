import { existsSync, lstatSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Effect, Schedule } from "effect";
import { githubRepository, type Project } from "./config.ts";
import { gitlabInstance, gitlabRepository, pullLabel } from "./hosting.ts";
import { attempt, problem } from "./errors.ts";
import { Store } from "./store.ts";
import type { Task } from "./model.ts";
import { verifyIndex } from "./index-files.ts";
import { checkDraft } from "./worker-draft.ts";
import { checked, lineOutput, runProcess } from "./process.ts";

export const git = (cwd: string, ...args: string[]) =>
  checked(["git", ...args], {
    cwd,
    track: ["worktree", "push", "commit", "merge", "add", "fetch"].includes(args[0] ?? ""),
  });

// Only the task and base refs belong to this controller. User preferences
// for pruning, recursing into other repositories and publishing tags are
// appropriate for the user's own Git commands.
const fetchOptions = [
  "fetch",
  "--no-tags",
  "--no-prune",
  "--no-recurse-submodules",
  "--no-write-fetch-head",
  "--refmap=",
];

const directPush = Effect.fn("git.directPush")(function* (worktree: string, destination: string) {
  // Git prefers a remote whose name is the literal URL over the URL
  // itself, even if the owner's normal named remote was validated.
  if (
    !isAbsolute(destination) &&
    (yield* git(worktree, "remote")).split("\n").includes(destination)
  )
    return yield* problem("已核对的推送地址同时是 Git 远端名，已停止推送");
  // Git applies URL rewrite rules even to explicit push destinations.
  // Refuse another substitution after the named remote was resolved.
  const overrides = yield* runProcess(
    ["git", "config", "--null", "--get-regexp", "^url\\..*\\.(pushinsteadof|insteadof)$"],
    { cwd: worktree },
  );
  if (overrides.code !== 0 && overrides.code !== 1)
    return yield* problem("无法核对工作目录的 Git 推送地址");
  for (const row of overrides.stdout.split("\0")) {
    if (row && destination.startsWith(row.slice(row.indexOf("\n") + 1)))
      return yield* problem("工作目录的 Git 配置重写了已核对的推送地址，已停止推送");
  }

  return destination;
});

const trackingRef = (p: Project, branch: string) => "refs/remotes/" + p.remote + "/" + branch;

// --refmap= suppresses extra mappings, but Git still dereferences an
// explicit destination. Never follow a tracking alias into an owner's ref.
const symbolicTracking = Effect.fn("git.symbolicTracking")(function* (cwd: string, ref: string) {
  const result = yield* runProcess(["git", "symbolic-ref", "--quiet", "--no-recurse", ref], {
    cwd,
  });
  if (result.code !== 0 && result.code !== 1) return yield* problem("无法核对 Git 跟踪引用 " + ref);
  return result.code === 0;
});

export const validateRemote = Effect.fn("git.validateRemote")(function* (
  p: Project,
  task?: Pick<Task, "branch" | "worktree">,
) {
  const worktree = task?.worktree;
  const urls = (yield* git(p.root, "config", "--get-all", "remote." + p.remote + ".url")).split(
    "\n",
  );
  const push = yield* runProcess(
    ["git", "config", "--get-all", "remote." + p.remote + ".pushurl"],
    { cwd: p.root },
  );
  if (push.code === 0) urls.push(...lineOutput(push.stdout).split("\n"));
  else if (push.code !== 1) return yield* problem("无法确认 Git 推送地址");
  // insteadOf and pushInsteadOf can select a different repository.
  // Check every expanded destination as well as the stored configuration.
  const fetches = (yield* git(p.root, "remote", "get-url", "--all", p.remote)).split("\n");
  // Named remotes resolve in the worktree performing the push, which
  // may have its own config.worktree or conditional includes.
  const pushRoot = p.forge !== "local" && worktree ? worktree : p.root;
  const pushes = (yield* git(pushRoot, "remote", "get-url", "--push", "--all", p.remote)).split(
    "\n",
  );
  urls.push(...fetches, ...pushes);
  if (p.forge === "local") {
    const fetchUrl = fetches[0]!;
    if (
      urls.some(
        (url) =>
          !isAbsolute(url) &&
          !url.startsWith("file:///") &&
          !url.startsWith("./") &&
          !url.startsWith("../"),
      )
    )
      return yield* problem("本地模式只允许本机 Git 远端");
    // Git resolves relative remotes against each checkout. The worker may
    // run pre-push hooks, so keep its cwd and pin the destination explicitly.
    const absolute = (url: string) =>
      url.startsWith("file:///") ? fileURLToPath(url) : resolve(p.root, url);
    const destination = yield* attempt(() => absolute(fetchUrl));
    if (pushes.length !== 1 || (yield* attempt(() => absolute(pushes[0]!))) !== destination)
      return yield* problem("本地模式要求推送与读取指向同一个 Git 远端");
    return worktree ? yield* directPush(worktree, destination) : destination;
  }
  for (const url of urls) {
    if (p.forge === "gitlab") {
      if (
        gitlabRepository(url, gitlabInstance(p.gitlabUrl), p.gitlabSshHost)?.toLowerCase() !==
        p.repo.toLowerCase()
      )
        return yield* problem("Git 远端 " + p.remote + " 与 GitLab 项目 " + p.repo + " 不匹配");
    } else if (githubRepository(url) !== p.repo.toLowerCase())
      return yield* problem("Git 远端 " + p.remote + " 与 GitHub 仓库 " + p.repo + " 不匹配");
  }
  if (task && worktree) {
    // A named push also updates local refs via remote.<name>.fetch, even
    // for an explicit destination ref. Keep normal tracking for standard
    // clones. Bypass custom mappings without editing the owner's config.
    const mappings = yield* runProcess(
      ["git", "config", "--null", "--get-all", "remote." + p.remote + ".fetch"],
      { cwd: worktree },
    );
    if (mappings.code !== 0 && mappings.code !== 1)
      return yield* problem("无法核对 Git 跟踪分支映射");
    const normal = "refs/heads/*:refs/remotes/" + p.remote + "/*";
    if (
      mappings.stdout.split("\0").some((v) => v && v.replace(/^\+/, "") !== normal) ||
      (yield* symbolicTracking(worktree, trackingRef(p, task.branch)))
    )
      return yield* directPush(worktree, pushes[0]!);
  }
  return p.remote;
});

const remoteHead = Effect.fn("git.remoteHead")(function* (p: Project, branch: string) {
  const ref = "refs/heads/" + branch;
  const remote = yield* runProcess(["git", "ls-remote", "--heads", "--exit-code", p.remote, ref], {
    cwd: p.root,
  });
  if (remote.code !== 0)
    return yield* problem("无法读取目标分支 " + branch + " · " + remote.stderr.trim().slice(-400));
  const sha = remote.stdout
    .split("\n")
    .map((row) => row.split("\t"))
    .find(([, name]) => name === ref)?.[0];
  if (!sha || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha))
    return yield* problem("目标分支 SHA 无效");
  return sha;
});

export const remoteBase = (p: Project) => remoteHead(p, p.base);

// Several waiting workers can discover the same upstream advance at once.
// Fetch objects without competing to move the shared tracking branch.
const ensureCommit = Effect.fn("git.ensureCommit")(function* (
  p: Project,
  sha: string,
  branch: string,
) {
  const local = yield* runProcess(["git", "cat-file", "-e", sha + "^{commit}"], { cwd: p.root });
  if (local.code !== 0) {
    yield* git(p.root, ...fetchOptions, p.remote, "refs/heads/" + branch);
    yield* git(p.root, "cat-file", "-e", sha + "^{commit}");
  }
  return sha;
});

export const ensureBase = (p: Project, sha: string) => ensureCommit(p, sha, p.base);

const fetchBranch = Effect.fn("git.fetchBranch")(function* (p: Project, branch: string) {
  const ref = trackingRef(p, branch);
  // A peer can advance the same ref between negotiation and Git's
  // compare-and-swap. Recheck the destination on every attempt. Never
  // remove another process's lock or accept a stale local SHA on failure.
  return yield* Effect.gen(function* () {
    if (yield* symbolicTracking(p.root, ref)) {
      const sha = yield* remoteHead(p, branch);
      return yield* ensureCommit(p, sha, branch);
    }
    yield* git(p.root, ...fetchOptions, p.remote, "+refs/heads/" + branch + ":" + ref);
    return yield* git(p.root, "rev-parse", "--verify", ref + "^{commit}");
  }).pipe(
    Effect.retry({
      while: (error) =>
        error.message.startsWith("git fetch (1) ") &&
        error.message.includes("cannot lock ref '" + ref + "'"),
      times: 2,
      schedule: Schedule.exponential("40 millis"),
    }),
  );
});

export const fetchBase = (p: Project) => fetchBranch(p, p.base);

export const validateCheckout = Effect.fn("git.validateCheckout")(function* (
  p: Project,
  dir: string,
  expectedBranch: string,
) {
  const root = yield* git(dir, "rev-parse", "--show-toplevel");
  const branch = yield* git(dir, "branch", "--show-current");
  const common = yield* git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir");
  if (
    resolve(root) !== resolve(dir) ||
    branch !== expectedBranch ||
    resolve(common, "ronde") !== p.data
  )
    return yield* problem("工作目录与任务分支不匹配，请核对 " + dir);
  return root;
});

const ancestor = Effect.fn("git.ancestor")(function* (cwd: string, old: string, tip: string) {
  const result = yield* runProcess(
    ["git", "--no-replace-objects", "merge-base", "--is-ancestor", old, tip],
    { cwd },
  );
  if (result.code !== 0 && result.code !== 1)
    return yield* problem("无法核对提交历史 " + old + " · " + result.stderr.slice(-400));
  return result.code === 0;
});

export const prepare = Effect.fn("git.prepare")(function* (p: Project, t: Task, base: string) {
  if (t.pull) {
    const remote = yield* fetchBranch(p, t.branch);
    if (t.pull.head !== remote)
      return yield* problem(`${pullLabel(p)} 在准备期间有新提交，请同步后重试`);
  }
  const first = !t.head && !t.pull;
  if (existsSync(t.worktree)) {
    if (first && !t.initialCheckout)
      return yield* problem("工作目录已存在，无法确认归属 " + t.worktree);
  } else {
    const existing = yield* runProcess(
      ["git", "show-ref", "--verify", "--quiet", "refs/heads/" + t.branch],
      { cwd: p.root },
    );
    if (existing.code === 0) {
      if (first && !t.initialCheckout)
        return yield* problem("分支已存在，无法确认归属 " + t.branch);
      if (
        first &&
        (yield* git(p.root, "rev-parse", "refs/heads/" + t.branch)) !== t.initialCheckout
      )
        return yield* problem("待检出分支有未知提交，请核对 " + t.branch);
      const registrations = (yield* git(p.root, "worktree", "list", "--porcelain", "-z"))
        .split("\0\0")
        .map((entry) => entry.split("\0"));
      const matches = registrations.filter((entry) =>
        entry.includes("branch refs/heads/" + t.branch),
      );
      // Only repair our own stale registration. Never override another checkout or prune other worktrees.
      const stale =
        matches.length === 1 &&
        matches[0]![0] === "worktree " + t.worktree &&
        matches[0]!.some((field) => field.startsWith("prunable ")) &&
        !matches[0]!.some((field) => field.startsWith("locked"));
      if (matches.length && !stale)
        return yield* problem("任务分支已在其他目录使用或被锁定 " + t.branch);
      yield* git(p.root, "worktree", "add", ...(stale ? ["--force"] : []), t.worktree, t.branch);
    } else {
      if (existing.code !== 1) return yield* problem("无法确认任务分支状态 " + t.branch);
      if (first) {
        // Save intent before Git runs. A crash in a post-checkout hook can
        // otherwise look exactly like a user's pre-existing worktree.
        const db = yield* Store;
        t.initialCheckout = base;
        yield* attempt(() => db.save(t, "准备首次检出 " + base + " · " + t.worktree));
      }
      yield* git(
        p.root,
        "worktree",
        "add",
        "-b",
        t.branch,
        t.worktree,
        t.head ?? t.pull?.head ?? base,
      );
    }
  }
  const root = yield* validateCheckout(p, t.worktree, t.branch);
  if (!t.pending) {
    // Never merge into a draft. Both the starting commit and the complete
    // set of uncommitted bytes must still be the ones the Worker left.
    if (t.phase === "implement" && t.worker?.blocked) {
      if (
        t.base !== base ||
        t.incoming ||
        !t.checkoutId ||
        (t.pull && !(yield* ancestor(root, t.pull.head, "HEAD")))
      )
        return yield* problem("实现期间分支或基线发生变化，已保留现场 " + t.worktree);
      yield* verifyDraft(p, t);
      return t.head!;
    }
    yield* cleanHead(t, first ? t.initialCheckout : undefined);
    if (t.pull) {
      if (!(yield* ancestor(root, t.pull.head, "HEAD")) || t.incoming) {
        yield* git(root, "merge", "--ff-only", t.pull.head);
        if ((yield* git(root, "rev-parse", "HEAD")) !== t.pull.head)
          return yield* problem("远端分支被回退，已保留本地提交，请人工核对");
      }
      delete t.incoming;
    }
    // A plain merge after an upstream rollback silently turns discarded
    // upstream commits into part of this Issue's PR. Leave reconciliation to
    // the owner unless the branch has already been moved off the old base.
    const prior = t.base ?? t.initialCheckout;
    if (
      prior &&
      prior !== base &&
      !(yield* ancestor(root, prior, base)) &&
      (yield* ancestor(root, prior, "HEAD"))
    )
      return yield* problem(
        "目标分支 " +
          p.base +
          " 的历史已重写，任务分支仍包含旧基线 " +
          prior +
          "。请核对并将任务改动移到新基线后重试。",
      );
    yield* git(root, "merge", "--no-edit", base);
  }
  return yield* git(root, "rev-parse", "HEAD");
});

// A linked worktree can be recreated on the exact same branch and SHA,
// losing ignored setup output. Identify the registration, not just HEAD.
export const checkoutIdentity = (t: Task) =>
  attempt(() => {
    const marker = lstatSync(join(t.worktree, ".git"), { bigint: true });
    if (!marker.isFile()) throw problem("任务工作目录缺少 Git Worktree 登记文件 " + t.worktree);
    return [marker.dev, marker.ino, marker.birthtimeNs].join("/");
  });

const unchangedCheckout = Effect.fn("git.unchangedCheckout")(function* (t: Task) {
  if (t.checkoutId && t.checkoutId !== (yield* checkoutIdentity(t)))
    return yield* problem("执行期间工作目录已重建，请重新核对 " + t.worktree);
});

export const verifyDraft = Effect.fn("git.verifyDraft")(function* (p: Project, t: Task) {
  yield* unchangedCheckout(t);
  if (
    !t.checkoutId ||
    (yield* git(t.worktree, "rev-parse", "HEAD")) !== t.head ||
    (yield* git(t.worktree, "branch", "--show-current")) !== t.branch ||
    (yield* git(t.worktree, "diff", "--cached", "--name-only", "-z"))
  )
    return yield* problem("实现工作目录、提交或暂存区已变化，已保留现场 " + t.worktree);
  yield* verifyIndex(t.worktree);
  yield* checkDraft(p, t);
});

export const observedHead = Effect.fn("git.observedHead")(function* (t: Task) {
  if (!existsSync(t.worktree) || (t.checkoutId && t.checkoutId !== (yield* checkoutIdentity(t))))
    return undefined;
  return yield* cleanHead(t);
});

export const clean = Effect.fn("git.clean")(function* (t: Task, expectedHead?: string) {
  yield* unchangedCheckout(t);
  return yield* cleanHead(t, expectedHead);
});

export const checkCorrection = Effect.fn("git.checkCorrection")(function* (p: Project, t: Task) {
  yield* validateCheckout(p, t.worktree, t.branch);
  const head = yield* clean(t);
  if (!t.head || head === t.head)
    return yield* problem("未检测到新的修复提交。请在任务工作目录提交修改后重试 · " + t.worktree);
  if (!(yield* ancestor(t.worktree, t.head, head)))
    return yield* problem("修复提交未基于原任务提交，请核对分支和历史 · " + t.worktree);
  const trees = yield* git(t.worktree, "rev-parse", t.head + "^{tree}", head + "^{tree}");
  const [before, after] = trees.split("\n");
  if (!after || before === after)
    return yield* problem("修复提交的文件内容未变化，请核对后重试 · " + t.worktree);
  return head;
});

const cleanHead = Effect.fn("git.cleanHead")(function* (t: Task, expectedHead?: string) {
  const status = yield* git(
    t.worktree,
    "status",
    "--porcelain=v2",
    "--branch",
    "--no-ahead-behind",
    "--untracked-files=all",
  );
  const lines = status.split("\n");
  const branch = lines.find((line) => line.startsWith("# branch.head "))?.slice(14);
  const head = lines.find((line) => line.startsWith("# branch.oid "))?.slice(13);
  if (!head || branch !== t.branch)
    return yield* problem("工作目录已切换分支，请核对 " + t.worktree);
  if (expectedHead && expectedHead !== head)
    return yield* problem("执行期间 HEAD 已变化，请核对 " + t.worktree);
  const dirty = lines.filter((line) => !line.startsWith("# ")).join("\n");
  if (dirty)
    return yield* problem(
      "工作目录有未提交的修改，已保留现场 " + t.worktree + "\n" + dirty.slice(0, 500),
    );
  yield* verifyIndex(t.worktree);
  return head;
});

export const recordedCommit = Effect.fn("git.recordedCommit")(function* (
  cwd: string,
  parent: string,
  receipt: string,
) {
  const detail = yield* git(
    cwd,
    "show",
    "-s",
    "--format=%P%n%(trailers:key=Ronde-Run,valueonly)",
    "HEAD",
  );
  // The trailer formatter adds a newline of its own.
  return lineOutput(detail) === parent + "\n" + basename(receipt);
});

export const commit = Effect.fn("git.commit")(function* (
  t: Task,
  subject: string,
  receipt: string,
) {
  yield* unchangedCheckout(t);
  const dir = t.worktree;
  const branch = yield* git(dir, "branch", "--show-current");
  if (branch !== t.branch) return yield* problem("工作分支已变化，取消提交");
  const dirty = yield* git(dir, "status", "--porcelain", "--untracked-files=all");
  const current = yield* git(dir, "rev-parse", "HEAD");
  if (current !== t.head && (dirty || !(yield* recordedCommit(dir, t.head!, receipt))))
    return yield* problem("工作目录发生了其他提交，请人工核对 " + dir);
  yield* verifyIndex(dir);
  if (dirty) {
    yield* git(dir, "add", "--all", "--", ".");
    yield* git(
      dir,
      "commit",
      "-m",
      subject,
      "-m",
      "Ronde-Issue: #" +
        t.issue.number +
        "\nRonde-Version: " +
        t.version +
        "\nRonde-Run: " +
        basename(receipt),
    );
  }
  return yield* clean(t);
});

export const diff = (t: Task, ...args: string[]) =>
  git(
    t.worktree,
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    ...args,
    t.base + "..." + t.head,
    "--",
  );
export const push = Effect.fn("git.push")(function* (
  p: Project,
  t: Task,
  previous?: string,
  stopped?: () => boolean,
) {
  const destination = yield* validateRemote(p, t);
  yield* clean(t, t.head);
  const changes = yield* runProcess(
    ["git", "diff", "--quiet", "--no-ext-diff", "--no-textconv", t.base + "..." + t.head, "--"],
    { cwd: t.worktree },
  );
  if (changes.code === 0) return yield* problem("与目标分支相比没有可交付的变更");
  if (changes.code !== 1) return yield* problem("无法确认提交差异 " + changes.stderr);
  const ref = "refs/heads/" + t.branch;
  const remote =
    (yield* git(p.root, "ls-remote", "--heads", p.remote, ref)).split("\t")[0] || undefined;
  if (remote === t.head) return; // resuming a push that succeeded before PR creation
  if (remote !== previous) return yield* problem("远端分支已存在或发生变化，未覆盖 " + t.branch);
  // Require both a fast-forward and the exact previously observed ref.
  // A plain push can recreate a branch the owner just deleted or rewound.
  // For the first push, the empty expected value makes this create-only.
  if (previous && !(yield* ancestor(t.worktree, previous, t.head!)))
    return yield* problem(`任务提交无法从原 ${pullLabel(p)} 快进，未覆盖远端分支 ` + t.branch);
  const expected = "--force-with-lease=" + ref + ":" + (previous ?? "");
  yield* attempt(p.assertConfig);
  if (stopped && (yield* attempt(stopped))) return;
  yield* git(
    t.worktree,
    "push",
    "--no-follow-tags",
    "--recurse-submodules=no",
    expected,
    destination,
    t.head + ":" + ref,
  ).pipe(Effect.mapError((e) => (e.retryable ? problem(e.message, "write") : e)));
});
