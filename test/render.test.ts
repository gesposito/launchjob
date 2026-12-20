import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readPlist } from "../src/launchd.ts";
import { loadManifest, parseManifest } from "../src/manifest.ts";
import {
  launcherScript,
  plist,
  readProvenance,
  resolveJob,
  stablePath,
} from "../src/render.ts";
import { DAILY, machine, sandbox } from "./machine.ts";

const TMP = sandbox();
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

describe("rendering for a machine", () => {
  const m = machine(TMP, "render", DAILY);
  const manifest = loadManifest(m.manifest);
  const resolved = resolveJob(manifest, manifest.jobs[0]!, m);

  test("paths in the repo become absolute, other arguments are left alone", () => {
    expect(resolved.args).toEqual([
      "/bin/bash",
      join(m.repo, "scripts/daily.sh"),
      "--days",
      "7",
    ]);
    expect(resolved.cwd).toBe(m.repo);
    expect(resolved.stdout).toBe(join(m.repo, "out/daily/launchd.out.log"));
    expect(resolved.stderr).toBe(join(m.repo, "out/daily/launchd.err.log"));
  });

  // The fault this exists for: `command -v bun` answered …/bun/1.4.5/bin, and the job died with that folder.
  test("a tool installed under its version is reached through the `latest` link", () => {
    expect(resolved.env.PATH).toBe(
      `${join(m.root, "installs/bun/latest/bin")}:/usr/local/bin:/usr/bin:/bin`,
    );
    expect(resolved.notes.join("\n")).toContain("installs/bun/latest/bin/bun");
  });

  test("a version with no link beside it is kept as it is", () => {
    const exact = join(m.root, "installs/node/26.12.1/bin/node");
    expect(stablePath(exact)).toBe(exact);
  });

  test("a bare command is looked up, made the program, and put on PATH", () => {
    const mm = machine(
      TMP,
      "bare",
      `[jobs.n]\nlabel = "t.n"\nrun = ["node", "./scripts/daily.sh"]\nevery = "1h"\nlog = "out/n.log"\n`,
    );
    const man = loadManifest(mm.manifest);
    const r = resolveJob(man, man.jobs[0]!, mm);
    expect(r.args[0]).toBe(join(mm.root, "installs/node/26.12.1/bin/node"));
    expect(r.env.PATH!.split(":")[0]).toBe(
      join(mm.root, "installs/node/26.12.1/bin"),
    );
    expect(r.stdout).toBe(join(mm.repo, "out/n.log"));
    expect(r.stderr).toBe(r.stdout);
  });

  test("a tool that is not on PATH, or a script that is not there, stops the install", () => {
    expect(() =>
      resolveJob(manifest, manifest.jobs[0]!, { ...m, path: "/usr/bin:/bin" }),
    ).toThrow(/`bun` is not on PATH/);
    const gone = parseManifest(
      DAILY.replace("daily.sh", "gone.sh"),
      m.manifest,
    );
    expect(() => resolveJob(gone, gone.jobs[0]!, m)).toThrow(
      /gone\.sh does not exist/,
    );
  });

  test("the plist is one launchd accepts, and says what the manifest said", () => {
    const file = join(m.root, "rendered.plist");
    writeFileSync(
      file,
      plist(resolved, {
        manifest: m.manifest,
        job: "daily",
        spec: manifest.jobs[0]!.spec,
      }),
    );
    expect(readPlist(file)).toEqual({
      Label: "test.launchjob.daily",
      ProgramArguments: [resolved.launcher],
      WorkingDirectory: m.repo,
      EnvironmentVariables: { PATH: resolved.env.PATH },
      StartCalendarInterval: { Hour: 8, Minute: 30 },
      StandardOutPath: resolved.stdout,
      StandardErrorPath: resolved.stderr,
      RunAtLoad: false,
    });
  });

  // System Settings lists a job under the file name of what launchd starts: "bash", for every job that starts bash.
  test("launchd starts a file named after the job, which hands over to the command", () => {
    expect(resolved.launcher).toBe(
      join(
        m.home,
        ".local/share/launchjob/test.launchjob.daily/test.launchjob.daily",
      ),
    );
    const titled = parseManifest(`${DAILY}title = "Daily watch"\n`, m.manifest);
    expect(resolveJob(titled, titled.jobs[0]!, m).launcher).toBe(
      join(m.home, ".local/share/launchjob/test.launchjob.daily/Daily watch"),
    );
    expect(launcherScript(resolved)).toContain(
      `\nexec '/bin/bash' '${join(m.repo, "scripts/daily.sh")}' '--days' '7'\n`,
    );
  });

  test("the launcher passes every argument through as it was written", () => {
    const awkward = ["it's", 'a "b"', "$HOME `id` \\", "-n", ""];
    const file = join(m.root, "Launcher with spaces");
    writeFileSync(
      file,
      launcherScript({
        ...resolved,
        args: ["/usr/bin/printf", "%s\\n", ...awkward],
      }),
    );
    chmodSync(file, 0o755);
    const ran = Bun.spawnSync([file]);
    expect(ran.exitCode).toBe(0);
    expect(ran.stdout.toString()).toBe(awkward.join("\n") + "\n");
  });

  test("a weekly job and an interval job render their schedule", () => {
    const weekly = plist(
      {
        ...resolved,
        schedule: { kind: "calendar", hour: 9, minute: 0, weekday: 0 },
      },
      { manifest: "/m", job: "j", spec: "s" },
    );
    expect(weekly).toContain("<key>Weekday</key><integer>0</integer>");
    const interval = plist(
      {
        ...resolved,
        schedule: { kind: "interval", seconds: 1800 },
        runAtLoad: true,
      },
      { manifest: "/m", job: "j", spec: "s" },
    );
    expect(interval).toContain(
      "<key>StartInterval</key>\n  <integer>1800</integer>",
    );
    expect(interval).toContain("<key>RunAtLoad</key>\n  <true/>");
  });

  test("the plist remembers its manifest, even one whose path would end an XML comment", () => {
    const from = {
      manifest: "/odd--path/a&b <c>/launchjobs.toml",
      job: "daily",
      spec: "abc123",
    };
    const text = plist(resolved, from);
    expect(readProvenance(text)).toEqual(from);
    const file = join(m.root, "odd.plist");
    writeFileSync(file, text);
    expect(readPlist(file)?.Label).toBe("test.launchjob.daily");
  });
});
