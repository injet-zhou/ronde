// Reuse an isolated private project with an existing baseline and Issue 1.
// This preparation command only reads GitLab. Publishing requires measure.ts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const [location, url, knownHosts] = process.argv.slice(2);
if (
  !location ||
  !url?.match(/^https:\/\/git\.sinkcode\.cn\/[a-zA-Z0-9_-]+\/ronde-ablation-[a-z0-9-]+$/)
)
  throw Error(
    "Expected <new directory> https://git.sinkcode.cn/…/ronde-ablation-… [trusted known_hosts]",
  );
const dir = resolve(location);
mkdirSync(dir, { mode: 0o700 });
const path = new URL(url).pathname.slice(1);
const hostFile = join(dir, "known_hosts");
copyFileSync(knownHosts ?? join(homedir(), ".ssh/known_hosts"), hostFile);
const token = readFileSync(join(homedir(), ".config/gitlab/GITLAB_GAT"), "utf8").trim();
const response = await fetch(
  "https://git.sinkcode.cn/api/v4/projects/" + encodeURIComponent(path),
  {
    headers: { "PRIVATE-TOKEN": token },
    redirect: "error",
    signal: AbortSignal.timeout(25000),
  },
);
assert.ok(response.ok, "GitLab HTTP " + response.status);
const remote = (await response.json()) as Record<string, unknown>;
assert.equal(remote.path_with_namespace, path);
assert.equal(remote.visibility, "private");
assert.equal(remote.only_allow_merge_if_pipeline_succeeds, false);
const ssh = "ssh://git@git.sinkcode.cn:2222/" + path + ".git";
const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_SSH_COMMAND:
    "ssh -o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=yes -o UserKnownHostsFile='" +
    hostFile.replaceAll("'", "'\\''") +
    "'",
};
const git = (...args: string[]) =>
  execFileSync("git", args, { env, cwd: dir, encoding: "utf8", timeout: 60000 }).trim();
git("clone", "--quiet", "--no-checkout", "--single-branch", "--branch", "main", ssh, "seed");
const head = git("-C", "seed", "rev-parse", "HEAD");
writeFileSync(
  join(dir, "project.json"),
  JSON.stringify({
    id: remote.id,
    path,
    ssh,
    url,
    head,
    visibility: remote.visibility,
    requiresCI: remote.only_allow_merge_if_pipeline_succeeds,
  }) + "\n",
  { mode: 0o600, flag: "wx" },
);
console.log("Prepared", path, head);
