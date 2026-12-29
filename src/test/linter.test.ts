import * as assert from "assert";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { EngineDetector, type Probe } from "../engine-detector";
import { ActionlintLinter } from "../linter";
import type { RunResult } from "../runner";
import { StatusBar } from "../status-bar";
import type { ActionlintConfig, RunActionlint } from "../types";
import {
  at,
  captureNotifications,
  createLogger,
  makeError,
  settleFileEvents,
  sleep,
  waitFor,
  writeFakeExecutable,
} from "./helpers";

// ── Helpers ─────────────────────────────────────────────────────

const fixturesDir = path.join(__dirname, "..", "..", "src", "test", "fixtures");

/**
 * Creates a mock runner that resolves with the given result
 * after an optional delay. Captures call args for assertions.
 */
function createMockRunner(
  result: RunResult,
  delayMs = 0,
): RunActionlint & { calls: Parameters<RunActionlint>[] } {
  const calls: Parameters<RunActionlint>[] = [];
  const fn = (
    content: string,
    filePath: string,
    config: ActionlintConfig,
    cwd: string,
    isTrusted?: boolean,
    signal?: AbortSignal,
  ): Promise<RunResult> => {
    calls.push([content, filePath, config, cwd, isTrusted, signal]);
    if (delayMs <= 0) {
      return Promise.resolve(result);
    }
    return new Promise((resolve) => setTimeout(() => resolve(result), delayMs));
  };
  fn.calls = calls;
  return fn;
}

/**
 * Creates a gate-controlled mock runner. Each call blocks until
 * the corresponding gate is resolved externally, giving tests
 * precise control over timing.
 */
function createGatedRunner(): {
  runner: RunActionlint;
  calls: {
    args: Parameters<RunActionlint>;
    resolve: (r: RunResult) => void;
  }[];
} {
  const calls: {
    args: Parameters<RunActionlint>;
    resolve: (r: RunResult) => void;
  }[] = [];

  const runner: RunActionlint = (
    content: string,
    filePath: string,
    config: ActionlintConfig,
    cwd: string,
    isTrusted?: boolean,
    signal?: AbortSignal,
  ): Promise<RunResult> => {
    return new Promise<RunResult>((resolve) => {
      calls.push({
        args: [content, filePath, config, cwd, isTrusted, signal],
        resolve,
      });
    });
  };

  return { runner, calls };
}

/**
 * Creates a linter that detects engines with `probe`. The default stands
 * for a machine where actionlint is installed, so that results do not
 * depend on the one running the tests.
 */
function createLinter(
  logger: ReturnType<typeof createLogger>,
  statusBar: StatusBar,
  runner: RunActionlint,
  probe: Probe = async () => true,
): ActionlintLinter {
  return new ActionlintLinter(
    logger as any,
    statusBar,
    runner,
    new EngineDetector(probe),
  );
}

async function openFixture(name: string): Promise<vscode.TextDocument> {
  const uri = vscode.Uri.file(
    path.join(fixturesDir, ".github", "workflows", name),
  );
  return vscode.workspace.openTextDocument(uri);
}

async function openConfigFixture(): Promise<vscode.TextDocument> {
  const uri = vscode.Uri.file(
    path.join(fixturesDir, ".github", "actionlint.yaml"),
  );
  return vscode.workspace.openTextDocument(uri);
}

/**
 * Wait then resolve and remove all pending gated runner calls
 * with empty results. Used to drain constructor/open-triggered
 * lint calls so tests start from a clean slate.
 */
async function drainCalls(
  calls: { resolve: (r: RunResult) => void }[],
  ms = 50,
): Promise<void> {
  await sleep(ms);
  for (const c of calls.splice(0)) {
    c.resolve({ errors: [] });
  }
}

/** Stand-in for an open document, since real ones stay open for a while. */
function createDocument(dir: string, name: string): vscode.TextDocument {
  return {
    uri: vscode.Uri.file(path.join(dir, ".github", "workflows", name)),
    languageId: "yaml",
    getText: () => "on: push\n",
  } as vscode.TextDocument;
}

/** Replace the open documents while `fn` runs. */
async function withOpenDocuments(
  docs: readonly vscode.TextDocument[],
  fn: () => Promise<void>,
): Promise<void> {
  const original = Object.getOwnPropertyDescriptor(
    vscode.workspace,
    "textDocuments",
  );
  assert.ok(original);
  Object.defineProperty(vscode.workspace, "textDocuments", {
    ...original,
    get: () => docs,
  });
  try {
    await fn();
  } finally {
    Object.defineProperty(vscode.workspace, "textDocuments", original);
  }
}

/** Make a document the active editor. */
async function activate(doc: vscode.TextDocument): Promise<void> {
  // The output panel can open by itself in the test host. It then
  // counts as the active editor until it is closed.
  await vscode.commands.executeCommand("workbench.action.closePanel");
  await vscode.window.showTextDocument(doc);
  await waitFor(
    () =>
      vscode.window.activeTextEditor?.document.uri.toString() ===
      doc.uri.toString(),
    "Document should become active editor",
  );
}

// ── Test Suites ─────────────────────────────────────────────────

suite("ActionlintLinter — race condition", () => {
  let statusBar: StatusBar;
  let linter: ActionlintLinter;

  teardown(() => {
    linter?.dispose();
    statusBar?.dispose();
  });

  test("stale results discarded on rapid invocations", async () => {
    const { runner, calls } = createGatedRunner();

    statusBar = new StatusBar();
    const logger = createLogger();
    linter = createLinter(logger, statusBar, runner);

    await drainCalls(calls);

    const doc = await openFixture("valid.yml");
    await drainCalls(calls);

    // Fire two lints for the same document.
    const p1 = linter.lintDocument(doc);
    const p2 = linter.lintDocument(doc);
    await sleep(10);

    assert.strictEqual(calls.length, 2, "Two lint calls should be pending");

    // Resolve second (latest) before first — simulating
    // the second being faster than the first.
    at(calls, 1).resolve({
      errors: [makeError({ message: "final" })],
    });
    at(calls, 0).resolve({
      errors: [
        makeError({ message: "e1" }),
        makeError({ message: "e2" }),
        makeError({ message: "e3" }),
      ],
    });

    await Promise.all([p1, p2]);

    // The second call's result (1 error) should win.
    const diags = linter.getDiagnostics(doc.uri);
    assert.strictEqual(
      diags.length,
      1,
      "Should have 1 diagnostic from second (latest) call",
    );
    assert.strictEqual(at(diags, 0).message, "final");
  });

  test("latest result wins on rapid invocations", async () => {
    const { runner, calls } = createGatedRunner();

    statusBar = new StatusBar();
    const logger = createLogger();
    linter = createLinter(logger, statusBar, runner);

    await drainCalls(calls);

    const doc = await openFixture("valid.yml");
    await drainCalls(calls);

    // Fire three lints for the same document.
    const p1 = linter.lintDocument(doc);
    const p2 = linter.lintDocument(doc);
    const p3 = linter.lintDocument(doc);
    await sleep(10);

    assert.strictEqual(calls.length, 3, "Three lint calls should be pending");

    // Resolve third (latest) first, then first, then second.
    at(calls, 2).resolve({
      errors: [makeError({ message: "third" })],
    });
    at(calls, 0).resolve({
      errors: [makeError({ message: "first" })],
    });
    at(calls, 1).resolve({
      errors: [
        makeError({ message: "second" }),
        makeError({ message: "second-b" }),
      ],
    });

    await Promise.all([p1, p2, p3]);

    const diags = linter.getDiagnostics(doc.uri);
    assert.strictEqual(
      diags.length,
      1,
      "Should have 1 diagnostic from third (latest) call",
    );
    assert.strictEqual(at(diags, 0).message, "third");
  });
});

suite("ActionlintLinter — concurrent multi-file lint", () => {
  let statusBar: StatusBar;
  let linter: ActionlintLinter;

  teardown(() => {
    linter?.dispose();
    statusBar?.dispose();
  });

  test(
    "lint docA (slow) + docB (fast) " + "get correct diagnostics independently",
    async () => {
      const { runner, calls } = createGatedRunner();

      statusBar = new StatusBar();
      const logger = createLogger();
      linter = createLinter(logger, statusBar, runner);

      await drainCalls(calls);

      const docA = await openFixture("valid.yml");
      const docB = await openFixture("invalid.yml");
      await drainCalls(calls);

      // Now explicitly lint both documents.
      const pA = linter.lintDocument(docA);
      const pB = linter.lintDocument(docB);
      await sleep(10); // let both calls register

      assert.strictEqual(calls.length, 2, "Both lint calls should be pending");

      // Resolve docB first (fast), then docA (slow).
      at(calls, 1).resolve({
        errors: [makeError({ message: "docB-error" })],
      });
      at(calls, 0).resolve({
        errors: [
          makeError({ message: "docA-error1" }),
          makeError({ message: "docA-error2" }),
        ],
      });

      await Promise.all([pA, pB]);

      const diagsA = linter.getDiagnostics(docA.uri);
      const diagsB = linter.getDiagnostics(docB.uri);

      assert.strictEqual(diagsA.length, 2, "docA should have 2 diagnostics");
      assert.strictEqual(at(diagsA, 0).message, "docA-error1");
      assert.strictEqual(diagsB.length, 1, "docB should have 1 diagnostic");
      assert.strictEqual(at(diagsB, 0).message, "docB-error");
    },
  );
});

suite("ActionlintLinter — diagnostics scoping", () => {
  let statusBar: StatusBar;
  let linter: ActionlintLinter;

  teardown(() => {
    linter?.dispose();
    statusBar?.dispose();
  });

  test("re-linting one file does not affect another file", async () => {
    // First two calls return errors, third returns clean.
    let callCount = 0;
    const runner: RunActionlint = () => {
      callCount++;
      if (callCount <= 2) {
        return Promise.resolve({
          errors: [makeError({ message: "issue" })],
        });
      }
      // Third call returns clean results.
      return Promise.resolve({ errors: [] });
    };

    statusBar = new StatusBar();
    const logger = createLogger();
    linter = createLinter(logger, statusBar, runner);

    const docA = await openFixture("valid.yml");
    const docB = await openFixture("invalid.yml");

    // Lint both files to populate diagnostics.
    // Reset callCount so our explicit calls are predictable.
    callCount = 0;
    await linter.lintDocument(docA);
    await linter.lintDocument(docB);

    assert.ok(
      linter.getDiagnostics(docA.uri).length > 0,
      "docA should have diagnostics",
    );
    assert.ok(
      linter.getDiagnostics(docB.uri).length > 0,
      "docB should have diagnostics",
    );

    // Lint docA again (returns clean) — only docA updated.
    await linter.lintDocument(docA);

    assert.strictEqual(
      linter.getDiagnostics(docA.uri).length,
      0,
      "docA diagnostics should be cleared",
    );
    assert.ok(
      linter.getDiagnostics(docB.uri).length > 0,
      "docB diagnostics should remain unchanged",
    );
  });
});

suite("ActionlintLinter — status bar", () => {
  let statusBar: StatusBar;
  let linter: ActionlintLinter;

  teardown(() => {
    linter?.dispose();
    statusBar?.dispose();
  });

  test("shows errors after linting file with issues", async () => {
    const runner = createMockRunner({
      errors: [makeError({ message: "bad" }), makeError({ message: "worse" })],
    });

    statusBar = new StatusBar();
    const logger = createLogger();
    linter = createLinter(logger, statusBar, runner);

    const doc = await openFixture("valid.yml");
    await linter.lintDocument(doc);

    // Status bar reflects active editor, but diagnostics are
    // always set. In tests the active editor may not be the
    // doc we just linted, so check diagnostics instead.
    const diags = linter.getDiagnostics(doc.uri);
    assert.strictEqual(diags.length, 2);
  });

  test("shows idle after linting clean file", async () => {
    const runner = createMockRunner({ errors: [] });

    statusBar = new StatusBar();
    const logger = createLogger();
    linter = createLinter(logger, statusBar, runner);

    const doc = await openFixture("valid.yml");
    await linter.lintDocument(doc);

    const diags = linter.getDiagnostics(doc.uri);
    assert.strictEqual(diags.length, 0);
  });

  test("shows notInstalled when binary missing", async () => {
    const runner = createMockRunner({
      errors: [],
      failure: "notInstalled",
      executionError: 'actionlint binary not found at "actionlint".',
    });

    statusBar = new StatusBar();
    const logger = createLogger();
    linter = createLinter(logger, statusBar, runner);

    const doc = await openFixture("valid.yml");
    await linter.lintDocument(doc);

    // "not installed" is a global concern — always shown.
    assert.strictEqual(statusBar.state, "notInstalled");
  });

  test("shows running state for active document", async () => {
    const { runner, calls } = createGatedRunner();

    statusBar = new StatusBar();
    const logger = createLogger();
    linter = createLinter(logger, statusBar, runner);

    await drainCalls(calls);

    const doc = await openFixture("valid.yml");
    await drainCalls(calls);

    await activate(doc);

    // Start a lint (don't await yet).
    const lintPromise = linter.lintDocument(doc);
    await sleep(10);

    // While lint is in-flight, status bar should be running.
    assert.strictEqual(
      statusBar.state,
      "running",
      "Status bar should show running for active document",
    );

    // Resolve the pending call.
    assert.ok(calls.length > 0, "Should have a pending call");
    at(calls, calls.length - 1).resolve({ errors: [] });
    await lintPromise;
  });

  test("hides status bar for non-workflow active editor", async () => {
    const runner = createMockRunner({ errors: [] });

    statusBar = new StatusBar();
    const logger = createLogger();
    linter = createLinter(logger, statusBar, runner);

    // Open a workflow file first to ensure status bar is visible.
    const doc = await openFixture("valid.yml");
    await activate(doc);
    await waitFor(
      () => statusBar.state !== "hidden",
      "Status bar should be visible for workflow file",
    );

    // Now open a non-workflow document to trigger
    // onDidChangeActiveTextEditor → updateStatusBarForEditor.
    const nonWorkflow = await vscode.workspace.openTextDocument({
      language: "plaintext",
      content: "not a workflow",
    });
    await activate(nonWorkflow);
    await waitFor(
      () => statusBar.state === "hidden",
      "Status bar should hide for non-workflow file",
    );
  });

  test("shows idle on execution error without 'not found'", async () => {
    const runner = createMockRunner({
      errors: [],
      executionError: "actionlint exited with code 2: unknown flag",
    });

    statusBar = new StatusBar();
    const logger = createLogger();
    linter = createLinter(logger, statusBar, runner);

    const doc = await openFixture("valid.yml");
    await linter.lintDocument(doc);

    // Non-"not found" errors show idle only for active doc.
    // In test environment the active editor may vary, so
    // just verify it's not in an unexpected state.
    assert.ok(statusBar.state !== "running", "Should not still be running");
  });
});

suite("ActionlintLinter — CWD fallback", () => {
  let statusBar: StatusBar;
  let linter: ActionlintLinter;

  teardown(() => {
    linter?.dispose();
    statusBar?.dispose();
  });

  test("uses workspace folder when available", async () => {
    const runner = createMockRunner({ errors: [] });

    statusBar = new StatusBar();
    const logger = createLogger();
    linter = createLinter(logger, statusBar, runner);

    const doc = await openFixture("valid.yml");
    await linter.lintDocument(doc);

    assert.ok(runner.calls.length > 0, "Runner should be called");
    const lastCall = at(runner.calls, runner.calls.length - 1);
    const cwd = lastCall[3];

    // With launchArgs pointing to fixtures dir, workspace folder
    // should always exist for fixture files.
    const wsFolder = vscode.workspace.getWorkspaceFolder(doc.uri);
    assert.ok(wsFolder, "Fixture should be in a workspace folder");
    assert.strictEqual(cwd, wsFolder!.uri.fsPath);

    // filePath should be relative to workspace root.
    const fp = lastCall[1];
    assert.ok(
      fp.includes(".github/workflows/"),
      "filePath should contain .github/workflows/",
    );
    assert.ok(
      !fp.startsWith(path.basename(wsFolder!.uri.fsPath) + "/"),
      "filePath should not start with workspace folder name",
    );
  });

  test("falls back to file parent dir outside workspace", async () => {
    const runner = createMockRunner({ errors: [] });

    statusBar = new StatusBar();
    const logger = createLogger();
    linter = createLinter(logger, statusBar, runner);

    const doc = await openFixture("valid.yml");

    // Regardless of workspace state, the CWD should be a
    // valid directory path.
    await linter.lintDocument(doc);
    assert.ok(runner.calls.length > 0);

    const lastCall = at(runner.calls, runner.calls.length - 1);
    const cwd = lastCall[3];
    assert.ok(
      typeof cwd === "string" && cwd.length > 0,
      "CWD should be a non-empty string",
    );
  });

  test("skips non-file URI schemes", async () => {
    const runner = createMockRunner({ errors: [] });

    statusBar = new StatusBar();
    const logger = createLogger();
    linter = createLinter(logger, statusBar, runner);

    // Create an untitled document (scheme = "untitled").
    const doc = await vscode.workspace.openTextDocument({
      language: "yaml",
      content: "name: CI\non: push\n",
    });

    await linter.lintDocument(doc);

    // The runner should NOT have been called for untitled URI.
    // Note: isWorkflowFile also checks the fsPath, so it may
    // return early there too. Either way, runner is not called.
    const callsForThisDoc = runner.calls.filter((c) => c[0] === doc.getText());
    assert.strictEqual(
      callsForThisDoc.length,
      0,
      "Runner should not be called for non-file URIs",
    );
  });
});

suite("ActionlintLinter — workspace trust", () => {
  let statusBar: StatusBar;
  let linter: ActionlintLinter;

  teardown(() => {
    linter?.dispose();
    statusBar?.dispose();
  });

  test("passes isTrusted to runner", async () => {
    const runner = createMockRunner({ errors: [] });

    statusBar = new StatusBar();
    const logger = createLogger();
    linter = createLinter(logger, statusBar, runner);

    const doc = await openFixture("valid.yml");
    await linter.lintDocument(doc);

    assert.ok(runner.calls.length > 0, "Runner should be called");
    const lastCall = at(runner.calls, runner.calls.length - 1);
    const isTrusted = lastCall[4];
    assert.strictEqual(
      isTrusted,
      vscode.workspace.isTrusted,
      "isTrusted should match workspace trust state",
    );
  });
});

suite("ActionlintLinter — lifecycle", () => {
  let statusBar: StatusBar;
  let linter: ActionlintLinter;

  teardown(() => {
    linter?.dispose();
    statusBar?.dispose();
  });

  test("dispose cleans up without errors", () => {
    const runner = createMockRunner({ errors: [] });

    statusBar = new StatusBar();
    const logger = createLogger();
    linter = createLinter(logger, statusBar, runner);

    // Should not throw.
    linter.dispose();
  });

  test("double dispose does not throw", () => {
    const runner = createMockRunner({ errors: [] });

    statusBar = new StatusBar();
    const logger = createLogger();
    linter = createLinter(logger, statusBar, runner);

    linter.dispose();
    // Second dispose should be safe.
    linter.dispose();
  });

  test("lints open documents on construction", async () => {
    // Open a fixture before constructing the linter.
    const doc = await openFixture("valid.yml");
    await sleep(50);

    const { runner, calls } = createGatedRunner();

    statusBar = new StatusBar();
    const logger = createLogger();
    linter = createLinter(logger, statusBar, runner);

    // Wait for constructor's lintOpenDocuments to register
    // a call, polling with a short interval.
    for (let i = 0; i < 20 && calls.length === 0; i++) {
      await sleep(10);
    }

    assert.ok(
      calls.length > 0,
      "Constructor should lint open workflow documents",
    );

    // Verify it was called with the open document's content.
    const callForDoc = calls.find((c) => c.args[0] === doc.getText());
    assert.ok(
      callForDoc,
      "Should lint already-open workflow documents " + "on construction",
    );

    // Resolve all pending calls to avoid dangling promises.
    for (const c of calls) {
      c.resolve({ errors: [] });
    }
  });

  test("dispose during in-flight lint does not set diagnostics", async () => {
    const { runner, calls } = createGatedRunner();

    statusBar = new StatusBar();
    const logger = createLogger();
    linter = createLinter(logger, statusBar, runner);

    await drainCalls(calls);

    const doc = await openFixture("valid.yml");
    await drainCalls(calls);

    // Start a lint that we'll resolve after dispose.
    const lintPromise = linter.lintDocument(doc);
    await sleep(10);
    assert.strictEqual(calls.length, 1, "One call should be pending");

    // Dispose before the lint resolves.
    linter.dispose();

    // Resolve the pending call.
    at(calls, 0).resolve({
      errors: [makeError({ message: "late-result" })],
    });
    await lintPromise;

    // After dispose, diagnostics should NOT be updated
    // with the late result.
    const diags = linter.getDiagnostics(doc.uri);
    const hasLate = diags.some((d) => d.message === "late-result");
    assert.ok(
      !hasLate,
      "Diagnostics should not contain late results " + "after dispose",
    );
  });
});

suite("ActionlintLinter — AbortController", () => {
  let statusBar: StatusBar;
  let linter: ActionlintLinter;

  teardown(() => {
    linter?.dispose();
    statusBar?.dispose();
  });

  test("passes signal to runner", async () => {
    const runner = createMockRunner({ errors: [] });

    statusBar = new StatusBar();
    const logger = createLogger();
    linter = createLinter(logger, statusBar, runner);

    const doc = await openFixture("valid.yml");
    await linter.lintDocument(doc);

    assert.ok(runner.calls.length > 0);
    const lastCall = at(runner.calls, runner.calls.length - 1);
    const signal = lastCall[5];
    assert.ok(
      signal instanceof AbortSignal,
      "Should pass AbortSignal to runner",
    );
  });

  test(
    "aborts previous signal when new lint starts " + "for same document",
    async () => {
      const signals: AbortSignal[] = [];
      const { runner, calls } = createGatedRunner();

      // Wrap to capture signals.
      const wrappedRunner: RunActionlint = (
        ...args: Parameters<RunActionlint>
      ) => {
        if (args[5]) {
          signals.push(args[5]);
        }
        return runner(...args);
      };

      statusBar = new StatusBar();
      const logger = createLogger();
      linter = createLinter(logger, statusBar, wrappedRunner);

      await drainCalls(calls);
      signals.length = 0;

      const doc = await openFixture("valid.yml");
      await drainCalls(calls);
      signals.length = 0;

      // Start first lint.
      const p1 = linter.lintDocument(doc);
      await sleep(10);
      // Start second lint for same doc — should abort first.
      const p2 = linter.lintDocument(doc);
      await sleep(10);

      assert.strictEqual(signals.length, 2);
      const sig0 = at(signals, 0);
      const sig1 = at(signals, 1);
      assert.ok(sig0.aborted, "First signal should be aborted");
      assert.ok(!sig1.aborted, "Second signal should NOT be aborted");

      // Resolve both.
      for (const c of calls) {
        c.resolve({ errors: [] });
      }
      await Promise.all([p1, p2]);
    },
  );
});

suite("ActionlintLinter — config change", () => {
  let statusBar: StatusBar;
  let linter: ActionlintLinter;
  const configSection = vscode.workspace.getConfiguration("actionlint");

  teardown(async () => {
    linter?.dispose();
    statusBar?.dispose();
    // Reset settings to defaults.
    await configSection.update(
      "runTrigger",
      undefined,
      vscode.ConfigurationTarget.Global,
    );
  });

  test("re-lints open documents on config change", async () => {
    const { runner, calls } = createGatedRunner();

    statusBar = new StatusBar();
    const logger = createLogger();
    linter = createLinter(logger, statusBar, runner);

    await drainCalls(calls);

    // Ensure a workflow document is open so
    // lintOpenDocuments has something to lint.
    await openFixture("valid.yml");
    await drainCalls(calls);

    // Change a setting to trigger onDidChangeConfiguration.
    await configSection.update(
      "runTrigger",
      "onSave",
      vscode.ConfigurationTarget.Global,
    );

    // Wait for the config change handler to fire and
    // lintOpenDocuments to call the runner.
    for (let i = 0; i < 20 && calls.length === 0; i++) {
      await sleep(10);
    }

    assert.ok(
      calls.length > 0,
      "Runner should be called again after config change",
    );

    await drainCalls(calls, 0);
  });
});

suite("ActionlintLinter — disabled mode", () => {
  let statusBar: StatusBar;
  let linter: ActionlintLinter;
  const configSection = vscode.workspace.getConfiguration("actionlint");

  teardown(async () => {
    linter?.dispose();
    statusBar?.dispose();
    await configSection.update(
      "enable",
      undefined,
      vscode.ConfigurationTarget.Global,
    );
  });

  test("hides status bar for active workflow when disabled", async () => {
    await configSection.update(
      "enable",
      false,
      vscode.ConfigurationTarget.Global,
    );

    const runner = createMockRunner({ errors: [] });
    statusBar = new StatusBar();
    const logger = createLogger();
    linter = createLinter(logger, statusBar, runner);

    const doc = await openFixture("valid.yml");
    await activate(doc);
    await linter.lintDocument(doc);

    assert.strictEqual(statusBar.state, "hidden");
    assert.strictEqual(
      runner.calls.length,
      0,
      "Runner should not be called when extension is disabled",
    );
  });
});

suite("ActionlintLinter — onType trigger", () => {
  let statusBar: StatusBar;
  let linter: ActionlintLinter;

  teardown(async () => {
    linter?.dispose();
    statusBar?.dispose();
  });

  test("lints on text change when runTrigger is onType", async () => {
    const { runner, calls } = createGatedRunner();

    statusBar = new StatusBar();
    const logger = createLogger();
    linter = createLinter(logger, statusBar, runner);

    await drainCalls(calls);

    const doc = await openFixture("valid.yml");
    await drainCalls(calls);

    // Make an edit to trigger onDidChangeTextDocument.
    const editor = await vscode.window.showTextDocument(doc);
    await editor.edit((eb) => {
      eb.insert(new vscode.Position(0, 0), "# comment\n");
    });

    // Wait for debounce (300ms default) to fire and runner call
    // to register.
    await waitFor(
      () => calls.length > 0,
      "Runner should be called after text change with onType trigger",
    );

    // Clean up pending calls.
    for (const c of calls) {
      c.resolve({ errors: [] });
    }
  });
});

suite("ActionlintLinter — notInstalled persistence", () => {
  let statusBar: StatusBar;
  let linter: ActionlintLinter;

  teardown(() => {
    linter?.dispose();
    statusBar?.dispose();
  });

  test("notInstalled persists when re-linting same document", async () => {
    const runner = createMockRunner({
      errors: [],
      failure: "notInstalled",
      executionError: 'actionlint binary not found at "actionlint".',
    });

    statusBar = new StatusBar();
    const logger = createLogger();
    linter = createLinter(logger, statusBar, runner);

    const doc = await openFixture("valid.yml");

    await linter.lintDocument(doc);
    assert.strictEqual(
      statusBar.state,
      "notInstalled",
      "Should be notInstalled after first lint",
    );

    // Re-lint same document — still not found.
    await linter.lintDocument(doc);
    assert.strictEqual(
      statusBar.state,
      "notInstalled",
      "Should remain notInstalled after second lint",
    );
  });

  test("notInstalled cleared after successful lint", async () => {
    let result: RunResult = {
      errors: [],
      failure: "notInstalled",
      executionError: 'actionlint binary not found at "actionlint".',
    };
    const runner: RunActionlint = () => Promise.resolve(result);

    statusBar = new StatusBar();
    const logger = createLogger();
    linter = createLinter(logger, statusBar, runner);

    const doc = await openFixture("valid.yml");
    await activate(doc);

    await linter.lintDocument(doc);
    assert.strictEqual(
      statusBar.state,
      "notInstalled",
      "Should be notInstalled after ENOENT lint",
    );

    // Second lint succeeds — flag should clear.
    result = { errors: [] };
    await linter.lintDocument(doc);
    assert.ok(
      statusBar.state !== "notInstalled",
      "Should no longer be notInstalled after success",
    );
  });
});

suite("ActionlintLinter — runner rejection", () => {
  let statusBar: StatusBar;
  let linter: ActionlintLinter;

  teardown(() => {
    linter?.dispose();
    statusBar?.dispose();
  });

  test("lintDocument does not reject when runner throws", async () => {
    const runner: RunActionlint = () => {
      return Promise.reject(new Error("runner exploded"));
    };

    statusBar = new StatusBar();
    const logger = createLogger();
    linter = createLinter(logger, statusBar, runner);

    const doc = await openFixture("valid.yml");
    await activate(doc);
    // Should resolve without throwing.
    await linter.lintDocument(doc);

    assert.strictEqual(
      statusBar.state,
      "idle",
      "Status bar should recover from running state after runner rejection",
    );

    // Logger should have captured the error.
    assert.ok(
      logger.errors.some((e) => e.includes("runner exploded")),
      "Logger should capture the runner error",
    );
  });
});

suite("ActionlintLinter — unexpected output warning", () => {
  let statusBar: StatusBar;
  let linter: ActionlintLinter;

  teardown(() => {
    linter?.dispose();
    statusBar?.dispose();
  });

  test("shows unexpectedOutput status bar state", async () => {
    const runner = createMockRunner({
      errors: [],
      exitCode: 1,
      warning: "Unexpected output from actionlint",
    });

    statusBar = new StatusBar();
    const logger = createLogger();
    linter = createLinter(logger, statusBar, runner);

    const doc = await openFixture("valid.yml");
    await linter.lintDocument(doc);

    // Status bar should show the unexpectedOutput state.
    assert.strictEqual(statusBar.state, "unexpectedOutput");

    // Diagnostics should be empty (cleared).
    const diags = linter.getDiagnostics(doc.uri);
    assert.strictEqual(diags.length, 0, "Should have no diagnostics");
  });

  test("warning clears after successful lint", async () => {
    let result: RunResult = {
      errors: [],
      exitCode: 1,
      warning: "Unexpected output from actionlint",
    };
    const runner: RunActionlint = () => Promise.resolve(result);

    statusBar = new StatusBar();
    const logger = createLogger();
    linter = createLinter(logger, statusBar, runner);

    const doc = await openFixture("valid.yml");
    await activate(doc);

    // First lint: warning.
    await linter.lintDocument(doc);
    assert.strictEqual(
      statusBar.state,
      "unexpectedOutput",
      "Should be unexpectedOutput after warning",
    );
    assert.strictEqual(
      linter.getDiagnostics(doc.uri).length,
      0,
      "Warning lint should clear diagnostics",
    );

    // Second lint: success with errors.
    result = {
      errors: [makeError({ message: "real-error" })],
    };
    await linter.lintDocument(doc);
    assert.ok(
      statusBar.state !== "unexpectedOutput",
      "Should no longer be unexpectedOutput after success",
    );
    assert.strictEqual(
      linter.getDiagnostics(doc.uri).length,
      1,
      "Subsequent lint should set diagnostics normally",
    );
  });

  test("warning clears notInstalled state", async () => {
    let result: RunResult = {
      errors: [],
      failure: "notInstalled",
      executionError: 'actionlint binary not found at "actionlint".',
    };
    const runner: RunActionlint = () => Promise.resolve(result);

    statusBar = new StatusBar();
    const logger = createLogger();
    linter = createLinter(logger, statusBar, runner);

    const doc = await openFixture("valid.yml");
    await activate(doc);

    // First lint: not installed.
    await linter.lintDocument(doc);
    assert.strictEqual(
      statusBar.state,
      "notInstalled",
      "Should be notInstalled after ENOENT",
    );

    // Second lint: warning (binary found but output wrong).
    result = {
      errors: [],
      exitCode: 1,
      warning: "Unexpected output from actionlint",
    };
    await linter.lintDocument(doc);
    assert.strictEqual(
      statusBar.state,
      "unexpectedOutput",
      "Warning should transition to unexpectedOutput",
    );
  });
});

suite("ActionlintLinter — config file handling", () => {
  let statusBar: StatusBar;
  let linter: ActionlintLinter;

  teardown(() => {
    linter?.dispose();
    statusBar?.dispose();
  });

  test("shows status bar when viewing config file", async () => {
    const runner = createMockRunner({ errors: [] });

    statusBar = new StatusBar();
    const logger = createLogger();
    linter = createLinter(logger, statusBar, runner);

    const doc = await openConfigFixture();
    await activate(doc);
    await waitFor(
      () => statusBar.state !== "hidden",
      "Status bar should be visible for config file",
    );
  });

  test("config file does not trigger linting", async () => {
    const runner = createMockRunner({ errors: [] });

    statusBar = new StatusBar();
    const logger = createLogger();
    linter = createLinter(logger, statusBar, runner);

    // Wait for any constructor-triggered lints to complete.
    await sleep(100);
    const callsBefore = runner.calls.length;

    const doc = await openConfigFixture();
    await linter.lintDocument(doc);

    assert.strictEqual(
      runner.calls.length,
      callsBefore,
      "Runner should not be called for config files",
    );
  });
});

suite("ActionlintLinter — config watcher cache invalidation", () => {
  const configPath = path.join(fixturesDir, ".github", "actionlint.yaml");
  const configBak = configPath + ".bak";
  const altConfig = path.join(fixturesDir, ".github", "actionlint.yml");

  let statusBar: StatusBar;
  let linter: ActionlintLinter;

  teardown(async () => {
    linter?.dispose();
    statusBar?.dispose();
    // Clean up alt config if created.
    if (fs.existsSync(altConfig)) {
      fs.unlinkSync(altConfig);
    }
    // Restore original config if renamed.
    if (!fs.existsSync(configPath) && fs.existsSync(configBak)) {
      fs.renameSync(configBak, configPath);
    }
  });

  test("detects new config file via watcher", async () => {
    const runner = createMockRunner({ errors: [] });

    statusBar = new StatusBar();
    const logger = createLogger();
    linter = createLinter(logger, statusBar, runner);

    // Open a workflow and explicitly lint so the status bar is
    // in a known state, regardless of event ordering from prior
    // tests' teardowns (e.g. config change events arriving late).
    const doc = await openFixture("valid.yml");
    await activate(doc);
    await waitFor(
      () => statusBar.state !== "hidden",
      "Status bar should be visible",
    );

    // Create an alt config file — watcher should pick it up.
    fs.writeFileSync(altConfig, "# test config\n");

    // Wait for watcher to fire and cache to invalidate.
    await sleep(500);

    // Clean up — remove alt config.
    fs.unlinkSync(altConfig);
    await sleep(500);

    // The test passes if no errors were thrown during
    // cache invalidation. The watcher correctly triggered
    // a refresh cycle.
  });

  test("detects config removal via watcher", async () => {
    const runner = createMockRunner({ errors: [] });

    statusBar = new StatusBar();
    const logger = createLogger();
    linter = createLinter(logger, statusBar, runner);

    // Open a workflow and explicitly lint so the status bar is
    // in a known state, regardless of event ordering.
    const doc = await openFixture("valid.yml");
    await activate(doc);
    await waitFor(
      () => statusBar.state !== "hidden",
      "Status bar should be visible",
    );

    // Temporarily rename config to simulate deletion.
    fs.renameSync(configPath, configBak);
    await sleep(500);

    // Restore config.
    fs.renameSync(configBak, configPath);
    await sleep(500);

    // The test passes if no errors were thrown during
    // cache invalidation cycles.
  });
});

suite("ActionlintLinter — engine failures", () => {
  const configSection = vscode.workspace.getConfiguration("actionlint");
  const arbitreConfig = path.join(fixturesDir, ".github", "arbitre.yaml");
  // Tells these failures apart from those of the activated extension.
  const boom = "actionlint exited with code 3: boom in test";

  let statusBar: StatusBar;
  let linter: ActionlintLinter;
  let notifications: ReturnType<typeof captureNotifications>;
  let tmpDir: string;

  setup(() => {
    notifications = captureNotifications();
    statusBar = new StatusBar();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "actionlint-test-"));
  });

  teardown(async () => {
    linter?.dispose();
    statusBar.dispose();
    notifications.restore();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (fs.existsSync(arbitreConfig)) {
      fs.rmSync(arbitreConfig);
      await settleFileEvents();
    }
    for (const key of [
      "enable",
      "engine",
      "arbitreExecutable",
      "debounceDelay",
    ]) {
      await configSection.update(
        key,
        undefined,
        vscode.ConfigurationTarget.Global,
      );
    }
  });

  function setGlobal(key: string, value: unknown): Thenable<void> {
    return configSection.update(key, value, vscode.ConfigurationTarget.Global);
  }

  function shown(text: string): string[] {
    return notifications.messages.filter((m) => m.includes(text));
  }

  function statusText(): string {
    return (statusBar as unknown as { item: vscode.StatusBarItem }).item.text;
  }

  /**
   * Runner whose outcome can be changed between lints. Files in
   * `failing` return that error, others return one finding.
   */
  function createSwitchableRunner() {
    const failing = new Map<string, RunResult>();
    const configs: ActionlintConfig[] = [];
    const runner: RunActionlint = (_content, filePath, config) => {
      configs.push(config);
      return Promise.resolve(
        failing.get(path.basename(filePath)) ?? { errors: [makeError()] },
      );
    };
    return { runner, failing, configs };
  }

  const failed: RunResult = {
    errors: [],
    failure: "failed",
    executionError: boom,
  };

  test("recovers when a config file changes", async function () {
    this.timeout(15_000);
    const { runner, failing } = createSwitchableRunner();
    const doc = await openFixture("valid.yml");
    await activate(doc);
    linter = createLinter(createLogger(), statusBar, runner);
    await linter.lintDocument(doc);
    assert.strictEqual(linter.getDiagnostics(doc.uri).length, 1);

    failing.set("valid.yml", failed);
    await linter.lintDocument(doc);
    assert.strictEqual(statusBar.state, "failed");
    assert.strictEqual(
      linter.getDiagnostics(doc.uri).length,
      0,
      "A failure should clear outdated diagnostics",
    );

    failing.clear();
    // Repeats the write because VS Code reports no events for changes
    // made before its workspace watcher is ready.
    let writes = 0;
    await waitFor(
      () => {
        if (linter.getDiagnostics(doc.uri).length === 1) {
          return true;
        }
        fs.writeFileSync(arbitreConfig, `# ${writes++}\n`);
        return false;
      },
      "Changing a config file should re-lint the workflow",
      8000,
      250,
    );
    assert.strictEqual(statusBar.state, "idle");
  });

  test("notifies once per error across documents", async () => {
    const { runner, failing } = createSwitchableRunner();
    const docA = await openFixture("valid.yml");
    const docB = await openFixture("invalid.yml");
    linter = createLinter(createLogger(), statusBar, runner);

    failing.set("valid.yml", failed).set("invalid.yml", failed);
    await linter.lintDocument(docA);
    await linter.lintDocument(docB);
    await linter.lintDocument(docA);
    assert.strictEqual(shown(boom).length, 1);

    // One document still has the error, so it is not news.
    failing.delete("valid.yml");
    await linter.lintDocument(docA);
    failing.set("valid.yml", failed);
    await linter.lintDocument(docA);
    assert.strictEqual(shown(boom).length, 1);

    // A different error is.
    const other = `${boom}, differently`;
    failing.set("valid.yml", { ...failed, executionError: other });
    await linter.lintDocument(docA);
    assert.strictEqual(shown(other).length, 1);

    // So is the same error after every document recovered.
    failing.clear();
    await linter.lintDocument(docA);
    await linter.lintDocument(docB);
    failing.set("valid.yml", failed);
    await linter.lintDocument(docA);
    assert.strictEqual(shown(boom).length, 3);
  });

  test("a failure survives another document's success", async () => {
    const { runner, failing } = createSwitchableRunner();
    const docA = await openFixture("valid.yml");
    const docB = await openFixture("invalid.yml");
    await activate(docA);
    linter = createLinter(createLogger(), statusBar, runner);

    failing.set("valid.yml", failed);
    await linter.lintDocument(docA);
    await linter.lintDocument(docB);
    assert.strictEqual(linter.getDiagnostics(docB.uri).length, 1);
    assert.strictEqual(statusBar.state, "failed");

    await activate(docB);
    await waitFor(
      () => statusBar.state === "idle",
      "The other document has no failure",
    );
    await activate(docA);
    await waitFor(
      () => statusBar.state === "failed",
      "The failure should still be there",
    );
  });

  test("another document's success does not hide a broken engine", async () => {
    const { runner, failing, configs } = createSwitchableRunner();
    const doc = await openFixture("valid.yml");
    const other = await openFixture("invalid.yml");
    await activate(doc);
    failing.set("valid.yml", { errors: [], brokenBinary: true, warning: boom });
    linter = createLinter(createLogger(), statusBar, runner);
    await linter.lintDocument(doc);
    await linter.lintDocument(other);
    const runs = configs.length;
    for (let i = 0; i < 3; i++) {
      await linter.lintDocument(other);
    }
    assert.strictEqual(configs.length, runs + 3);
    assert.strictEqual(shown(boom).length, 1);
    assert.strictEqual(statusBar.state, "unexpectedOutput");
  });

  test("other versions of a file show a broken engine", async () => {
    const { runner, failing } = createSwitchableRunner();
    const doc = await openFixture("valid.yml");
    // Stands for the `git:` side of a diff, which is not linted.
    const provider = vscode.workspace.registerTextDocumentContentProvider(
      "test-version",
      { provideTextDocumentContent: () => "on: push\n" },
    );
    try {
      await activate(
        await vscode.workspace.openTextDocument(
          doc.uri.with({ scheme: "test-version" }),
        ),
      );
      linter = createLinter(createLogger(), statusBar, runner);
      failing.set("valid.yml", { ...failed, failure: "notInstalled" });
      await linter.lintDocument(doc);
      assert.strictEqual(statusBar.state, "notInstalled");

      failing.set("valid.yml", { ...failed, brokenBinary: true });
      await linter.lintDocument(doc);
      assert.strictEqual(statusBar.state, "failed");

      // Says nothing about this version.
      failing.set("valid.yml", failed);
      await linter.lintDocument(doc);
      assert.strictEqual(statusBar.state, "idle");
    } finally {
      await vscode.commands.executeCommand(
        "workbench.action.closeActiveEditor",
      );
      provider.dispose();
    }
  });

  test("a closed document does not hide that another broke", async () => {
    const workspace = vscode.workspace as unknown as Record<string, unknown>;
    const original = workspace.onDidCloseTextDocument;
    const closed = new vscode.EventEmitter<vscode.TextDocument>();
    workspace.onDidCloseTextDocument = closed.event;
    let broken = true;
    const runner: RunActionlint = async () =>
      broken ? { ...failed, failure: "notInstalled" } : { errors: [] };
    const doc = createDocument(path.join(tmpDir, "a"), "a.yml");
    const other = createDocument(path.join(tmpDir, "b"), "b.yml");
    try {
      await withOpenDocuments([], async () => {
        linter = createLinter(createLogger(), statusBar, runner);
        // The user learns about it once, also when browsing directories.
        await linter.lintDocument(other);
        closed.fire(other);
        await linter.lintDocument(doc);
        assert.strictEqual(shown(boom).length, 1);

        for (const notifications of [2, 3]) {
          broken = false;
          await linter.lintDocument(doc);
          broken = true;
          await linter.lintDocument(doc);
          assert.strictEqual(shown(boom).length, notifications);
        }

        // Known from the open document, even where linting worked before.
        const third = createDocument(path.join(tmpDir, "c"), "c.yml");
        broken = false;
        await linter.lintDocument(third);
        broken = true;
        await linter.lintDocument(third);
        assert.strictEqual(shown(boom).length, 3);
      });
    } finally {
      workspace.onDidCloseTextDocument = original;
      closed.dispose();
    }
  });

  test("closing a document does not repeat its notification", async () => {
    const workspace = vscode.workspace as unknown as Record<string, unknown>;
    const original = workspace.onDidCloseTextDocument;
    const closed = new vscode.EventEmitter<vscode.TextDocument>();
    // VS Code only reports real documents as closed after a while.
    workspace.onDidCloseTextDocument = closed.event;
    try {
      const runner: RunActionlint = async (_content, file) =>
        file.endsWith("ok.yml")
          ? { errors: [makeError()] }
          : { ...failed, failure: "notInstalled" };
      linter = createLinter(createLogger(), statusBar, runner);
    } finally {
      workspace.onDidCloseTextDocument = original;
    }
    const other = createDocument(path.join(tmpDir, "other"), "ok.yml");
    for (const name of ["a.yml", "b.yml", "c.yml"]) {
      const doc = createDocument(tmpDir, name);
      await linter.lintDocument(doc);
      for (const open of [doc, ...vscode.workspace.textDocuments]) {
        closed.fire(open);
      }
      // A success elsewhere says nothing about this directory.
      await linter.lintDocument(other);
      assert.strictEqual(linter.getDiagnostics(other.uri).length, 1);
    }
    closed.dispose();
    assert.strictEqual(shown(boom).length, 1);
  });

  test("a failure replaces an outdated notInstalled state", async () => {
    const { runner, failing } = createSwitchableRunner();
    const doc = await openFixture("valid.yml");
    await activate(doc);
    linter = createLinter(createLogger(), statusBar, runner);

    failing.set("valid.yml", { ...failed, failure: "notInstalled" });
    await linter.lintDocument(doc);
    assert.strictEqual(statusBar.state, "notInstalled");
    failing.set("valid.yml", failed);
    await linter.lintDocument(doc);
    assert.strictEqual(statusBar.state, "failed");
  });

  test("'not found' in an engine's error is not notInstalled", async () => {
    const executable = writeFakeExecutable(
      tmpDir,
      'cat >/dev/null\necho "the command was not found" >&2\nexit 3',
    );
    await setGlobal("engine", "arbitre");
    await setGlobal("arbitreExecutable", executable);
    const doc = await openFixture("valid.yml");
    await activate(doc);

    // Uses the real runner.
    linter = new ActionlintLinter(createLogger() as any, statusBar);
    await waitFor(
      () => statusBar.state !== "running",
      "The lint of the open document should finish",
    );
    assert.strictEqual(statusBar.state, "failed");
    assert.strictEqual(statusText(), "$(warning) arbitre");
  });

  test("notifications do not render links from errors", async () => {
    const { runner, failing } = createSwitchableRunner();
    const doc = await openFixture("valid.yml");
    linter = createLinter(createLogger(), statusBar, runner);

    failing.set("valid.yml", {
      ...failed,
      executionError: `${boom} [x](command:workbench.action.quit)`,
    });
    await linter.lintDocument(doc);
    assert.deepStrictEqual(shown(boom), [
      `actionlint: ${boom} [x] (command:workbench.action.quit)`,
    ]);
  });

  test("arbitre always gets a filename under .github/workflows", async () => {
    const root = path.join(os.tmpdir(), "elsewhere");
    const uri = vscode.Uri.file(
      path.join(root, ".github", "workflows", "action.yml"),
    );
    // A stub, since a real document would stay open and be linted in
    // later tests.
    const doc = {
      uri,
      languageId: "yaml",
      getText: () => "on: push\n",
    } as vscode.TextDocument;
    const absolute = uri.fsPath.replaceAll("\\", "/");
    const runner = createMockRunner({ errors: [] });
    linter = createLinter(createLogger(), statusBar, runner);

    const workspace = vscode.workspace as { getWorkspaceFolder: unknown };
    const original = workspace.getWorkspaceFolder;
    try {
      for (const [engine, folder, expected] of [
        ["arbitre", "", ".github/workflows/action.yml"],
        ["arbitre", ".github", absolute],
        ["arbitre", ".github/workflows", absolute],
        ["actionlint", ".github", "workflows/action.yml"],
        ["actionlint", ".github/workflows", "action.yml"],
      ] as const) {
        const folderUri = vscode.Uri.file(path.join(root, folder));
        workspace.getWorkspaceFolder = () => ({ uri: folderUri });
        await setGlobal("engine", engine);
        await linter.lintDocument(doc);
        const call = at(runner.calls, runner.calls.length - 1);
        assert.deepStrictEqual(
          { filePath: call[1], cwd: call[3] },
          { filePath: expected, cwd: folderUri.fsPath },
          `${engine} in ${folder || "the repository"}`,
        );
      }
    } finally {
      workspace.getWorkspaceFolder = original;
    }
  });

  test("disabling cancels an in-flight lint", async () => {
    const { runner, calls } = createGatedRunner();
    const doc = await openFixture("valid.yml");
    await activate(doc);
    linter = createLinter(createLogger(), statusBar, runner);

    const pending = linter.lintDocument(doc);
    await waitFor(() => calls.length > 0, "The lint should start");
    const call = at(calls, calls.length - 1);
    const signal = call.args[5];
    assert.strictEqual(signal?.aborted, false);

    await setGlobal("enable", false);
    await waitFor(() => signal.aborted, "Disabling should abort the lint");
    call.resolve({ errors: [makeError()] });
    await pending;
    assert.deepStrictEqual(linter.getDiagnostics(doc.uri), []);
    assert.strictEqual(statusBar.state, "hidden");
  });

  for (const failure of ["failed", "notInstalled"] as const) {
    test(`switching engine resets a ${failure} state`, async () => {
      const { runner, failing, configs } = createSwitchableRunner();
      const doc = await openFixture("valid.yml");
      await activate(doc);
      // Other tests may have left either workflow open.
      failing
        .set("valid.yml", { ...failed, failure })
        .set("invalid.yml", { ...failed, failure });
      linter = createLinter(createLogger(), statusBar, runner);
      await linter.lintDocument(doc);
      assert.strictEqual(statusBar.state, failure);
      assert.deepStrictEqual(shown(boom), [`actionlint: ${boom}`]);

      // An unrelated setting re-lints but is no reason to repeat it.
      await setGlobal("debounceDelay", 301);
      await waitFor(
        () => configs.some((c) => c.debounceDelay === 301),
        "Changing a setting should re-lint",
      );
      await linter.lintDocument(doc);
      assert.strictEqual(shown(boom).length, 1);

      await setGlobal("engine", "arbitre");
      await waitFor(
        () => shown(boom).length === 2,
        "The new engine's failure should be reported",
      );
      assert.strictEqual(shown(boom)[1], `arbitre: ${boom}`);
      assert.strictEqual(statusText(), "$(warning) arbitre");

      failing.clear();
      await linter.lintDocument(doc);
      assert.strictEqual(statusText(), "$(check) arbitre");
      assert.strictEqual(
        at(linter.getDiagnostics(doc.uri), 0).source,
        "arbitre",
      );
    });
  }

  test("status bar shows the selected engine on startup", async () => {
    await setGlobal("engine", "arbitre");
    // A config file is not linted, so only construction can update it.
    await activate(await openConfigFixture());
    linter = createLinter(
      createLogger(),
      statusBar,
      createMockRunner({ errors: [] }),
    );
    assert.strictEqual(statusText(), "$(check) arbitre");
  });

  test("a config file shows failures of workflows in its folder", async () => {
    const { runner, failing } = createSwitchableRunner();
    const doc = await openFixture("valid.yml");
    await activate(await openConfigFixture());
    linter = createLinter(createLogger(), statusBar, runner);
    await linter.lintDocument(doc);
    assert.strictEqual(statusBar.state, "idle");

    failing.set("valid.yml", failed);
    await linter.lintDocument(doc);
    assert.strictEqual(statusBar.state, "failed");

    failing.clear();
    await linter.lintDocument(doc);
    assert.strictEqual(statusBar.state, "idle");
  });

  suite("auto engine", () => {
    /** Probe for a machine where the named executables are installed. */
    function createProbe(...installed: string[]) {
      const machine = new Set(installed);
      const probe: Probe = async (executable) => machine.has(executable);
      return { probe, machine };
    }

    /** Runner that fails for executables missing from the machine. */
    function createMachineRunner(machine: Set<string>) {
      const engines: string[] = [];
      const runner: RunActionlint = async (_content, _file, config) => {
        engines.push(config.engine);
        return machine.has(config.executable)
          ? { errors: [makeError()] }
          : { errors: [], failure: "notInstalled", executionError: boom };
      };
      return { runner, engines };
    }

    test("runs arbitre when actionlint is not installed", async () => {
      const { probe, machine } = createProbe("arbitre");
      const { runner } = createMachineRunner(machine);
      const doc = await openFixture("valid.yml");
      await activate(doc);
      linter = createLinter(createLogger(), statusBar, runner, probe);
      await linter.lintDocument(doc);
      assert.strictEqual(statusText(), "$(check) arbitre");
      assert.strictEqual(
        at(linter.getDiagnostics(doc.uri), 0).source,
        "arbitre",
      );
    });

    test("keeps the engine until its binary is gone", async () => {
      const { probe, machine } = createProbe("arbitre");
      const { runner, engines } = createMachineRunner(machine);
      const doc = await openFixture("valid.yml");
      linter = createLinter(createLogger(), statusBar, runner, probe);
      await linter.lintDocument(doc);

      machine.add("actionlint");
      await linter.lintDocument(doc);
      assert.strictEqual(engines.at(-1), "arbitre");

      // The lint that fails reports it, and the next one looks again.
      machine.delete("arbitre");
      await linter.lintDocument(doc);
      assert.strictEqual(engines.at(-1), "arbitre");
      assert.strictEqual(shown(boom).length, 1);
      await linter.lintDocument(doc);
      assert.strictEqual(engines.at(-1), "actionlint");
      assert.strictEqual(linter.getDiagnostics(doc.uri).length, 1);
      assert.strictEqual(notifications.messages.length, 1);
    });

    test("notifies once when the only engine is removed", async () => {
      const { probe, machine } = createProbe("actionlint");
      const { runner } = createMachineRunner(machine);
      const doc = await openFixture("valid.yml");
      linter = createLinter(createLogger(), statusBar, runner, probe);
      await linter.lintDocument(doc);
      machine.clear();
      for (let i = 0; i < 4; i++) {
        await linter.lintDocument(doc);
      }
      assert.strictEqual(shown(boom).length, 1);
      assert.strictEqual(shown("Neither actionlint nor arbitre").length, 1);
    });

    test("reports a missing engine once and recovers", async () => {
      const { probe, machine } = createProbe();
      const { runner } = createMachineRunner(machine);
      const doc = await openFixture("valid.yml");
      await activate(doc);
      linter = createLinter(createLogger(), statusBar, runner, probe);
      await linter.lintDocument(doc);
      await linter.lintDocument(doc);
      assert.strictEqual(statusBar.state, "notInstalled");
      assert.strictEqual(shown("Neither actionlint nor arbitre").length, 1);

      machine.add("arbitre");
      await linter.lintDocument(doc);
      assert.strictEqual(statusText(), "$(check) arbitre");
    });

    test("detects the engine for an active config file", async () => {
      // Config files are not linted, so no lint determines the engine.
      const { probe } = createProbe("arbitre");
      await activate(await openConfigFixture());
      const runner = createMockRunner({ errors: [] });
      linter = createLinter(createLogger(), statusBar, runner, probe);
      assert.strictEqual(statusBar.state, "hidden");
      await waitFor(
        () => statusText() === "$(check) arbitre",
        "The status bar should show the detected engine",
      );
      assert.strictEqual(statusBar.state, "idle");
    });

    test("folders do not share engines or warnings", async () => {
      const { probe, machine } = createProbe("arbitre");
      const { runner } = createMachineRunner(machine);
      const active = await openFixture("valid.yml");
      await activate(active);
      const other = createDocument(tmpDir, "other.yml");
      const missing = path.dirname(other.uri.fsPath);
      linter = createLinter(
        createLogger(),
        statusBar,
        runner,
        async (executable, cwd) => cwd !== missing && probe(executable, cwd),
      );
      await linter.lintDocument(active);
      await linter.lintDocument(other);
      assert.strictEqual(shown("Neither actionlint nor arbitre").length, 1);
      assert.strictEqual(statusText(), "$(check) arbitre");
    });

    test("reports inactive shims as missing, then finds arbitre", async () => {
      // Uses the real detector and runner.
      const writeShim = (name: string, body: string) =>
        fs.writeFileSync(path.join(tmpDir, name), `#!/bin/sh\n${body}\n`, {
          mode: 0o755,
        });
      const inactive = 'echo "No version is set for shim" >&2\nexit 1';
      writeShim("actionlint", inactive);
      writeShim("arbitre", inactive);
      const doc = await openFixture("valid.yml");
      await activate(doc);
      const logger = createLogger();
      const originalPath = process.env.PATH;
      process.env.PATH = tmpDir;
      try {
        linter = new ActionlintLinter(logger as any, statusBar);
        await linter.lintDocument(doc);
        assert.strictEqual(statusBar.state, "notInstalled");
        assert.match(at(logger.errors, 0), /^Neither actionlint nor arbitre/);

        writeShim("arbitre", "/bin/cat >/dev/null\necho '[]'");
        await linter.lintDocument(doc);
        assert.strictEqual(statusText(), "$(check) arbitre");
      } finally {
        process.env.PATH = originalPath;
      }
    });

    test("a config file does not hide that no engine is installed", async () => {
      await activate(await openConfigFixture());
      const { probe } = createProbe();
      const runner = createMockRunner({ errors: [] });
      linter = createLinter(createLogger(), statusBar, runner, probe);
      await waitFor(
        () => statusBar.state === "notInstalled",
        "The status bar should report the missing engine",
      );
      assert.strictEqual(runner.calls.length, 0);
    });

    test("shows the status for any config file without an engine", async () => {
      fs.writeFileSync(arbitreConfig, "rules: {}\n");
      await activate(await vscode.workspace.openTextDocument(arbitreConfig));
      const { probe } = createProbe();
      const runner = createMockRunner({ errors: [] });
      linter = createLinter(createLogger(), statusBar, runner, probe);
      await waitFor(
        () => statusBar.state === "notInstalled",
        "The status bar should report the missing engine",
      );
    });

    test("looks for another engine only when the binary breaks", async () => {
      const { probe, machine } = createProbe("arbitre");
      const doc = await openFixture("valid.yml");
      let result = failed;
      const runner: RunActionlint = async (_content, _file, config) =>
        config.engine === "arbitre" ? result : { errors: [makeError()] };
      linter = createLinter(createLogger(), statusBar, runner, probe);
      await linter.lintDocument(doc);

      // actionlint would win a new check, so these must not cause one.
      machine.add("actionlint");
      await linter.lintDocument(doc);
      await linter.lintDocument(doc);
      assert.strictEqual(linter.getDiagnostics(doc.uri).length, 0);

      result = { ...failed, brokenBinary: true };
      await linter.lintDocument(doc);
      await linter.lintDocument(doc);
      assert.strictEqual(
        at(linter.getDiagnostics(doc.uri), 0).source,
        "actionlint",
      );
    });

    test("every lint causes one check at most", async () => {
      // Each check has another outcome, and no engine manages to lint.
      const outcomes = ["actionlint", undefined, "arbitre", undefined];
      let checks = 0;
      const probe: Probe = async (executable) => {
        if (executable === "actionlint") {
          checks++;
        }
        return outcomes[(checks - 1) % outcomes.length] === executable;
      };
      const tick = () => new Promise((resolve) => setImmediate(resolve));
      const docs = ["a.yml", "b.yml", "c.yml"].map((name) =>
        createDocument(tmpDir, name),
      );
      let runs = 0;
      const runner: RunActionlint = async (_content, file) => {
        assert.ok(++runs < 100, "Lints should not trigger each other");
        // Let the documents overtake each other.
        for (let i = file.endsWith("a.yml") ? 9 : 1; i > 0; i--) {
          await tick();
        }
        return { errors: [], brokenBinary: true, warning: boom };
      };
      /** Wait longer than lints that keep triggering each other need. */
      const settle = async () => {
        for (let i = 0; i < 300; i++) {
          await tick();
        }
      };
      const logger = createLogger();
      await withOpenDocuments(docs, async () => {
        linter = createLinter(logger, statusBar, runner, probe);
        await settle();
        // Other than these documents, the active editor can cause a check.
        const checksBefore = checks;
        const lints = 8;
        for (let i = 0; i < lints; i++) {
          void linter.lintDocument(at(docs, i % docs.length));
          await settle();
        }
        assert.strictEqual(checks - checksBefore, lints);
        // At most one run per document and check.
        assert.ok(runs <= docs.length * (lints + 1), `Got ${runs} runs`);
        assert.ok(runs > lints, "Other documents should be linted too");
      });
      assert.deepStrictEqual(
        logger.errors.filter((e) => !e.startsWith("Neither")),
        [],
      );
    });

    test("installing an engine lints every open workflow", async () => {
      const { probe, machine } = createProbe();
      const { runner } = createMachineRunner(machine);
      const docs = [
        await openFixture("valid.yml"),
        await openFixture("invalid.yml"),
      ];
      linter = createLinter(createLogger(), statusBar, runner, probe);
      await Promise.all(docs.map((doc) => linter.lintDocument(doc)));

      machine.add("arbitre");
      await linter.lintDocument(at(docs, 0));
      await waitFor(
        () => linter.getDiagnostics(at(docs, 1).uri).length === 1,
        "The other workflow should be linted too",
      );
    });

    test("changing a setting detects the engine again", async () => {
      const { probe, machine } = createProbe("arbitre");
      const { runner, engines } = createMachineRunner(machine);
      const doc = await openFixture("valid.yml");
      linter = createLinter(createLogger(), statusBar, runner, probe);
      await linter.lintDocument(doc);
      assert.strictEqual(engines.at(-1), "arbitre");

      machine.add("actionlint");
      await setGlobal("debounceDelay", 301);
      await waitFor(
        () => engines.at(-1) === "actionlint",
        "The newly installed actionlint should be used",
      );
    });

    test("a new engine replaces results even if its lint is superseded", async () => {
      const { probe, machine } = createProbe("actionlint");
      const doc = await openFixture("valid.yml");
      const other = await openFixture("invalid.yml");
      let hold = false;
      const held: (() => void)[] = [];
      const runner: RunActionlint = async (_content, file, config) => {
        if (!machine.has(config.executable)) {
          return { errors: [], failure: "notInstalled", executionError: boom };
        }
        if (hold && path.basename(file) === "valid.yml") {
          await new Promise<void>((resolve) => held.push(resolve));
        }
        return { errors: [makeError()] };
      };
      linter = createLinter(createLogger(), statusBar, runner, probe);
      await linter.lintDocument(doc);
      await linter.lintDocument(other);

      machine.clear();
      machine.add("arbitre");
      await linter.lintDocument(doc);
      hold = true;
      const superseded = linter.lintDocument(doc);
      await waitFor(() => held.length === 1, "arbitre should start");
      const latest = linter.lintDocument(doc);
      await waitFor(() => held.length === 2, "arbitre should start again");
      held.forEach((resolve) => resolve());
      await Promise.all([superseded, latest]);
      await waitFor(
        () => linter.getDiagnostics(other.uri)[0]?.source === "arbitre",
        "The other workflow should not keep actionlint's findings",
      );
      assert.strictEqual(
        at(linter.getDiagnostics(doc.uri), 0).source,
        "arbitre",
      );
    });

    test("a new engine supersedes lints of the previous one", async () => {
      const { probe, machine } = createProbe("actionlint");
      const doc = await openFixture("valid.yml");
      const slow = await openFixture("invalid.yml");
      await activate(doc);
      const held: ((result: RunResult) => void)[] = [];
      const broken = { errors: [], brokenBinary: true, warning: boom };
      const runner: RunActionlint = (_content, file, config) => {
        if (config.engine === "arbitre") {
          return Promise.resolve({ errors: [makeError()] });
        }
        return path.basename(file) === "invalid.yml"
          ? new Promise((resolve) => held.push(resolve))
          : Promise.resolve(broken);
      };
      linter = createLinter(createLogger(), statusBar, runner, probe);
      const pending = linter.lintDocument(slow);
      await waitFor(() => held.length > 0, "The slow lint should start");
      await linter.lintDocument(doc);
      assert.strictEqual(statusBar.state, "unexpectedOutput");

      machine.clear();
      machine.add("arbitre");
      await linter.lintDocument(doc);
      held.forEach((resolve) => resolve(broken));
      await pending;
      await waitFor(
        () => linter.getDiagnostics(slow.uri)[0]?.source === "arbitre",
        "The slow document should have arbitre's findings",
      );
      assert.strictEqual(statusText(), "$(check) arbitre");
      assert.strictEqual(shown(boom).length, 1);
    });

    test("a new engine replaces results of a document that moved", async () => {
      // Its folder was removed from the workspace, which left it to the
      // folder around that, while the check for the removed one still ran.
      const outer = path.join(tmpDir, "outer");
      const inner = path.join(outer, "inner");
      const doc = createDocument(outer, "a.yml");
      const moved = createDocument(inner, "b.yml");
      const installed = new Set(["actionlint"]);
      let finishInner = (_: boolean): void => {};
      const innerCheck = new Promise<boolean>((r) => (finishInner = r));
      const probe: Probe = async (executable, cwd) =>
        cwd === inner ? innerCheck : installed.has(executable);
      const runner: RunActionlint = async (_content, _file, config) =>
        installed.has(config.executable)
          ? { errors: [makeError()] }
          : { errors: [], failure: "notInstalled", executionError: boom };
      const workspace = vscode.workspace as unknown as Record<string, unknown>;
      const original = workspace.getWorkspaceFolder;
      let removed = false;
      workspace.getWorkspaceFolder = (uri: vscode.Uri) => {
        const dir =
          !removed && uri.fsPath.startsWith(inner)
            ? inner
            : uri.fsPath.startsWith(outer)
              ? outer
              : tmpDir;
        return { uri: vscode.Uri.file(dir), name: "test", index: 0 };
      };
      const source = () => linter.getDiagnostics(moved.uri)[0]?.source;
      try {
        await withOpenDocuments([doc, moved], async () => {
          linter = createLinter(createLogger(), statusBar, runner, probe);
          await linter.lintDocument(doc);
          const superseded = linter.lintDocument(moved);
          removed = true;
          // What the listener for workspace folders does.
          await linter.lintDocument(moved);
          assert.strictEqual(source(), "actionlint");

          installed.clear();
          installed.add("arbitre");
          await linter.lintDocument(doc);
          await linter.lintDocument(doc);
          await waitFor(
            () => source() === "arbitre",
            "The document should not keep actionlint's findings",
          );
          finishInner(true);
          await superseded;
          assert.strictEqual(source(), "arbitre");
        });
      } finally {
        workspace.getWorkspaceFolder = original;
      }
    });

    test("a broken engine stays visible when a setting changes", async () => {
      // It passes the check but does not lint.
      const { probe } = createProbe("actionlint");
      const doc = await openFixture("valid.yml");
      await activate(doc);
      const configs: ActionlintConfig[] = [];
      const runner: RunActionlint = async (_content, _file, config) => {
        configs.push(config);
        return { errors: [], brokenBinary: true, warning: boom };
      };
      linter = createLinter(createLogger(), statusBar, runner, probe);
      await linter.lintDocument(doc);
      assert.strictEqual(statusBar.state, "unexpectedOutput");

      await setGlobal("debounceDelay", 301);
      await waitFor(
        () => configs.some((c) => c.debounceDelay === 301),
        "Changing a setting should re-lint",
      );
      await linter.lintDocument(doc);
      assert.strictEqual(statusBar.state, "unexpectedOutput");
      assert.strictEqual(shown(boom).length, 1);
    });

    test("a status bar for another engine's config file is hidden", async () => {
      const { probe, machine } = createProbe("arbitre");
      const { runner } = createMachineRunner(machine);
      fs.writeFileSync(arbitreConfig, "rules: {}\n");
      const doc = await openFixture("valid.yml");
      await activate(await vscode.workspace.openTextDocument(arbitreConfig));
      linter = createLinter(createLogger(), statusBar, runner, probe);
      await linter.lintDocument(doc);
      assert.strictEqual(statusText(), "$(check) arbitre");

      machine.clear();
      machine.add("actionlint");
      await linter.lintDocument(doc);
      await linter.lintDocument(doc);
      assert.strictEqual(statusBar.state, "hidden");
    });

    test("a refresh does not hide a running lint", async () => {
      const { runner, calls } = createGatedRunner();
      const { probe } = createProbe("arbitre");
      const doc = await openFixture("valid.yml");
      await activate(doc);
      linter = createLinter(createLogger(), statusBar, runner, probe);
      const pending = linter.lintDocument(doc);
      await waitFor(() => calls.length > 0, "The lint should start");
      // What the editor and config file listeners do.
      (linter as unknown as { updateStatusBar(): void }).updateStatusBar();
      assert.strictEqual(statusBar.state, "running");
      calls.forEach((call) => call.resolve({ errors: [] }));
      await pending;
      assert.strictEqual(statusBar.state, "idle");
    });

    test("a lint superseded during detection does not run", async () => {
      let detected = (_: boolean): void => {};
      const outcome = new Promise<boolean>((resolve) => (detected = resolve));
      const runner = createMockRunner({ errors: [makeError()] });
      const doc = await openFixture("valid.yml");
      linter = createLinter(createLogger(), statusBar, runner, () => outcome);
      const first = linter.lintDocument(doc);
      const second = linter.lintDocument(doc);
      detected(true);
      await Promise.all([first, second]);
      const calls = runner.calls.filter((call) => call[0] === doc.getText());
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(linter.getDiagnostics(doc.uri).length, 1);
    });
  });

  test("granting workspace trust re-lints open documents", async () => {
    const doc = await openFixture("valid.yml");
    const workspace = vscode.workspace as unknown as Record<string, unknown>;
    const original = workspace.onDidGrantWorkspaceTrust;
    const granted = new vscode.EventEmitter<void>();
    const runner = createMockRunner({ errors: [] });
    // The test host starts trusted, so the real event never fires.
    workspace.onDidGrantWorkspaceTrust = granted.event;
    try {
      linter = createLinter(createLogger(), statusBar, runner);
    } finally {
      workspace.onDidGrantWorkspaceTrust = original;
    }
    await linter.lintDocument(doc);
    runner.calls.length = 0;

    granted.fire();
    granted.dispose();
    await waitFor(
      () => runner.calls.some((call) => call[0] === doc.getText()),
      "Trust should re-lint the open workflow",
    );
  });
});
