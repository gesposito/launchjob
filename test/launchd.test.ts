import { describe, expect, test } from "bun:test";
import { parseState } from "../src/launchd.ts";

describe("what launchd reports", () => {
  test("is read from the job's own lines of `launchctl print`", () => {
    const printed =
      "gui/501/x = {\n\tpath = /a/x.plist\n\tstate = not running\n\n\truns = 6\n\tlast exit code = 0\n\tevent triggers = {\n\t\tstate = active\n\t}\n}\n";
    expect(parseState(printed)).toEqual({
      loaded: true,
      running: false,
      runs: 6,
      lastExit: 0,
      path: "/a/x.plist",
    });
    expect(
      parseState(
        "x = {\n\tstate = running\n\tlast exit code = (never exited)\n}\n",
      ),
    ).toMatchObject({ running: true, lastExit: null });
  });
});
