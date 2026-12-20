# launchjob

Installs, lists and checks this machine's own launchd jobs. Each repo declares its jobs in a
`launchjobs.toml`; `launchjob` renders them for the machine it runs on and loads them. It replaces
a per-job installer script and plist template.

It is a Bun script with no dependencies, for macOS.

## Install

With [Bun](https://bun.sh) on PATH, clone the repo and link the command somewhere on PATH:

```
git clone https://github.com/gesposito/launchjob.git
ln -s "$PWD/launchjob/src/cli.ts" ~/.local/bin/launchjob
```

## The manifest

`launchjobs.toml`, at the root of the repo that owns the jobs:

```toml
[jobs.report-daily]
label = "com.example.report-daily"                  # the launchd Label
title = "Daily report"                              # the name in System Settings; optional
run   = ["/bin/bash", "./scripts/report-daily.sh"]  # ./ and ~/ arguments are paths
at    = "08:30"                                     # local time, every day
needs = ["bun"]                                     # commands the job must find on PATH
logs  = "out/report"                                # launchd.out.log and launchd.err.log go here
```

| Key             | Meaning                                                                                                                                                                                                                              |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `label`         | Required. The job's identity in launchd, and the name of its plist. Renaming it is a migration: uninstall, then install.                                                                                                             |
| `title`         | The name System Settings shows under Login Items. Defaults to the label. It becomes a file name, so no slash and no leading dot.                                                                                                     |
| `run`           | Required. The command. A bare first word (`node`) is looked up on PATH and written as an absolute path. An argument starting with `./` is a file in the repo and must exist; `~/` is under home; anything else is passed as written. |
| `at`            | `"HH:MM"`, local time. Daily, unless `weekday` (`"sun"` to `"sat"`, or 0 to 6 with 0 Sunday) or `day` (1 to 31) narrows it.                                                                                                          |
| `every`         | Instead of `at`: seconds, or `"45s"`, `"30m"`, `"2h"`.                                                                                                                                                                               |
| `needs`         | Commands the job calls. Each is found on the installing shell's PATH and its folder is put on the job's PATH, ahead of `/usr/local/bin:/usr/bin:/bin`.                                                                               |
| `logs` or `log` | Required, one of them. `logs` is a folder; `log` is a single file that takes both output and errors.                                                                                                                                 |
| `cwd`           | The working directory. Defaults to the repo.                                                                                                                                                                                         |
| `env`           | A table of extra environment variables. Not `PATH`.                                                                                                                                                                                  |
| `run_at_load`   | Also run when the job is loaded (at login, and on install). Defaults to false.                                                                                                                                                       |
| `description`   | For people reading the manifest.                                                                                                                                                                                                     |

A key that is not in this table is an error.

## Commands

```
launchjob install [job…]      render for this machine and load; all jobs when none is named
launchjob uninstall [job…]    unload and delete the plist; also takes the label of any plist
launchjob render [job…]       print the plist, install nothing
launchjob list                every job in ~/Library/LaunchAgents: schedule, state, last exit, manifest
launchjob doctor              what is broken or about to break; exits 1 when something is
launchjob run <job>           start it now
launchjob logs <job> [-n N]   the end of its output and error logs
launchjob notify <title> <text>
```

`install`, `uninstall` and `render` use the `launchjobs.toml` in the working directory or above it
(`-C <dir>` or `--manifest <file>` to point elsewhere). Elsewhere a job is named by its manifest
name when a manifest is in reach, or by its launchd label.

`install` resolves every named job before it touches any, checks the rendered plist with `plutil`
before it replaces the installed one, and confirms launchd lists the job afterwards. Installing
again is how a changed manifest takes effect.

## How PATH is decided

launchd starts a job with `/usr/bin:/bin:/usr/sbin:/sbin` and no shell profile, so the job's PATH is
written into its plist at install time. A version manager makes that fragile: `command -v bun` can
answer `…/installs/bun/1.4.5/bin`, a folder that is removed on the next upgrade. Where there is a
`latest` or `current` link beside the version folder that points to it, `launchjob` writes the link
instead, and `install` prints that it did. Where there is none, the exact path is kept and `doctor`
warns about it.

## The name in System Settings

System Settings (General, Login Items & Extensions) lists a launchd job under the file name of the
program launchd starts. A job that starts `/bin/bash` is listed as "bash", and so is every other
one. So launchd is not given the command: it is given a launcher, a two-line `sh` script named after
the job's `title`, kept at `~/.local/share/launchjob/<label>/<title>`, which `exec`s the command.
The process launchd watches and the exit code it records are still the command's own. `uninstall`
removes the launcher with the plist.

## What doctor checks

For every plist in `~/Library/LaunchAgents`, whoever wrote it:

- the program, its absolute-path arguments, the working directory and the log folders exist;
- every PATH folder exists, and none is pinned to an exact version;
- launchd has the job loaded, and its last run exited 0;
- a job on a month-and-day schedule is flagged as a likely leftover one-off.

For a job `launchjob` installed (its plist carries a comment naming the manifest):

- the manifest still has the job, under the same label;
- the manifest has not changed since the install;
- every command in `needs`, and a bare command in `run`, is still found on the job's PATH;
- the `./` and `~/` files in `run` exist (the plist names only the launcher, so these are checked
  from the manifest).

An unloaded job is an error when `launchjob` installed it and a warning otherwise.

`launchjob list` and `doctor` read `launchctl print`, whose format Apple does not promise to keep.
A field that stops matching shows as `-`.

## Development

`mise.toml` pins Bun 1.4.5, and `bunfig.toml` installs only versions published at least 7 days
ago.

```
bun install
bun run check     # bun check, bun fmt --check, oxlint, then the tests
bun run format    # bun fmt
```

The tests build a throwaway repo and tool installation in a temp folder and run `plutil` on what is
rendered; they do not touch launchd.

## License

MIT. See [LICENSE](LICENSE).
