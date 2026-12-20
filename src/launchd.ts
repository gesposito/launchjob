import { readdirSync } from "node:fs";
import { join } from "node:path";

export type Plist = Record<string, unknown>;

/** What launchd says about a label. `loaded: false` means launchd does not know the job at all. */
export type ServiceState = {
  loaded: boolean;
  running?: boolean;
  runs?: number;
  lastExit?: number | null;
  path?: string;
};

export const agentsDir = (home: string): string =>
  join(home, "Library", "LaunchAgents");
export const domain = (): string => `gui/${process.getuid!()}`;

const run = (cmd: string[]) => {
  const p = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
  return {
    ok: p.exitCode === 0,
    out: p.stdout.toString(),
    err: p.stderr.toString().trim(),
  };
};

export function listPlists(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((f) => f.endsWith(".plist"))
      .sort()
      .map((f) => join(dir, f));
  } catch {
    return [];
  }
}

/** The plist as launchd reads it (comments gone), or null when it cannot be read. */
export function readPlist(file: string): Plist | null {
  const r = run(["plutil", "-convert", "json", "-o", "-", file]);
  if (!r.ok) return null;
  try {
    return JSON.parse(r.out) as Plist;
  } catch {
    return null;
  }
}

export const lint = (file: string): string | null => {
  const r = run(["plutil", "-lint", file]);
  return r.ok ? null : r.out.trim() || r.err;
};

/**
 * Parsed from `launchctl print`, whose format Apple does not promise to keep. Only the job's own
 * top-level lines are read, and a field that stops matching comes back undefined, not wrong.
 */
export function parseState(printOutput: string): ServiceState {
  const field = (name: string): string | undefined =>
    printOutput.match(new RegExp(`^\\t${name} = (.*)$`, "m"))?.[1];
  const runs = field("runs");
  const exit = field("last exit code");
  return {
    loaded: true,
    running:
      field("state") === undefined ? undefined : field("state") === "running",
    runs: runs !== undefined && /^\d+$/.test(runs) ? Number(runs) : undefined,
    lastExit:
      exit === undefined
        ? undefined
        : /^-?\d+$/.test(exit)
          ? Number(exit)
          : null,
    path: field("path"),
  };
}

export function serviceState(label: string): ServiceState {
  const r = run(["launchctl", "print", `${domain()}/${label}`]);
  return r.ok ? parseState(r.out) : { loaded: false };
}

/** Labels switched off with `launchctl disable`: they stay off across logins until enabled. */
export function disabledLabels(): Set<string> {
  const r = run(["launchctl", "print-disabled", domain()]);
  return new Set(
    [...r.out.matchAll(/^\s*"([^"]+)" => disabled$/gm)].map((m) => m[1]!),
  );
}

export const bootout = (label: string): boolean =>
  run(["launchctl", "bootout", `${domain()}/${label}`]).ok;

/** Returns launchctl's complaint, or null when the job is loaded. */
export function bootstrap(file: string): string | null {
  // bootout returns before launchd has let go of the label, and a bootstrap that lands in that
  // window fails with "Input/output error". It passes a moment later.
  let err = "";
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) Bun.sleepSync(400);
    const r = run(["launchctl", "bootstrap", domain(), file]);
    if (r.ok) return null;
    err = r.err;
  }
  return err || "launchctl bootstrap failed";
}

export function kickstart(label: string): string | null {
  const r = run(["launchctl", "kickstart", `${domain()}/${label}`]);
  return r.ok ? null : r.err || "launchctl kickstart failed";
}

/** The text is an argument to the script, never part of it, so a quote in it can neither break nor extend it. */
export function notify(title: string, text: string): boolean {
  return run([
    "osascript",
    "-e",
    "on run argv",
    "-e",
    "display notification (item 2 of argv) with title (item 1 of argv)",
    "-e",
    "end run",
    title,
    text,
  ]).ok;
}
