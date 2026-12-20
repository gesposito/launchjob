import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** The file a repo keeps its jobs in. Found in the working directory or any parent. */
export const MANIFEST_NAME = "launchjobs.toml";

export type Schedule =
  | {
      kind: "calendar";
      hour: number;
      minute: number;
      weekday?: number;
      day?: number;
    }
  | { kind: "interval"; seconds: number };

export type Job = {
  /** The key under `[jobs.*]`: what the repo calls the job. */
  name: string;
  /** The launchd Label: the job's identity on the machine. Renaming it is a migration, so it is never derived. */
  label: string;
  /** What System Settings shows the job as, under Login Items. The label, unless the manifest says otherwise. */
  title: string;
  description?: string;
  run: string[];
  cwd: string;
  needs: string[];
  env: Record<string, string>;
  schedule: Schedule;
  runAtLoad: boolean;
  logs: { dir: string } | { file: string };
  /** A short hash of the job as written, so `doctor` can tell when the manifest moved on from what is installed. */
  spec: string;
};

export type Manifest = { path: string; root: string; jobs: Job[] };

const KEYS = [
  "label",
  "title",
  "description",
  "run",
  "cwd",
  "needs",
  "env",
  "at",
  "weekday",
  "day",
  "every",
  "run_at_load",
  "logs",
  "log",
];
const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

const isStrings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string");

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.entries(v)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, x]) => [k, canonical(x)]),
    );
  }
  return v;
}

function parseSchedule(
  raw: Record<string, unknown>,
  fail: (m: string) => never,
): Schedule {
  const { at, every, weekday, day } = raw;
  if ((at === undefined) === (every === undefined))
    fail('give exactly one of `at = "HH:MM"` or `every = "30m"`');

  if (every !== undefined) {
    if (weekday !== undefined || day !== undefined)
      fail("`weekday` and `day` go with `at`, not with `every`");
    let seconds = NaN;
    if (typeof every === "number") seconds = every;
    else if (typeof every === "string") {
      const m = every.match(/^(\d+)\s*([smh])$/);
      if (m)
        seconds =
          Number(m[1]) * { s: 1, m: 60, h: 3600 }[m[2] as "s" | "m" | "h"];
    }
    if (!Number.isInteger(seconds) || seconds < 1)
      fail(
        `cannot read every = ${JSON.stringify(every)}; give seconds, or "45s", "30m", "2h"`,
      );
    return { kind: "interval", seconds };
  }

  const m =
    typeof at === "string" ? at.match(/^([01]?\d|2[0-3]):([0-5]\d)$/) : null;
  if (!m)
    fail(`cannot read at = ${JSON.stringify(at)}; give local time as "HH:MM"`);
  const schedule: Schedule = {
    kind: "calendar",
    hour: Number(m[1]),
    minute: Number(m[2]),
  };

  if (weekday !== undefined) {
    const n =
      typeof weekday === "string"
        ? WEEKDAYS.indexOf(weekday.toLowerCase().slice(0, 3))
        : weekday;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > 6)
      fail(
        `cannot read weekday = ${JSON.stringify(weekday)}; give "sun" to "sat", or 0 (Sunday) to 6`,
      );
    schedule.weekday = n;
  }
  if (day !== undefined) {
    if (
      typeof day !== "number" ||
      !Number.isInteger(day) ||
      day < 1 ||
      day > 31
    )
      fail(
        `cannot read day = ${JSON.stringify(day)}; give a day of the month, 1 to 31`,
      );
    schedule.day = day;
  }
  return schedule;
}

function parseJob(name: string, raw: unknown, file: string): Job {
  const fail = (m: string): never => {
    throw new Error(`${file}: jobs.${name}: ${m}`);
  };
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return fail("must be a table");
  const r = raw as Record<string, unknown>;

  // An unknown key is refused, not ignored: a misspelt `need` would install a job that cannot find its tools.
  const unknown = Object.keys(r).filter((k) => !KEYS.includes(k));
  if (unknown.length)
    fail(
      `unknown key ${unknown.map((k) => `\`${k}\``).join(", ")}. Known: ${KEYS.join(", ")}`,
    );

  const {
    label,
    title = label,
    description,
    run,
    cwd = ".",
    needs = [],
    env = {},
    run_at_load = false,
    logs,
    log,
  } = r;
  if (typeof label !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(label))
    fail(
      "`label` is required: the launchd Label, letters, digits, dots, dashes and underscores",
    );
  // It becomes a file name: see `launcher` in render.ts.
  if (
    typeof title !== "string" ||
    !/^[^/\\.\p{Cc}][^/\\\p{Cc}]{0,99}$/u.test(title)
  )
    fail(
      "`title` must be a name a file can have: no slash or backslash, no leading dot, at most 100 characters",
    );
  if (description !== undefined && typeof description !== "string")
    fail("`description` must be a string");
  if (!isStrings(run) || run.length === 0 || run.some((a) => a === ""))
    fail("`run` is required: the command as a list of strings");
  if (typeof cwd !== "string" || cwd === "") fail("`cwd` must be a path");
  if (!isStrings(needs) || needs.some((n) => n === "" || n.includes("/")))
    fail('`needs` must be a list of command names, such as ["bun"]');
  if (
    !env ||
    typeof env !== "object" ||
    Array.isArray(env) ||
    Object.values(env).some((v) => typeof v !== "string")
  )
    fail("`env` must be a table of strings");
  if ("PATH" in (env as object))
    fail("`env.PATH` is not yours to set: PATH is built from `needs`");
  if (typeof run_at_load !== "boolean")
    fail("`run_at_load` must be true or false");
  if ((logs === undefined) === (log === undefined))
    fail(
      "give exactly one of `logs` (a folder for launchd.out.log and launchd.err.log) or `log` (one file for both)",
    );
  const where = logs ?? log;
  if (typeof where !== "string" || where === "")
    fail("`logs` and `log` must be a path");

  return {
    name,
    label: label as string,
    title: title as string,
    description: description as string | undefined,
    run: run as string[],
    cwd: cwd as string,
    needs: needs as string[],
    env: env as Record<string, string>,
    schedule: parseSchedule(r, fail),
    runAtLoad: run_at_load as boolean,
    logs:
      logs !== undefined ? { dir: where as string } : { file: where as string },
    spec: createHash("sha256")
      .update(JSON.stringify(canonical(r)))
      .digest("hex")
      .slice(0, 12),
  };
}

export function parseManifest(text: string, path: string): Manifest {
  let doc: unknown;
  try {
    doc = Bun.TOML.parse(text);
  } catch (e) {
    throw new Error(`${path}: not valid TOML: ${(e as Error).message}`);
  }
  const top = doc as Record<string, unknown>;
  const extra = Object.keys(top).filter((k) => k !== "jobs");
  if (extra.length)
    throw new Error(
      `${path}: unknown top-level key ${extra.map((k) => `\`${k}\``).join(", ")}. Jobs go under [jobs.<name>]`,
    );
  const table = top.jobs;
  if (
    !table ||
    typeof table !== "object" ||
    Array.isArray(table) ||
    Object.keys(table).length === 0
  )
    throw new Error(`${path}: no jobs. Add one under [jobs.<name>]`);

  const jobs = Object.entries(table).map(([name, raw]) =>
    parseJob(name, raw, path),
  );
  const seen = new Map<string, string>();
  for (const j of jobs) {
    const other = seen.get(j.label);
    if (other)
      throw new Error(
        `${path}: jobs.${other} and jobs.${j.name} share the label ${j.label}`,
      );
    seen.set(j.label, j.name);
  }
  return { path, root: dirname(path), jobs };
}

export function loadManifest(path: string): Manifest {
  const abs = resolve(path);
  if (!existsSync(abs)) throw new Error(`${abs} does not exist`);
  return parseManifest(readFileSync(abs, "utf8"), abs);
}

/** The manifest of the repo `dir` is in: the nearest one, looking upward. */
export function findManifest(dir: string): string | null {
  for (let d = resolve(dir); ; d = dirname(d)) {
    const candidate = join(d, MANIFEST_NAME);
    if (existsSync(candidate)) return candidate;
    if (dirname(d) === d) return null;
  }
}
