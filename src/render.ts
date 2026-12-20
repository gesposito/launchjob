import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  realpathSync,
  statSync,
} from "node:fs";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import type { Job, Manifest, Schedule } from "./manifest.ts";

/** The machine a job is rendered for: whose home, and the PATH of the shell `install` was run from. */
export type Machine = { home: string; path: string };

/** A job with nothing left to look up: every path absolute, PATH built. What the plist is written from. */
export type Resolved = {
  label: string;
  title: string;
  /** The file launchd starts: see `launcherScript`. */
  launcher: string;
  /** The command itself, which the launcher hands over to. */
  args: string[];
  cwd: string;
  env: Record<string, string>;
  schedule: Schedule;
  runAtLoad: boolean;
  stdout: string;
  stderr: string;
  /** What the resolution decided that the manifest did not say, for `install` to print. */
  notes: string[];
};

/** Written into the plist as a comment, so an installed job can be traced back to its manifest. */
export type Provenance = { manifest: string; job: string; spec: string };

/** What every job gets after its own tools: enough for bash, date, sed, osascript. */
export const BASE_PATH = ["/usr/local/bin", "/usr/bin", "/bin"];

/** A path component that names one exact version, such as 1.4.5 or v26.12.1. */
export const VERSIONED = /^v?\d+(\.\d+)+$/;

function isExecutable(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Where a job's launcher is kept. One folder per label, so two jobs may share a title. */
export const launcherDir = (home: string, label: string): string =>
  join(home, ".local", "share", "launchjob", label);

export function which(bin: string, path: string): string | null {
  for (const dir of path.split(delimiter)) {
    if (dir && isExecutable(join(dir, bin))) return join(dir, bin);
  }
  return null;
}

/**
 * A version manager installs a tool under its exact version (…/bun/1.4.5/bin) and removes that folder on
 * upgrade, which would leave the job pointing at nothing. Where the manager keeps a `latest` or `current`
 * link beside it that points to the same folder today, the job is given the link instead.
 */
export function stablePath(p: string): string {
  const parts = p.split("/");
  for (let i = parts.length - 1; i > 0; i--) {
    if (!VERSIONED.test(parts[i]!)) continue;
    const parent = parts.slice(0, i).join("/") || "/";
    for (const alias of ["latest", "current"]) {
      const link = join(parent, alias);
      try {
        if (
          lstatSync(link).isSymbolicLink() &&
          realpathSync(link) === realpathSync(join(parent, parts[i]!))
        ) {
          parts[i] = alias;
          break;
        }
      } catch {
        // No such link: keep the exact version, and let `doctor` say so.
      }
    }
  }
  return parts.join("/");
}

export function resolveJob(
  manifest: Manifest,
  job: Job,
  machine: Machine,
): Resolved {
  const notes: string[] = [];
  const fail = (m: string): never => {
    throw new Error(`${job.name}: ${m}`);
  };
  const lookup = (bin: string): string => {
    const found = which(bin, machine.path);
    if (!found)
      return fail(
        `\`${bin}\` is not on PATH. Install it, or run this from a shell that has it.`,
      );
    const stable = stablePath(found);
    if (stable !== found)
      notes.push(`${bin}: ${stable} (a link to today's ${found})`);
    return stable;
  };
  /** An always-a-path field: relative means relative to the manifest. */
  const pathOf = (p: string): string =>
    p.startsWith("~/")
      ? join(machine.home, p.slice(2))
      : resolve(manifest.root, p);
  /** A command argument: a path only when it says so with ./ or ~/. */
  const arg = (a: string): string => {
    if (!a.startsWith("./") && !a.startsWith("~/")) return a;
    const p = pathOf(a);
    if (!existsSync(p)) fail(`${a} does not exist (looked for ${p})`);
    return p;
  };

  const pathDirs: string[] = [];
  const [first, ...rest] = job.run as [string, ...string[]];
  let program: string;
  if (!first.includes("/")) {
    program = lookup(first);
    pathDirs.push(dirname(program));
  } else if (
    isAbsolute(first) ||
    first.startsWith("./") ||
    first.startsWith("~/")
  ) {
    program = arg(first);
  } else {
    program = fail(
      `run[0] is "${first}": write ./${first} for a file in this repo, or a bare command name`,
    );
  }
  if (!isExecutable(program)) fail(`${program} is not an executable file`);

  for (const need of job.needs) pathDirs.push(dirname(lookup(need)));
  const cwd = pathOf(job.cwd);
  if (!existsSync(cwd)) fail(`cwd ${cwd} does not exist`);

  const dir = "dir" in job.logs ? pathOf(job.logs.dir) : null;
  const file = "file" in job.logs ? pathOf(job.logs.file) : null;

  return {
    label: job.label,
    title: job.title,
    launcher: join(launcherDir(machine.home, job.label), job.title),
    args: [program, ...rest.map(arg)],
    cwd,
    env: {
      PATH: [...new Set([...pathDirs, ...BASE_PATH])].join(delimiter),
      ...job.env,
    },
    schedule: job.schedule,
    runAtLoad: job.runAtLoad,
    stdout: file ?? join(dir!, "launchd.out.log"),
    stderr: file ?? join(dir!, "launchd.err.log"),
    notes,
  };
}

const xml = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const str = (s: string): string => `<string>${xml(s)}</string>`;
const int = (n: number): string => `<integer>${n}</integer>`;

const PROVENANCE = /<!-- launchjob (\{.*\}) -->/;

/** An XML comment may not contain "--"; a path may. The JSON escape keeps both true. */
const provenanceComment = (p: Provenance): string =>
  `<!-- launchjob ${JSON.stringify(p).replace(/--/g, "-\\u002d")} -->`;

export function readProvenance(plistText: string): Provenance | null {
  const m = plistText.match(PROVENANCE);
  if (!m) return null;
  try {
    const p = JSON.parse(m[1]!) as Provenance;
    return typeof p.manifest === "string" &&
      typeof p.job === "string" &&
      typeof p.spec === "string"
      ? p
      : null;
  } catch {
    return null;
  }
}

const sh = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * System Settings lists a background item under the file name of the program launchd starts, so a job
 * that starts /bin/bash is listed as "bash", and so is every other one. launchd is given this file
 * instead, named after the job. It replaces itself with the command, so the process launchd watches,
 * and the exit code it records, are the command's own.
 */
export function launcherScript(r: Resolved): string {
  return [
    `#!/bin/sh`,
    `# The launchd job ${r.label}. Written by \`launchjob install\`; an edit here is lost on the next install.`,
    `exec ${r.args.map(sh).join(" ")}`,
    ``,
  ].join("\n");
}

/** The files a job's command names, as absolute paths: its ./ and ~/ arguments. */
export const commandFiles = (
  manifest: Manifest,
  job: Job,
  home: string,
): string[] =>
  job.run
    .filter((a) => a.startsWith("./") || a.startsWith("~/"))
    .map((a) =>
      a.startsWith("~/") ? join(home, a.slice(2)) : resolve(manifest.root, a),
    );

export function plist(r: Resolved, provenance: Provenance): string {
  const schedule =
    r.schedule.kind === "interval"
      ? [`  <key>StartInterval</key>`, `  ${int(r.schedule.seconds)}`]
      : [
          `  <key>StartCalendarInterval</key>`,
          `  <dict>`,
          ...(r.schedule.weekday !== undefined
            ? [`    <key>Weekday</key>${int(r.schedule.weekday)}`]
            : []),
          ...(r.schedule.day !== undefined
            ? [`    <key>Day</key>${int(r.schedule.day)}`]
            : []),
          `    <key>Hour</key>${int(r.schedule.hour)}`,
          `    <key>Minute</key>${int(r.schedule.minute)}`,
          `  </dict>`,
        ];
  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">`,
    `<!-- Rendered for this machine. Change the manifest and run \`launchjob install\`; an edit here is lost on the next install. -->`,
    provenanceComment(provenance),
    `<plist version="1.0">`,
    `<dict>`,
    `  <key>Label</key>`,
    `  ${str(r.label)}`,
    `  <key>ProgramArguments</key>`,
    `  <array>`,
    `    ${str(r.launcher)}`,
    `  </array>`,
    `  <key>WorkingDirectory</key>`,
    `  ${str(r.cwd)}`,
    `  <key>EnvironmentVariables</key>`,
    `  <dict>`,
    ...Object.entries(r.env).flatMap(([k, v]) => [
      `    <key>${xml(k)}</key>`,
      `    ${str(v)}`,
    ]),
    `  </dict>`,
    ...schedule,
    `  <key>StandardOutPath</key>`,
    `  ${str(r.stdout)}`,
    `  <key>StandardErrorPath</key>`,
    `  ${str(r.stderr)}`,
    `  <key>RunAtLoad</key>`,
    `  <${r.runAtLoad}/>`,
    `</dict>`,
    `</plist>`,
    ``,
  ].join("\n");
}
