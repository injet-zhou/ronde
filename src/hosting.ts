import type { Config } from "./config.ts";
import { problem } from "./errors.ts";

const cloud = "https://gitlab.com";
const badPath = /(?:^|\/)\.{1,2}(?:\/|$)|[\\?#%\s\x00-\x1f\x7f]/;

// This value is both a credential destination and the root for browser links.
// Reject URL normalization that could turn two different paths into one.
export function gitlabInstance(value = cloud) {
  const url = URL.parse(value);
  if (
    !url ||
    !/^https?:\/\/[^/@]+(?:\/[\w.-]+)*\/?$/i.test(value) ||
    badPath.test(value) ||
    url.username ||
    url.password ||
    /\/api\/v4\/?$/i.test(url.pathname)
  )
    throw problem("gitlabUrl 必须是 GitLab 站点地址，可包含端口和子路径，不能包含凭据或 /api/v4");
  return url.origin + url.pathname.replace(/\/$/, "");
}

export function gitlabSshHost(value?: string, instance?: string) {
  if (value === undefined) return;
  if (!instance) throw problem("指定 GitLab SSH 主机时请显式设置 gitlabUrl（--gitlab-url）");
  const url = URL.parse("ssh://" + value);
  if (!url || !/^(?:[\w][\w.-]*|\[[\da-f:.]+\])$/i.test(value))
    throw problem("gitlabSshHost 只接受主机名，端口请写入 Git 远端地址");
  return url.hostname.toLowerCase();
}

function gitlabRemote(value: string) {
  if (badPath.test(value)) return;
  const scp = /^git@(\[[^\]]+\]|[\w.-]+):(.+)$/.exec(value);
  const raw = scp ? "ssh://git@" + scp[1] + "/" + scp[2] : value;
  if (badPath.test(raw)) return;
  const url = URL.parse(raw);
  if (!url || url.password || !/^(?:ssh:\/\/git@|https?:\/\/)[^/]+\/[\w./-]+$/i.test(raw)) return;
  const ssh = url.protocol === "ssh:";
  if (ssh && url.username !== "git") return;
  if (!ssh && (url.username || raw.includes("@"))) return;
  const path = url.pathname
    .slice(1)
    .replace(/\/$/, "")
    .replace(/\.git$/i, "");
  if (!/^[\w.-]+(?:\/[\w.-]+)+$/.test(path)) return;
  const hostname = url.hostname.toLowerCase();
  return { ssh, hostname, origin: ssh ? "https://" + hostname : url.origin, path };
}

// GitLab's SSH path is normally namespace/project even when the web UI
// is mounted at a relative URL. Its SSH and web ports are independent.
export function gitlabRepository(value: string, instance: string, sshHost?: string) {
  const remote = gitlabRemote(value);
  if (!remote) return;
  const url = new URL(instance);
  if (remote.ssh) return remote.hostname === (sshHost ?? url.hostname) ? remote.path : undefined;
  if (remote.origin !== url.origin) return;
  const prefix = url.pathname === "/" ? "" : url.pathname.slice(1) + "/";
  return remote.path.startsWith(prefix) ? remote.path.slice(prefix.length) : undefined;
}

export function gitlabSettings(
  origin: string,
  options: { forge?: string; repo?: string; gitlabUrl?: string; gitlabSshHost?: string },
) {
  const remote = gitlabRemote(origin);
  if (options.forge !== undefined && options.forge !== "github" && options.forge !== "gitlab")
    throw problem("--forge 请选择 github 或 gitlab");
  if (options.forge === "github" && options.gitlabUrl !== undefined)
    throw problem("--gitlab-url 只能用于 GitLab");
  const sshHost = gitlabSshHost(options.gitlabSshHost, options.gitlabUrl);
  if (
    options.forge !== "gitlab" &&
    options.gitlabUrl === undefined &&
    (options.forge === "github" || remote?.origin !== cloud)
  )
    return;
  if (!options.gitlabUrl && remote?.hostname === "github.com")
    throw problem("origin 指向 GitHub，请核对 --forge 和 GitLab 站点");
  let inferred = remote?.origin;
  if (
    remote &&
    !remote.ssh &&
    options.repo &&
    remote.path.toLowerCase().endsWith("/" + options.repo.toLowerCase())
  )
    inferred = remote.origin + "/" + remote.path.slice(0, -options.repo.length - 1);
  const gitlabUrl = gitlabInstance(options.gitlabUrl ?? inferred);
  const repo = options.repo ?? gitlabRepository(origin, gitlabUrl, sshHost);
  if (!repo && remote?.ssh)
    throw problem("SSH 主机与 GitLab 站点不匹配，请核对 --gitlab-url 和 --gitlab-ssh-host");
  if (!repo) throw problem("无法推断 GitLab 项目，请核对 --gitlab-url 和 --repo group/project");
  return {
    forge: "gitlab" as const,
    gitlabUrl,
    ...(sshHost ? { gitlabSshHost: sshHost } : {}),
    repo,
  };
}

export function repositoryKey(p: Config) {
  // Preserve existing GitHub and local ledger keys.
  return p.forge === "gitlab" ? gitlabInstance(p.gitlabUrl) + "::" + p.repo.toLowerCase() : p.repo;
}

export function forgeLinks(p: Config) {
  if (p.forge === "local") return;
  const gitlab = p.forge === "gitlab";
  const host = gitlab ? gitlabInstance(p.gitlabUrl) : "https://github.com";
  const root = host + "/" + p.repo + (gitlab ? "/-/" : "/");
  return {
    host,
    name: gitlab ? "GitLab" : "GitHub",
    issues: root + "issues/",
    pull: root + (gitlab ? "merge_requests/" : "pull/"),
  };
}

export function pullLabel(p: Config, number?: number) {
  const gitlab = p.forge === "gitlab";
  return (gitlab ? "MR" : "PR") + (number === undefined ? "" : (gitlab ? " !" : " #") + number);
}
