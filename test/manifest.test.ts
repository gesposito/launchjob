import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { findManifest, parseManifest } from "../src/manifest.ts";
import { DAILY, machine, sandbox } from "./machine.ts";

const TMP = sandbox();
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

const job = (body: string) =>
  parseManifest(`[jobs.j]\n${body}`, "/repo/launchjobs.toml").jobs[0]!;
const BASE = `label = "a.b"\nrun = ["/bin/true"]\nlogs = "out"\n`;

describe("the manifest", () => {
  test("reads a daily job", () => {
    const m = parseManifest(DAILY, "/repo/launchjobs.toml");
    expect(m.root).toBe("/repo");
    expect(m.jobs[0]).toMatchObject({
      name: "daily",
      label: "test.launchjob.daily",
      title: "test.launchjob.daily",
      schedule: { kind: "calendar", hour: 8, minute: 30 },
      needs: ["bun"],
      cwd: ".",
      runAtLoad: false,
      logs: { dir: "out/daily" },
    });
  });

  test("reads a weekday by name or number, and an interval in seconds or with a unit", () => {
    expect(job(`${BASE}at = "9:00"\nweekday = "Sunday"`).schedule).toEqual({
      kind: "calendar",
      hour: 9,
      minute: 0,
      weekday: 0,
    });
    expect(job(`${BASE}at = "09:00"\nweekday = 6`).schedule).toMatchObject({
      weekday: 6,
    });
    expect(job(`${BASE}every = "30m"`).schedule).toEqual({
      kind: "interval",
      seconds: 1800,
    });
    expect(job(`${BASE}every = 90`).schedule).toEqual({
      kind: "interval",
      seconds: 90,
    });
  });

  // A key that is ignored installs a job that looks right and is not: refuse it instead.
  test("refuses a key it does not know", () => {
    expect(() => job(`${BASE}at = "08:30"\nneed = ["bun"]`)).toThrow(
      /unknown key `need`/,
    );
  });

  test("refuses a job with no schedule, two schedules, or a time it cannot read", () => {
    expect(() => job(BASE)).toThrow(/exactly one of `at/);
    expect(() => job(`${BASE}at = "08:30"\nevery = 60`)).toThrow(
      /exactly one of `at/,
    );
    expect(() => job(`${BASE}at = "8.30"`)).toThrow(/HH:MM/);
    expect(() => job(`${BASE}at = "08:30"\nweekday = "someday"`)).toThrow(
      /weekday/,
    );
  });

  test("refuses a PATH of the job's own, and two jobs with one label", () => {
    expect(() => job(`${BASE}at = "08:30"\nenv = { PATH = "/x" }`)).toThrow(
      /PATH is built from `needs`/,
    );
    expect(() =>
      parseManifest(
        `[jobs.a]\n${BASE}at = "08:30"\n[jobs.b]\n${BASE}at = "09:30"`,
        "/m.toml",
      ),
    ).toThrow(/share the label a\.b/);
  });

  test("a title is the label unless given, and must be a name a file can have", () => {
    expect(job(`${BASE}at = "08:30"`).title).toBe("a.b");
    expect(job(`${BASE}at = "08:30"\ntitle = "Daily report"`).title).toBe(
      "Daily report",
    );
    for (const bad of ["a/b", ".hidden", ""])
      expect(() => job(`${BASE}at = "08:30"\ntitle = "${bad}"`)).toThrow(
        /`title` must be a name a file can have/,
      );
  });

  test("the spec changes when the job does, and not otherwise", () => {
    const a = job(`${BASE}at = "08:30"`).spec;
    expect(job(`at = "08:30"\n${BASE}`).spec).toBe(a);
    expect(job(`${BASE}at = "08:31"`).spec).not.toBe(a);
  });

  test("is found from a folder below it", () => {
    const m = machine(TMP, "find", DAILY);
    expect(findManifest(join(m.repo, "scripts"))).toBe(m.manifest);
    expect(findManifest(m.root)).toBeNull();
  });
});
