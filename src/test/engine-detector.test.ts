import * as assert from "assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getConfig } from "../config";
import { EngineDetector, probeExecutable } from "../engine-detector";
import { runActionlint } from "../runner";
import type { ActionlintSettings } from "../types";
import { writeFakeExecutable } from "./helpers";

function makeSettings(
  overrides: Partial<ActionlintSettings> = {},
): ActionlintSettings {
  return {
    ...getConfig(),
    engine: "auto",
    executables: { actionlint: "actionlint", arbitre: "arbitre" },
    ...overrides,
  };
}

/** Detector for a machine with the given executables, recording checks. */
function createDetector(...installed: string[]) {
  const machine = new Set(installed);
  const probes: string[] = [];
  const detector = new EngineDetector(async (executable, cwd) => {
    probes.push(`${cwd}: ${executable}`);
    return machine.has(executable);
  });
  return { detector, machine, probes };
}

suite("EngineDetector", () => {
  for (const { installed, engine, found } of [
    {
      installed: ["actionlint", "arbitre"],
      engine: "actionlint",
      found: true,
    },
    { installed: ["arbitre"], engine: "arbitre", found: true },
    { installed: [], engine: "actionlint", found: false },
  ]) {
    test(`auto with [${installed.join(", ")}] uses ${engine}`, async () => {
      const { detector } = createDetector(...installed);
      const config = await detector.resolve(makeSettings(), "/a");
      assert.deepStrictEqual(
        [config.engine, config.executable, config.detection],
        [engine, engine, { engine, found }],
      );
    });
  }

  test("checks and runs arbitre at its configured path", async () => {
    const { detector, probes } = createDetector("/opt/arbitre");
    const settings = makeSettings({
      executables: { actionlint: "actionlint", arbitre: "/opt/arbitre" },
    });
    const config = await detector.resolve(settings, "/a");
    assert.strictEqual(config.executable, "/opt/arbitre");
    assert.deepStrictEqual(probes, ["/a: actionlint", "/a: /opt/arbitre"]);
  });

  test("does not look for engines the settings determine", async () => {
    const { detector, probes } = createDetector("actionlint", "arbitre");
    const chosen = makeSettings({ engine: "arbitre" });
    // A custom path has to be reported when it does not work.
    const custom = makeSettings({
      executables: { actionlint: "/missing/actionlint", arbitre: "arbitre" },
    });
    assert.strictEqual(detector.known(chosen, "/a")?.engine, "arbitre");
    const config = await detector.resolve(custom, "/a");
    assert.strictEqual(config.executable, "/missing/actionlint");
    assert.strictEqual(config.detection, undefined);
    assert.deepStrictEqual(probes, []);
  });

  test("shares one check between concurrent callers", async () => {
    const { detector, probes } = createDetector("actionlint");
    const settings = makeSettings();
    await Promise.all([
      detector.resolve(settings, "/a"),
      detector.resolve(settings, "/a"),
      detector.resolve(settings, "/b"),
    ]);
    assert.deepStrictEqual(probes, ["/a: actionlint", "/b: actionlint"]);
  });

  test("keeps an engine until invalidated or cleared", async () => {
    const { detector, machine } = createDetector("arbitre");
    const settings = makeSettings();
    const resolved = async () =>
      (await detector.resolve(settings, "/a")).engine;
    assert.strictEqual(await resolved(), "arbitre");

    machine.add("actionlint");
    assert.strictEqual(await resolved(), "arbitre");
    detector.invalidate("/a");
    assert.strictEqual(detector.known(settings, "/a"), undefined);
    assert.strictEqual(detector.latest(settings, "/a")?.engine, "arbitre");
    assert.strictEqual(await resolved(), "actionlint");
    assert.ok(detector.known(settings, "/a"));

    machine.delete("actionlint");
    detector.clear();
    assert.strictEqual(detector.latest(settings, "/a"), undefined);
    assert.strictEqual(await resolved(), "arbitre");
  });

  test("reports when a check has another outcome", async () => {
    const { detector, machine } = createDetector("arbitre");
    const settings = makeSettings();
    const changes: string[] = [];
    detector.onDidChange((cwd) => {
      const latest = detector.latest(settings, cwd);
      changes.push(`${cwd}: ${latest?.engine} ${latest?.detection?.found}`);
    });
    const check = () => {
      detector.invalidate("/a");
      return detector.resolve(settings, "/a");
    };
    await check();
    await check();
    assert.deepStrictEqual(changes, ["/a: arbitre true"]);
    machine.clear();
    await check();
    await check();
    machine.add("actionlint");
    await check();
    assert.deepStrictEqual(changes.slice(1), [
      "/a: actionlint false",
      "/a: actionlint true",
    ]);

    // The outcome of a check that was cleared meanwhile does not count.
    machine.clear();
    const pending = check();
    detector.clear();
    await pending;
    assert.strictEqual(changes.length, 3);
  });

  test("looks again while no engine is installed", async () => {
    const { detector, machine } = createDetector();
    const settings = makeSettings();
    await detector.resolve(settings, "/a");
    machine.add("arbitre");
    const config = await detector.resolve(settings, "/a");
    assert.strictEqual(config.engine, "arbitre");
  });

  test("the missing binary message names both engines", async () => {
    const { detector } = createDetector();
    const config = await detector.resolve(makeSettings(), "/a");
    const result = await runActionlint(
      "on: push\n",
      ".github/workflows/ci.yml",
      { ...config, executable: "/missing/actionlint" },
      os.tmpdir(),
    );
    assert.strictEqual(result.failure, "notInstalled");
    assert.match(result.executionError ?? "", /^Neither actionlint nor arbi/);
    assert.ok(result.executionError?.includes("actionlint.arbitreExecutable"));
  });
});

suite("probeExecutable", () => {
  let dir: string;

  setup(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "actionlint-test-"));
  });

  teardown(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("asks for the version in the given directory", async () => {
    const executable = writeFakeExecutable(
      dir,
      // Reading stdin would hang if it stayed open.
      'cat >/dev/null\necho "$@" > args',
    );
    assert.strictEqual(await probeExecutable(executable, dir), true);
    assert.strictEqual(
      fs.readFileSync(path.join(dir, "args"), "utf8"),
      "--version\n",
    );
  });

  test("rejects a shim whose tool is not active", async () => {
    const executable = writeFakeExecutable(
      dir,
      'echo "No version is set for shim" >&2\nexit 1',
    );
    assert.strictEqual(await probeExecutable(executable, dir), false);
  });

  test("rejects executables that cannot be started", async () => {
    assert.strictEqual(
      await probeExecutable(path.join(dir, "missing"), dir),
      false,
    );
    assert.strictEqual(await probeExecutable("", dir), false);
  });
});
