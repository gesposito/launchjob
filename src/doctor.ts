import { existsSync, readFileSync } from "node:fs";
import { basename, delimiter, dirname } from "node:path";
import type { Plist, ServiceState } from "./launchd.ts";
import { loadManifest, type Manifest } from "./manifest.ts";
import {
  commandFiles,
  readProvenance,
  VERSIONED,
  which,
  type Provenance,
} from "./render.ts";

export type Finding = { level: "error" | "warn"; text: string };

export type Report = {
  file: string;
  label: string;
  plist: Plist;
  /** Set when the plist was rendered by `launchjob install`. */
  managed: Provenance | null;
  state: ServiceState;
  findings: Finding[];
};

/** What `inspect` asks the machine, so the checks can be run against a made-up one. */
export type Probe = {
  home: string;
  readPlist(file: string): Plist | null;
  state(label: string): ServiceState;
  disabled: Set<string>;
  loadManifest?: (path: string) => Manifest;
};

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
const pinned = (p: string): boolean =>
  p.split("/").some((part) => VERSIONED.test(part));

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

/** When the job runs, in a few words, read from the plist. */
export function describeSchedule(plist: Plist): string {
  const every = plist.StartInterval;
  if (typeof every === "number")
    return every % 3600 === 0
      ? `every ${every / 3600}h`
      : every % 60 === 0
        ? `every ${every / 60}m`
        : `every ${every}s`;
  const cal = plist.StartCalendarInterval;
  if (Array.isArray(cal)) return `${cal.length} times`;
  if (cal && typeof cal === "object") {
    const c = cal as Record<string, number | undefined>;
    const time =
      c.Hour === undefined
        ? `hourly :${String(c.Minute ?? 0).padStart(2, "0")}`
        : `${String(c.Hour).padStart(2, "0")}:${String(c.Minute ?? 0).padStart(2, "0")}`;
    if (c.Month !== undefined)
      return `${MONTHS[c.Month - 1] ?? c.Month} ${c.Day ?? ""} ${time}`.replace(
        /  +/g,
        " ",
      );
    if (c.Day !== undefined) return `day ${c.Day} ${time}`;
    if (c.Weekday !== undefined)
      return `${DAYS[c.Weekday] ?? c.Weekday} ${time}`;
    return `daily ${time}`;
  }
  if (plist.KeepAlive) return "kept alive";
  if (plist.RunAtLoad === true) return "at login";
  return "on demand";
}

/** Everything wrong, or about to be, with one plist. Null for a plist that declares no job. */
export function inspect(file: string, probe: Probe): Report | null {
  const plist = probe.readPlist(file);
  const fileLabel = basename(file, ".plist");
  if (!plist) {
    return {
      file,
      label: fileLabel,
      plist: {},
      managed: null,
      state: { loaded: false },
      findings: [{ level: "error", text: "not a readable property list" }],
    };
  }
  const args = strings(plist.ProgramArguments);
  const program = typeof plist.Program === "string" ? plist.Program : args[0];
  if (!program) return null;

  const findings: Finding[] = [];
  const error = (text: string) => findings.push({ level: "error", text });
  const warn = (text: string) => findings.push({ level: "warn", text });

  const label = typeof plist.Label === "string" ? plist.Label : fileLabel;
  if (label !== fileLabel)
    warn(`the file is named ${fileLabel} but its Label is ${label}`);

  // What the job runs, and what it runs it with.
  if (!existsSync(program)) error(`the program does not exist: ${program}`);
  for (const a of args.slice(1))
    if (a.startsWith("/") && !existsSync(a))
      error(`an argument names a file that does not exist: ${a}`);

  const cwd = plist.WorkingDirectory;
  if (typeof cwd === "string" && !existsSync(cwd))
    error(`the working directory does not exist: ${cwd}`);

  for (const key of ["StandardOutPath", "StandardErrorPath"]) {
    const p = plist[key];
    if (typeof p === "string" && !existsSync(dirname(p)))
      error(`the folder for ${key} does not exist: ${dirname(p)}`);
  }

  const env = (plist.EnvironmentVariables ?? {}) as Record<string, unknown>;
  const path = typeof env.PATH === "string" ? env.PATH : null;
  const pathDirs = path ? path.split(delimiter).filter(Boolean) : [];
  const gone = pathDirs.filter((d) => !existsSync(d));
  if (gone.length)
    warn(
      `PATH names ${gone.length === 1 ? "a folder that does" : "folders that do"} not exist: ${gone.join(", ")}`,
    );

  const versioned = [
    ...new Set(
      [
        program,
        ...args.slice(1).filter((a) => a.startsWith("/")),
        ...pathDirs,
      ].filter((p) => pinned(p) && existsSync(p)),
    ),
  ];
  if (versioned.length)
    warn(
      `pinned to an exact version, and broken once that version is removed: ${versioned.join(", ")}`,
    );

  const cal = plist.StartCalendarInterval as
    Record<string, unknown> | undefined;
  if (
    cal &&
    !Array.isArray(cal) &&
    cal.Month !== undefined &&
    cal.Day !== undefined
  )
    warn(
      `runs once a year (${describeSchedule(plist)}): a one-off that was left behind?`,
    );

  // Where it came from, and whether that still says the same thing.
  let managed: Provenance | null = null;
  try {
    managed = readProvenance(readFileSync(file, "utf8"));
  } catch {
    // Unreadable as text: the plutil read above already succeeded, so treat it as not managed.
  }
  if (managed) {
    try {
      const manifest = (probe.loadManifest ?? loadManifest)(managed.manifest);
      const job = manifest.jobs.find((j) => j.name === managed!.job);
      if (!job)
        error(
          `${managed.manifest} no longer has a job named ${managed.job}: uninstall it, or put it back`,
        );
      else {
        if (job.spec !== managed.spec)
          warn(
            `the manifest changed since this was installed: run \`launchjob install ${job.name}\` in ${manifest.root}`,
          );
        if (job.label !== label)
          error(
            `the manifest now calls this job ${job.label}: the old label is still installed`,
          );
        // The plist names only the launcher, so what the launcher runs is checked from the manifest.
        const commands = [
          ...(job.run[0]!.includes("/") ? [] : [job.run[0]!]),
          ...job.needs,
        ];
        if (path)
          for (const c of new Set(commands))
            if (!which(c, path))
              error(
                `\`${c}\` is not on the job's PATH any more: run \`launchjob install ${job.name}\` in ${manifest.root}`,
              );
        for (const f of commandFiles(manifest, job, probe.home))
          if (!existsSync(f))
            error(`the job runs a file that does not exist: ${f}`);
      }
    } catch (e) {
      error(`its manifest cannot be read: ${(e as Error).message}`);
    }
  }

  // What launchd makes of it.
  const state = probe.state(label);
  if (!state.loaded) {
    const text = probe.disabled.has(label)
      ? "not loaded: it is disabled (`launchctl enable` turns it back on)"
      : "not loaded: launchd does not know this job, so it never runs";
    // `install` loads what it writes, so an unloaded job of ours is broken. Someone else's plist may be
    // unloaded on purpose (a vendor's updater, a job switched off in System Settings): worth a look, no more.
    if (managed) error(text);
    else warn(text);
  } else {
    if (state.path && state.path !== file)
      warn(`launchd loaded this label from another file: ${state.path}`);
    if (typeof state.lastExit === "number" && state.lastExit !== 0) {
      const log =
        typeof plist.StandardErrorPath === "string"
          ? `; see ${plist.StandardErrorPath}`
          : "";
      error(`the last run exited ${state.lastExit}${log}`);
    }
  }

  return { file, label, plist, managed, state, findings };
}
