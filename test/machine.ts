import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A temp folder for one test file to build its machines in, and to remove when it is done. */
// realpath: on macOS the temp folder is reached through a link, and the paths are compared as text.
export const sandbox = (): string =>
  realpathSync(mkdtempSync(join(tmpdir(), "launchjob-")));

export const exe = (file: string): string => {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, "#!/bin/sh\n");
  chmodSync(file, 0o755);
  return file;
};

/**
 * A machine like a real one: a repo with a runner, and a tool installed the way a version manager
 * installs it, under its exact version with a `latest` link beside it.
 */
export function machine(tmp: string, name: string, manifest: string) {
  const root = join(tmp, name);
  const repo = join(root, "repo");
  exe(join(repo, "scripts/daily.sh"));
  exe(join(root, "installs/bun/1.4.5/bin/bun"));
  symlinkSync("./1.4.5", join(root, "installs/bun/latest"));
  exe(join(root, "installs/node/26.12.1/bin/node"));
  writeFileSync(join(repo, "launchjobs.toml"), manifest);
  return {
    root,
    repo,
    manifest: join(repo, "launchjobs.toml"),
    home: join(root, "home"),
    path: [
      join(root, "installs/bun/1.4.5/bin"),
      join(root, "installs/node/26.12.1/bin"),
      "/usr/bin",
      "/bin",
    ].join(":"),
  };
}

export const DAILY = `
[jobs.daily]
label = "test.launchjob.daily"
run = ["/bin/bash", "./scripts/daily.sh", "--days", "7"]
at = "08:30"
needs = ["bun"]
logs = "out/daily"
`;
