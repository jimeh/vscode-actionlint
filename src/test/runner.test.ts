import * as assert from "assert";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { runActionlint } from "../runner";
import type { ActionlintConfig } from "../types";
import { at, writeFakeExecutable } from "./helpers";

function makeConfig(
  overrides: Partial<ActionlintConfig> = {},
): ActionlintConfig {
  return {
    enable: true,
    engine: "actionlint",
    executable: "actionlint",
    runTrigger: "onType",
    additionalArgs: [],
    ignoreErrors: [],
    shellcheckExecutable: "",
    pyflakesExecutable: "",
    debounceDelay: 300,
    logLevel: "off",
    ruleSeverities: {},
    ...overrides,
  };
}

suite("runActionlint", () => {
  const binDir = path.resolve(
    __dirname,
    "..",
    "..",
    "src",
    "test",
    "fixtures",
    "bin",
  );

  test("returns empty errors for valid workflow", async () => {
    // This test requires actionlint to be installed.
    // If not installed, it will get an executionError instead.
    const content = `name: CI
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
`;
    const config = makeConfig();
    const result = await runActionlint(
      content,
      ".github/workflows/ci.yml",
      config,
      process.cwd(),
    );

    if (result.executionError) {
      // actionlint not installed — skip gracefully.
      assert.ok(
        result.executionError.includes("not found"),
        "Should indicate binary not found",
      );
      return;
    }

    assert.strictEqual(result.errors.length, 0);
  });

  test("returns errors for invalid workflow", async () => {
    const content = `name: CI
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo hello
        if: \${{ invalid_context.foo }}
`;
    const config = makeConfig();
    const result = await runActionlint(
      content,
      ".github/workflows/ci.yml",
      config,
      process.cwd(),
    );

    if (result.executionError) {
      // actionlint not installed — skip gracefully.
      return;
    }

    assert.ok(result.errors.length > 0, "Should report at least one error");
    const firstErr = result.errors[0];
    assert.ok(firstErr, "First error should exist");
    assert.ok(firstErr.message.length > 0);
    assert.ok(firstErr.line > 0);
    assert.ok(firstErr.kind.length > 0);
  });

  test("handles binary not found", async () => {
    const config = makeConfig({
      executable: "nonexistent-actionlint-binary-12345",
    });
    const result = await runActionlint(
      "name: test",
      ".github/workflows/ci.yml",
      config,
      process.cwd(),
    );

    assert.ok(result.executionError);
    assert.ok(result.executionError.includes("not found"));
    assert.strictEqual(result.errors.length, 0);
  });

  test("passes additional args", async () => {
    // Pass an invalid flag to trigger exit code 2.
    const config = makeConfig({
      additionalArgs: ["--invalid-flag-that-does-not-exist"],
    });
    const result = await runActionlint(
      "name: test",
      ".github/workflows/ci.yml",
      config,
      process.cwd(),
    );

    // Either actionlint is not installed (ENOENT) or it exits
    // with code 2 for the invalid flag.
    if (result.executionError) {
      assert.ok(
        result.executionError.includes("not found") ||
          result.executionError.includes("exited with code"),
      );
    }
  });

  test("ignores additionalArgs when workspace is untrusted", async () => {
    // Pass an invalid flag that would cause exit code 2 if used.
    // With isTrusted=false, the flag should be ignored.
    const config = makeConfig({
      additionalArgs: ["--invalid-flag-that-does-not-exist"],
    });
    const result = await runActionlint(
      "name: test\non: push\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n",
      ".github/workflows/ci.yml",
      config,
      process.cwd(),
      false,
    );

    if (result.executionError) {
      // actionlint not installed — skip gracefully.
      // But it should NOT be "exited with code" from the bad flag.
      assert.ok(
        result.executionError.includes("not found"),
        "Should only fail due to missing binary, not the invalid flag",
      );
      return;
    }

    // If actionlint is installed, it should succeed because
    // the invalid flag was skipped.
    assert.strictEqual(result.errors.length, 0);
  });

  test("returns executionError for EACCES (non-executable)", async () => {
    // Create a temporary non-executable file to simulate EACCES.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "actionlint-test-"));
    const fakeBin = path.join(tmpDir, "fake-actionlint");
    fs.writeFileSync(fakeBin, "not a binary", { mode: 0o644 });

    try {
      const config = makeConfig({ executable: fakeBin });
      const result = await runActionlint(
        "name: test",
        ".github/workflows/ci.yml",
        config,
        process.cwd(),
      );

      assert.ok(
        result.executionError,
        "Should have executionError for non-executable file",
      );
      assert.strictEqual(result.errors.length, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true });
    }
  });

  test("resolves with empty errors for pre-aborted signal", async () => {
    const controller = new AbortController();
    controller.abort();

    const config = makeConfig();
    const result = await runActionlint(
      "name: test",
      ".github/workflows/ci.yml",
      config,
      process.cwd(),
      true,
      controller.signal,
    );

    assert.strictEqual(result.errors.length, 0);
    assert.strictEqual(
      result.executionError,
      undefined,
      "Should not have executionError for abort",
    );
  });

  test("backward compat: works without signal param", async () => {
    const config = makeConfig();
    const result = await runActionlint(
      "name: test\non: push\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n",
      ".github/workflows/ci.yml",
      config,
      process.cwd(),
      true,
    );

    // Should succeed or report not-found — no crash.
    if (result.executionError) {
      assert.ok(result.executionError.includes("not found"));
    } else {
      assert.ok(Array.isArray(result.errors));
    }
  });

  test("handles undefined additionalArgs without throwing", async () => {
    const config = makeConfig();
    // Force additionalArgs to undefined to simulate malformed config.
    (config as unknown as Record<string, unknown>).additionalArgs = undefined;

    const result = await runActionlint(
      "name: test\non: push\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n",
      ".github/workflows/ci.yml",
      config,
      process.cwd(),
      true,
    );

    // Should not throw; either works or reports not-found.
    if (result.executionError) {
      assert.ok(result.executionError.includes("not found"));
    } else {
      assert.ok(Array.isArray(result.errors));
    }
  });

  test("passes ignore patterns as -ignore flags", async () => {
    const content = `name: CI
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo hello
        if: \${{ invalid_context.foo }}
`;
    const config = makeConfig({
      ignoreErrors: ["invalid_context"],
    });
    const result = await runActionlint(
      content,
      ".github/workflows/ci.yml",
      config,
      process.cwd(),
    );

    if (result.executionError) {
      // actionlint not installed — skip gracefully.
      return;
    }

    // The ignore pattern should suppress the error about
    // invalid_context.
    assert.strictEqual(
      result.errors.length,
      0,
      "Errors matching -ignore pattern should be suppressed",
    );
  });

  test("passes multiple ignore patterns", async () => {
    const content = `name: CI
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo hello
        if: \${{ invalid_context.foo }}
`;
    const config = makeConfig({
      ignoreErrors: ["SC.*", "invalid_context"],
    });
    const result = await runActionlint(
      content,
      ".github/workflows/ci.yml",
      config,
      process.cwd(),
    );

    if (result.executionError) {
      return;
    }

    assert.strictEqual(
      result.errors.length,
      0,
      "Multiple -ignore patterns should all be applied",
    );
  });

  test("passes shellcheck path when non-empty", async () => {
    // Use a non-existent path — actionlint should fail or warn.
    const config = makeConfig({
      shellcheckExecutable: "/nonexistent/shellcheck",
    });
    const result = await runActionlint(
      "name: CI\non: push\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n",
      ".github/workflows/ci.yml",
      config,
      process.cwd(),
    );

    // We can't fully verify the flag was passed without
    // inspecting the process args, but we can verify it
    // doesn't crash. actionlint may report an error about
    // the invalid shellcheck path or succeed silently.
    assert.ok(
      Array.isArray(result.errors) || result.executionError,
      "Should not crash with shellcheck path set",
    );
  });

  test("passes pyflakes path when non-empty", async () => {
    const config = makeConfig({
      pyflakesExecutable: "/nonexistent/pyflakes",
    });
    const result = await runActionlint(
      "name: CI\non: push\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n",
      ".github/workflows/ci.yml",
      config,
      process.cwd(),
    );

    assert.ok(
      Array.isArray(result.errors) || result.executionError,
      "Should not crash with pyflakes path set",
    );
  });

  test("does not add flags for empty defaults", async () => {
    // Default config: empty ignoreErrors, empty shellcheck/pyflakes.
    // Should behave identically to before these settings existed.
    const config = makeConfig();
    const result = await runActionlint(
      "name: CI\non: push\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n",
      ".github/workflows/ci.yml",
      config,
      process.cwd(),
    );

    if (result.executionError) {
      assert.ok(result.executionError.includes("not found"));
      return;
    }

    assert.strictEqual(result.errors.length, 0);
  });

  test("handles undefined ignoreErrors without throwing", async () => {
    const config = makeConfig();
    (config as unknown as Record<string, unknown>).ignoreErrors = undefined;

    const result = await runActionlint(
      "name: CI\non: push\njobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n",
      ".github/workflows/ci.yml",
      config,
      process.cwd(),
    );

    if (result.executionError) {
      assert.ok(result.executionError.includes("not found"));
    } else {
      assert.ok(Array.isArray(result.errors));
    }
  });

  test("handles empty content without crashing", async () => {
    const config = makeConfig();
    const result = await runActionlint(
      "",
      ".github/workflows/ci.yml",
      config,
      process.cwd(),
    );

    // Should either succeed or report not-found, not crash.
    if (result.executionError) {
      assert.ok(
        result.executionError.includes("not found") ||
          result.executionError.includes("exited with code"),
      );
    } else {
      assert.ok(Array.isArray(result.errors));
    }
  });

  test("exit code 1 + empty stdout → warning result", async () => {
    const config = makeConfig({
      executable: path.join(binDir, "exit1-empty"),
    });
    const result = await runActionlint(
      "name: test",
      ".github/workflows/ci.yml",
      config,
      process.cwd(),
    );
    assert.ok(result.warning, "Should have a warning");
    assert.ok(
      result.warning!.includes("Unexpected output"),
      "Warning should mention unexpected output",
    );
    assert.strictEqual(result.errors.length, 0);
  });

  test("exit code 1 + null stdout → warning result", async () => {
    const config = makeConfig({
      executable: path.join(binDir, "exit1-null"),
    });
    const result = await runActionlint(
      "name: test",
      ".github/workflows/ci.yml",
      config,
      process.cwd(),
    );
    assert.ok(result.warning, "Should have a warning");
    assert.ok(
      result.warning!.includes("Unexpected output"),
      "Warning should mention unexpected output",
    );
    assert.strictEqual(result.errors.length, 0);
  });

  test("exit code 1 + empty array stdout → warning result", async () => {
    const config = makeConfig({
      executable: path.join(binDir, "exit1-brackets"),
    });
    const result = await runActionlint(
      "name: test",
      ".github/workflows/ci.yml",
      config,
      process.cwd(),
    );
    assert.ok(result.warning, "Should have a warning");
    assert.ok(
      result.warning!.includes("Unexpected output"),
      "Warning should mention unexpected output",
    );
    assert.strictEqual(result.errors.length, 0);
  });

  test("non-array JSON output → executionError", async () => {
    const config = makeConfig({
      executable: path.join(binDir, "json-object"),
    });
    const result = await runActionlint(
      "name: test",
      ".github/workflows/ci.yml",
      config,
      process.cwd(),
    );
    assert.ok(result.executionError, "Should have executionError");
    assert.ok(
      result.executionError!.includes("unexpected output format"),
      "Should mention unexpected output format",
    );
    assert.strictEqual(result.errors.length, 0);
  });

  test("truncates long malformed output in error message", async () => {
    const config = makeConfig({
      executable: path.join(binDir, "malformed-json-long"),
    });
    const result = await runActionlint(
      "name: test",
      ".github/workflows/ci.yml",
      config,
      process.cwd(),
    );
    assert.ok(result.executionError, "Should have executionError");
    assert.ok(
      result.executionError!.includes("Failed to parse"),
      "Should mention parse failure",
    );
    assert.ok(
      result.executionError!.length < 700,
      `Error message should be truncated, got ${result.executionError!.length} chars`,
    );
    assert.ok(
      result.executionError!.includes("... ("),
      "Should contain truncation marker",
    );
    assert.strictEqual(result.errors.length, 0);
  });

  test("malformed JSON output → executionError", async () => {
    const config = makeConfig({
      executable: path.join(binDir, "malformed-json"),
    });
    const result = await runActionlint(
      "name: test",
      ".github/workflows/ci.yml",
      config,
      process.cwd(),
    );
    assert.ok(result.executionError, "Should have executionError");
    assert.ok(
      result.executionError!.includes("Failed to parse"),
      "Should mention parse failure",
    );
    assert.strictEqual(result.errors.length, 0);
  });
});

suite("runActionlint — engine invocation", () => {
  const filePath = ".github/workflows/ci.yml";
  const finding = JSON.stringify([
    { message: "bad", line: 1, column: 2, kind: "expression" },
  ]);
  let tmpDir: string;

  setup(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "actionlint-test-"));
  });

  teardown(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /** Fake that records its arguments and stdin next to itself. */
  function recordingFake(): string {
    return writeFakeExecutable(
      tmpDir,
      `printf '%s\\n' "$@" > "$0.args"\ncat > "$0.stdin"\necho '[]'`,
    );
  }

  const invocations = [
    {
      engine: "actionlint" as const,
      expected: [
        "-format",
        "{{json .}}",
        "-stdin-filename",
        filePath,
        "-ignore",
        "one",
        "-ignore",
        "two, three",
        "-shellcheck",
        "/bin/sc",
        "-pyflakes",
        "/bin/pf",
      ],
    },
    {
      engine: "arbitre" as const,
      expected: [
        "--format",
        "json",
        "--no-online",
        "--stdin-filename",
        filePath,
        "--ignore",
        "one",
        "--ignore",
        "two, three",
        "--shellcheck",
        "/bin/sc",
        "--pyflakes",
        "/bin/pf",
      ],
    },
  ];

  for (const { engine, expected } of invocations) {
    test(`passes ${engine} its own arguments and the buffer`, async () => {
      const executable = recordingFake();
      const config = makeConfig({
        engine,
        executable,
        ignoreErrors: ["one", "two, three"],
        shellcheckExecutable: "/bin/sc",
        pyflakesExecutable: "/bin/pf",
        additionalArgs: ["--extra"],
      });
      const content = "name: 🚀\r\non: push\n";
      const readArgs = () =>
        fs.readFileSync(`${executable}.args`, "utf8").trimEnd().split("\n");

      const result = await runActionlint(
        content,
        ".github\\workflows\\ci.yml",
        config,
        tmpDir,
      );
      assert.strictEqual(result.executionError, undefined);
      assert.deepStrictEqual(readArgs(), [...expected, "--extra", "-"]);
      assert.strictEqual(
        fs.readFileSync(`${executable}.stdin`, "utf8"),
        content,
      );

      // Untrusted workspaces drop additionalArgs only.
      await runActionlint(content, filePath, config, tmpDir, false);
      assert.deepStrictEqual(readArgs(), [...expected, "-"]);
    });
  }

  for (const exitCode of [0, 1]) {
    test(`returns findings on exit code ${exitCode}`, async () => {
      const executable = writeFakeExecutable(
        tmpDir,
        `cat >/dev/null\necho '${finding}'\nexit ${exitCode}`,
      );
      const result = await runActionlint(
        "name: test",
        filePath,
        makeConfig({ engine: "arbitre", executable }),
        tmpDir,
      );
      assert.strictEqual(result.executionError, undefined);
      assert.strictEqual(result.warning, undefined);
      assert.strictEqual(result.exitCode, exitCode);
      assert.strictEqual(at(result.errors, 0).message, "bad");
    });
  }

  test("tells a broken binary from a failing linter", async () => {
    // [exit code, mode, whether the binary is broken]
    for (const [exitCode, mode, broken] of [
      [126, 0o755, true],
      [127, 0o755, true],
      [1, 0o755, true], // without output, like a shim
      [0, 0o644, true], // not executable
      ["$(kill -KILL $$)", 0o755, true],
      ["$(echo 'No version is set' >&3; echo 1)", 0o755, true],
      ["$(echo '{}' >&3; echo 1)", 0o755, true],
      ["$(echo '[ ]' >&3; echo 1)", 0o755, true],
      [
        `$(echo '[{"message":"m","line":1,"column":1}]' >&3; echo 1)`,
        0o755,
        false,
      ],
      ["$(echo 'not findings' >&3; echo 0)", 0o755, false],
      [3, 0o755, false],
      [0, 0o755, false],
      // More output than the runner accepts.
      ["$(head -c 2000000 /dev/zero >&3)", 0o755, false],
    ] as const) {
      const executable = writeFakeExecutable(
        tmpDir,
        `exec 3>&1\ncat >/dev/null\nexit ${exitCode}`,
      );
      fs.chmodSync(executable, mode);
      const result = await runActionlint(
        "name: test",
        filePath,
        makeConfig({ executable }),
        tmpDir,
      );
      assert.strictEqual(
        result.brokenBinary ?? false,
        broken,
        `exit code ${exitCode}, mode ${mode.toString(8)}`,
      );
    }
  });

  test("missing binary is notInstalled and names the setting", async () => {
    const result = await runActionlint(
      "name: test",
      filePath,
      makeConfig({
        engine: "arbitre",
        executable: path.join(tmpDir, "missing"),
      }),
      tmpDir,
    );
    assert.strictEqual(result.failure, "notInstalled");
    assert.match(result.executionError ?? "", /^arbitre binary not found/);
    assert.match(result.executionError ?? "", /actionlint\.arbitreExecutable/);
    assert.match(result.executionError ?? "", /arbitre\.jdx\.dev\/install/);
  });

  test("an executable that cannot be launched is a failure", async () => {
    // execFile throws for an empty path instead of calling back.
    const result = await runActionlint(
      "name: test",
      filePath,
      makeConfig({ engine: "arbitre", executable: "" }),
      tmpDir,
    );
    assert.strictEqual(result.failure, "failed");
    assert.match(
      result.executionError ?? "",
      /^arbitre could not be started: /,
    );
  });

  test("a process ended by a signal is a failure", async () => {
    const executable = writeFakeExecutable(tmpDir, "kill -TERM $$");
    const result = await runActionlint(
      "name: test",
      filePath,
      makeConfig({ executable }),
      tmpDir,
    );
    assert.strictEqual(result.failure, "failed");
    assert.match(result.executionError ?? "", /was killed \(SIGTERM\)/);
  });

  test("exit code 3 mentioning 'not found' is not notInstalled", async () => {
    const executable = writeFakeExecutable(
      tmpDir,
      'cat >/dev/null\necho "the command was not found" >&2\nexit 3',
    );
    const result = await runActionlint(
      "name: test",
      filePath,
      makeConfig({ engine: "arbitre", executable }),
      tmpDir,
    );
    assert.strictEqual(result.failure, "failed");
    assert.match(
      result.executionError ?? "",
      /arbitre exited with code 3: the command was not found/,
    );
  });

  test("survives a process that exits without reading stdin", async () => {
    const executable = writeFakeExecutable(
      tmpDir,
      "echo 'bad flag' >&2\nexit 2",
    );
    const uncaught: Error[] = [];
    const onUncaught = (error: Error) => uncaught.push(error);
    process.on("uncaughtException", onUncaught);
    try {
      // Larger than a pipe buffer, so the write cannot complete.
      const result = await runActionlint(
        "x".repeat(200 * 1024),
        filePath,
        makeConfig({ executable }),
        tmpDir,
      );
      assert.strictEqual(result.failure, "failed");
      assert.strictEqual(result.exitCode, 2);
      assert.match(result.executionError ?? "", /bad flag/);
      assert.deepStrictEqual(uncaught, []);
    } finally {
      process.removeListener("uncaughtException", onUncaught);
    }
  });

  for (const output of [
    "[null]",
    '[{"line":1,"column":1}]',
    '[{"message":"m","line":"1","column":1}]',
    '[{"message":"m","line":1}]',
  ]) {
    test(`rejects findings of the wrong shape: ${output}`, async () => {
      const executable = writeFakeExecutable(
        tmpDir,
        `cat >/dev/null\necho '${output}'\nexit 1`,
      );
      const result = await runActionlint(
        "name: test",
        filePath,
        makeConfig({ engine: "arbitre", executable }),
        tmpDir,
      );
      assert.strictEqual(result.failure, "failed");
      assert.match(result.executionError ?? "", /unexpected output format/);
      assert.deepStrictEqual(result.errors, []);
    });
  }
});
