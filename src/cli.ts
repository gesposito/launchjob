#!/usr/bin/env bun
import {
  chmodSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  describeSchedule,
  inspect,
  type Probe,
  type Report,
} from "./doctor.ts";
import * as launchd from "./launchd.ts";
import {
  findManifest,
  loadManifest,
  MANIFEST_NAME,
  type Job,
  type Manifest,
} from "./manifest.ts";
import {
  launcherDir,
  launcherScript,
  plist,
  resolveJob,
  type Machine,
} from "./render.ts";

const USAGE = `launchjob: this machine's own launchd jobs, from a ${MANIFEST_NAME} kept in each repo.

  In a repo that has a ${MANIFEST_NAME} (or with -C <dir>, or --manifest <file>):
    launchjob install [job…]      render for this machine and load; all jobs when none is named
    launchjob uninstall [job…]    unload and delete the plist
    launchjob render [job…]       print the plist, install nothing

  Anywhere (a job is named by its manifest name, or by its launchd label):
    launchjob list                every job in ~/Library/LaunchAgents: schedule, state, last exit, source
    launchjob doctor              what is broken or about to break; exits 1 when something is
    launchjob run <job>           start it now
    launchjob logs <job> [-n N]   the end of its output and error logs
    launchjob uninstall <label>   also works for a plist no manifest knows
    launchjob notify <title> <text>   a macOS notification, for a job's runner to call
`;

class Usage extends Error {}

const home = homedir();
const agents = launchd.agentsDir(home);
const tildify = (p: string): string =>
  p === home || p.startsWith(home + "/") ? "~" + p.slice(home.length) : p;
const out = (line = "") => process.stdout.write(line + "\n");

type Options = {
  dir?: string;
  manifest?: string;
  lines: number;
  rest: string[];
};

function parseArgs(argv: string[]): Options {
  const o: Options = { lines: 20, rest: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const value = () => {
      const v = argv[++i];
      if (v === undefined) throw new Usage(`${a} needs a value`);
      return v;
    };
    if (a === "-C") o.dir = value();
    else if (a === "--manifest") o.manifest = value();
    else if (a === "-n") {
      o.lines = Number(value());
      if (!Number.isInteger(o.lines) || o.lines < 1)
        throw new Usage("-n takes a number of lines");
    } else if (a.startsWith("-") && a !== "-")
      throw new Usage(`unknown option ${a}`);
    else o.rest.push(a);
  }
  return o;
}

function manifestOf(o: Options): Manifest | null {
  const path = o.manifest ?? findManifest(o.dir ?? process.cwd());
  return path ? loadManifest(path) : null;
}

function requireManifest(o: Options): Manifest {
  const m = manifestOf(o);
  if (!m)
    throw new Error(
      `no ${MANIFEST_NAME} in ${tildify(o.dir ?? process.cwd())} or above it`,
    );
  return m;
}

function pick(manifest: Manifest, names: string[]): Job[] {
  if (names.length === 0) return manifest.jobs;
  return names.map((n) => {
    const job = manifest.jobs.find((j) => j.name === n || j.label === n);
    if (!job)
      throw new Error(
        `${tildify(manifest.path)} has no job named ${n}. It has: ${manifest.jobs.map((j) => j.name).join(", ")}`,
      );
    return job;
  });
}

/** A manifest name where there is a manifest that has it; otherwise the launchd label itself. */
function labelOf(name: string, o: Options): string {
  let manifest: Manifest | null = null;
  try {
    manifest = manifestOf(o);
  } catch {
    // A broken manifest here must not stop a command that was given a label.
  }
  return manifest?.jobs.find((j) => j.name === name)?.label ?? name;
}

const probe = (): Probe => ({
  home,
  readPlist: launchd.readPlist,
  state: launchd.serviceState,
  disabled: launchd.disabledLabels(),
});

function reports(): Report[] {
  const p = probe();
  return launchd
    .listPlists(agents)
    .map((f) => inspect(f, p))
    .filter((r): r is Report => r !== null);
}

const describeJob = (job: Job): string =>
  describeSchedule(
    job.schedule.kind === "interval"
      ? { StartInterval: job.schedule.seconds }
      : {
          StartCalendarInterval: {
            Hour: job.schedule.hour,
            Minute: job.schedule.minute,
            Weekday: job.schedule.weekday,
            Day: job.schedule.day,
          },
        },
  );

function install(o: Options) {
  const manifest = requireManifest(o);
  const machine: Machine = { home, path: process.env.PATH ?? "" };
  // Every job is resolved before any is touched: one bad job installs nothing.
  const todo = pick(manifest, o.rest).map((job) => ({
    job,
    resolved: resolveJob(manifest, job, machine),
  }));

  for (const { job, resolved } of todo) {
    const target = join(agents, `${job.label}.plist`);
    const tmp = `${target}.tmp`;
    for (const dir of [
      agents,
      dirname(resolved.stdout),
      dirname(resolved.stderr),
    ])
      mkdirSync(dir, { recursive: true });

    // Checked before it replaces the plist that works, and before launchd sees it.
    writeFileSync(
      tmp,
      plist(resolved, {
        manifest: manifest.path,
        job: job.name,
        spec: job.spec,
      }),
    );
    const bad = launchd.lint(tmp);
    if (bad) {
      rmSync(tmp, { force: true });
      throw new Error(
        `${job.name}: the rendered plist is not valid, nothing was installed: ${bad}`,
      );
    }

    // One folder per job, emptied first: a job whose title changed leaves no launcher behind.
    const dir = launcherDir(home, job.label);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    writeFileSync(resolved.launcher, launcherScript(resolved));
    chmodSync(resolved.launcher, 0o755);
    renameSync(tmp, target);

    launchd.bootout(job.label);
    const refused = launchd.bootstrap(target);
    if (refused)
      throw new Error(
        `${job.name}: launchd refused ${tildify(target)}: ${refused}`,
      );
    if (!launchd.serviceState(job.label).loaded)
      throw new Error(
        `${job.name}: launchd took ${tildify(target)} but does not list ${job.label}`,
      );

    out(`installed ${job.label}  (${describeJob(job)})`);
    out(`  shown: "${job.title}" in System Settings, under Login Items`);
    out(`  runs:  ${resolved.args.map(tildify).join(" ")}`);
    out(`  PATH:  ${resolved.env.PATH}`);
    for (const note of resolved.notes) out(`         ${note}`);
    out(
      `  logs:  ${[...new Set([resolved.stdout, resolved.stderr])].map(tildify).join(", ")}`,
    );
  }
  out(
    `\nRun one now with \`launchjob run <job>\`; check them all with \`launchjob doctor\`.`,
  );
}

function uninstall(o: Options) {
  const labels = o.rest.length
    ? o.rest.map((n) => labelOf(n, o))
    : requireManifest(o).jobs.map((j) => j.label);
  for (const label of labels) {
    const target = join(agents, `${label}.plist`);
    const wasLoaded = launchd.bootout(label);
    const hadFile = existsSync(target);
    rmSync(target, { force: true });
    rmSync(launcherDir(home, label), { recursive: true, force: true });
    if (!wasLoaded && !hadFile)
      throw new Error(`nothing is installed as ${label}`);
    out(`uninstalled ${label}`);
  }
}

function render(o: Options) {
  const manifest = requireManifest(o);
  const machine: Machine = { home, path: process.env.PATH ?? "" };
  for (const job of pick(manifest, o.rest)) {
    process.stdout.write(
      plist(resolveJob(manifest, job, machine), {
        manifest: manifest.path,
        job: job.name,
        spec: job.spec,
      }),
    );
  }
}

function list() {
  const all = reports();
  if (all.length === 0) return out(`No jobs in ${tildify(agents)}.`);
  const rows = all.map((r) => [
    r.label,
    describeSchedule(r.plist),
    !r.state.loaded ? "not loaded" : r.state.running ? "running" : "loaded",
    r.state.runs === undefined ? "-" : String(r.state.runs),
    typeof r.state.lastExit === "number" ? String(r.state.lastExit) : "-",
    r.managed
      ? `${tildify(dirname(r.managed.manifest))} (${r.managed.job})`
      : "-",
  ]);
  const head = ["LABEL", "WHEN", "STATE", "RUNS", "EXIT", "MANIFEST"];
  const width = head.map((h, i) =>
    Math.max(h.length, ...rows.map((row) => row[i]!.length)),
  );
  for (const row of [head, ...rows])
    out(
      row
        .map((c, i) => c.padEnd(width[i]!))
        .join("  ")
        .trimEnd(),
    );
  const broken = all.filter((r) =>
    r.findings.some((f) => f.level === "error"),
  ).length;
  if (broken)
    out(`\n${broken} with a problem: \`launchjob doctor\` says what.`);
}

function doctor(): number {
  const all = reports();
  if (all.length === 0) {
    out(`No jobs in ${tildify(agents)}.`);
    return 0;
  }
  let errors = 0;
  let warnings = 0;
  for (const r of all) {
    const bad = r.findings.some((f) => f.level === "error");
    out(
      `${bad ? "✗" : r.findings.length ? "!" : "✓"} ${r.label}${r.managed ? "" : "  (no manifest)"}`,
    );
    for (const f of r.findings) {
      out(
        `    ${f.level === "error" ? "error" : "warn "}  ${f.text.replaceAll(home + "/", "~/")}`,
      );
      if (f.level === "error") errors++;
      else warnings++;
    }
  }
  out(
    `\n${all.length} jobs, ${errors} error${errors === 1 ? "" : "s"}, ${warnings} warning${warnings === 1 ? "" : "s"}.`,
  );
  return errors ? 1 : 0;
}

function runNow(o: Options) {
  if (o.rest.length !== 1) throw new Usage("run takes one job");
  const label = labelOf(o.rest[0]!, o);
  const refused = launchd.kickstart(label);
  if (refused) throw new Error(`could not start ${label}: ${refused}`);
  out(`started ${label}. \`launchjob logs ${o.rest[0]}\` shows what it wrote.`);
}

function logs(o: Options) {
  if (o.rest.length !== 1) throw new Usage("logs takes one job");
  const label = labelOf(o.rest[0]!, o);
  const file = join(agents, `${label}.plist`);
  const p = existsSync(file) ? launchd.readPlist(file) : null;
  if (!p) throw new Error(`no readable plist at ${tildify(file)}`);
  const files = [
    ...new Set(
      [p.StandardOutPath, p.StandardErrorPath].filter(
        (x): x is string => typeof x === "string",
      ),
    ),
  ];
  if (files.length === 0)
    return out(`${label} sets no log file: launchd discards its output.`);
  for (const f of files) {
    out(`==> ${tildify(f)} <==`);
    if (!existsSync(f)) out("(not written yet)");
    else
      process.stdout.write(
        Bun.spawnSync(["tail", "-n", String(o.lines), f]).stdout.toString(),
      );
    out();
  }
}

function main(argv: string[]): number {
  const [command, ...rest] = argv;
  if (
    !command ||
    command === "help" ||
    command === "--help" ||
    command === "-h"
  ) {
    process.stdout.write(USAGE);
    return command ? 0 : 2;
  }
  if (command === "notify") {
    // Taken as they are: a title or a text may begin with a dash.
    if (rest.length !== 2) throw new Usage("notify takes a title and a text");
    if (!launchd.notify(rest[0]!, rest[1]!))
      throw new Error("osascript could not show the notification");
    return 0;
  }
  const o = parseArgs(rest);
  switch (command) {
    case "install":
      install(o);
      return 0;
    case "uninstall":
      uninstall(o);
      return 0;
    case "render":
      render(o);
      return 0;
    case "list":
    case "ls":
      list();
      return 0;
    case "doctor":
      return doctor();
    case "run":
      runNow(o);
      return 0;
    case "logs":
      logs(o);
      return 0;
    default:
      throw new Usage(`unknown command ${command}`);
  }
}

try {
  process.exit(main(process.argv.slice(2)));
} catch (e) {
  process.stderr.write(`launchjob: ${(e as Error).message}\n`);
  if (e instanceof Usage) process.stderr.write(`\n${USAGE}`);
  process.exit(e instanceof Usage ? 2 : 1);
}
