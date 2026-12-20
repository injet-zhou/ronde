import { strict as assert } from "node:assert";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { quote } from "../src/presentation.ts";
import type { fixture } from "./fixture.ts";

// Exercise Git's real parsing of the canonical remote without contacting
// an SSH server. The fixture accepts just its own two Git protocol commands.
export function fixtureTransport(
  f: ReturnType<typeof fixture>,
  host = "github.com",
  project = "dev/notes",
) {
  assert.match(host, /^[\w.-]+$/);
  assert.match(project, /^[\w./-]+$/);
  const url = "git@" + host + ":" + project + ".git";
  const transport = join(f.root, "ssh-fixture");
  writeFileSync(
    transport,
    `#!/bin/sh
set -eu
while test "$#" -gt 2; do shift; done
test "$1" = git@${host} || exit 125
case "$2" in
  "git-upload-pack '${project}.git'") exec git upload-pack ${quote(f.remote)} ;;
  "git-receive-pack '${project}.git'") exec git receive-pack ${quote(f.remote)} ;;
  *) echo "unexpected test git command" >&2; exit 125 ;;
esac
`,
    { mode: 0o700 },
  );
  const env = {
    GIT_SSH_COMMAND: quote(transport),
    GIT_SSH_VARIANT: "ssh",
    GIT_ALLOW_PROTOCOL: "file:ssh",
  };
  Object.assign(f.env, env);
  f.git("config", "core.sshCommand", env.GIT_SSH_COMMAND);
  f.git("config", "ssh.variant", "ssh");
  f.git("remote", "set-url", "origin", url);
  assert.equal(f.git("remote", "get-url", "--push", "origin"), url);
  assert.equal(
    f.git("ls-remote", "--heads", "origin", "refs/heads/main").split("\t")[0],
    f.git("--git-dir", f.remote, "rev-parse", "main"),
  );
  return env;
}
