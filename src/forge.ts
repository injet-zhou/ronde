import { withExpectedChecks } from "./ci.ts";
import { declarations, dependencies } from "./dependencies.ts";
import { Context, Effect, Layer, Schema as S } from "effect";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Project } from "./config.ts";
import { github } from "./github.ts";
import { gitlab } from "./gitlab.ts";
import { attempt, messageOf, problem, type Problem } from "./errors.ts";
import { repoFile } from "./skills.ts";
import { writeJson } from "./files.ts";
import { git } from "./git.ts";
import {
  issueSchema,
  pullSchema,
  type CiItem,
  type Issue,
  type KnownDependencies,
  type Pull,
  type Snapshot,
  type Task,
} from "./model.ts";

export interface Repository {
  snapshot: (
    tracked: Task[],
    known: KnownDependencies,
    focused?: boolean,
  ) => Effect.Effect<Snapshot, Problem>;
  find: (t: Task) => Effect.Effect<Pull | undefined, Problem>;
  publish: (t: Task, body: string, existing?: Pull) => Effect.Effect<Pull, Problem>;
  ci: (pr: Pull) => Effect.Effect<ReadonlyArray<CiItem>, Problem>;
  // One policy lookup for all PRs in a single synchronization, never for publishing.
  ciForPoll?: Effect.Effect<Repository["ci"]>;
  draft: (pr: Pull, draft: boolean) => Effect.Effect<Pull, Problem>;
}

export function localIssues(p: Project, source = repoFile(p.data, "forge/issues.json")) {
  const issues = S.decodeUnknownSync(S.Array(issueSchema))(JSON.parse(source));
  const seen = new Set<number>();
  for (const issue of issues) {
    if (seen.has(issue.number)) throw problem("本地 Issue 编号重复 #" + issue.number);
    seen.add(issue.number);
  }
  return issues;
}

function local(p: Project): Repository {
  const root = join(p.data, "forge");
  const dir = join(root, "pulls");
  // Re-read the feed before every command. Share the parsed graph only
  // when the entire source matches, even if timestamps were restored.
  let recent: { source: string; issues: ReadonlyMap<number, Issue> } | undefined;
  const index = () => {
    const source = repoFile(p.data, "forge/issues.json");
    if (source === recent?.source) return recent.issues;
    const issues = new Map(
      localIssues(p, source).map((issue) => [issue.number, declarations(issue, p.repo)]),
    );
    recent = { source, issues };
    return issues;
  };
  const readPull = (file: string) =>
    S.decodeUnknownSync(pullSchema)(JSON.parse(readFileSync(file, "utf8")));
  const save = (pull: Pull, prior?: Pull) => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, pull.issue + ".json");
    const current = existsSync(file) ? readPull(file) : undefined;
    if (current && current.state !== "open") return current;
    if (
      current?.number !== prior?.number ||
      current?.base !== prior?.base ||
      current?.branch !== prior?.branch ||
      current?.body !== prior?.body ||
      current?.draft !== prior?.draft
    )
      throw problem("本地 PR 已在其他进程中发生变化，请重新同步");
    writeJson(file, pull);
    return pull;
  };
  function pullFor(n: number, heads: ReadonlyMap<string, string | undefined>) {
    const file = join(dir, n + ".json");
    if (!existsSync(file)) return undefined;
    const pr = readPull(file);
    if (pr.issue !== n) throw problem("PR 中的 Issue 编号与文件名不符 " + file);
    if (pr.state !== "open") return pr;
    const head = heads.get("refs/heads/" + pr.branch);
    if (!head) throw problem("找不到远端 PR 分支 " + pr.branch);
    return { ...pr, head };
  }
  const snapshot = Effect.fn("local.snapshot")(function* (
    tracked: Task[],
    known: KnownDependencies,
    focused = false,
  ) {
    const output = yield* git(p.root, "ls-remote", "--heads", p.remote, "refs/heads/ronde/*");
    const heads = new Map(
      output.split("\n").map((line) => {
        const [sha, ref] = line.split("\t");
        return [ref ?? "", sha];
      }),
    );
    return yield* attempt(() => {
      const issues = index();
      const relevant = new Set(tracked.map((t) => t.issue.number));
      if (!focused) for (const n of issues.keys()) relevant.add(n);
      // Set iteration includes newly added dependencies and stops on cycles.
      for (const n of relevant) {
        const issue = issues.get(n);
        if (issue)
          for (const dep of dependencies(issue, known.confirmed.get(n)))
            if (!known.merged.has(dep)) relevant.add(dep);
      }
      const pulls: Pull[] = [];
      const pullErrors = new Map<number, string>();
      for (const n of relevant) {
        try {
          const pr = pullFor(n, heads);
          const tracked = known.trackedPulls.get(n);
          if (
            pr &&
            tracked &&
            (pr.branch !== tracked.branch ||
              (tracked.number !== null && pr.number !== tracked.number))
          )
            throw problem("本地 PR 与任务分支或编号不符");
          if (pr) pulls.push(pr);
        } catch (error) {
          pullErrors.set(n, messageOf(error));
        }
      }
      return { issues, pulls, pullErrors };
    });
  });
  const find = Effect.fn("local.find")(function* (t: Task) {
    const ref = "refs/heads/" + t.branch;
    const output = yield* git(p.root, "ls-remote", "--heads", p.remote, ref);
    const pr = yield* attempt(() =>
      pullFor(t.issue.number, new Map([[ref, output.split("\t")[0]]])),
    );
    if (pr && (pr.branch !== t.branch || (t.pull && t.pull.number !== pr.number)))
      return yield* problem("本地 PR 与任务分支或编号不符");
    return pr;
  });
  return {
    snapshot,
    find,
    ci: () => Effect.succeed(withExpectedChecks([], p.requiredContexts)),
    publish: (t, body, existing) =>
      attempt(() =>
        save(
          existing
            ? { ...existing, body }
            : {
                issue: t.issue.number,
                number: 1000 + t.issue.number,
                head: t.head!,
                base: p.base,
                state: "open",
                branch: t.branch,
                body,
                draft: true,
                url: "local://" + p.repo + "/pull/" + (1000 + t.issue.number),
                mergedAt: null,
              },
          existing,
        ),
      ),
    draft: (pr, draft) => attempt(() => save({ ...pr, draft }, pr)),
  };
}
export class Forge extends Context.Service<Forge, Repository>()("ronde/Forge") {
  static layer(p: Project) {
    if (p.forge === "local") return Layer.succeed(Forge, local(p));
    return Layer.succeed(Forge, p.forge === "gitlab" ? gitlab(p) : github(p));
  }
}
