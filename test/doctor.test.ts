import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describeSchedule, inspect, type Probe } from "../src/doctor.ts";
import { readPlist, type ServiceState } from "../src/launchd.ts";
import { loadManifest } from "../src/manifest.ts";
import { plist, resolveJob } from "../src/render.ts";
import { DAILY, exe, machine, sandbox } from "./machine.ts";

const TMP = sandbox();
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

describe("the doctor", () => {
  const m = machine(TMP, "doctor", DAILY);
  const manifest = loadManifest(m.manifest);
  const resolved = resolveJob(manifest, manifest.jobs[0]!, m);
  mkdirSync(join(m.repo, "out/daily"), { recursive: true });
  const agents = join(m.root, "LaunchAgents");
  mkdirSync(agents);
  exe(resolved.launcher);

  const healthy: ServiceState = {
    loaded: true,
    running: false,
    runs: 3,
    lastExit: 0,
  };
  const probe = (
    state: ServiceState = healthy,
    disabled: string[] = [],
  ): Probe => ({
    home: m.home,
    readPlist,
    state: () => state,
    disabled: new Set(disabled),
  });
  const installed = (name: string, text: string) => {
    const file = join(agents, `${name}.plist`);
    writeFileSync(file, text);
    return file;
  };
  const provenance = {
    manifest: m.manifest,
    job: "daily",
    spec: manifest.jobs[0]!.spec,
  };
  const good = installed("test.launchjob.daily", plist(resolved, provenance));
  const texts = (file: string, p = probe()) =>
    inspect(file, p)!.findings.map((f) => `${f.level}: ${f.text}`);

  test("has nothing to say about a job that is installed, loaded and exiting 0", () => {
    const r = inspect(good, probe())!;
    expect(r.findings).toEqual([]);
    expect(r.managed).toEqual(provenance);
    expect(describeSchedule(r.plist)).toBe("daily 08:30");
  });

  test("says when launchd does not know the job, and when that is because it is disabled", () => {
    expect(texts(good, probe({ loaded: false }))).toEqual([
      "error: not loaded: launchd does not know this job, so it never runs",
    ]);
    expect(
      texts(good, probe({ loaded: false }, ["test.launchjob.daily"]))[0],
    ).toContain("it is disabled");
  });

  test("says when the last run failed, and where to read why", () => {
    expect(texts(good, probe({ ...healthy, lastExit: 127 }))).toEqual([
      `error: the last run exited 127; see ${resolved.stderr}`,
    ]);
    expect(texts(good, probe({ ...healthy, lastExit: null }))).toEqual([]);
  });

  test("says when the manifest moved on from what is installed", () => {
    const stale = installed(
      "test.launchjob.daily",
      plist(resolved, { ...provenance, spec: "000000000000" }),
    );
    expect(texts(stale)).toEqual([
      expect.stringMatching(
        /^warn: the manifest changed since this was installed: run `launchjob install daily`/,
      ),
    ]);
    installed("test.launchjob.daily", plist(resolved, provenance));
  });

  test("says when a tool the job needs left its PATH", () => {
    const lost = installed(
      "test.launchjob.daily",
      plist({ ...resolved, env: { PATH: "/usr/bin:/bin" } }, provenance),
    );
    expect(texts(lost)).toEqual([
      expect.stringMatching(/^error: `bun` is not on the job's PATH any more/),
    ]);
    installed("test.launchjob.daily", plist(resolved, provenance));
  });

  test("says when the manifest no longer has the job", () => {
    const orphan = installed(
      "test.launchjob.daily",
      plist(resolved, { ...provenance, job: "renamed" }),
    );
    expect(texts(orphan)).toEqual([
      expect.stringMatching(/no longer has a job named renamed/),
    ]);
    installed("test.launchjob.daily", plist(resolved, provenance));
  });

  // The plist names only the launcher, so the script behind it is checked from the manifest.
  test("says when the script the job runs is gone", () => {
    const runner = join(m.repo, "scripts/daily.sh");
    rmSync(runner);
    expect(texts(good)).toEqual([
      `error: the job runs a file that does not exist: ${runner}`,
    ]);
    exe(runner);
    expect(texts(good)).toEqual([]);
  });

  // Two jobs found on a real machine: a program that was deleted, and a one-off nobody removed.
  test("says when a hand-written plist points at a program that is gone", () => {
    const file = installed(
      "local.gone",
      plist(
        {
          ...resolved,
          label: "local.gone",
          launcher: join(m.root, "bin/gone"),
        },
        provenance,
      ).replace(/<!-- launchjob .* -->\n/, ""),
    );
    const r = inspect(file, probe())!;
    expect(r.managed).toBeNull();
    expect(r.findings).toEqual([
      {
        level: "error",
        text: `the program does not exist: ${join(m.root, "bin/gone")}`,
      },
    ]);
    // Not loaded is a warning for a plist that is not ours: a vendor's may be unloaded on purpose.
    expect(inspect(file, probe({ loaded: false }))!.findings[1]).toEqual({
      level: "warn",
      text: "not loaded: launchd does not know this job, so it never runs",
    });
  });

  test("warns about a version-pinned path, and about a job that runs once a year", () => {
    const node = join(m.root, "installs/node/26.12.1/bin/node");
    const file = installed(
      "local.pinned",
      `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>
        <key>Label</key><string>local.pinned</string>
        <key>ProgramArguments</key><array><string>${node}</string></array>
        <key>StartCalendarInterval</key><dict><key>Month</key><integer>8</integer><key>Day</key><integer>25</integer><key>Hour</key><integer>2</integer><key>Minute</key><integer>5</integer></dict>
      </dict></plist>`,
    );
    expect(texts(file)).toEqual([
      `warn: pinned to an exact version, and broken once that version is removed: ${node}`,
      "warn: runs once a year (Aug 25 02:05): a one-off that was left behind?",
    ]);
  });

  test("skips a plist that declares no job, and reports one it cannot read", () => {
    expect(
      inspect(
        installed(
          "vendor.stub",
          `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict/></plist>`,
        ),
        probe(),
      ),
    ).toBeNull();
    expect(texts(installed("broken", "not a plist"))).toEqual([
      "error: not a readable property list",
    ]);
  });
});

describe("a schedule", () => {
  test("reads as a person would say it", () => {
    expect(
      describeSchedule({
        StartCalendarInterval: { Weekday: 0, Hour: 9, Minute: 0 },
      }),
    ).toBe("Sun 09:00");
    expect(describeSchedule({ StartInterval: 1800 })).toBe("every 30m");
    expect(describeSchedule({ StartInterval: 3600 })).toBe("every 1h");
    expect(describeSchedule({ RunAtLoad: true })).toBe("at login");
  });
});
