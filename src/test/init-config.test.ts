import * as assert from "assert";
import { execFileSync, execSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import { getConfig } from "../config";
import {
  captureNotifications,
  settleFileEvents,
  sleep,
  waitFor,
  writeFakeExecutable,
} from "./helpers";

const fixturesDir = path.join(__dirname, "..", "..", "src", "test", "fixtures");
const ghDir = path.join(fixturesDir, ".github");
const configPath = path.join(ghDir, "actionlint.yaml");
const configBak = configPath + ".bak";
const workflowsDir = path.join(ghDir, "workflows");
const workflowsBak = workflowsDir + ".bak";
const fixtureGitDir = path.join(fixturesDir, ".git");

/** Get the first workspace folder URI string, or throw. */
function getFixtureFolderUri(): string {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    throw new Error("Need a workspace folder");
  }
  return folder.uri.toString();
}

/** Check whether the actionlint binary is available. */
function hasActionlint(): boolean {
  try {
    execFileSync(getConfig().executables.actionlint, ["--version"], {
      timeout: 5_000,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Initialize a temporary git repo in the fixture directory so
 * `actionlint -init-config` targets it as the git root instead
 * of the parent project repo.
 */
function initFixtureGitRepo(): void {
  execSync("git init", { cwd: fixturesDir, stdio: "ignore" });
}

/** Remove the temporary git repo from the fixture directory. */
function cleanupFixtureGitRepo(): void {
  if (fs.existsSync(fixtureGitDir)) {
    fs.rmSync(fixtureGitDir, { recursive: true, force: true });
  }
}

/**
 * Poll until an editor matching a path suffix is visible.
 * Checks the active editor first, then falls back to all
 * visible editors — in the test environment another panel
 * (e.g. the task runner) can steal active focus after
 * showTextDocument completes.
 */
async function waitForEditor(
  suffix: string,
  timeoutMs = 5000,
): Promise<vscode.TextEditor> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const active = vscode.window.activeTextEditor;
    if (active?.document.uri.fsPath.endsWith(suffix)) {
      return active;
    }
    for (const ve of vscode.window.visibleTextEditors) {
      if (ve.document.uri.fsPath.endsWith(suffix)) {
        return ve;
      }
    }
    await sleep(50);
  }
  const current = vscode.window.activeTextEditor;
  const visible = vscode.window.visibleTextEditors
    .map((e) => e.document.uri.fsPath)
    .join(", ");
  throw new assert.AssertionError({
    message:
      `Timed out waiting for editor with suffix "${suffix}". ` +
      `Active: ${current?.document.uri.fsPath ?? "(none)"}` +
      `, Visible: [${visible}]`,
  });
}

suite("initConfig — opens existing config", () => {
  test("opens existing config file without re-running init", async () => {
    // The fixture already has .github/actionlint.yaml.
    assert.ok(fs.existsSync(configPath), "Fixture config should exist");

    // Pass folderUri to avoid workspace picker ambiguity.
    await vscode.commands.executeCommand(
      "actionlint.initConfig",
      getFixtureFolderUri(),
    );

    const editor = await waitForEditor(path.join(".github", "actionlint.yaml"));
    assert.ok(
      editor.document.uri.fsPath.endsWith(
        path.join(".github", "actionlint.yaml"),
      ),
    );
  });
});

suite("initConfig — creates config", () => {
  const binaryAvailable = hasActionlint();

  setup(() => {
    if (fs.existsSync(configPath)) {
      fs.renameSync(configPath, configBak);
    }
    // Make the fixture dir its own git root so actionlint
    // -init-config creates the config here, not in the
    // parent project repo.
    initFixtureGitRepo();
  });

  teardown(async () => {
    cleanupFixtureGitRepo();
    if (fs.existsSync(configPath)) {
      fs.unlinkSync(configPath);
    }
    if (fs.existsSync(configBak)) {
      fs.renameSync(configBak, configPath);
    }
    await settleFileEvents();
  });

  test("creates config when none exists", async function () {
    if (!binaryAvailable) {
      return this.skip();
    }

    assert.ok(
      !fs.existsSync(configPath),
      "Config should not exist after rename",
    );

    await vscode.commands.executeCommand(
      "actionlint.initConfig",
      getFixtureFolderUri(),
    );
    await waitFor(
      () => fs.existsSync(configPath),
      "Config file should be created",
    );

    const editor = await waitForEditor(path.join(".github", "actionlint.yaml"));
    assert.ok(
      editor.document.uri.fsPath.endsWith(
        path.join(".github", "actionlint.yaml"),
      ),
    );
  });
});

suite("initConfig — creates workflows dir", () => {
  setup(() => {
    if (fs.existsSync(configPath)) {
      fs.renameSync(configPath, configBak);
    }
    if (fs.existsSync(workflowsDir)) {
      fs.renameSync(workflowsDir, workflowsBak);
    }
    initFixtureGitRepo();
  });

  teardown(async () => {
    cleanupFixtureGitRepo();
    if (fs.existsSync(configPath)) {
      fs.unlinkSync(configPath);
    }
    // Restore workflows dir.
    if (fs.existsSync(workflowsBak)) {
      // Remove the (possibly empty) recreated dir first.
      if (
        fs.existsSync(workflowsDir) &&
        fs.readdirSync(workflowsDir).length === 0
      ) {
        fs.rmdirSync(workflowsDir);
      }
      fs.renameSync(workflowsBak, workflowsDir);
    }
    // Restore config backup.
    if (fs.existsSync(configBak)) {
      fs.renameSync(configBak, configPath);
    }
    await settleFileEvents();
  });

  test("creates .github/workflows/ if missing", async function () {
    if (!hasActionlint()) {
      return this.skip();
    }

    assert.ok(
      !fs.existsSync(workflowsDir),
      "workflows/ should not exist after rename",
    );

    await vscode.commands.executeCommand(
      "actionlint.initConfig",
      getFixtureFolderUri(),
    );
    await waitFor(
      () => fs.existsSync(workflowsDir) && fs.existsSync(configPath),
      ".github/workflows/ and config file should be created",
    );
  });
});

suite("initConfig — error on bad executable", () => {
  const configSection = vscode.workspace.getConfiguration("actionlint");

  setup(async () => {
    if (fs.existsSync(configPath)) {
      fs.renameSync(configPath, configBak);
    }
    await configSection.update(
      "executable",
      "/nonexistent/actionlint",
      vscode.ConfigurationTarget.Global,
    );
  });

  teardown(async () => {
    await configSection.update(
      "executable",
      undefined,
      vscode.ConfigurationTarget.Global,
    );
    if (fs.existsSync(configBak)) {
      fs.renameSync(configBak, configPath);
    }
    await settleFileEvents();
  });

  test("does not create config with bad executable", async () => {
    assert.ok(
      !fs.existsSync(configPath),
      "Config should not exist after rename",
    );

    // executeCommand awaits the full initConfig handler, which
    // catches the spawn error and returns — no sleep needed.
    await vscode.commands.executeCommand(
      "actionlint.initConfig",
      getFixtureFolderUri(),
    );

    assert.ok(
      !fs.existsSync(configPath),
      "Config should NOT be created with bad executable",
    );
  });
});

suite("initConfig — arbitre", () => {
  const configSection = vscode.workspace.getConfiguration("actionlint");
  const arbitreConfig = path.join(ghDir, "arbitre.yaml");
  let notifications: ReturnType<typeof captureNotifications>;
  let tmpDir: string;

  /** Select a fake arbitre that records its arguments. */
  async function useFakeArbitre(body: string): Promise<string> {
    const executable = writeFakeExecutable(
      tmpDir,
      `echo "$@" >> "$0.args"\n${body}`,
    );
    await configSection.update(
      "engine",
      "arbitre",
      vscode.ConfigurationTarget.Global,
    );
    await configSection.update(
      "arbitreExecutable",
      executable,
      vscode.ConfigurationTarget.Global,
    );
    return `${executable}.args`;
  }

  setup(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "actionlint-test-"));
    notifications = captureNotifications();
  });

  teardown(async () => {
    notifications.restore();
    for (const key of ["engine", "arbitreExecutable"]) {
      await configSection.update(
        key,
        undefined,
        vscode.ConfigurationTarget.Global,
      );
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(arbitreConfig, { force: true });
    if (fs.existsSync(configBak)) {
      fs.renameSync(configBak, configPath);
    }
    await settleFileEvents();
  });

  test("opens an existing actionlint.yaml without running init", async () => {
    const argsFile = await useFakeArbitre("exit 1");
    await vscode.commands.executeCommand(
      "actionlint.initConfig",
      getFixtureFolderUri(),
    );
    await waitForEditor(path.join(".github", "actionlint.yaml"));
    // Linting also runs the fake, but never with this argument.
    const args = fs.existsSync(argsFile)
      ? fs.readFileSync(argsFile, "utf8")
      : "";
    assert.ok(!args.includes("--init-config"));
  });

  test("runs arbitre's init and opens the file it creates", async () => {
    fs.renameSync(configPath, configBak);
    await useFakeArbitre(
      '[ "$1" = --init-config ] && echo "rules: {}" > .github/arbitre.yaml',
    );
    await vscode.commands.executeCommand(
      "actionlint.initConfig",
      getFixtureFolderUri(),
    );
    await waitForEditor(path.join(".github", "arbitre.yaml"));
  });

  /**
   * Run `fn` with `auto`, and only the linters it writes on `PATH`. The
   * extension uses a fake actionlint at first, whose init fails.
   */
  async function withFakePath(
    fn: (tools: {
      write(name: string, body: string): void;
      remove(name: string): void;
      init(): Thenable<unknown>;
    }) => Promise<void>,
  ): Promise<void> {
    fs.renameSync(configPath, configBak);
    const write = (name: string, body: string) =>
      fs.writeFileSync(path.join(tmpDir, name), `#!/bin/sh\n${body}\n`, {
        mode: 0o755,
      });
    write(
      "actionlint",
      '[ "$1" != -init-config ] || { echo "init failed" >&2; exit 3; }',
    );
    const originalPath = process.env.PATH;
    process.env.PATH = [tmpDir, "/usr/bin", "/bin"].join(path.delimiter);
    const init = () =>
      vscode.commands.executeCommand(
        "actionlint.initConfig",
        getFixtureFolderUri(),
      );
    try {
      // Makes the extension forget the engine of earlier tests.
      for (const engine of ["arbitre", "auto"]) {
        await configSection.update(
          "engine",
          engine,
          vscode.ConfigurationTarget.Global,
        );
      }
      await init();
      assert.ok(
        notifications.messages.some((m) => m.includes("init failed")),
        `actionlint should be chosen: ${JSON.stringify(notifications.messages)}`,
      );
      notifications.messages.length = 0;
      notifications.actions.length = 0;
      await fn({
        write,
        remove: (name) => fs.rmSync(path.join(tmpDir, name)),
        init,
      });
    } finally {
      process.env.PATH = originalPath;
    }
  }

  test("auto keeps an engine that runs when its init fails", async () => {
    await withFakePath(async ({ write, init }) => {
      write("arbitre", `echo "$@" >> "$0.args"`);
      await init();
      assert.strictEqual(
        notifications.messages.filter((m) => m.includes("init failed")).length,
        1,
      );
      assert.ok(!fs.existsSync(path.join(tmpDir, "arbitre.args")));
    });
  });

  test("auto looks for another engine when the chosen one is gone", async () => {
    await withFakePath(async ({ write, remove, init }) => {
      remove("actionlint");
      write(
        "arbitre",
        // Reading stdin would hang if it stayed open.
        "cat >/dev/null\n" +
          '[ "$1" != --init-config ] || ' +
          'echo "rules: {}" > .github/arbitre.yaml',
      );
      await init();
      assert.ok(fs.existsSync(arbitreConfig));
    });
  });

  test("auto reports once that no engine is left", async () => {
    await vscode.workspace.openTextDocument(
      path.join(workflowsDir, "valid.yml"),
    );
    await withFakePath(async ({ remove, init }) => {
      remove("actionlint");
      await init();
      // Lints of open workflows can report it as well. VS Code only shows
      // one of several notifications with the same text and actions.
      const { messages, actions } = notifications;
      const reports = messages.flatMap((message, i) =>
        message.includes("Neither")
          ? [JSON.stringify([message, actions[i]])]
          : [],
      );
      assert.strictEqual(new Set(reports).size, 1, reports.join("\n"));
      assert.ok(!messages.some((m) => m.includes("Failed to initialize")));
    });
  });

  test("shows where a file above the workspace folder was created", async () => {
    fs.renameSync(configPath, configBak);
    const above = path.join(tmpDir, "arbitre.yaml");
    await useFakeArbitre(
      `[ "$1" = --init-config ] || exit 0\n` +
        `echo "rules: {}" > "${above}"\n` +
        `echo 'Config file was generated at "${above}"'`,
    );
    await vscode.commands.executeCommand(
      "actionlint.initConfig",
      getFixtureFolderUri(),
    );
    assert.ok(
      notifications.messages.includes(
        `arbitre: Config file was generated at "${above}"`,
      ),
      `Got: ${JSON.stringify(notifications.messages)}`,
    );
    assert.ok(!fs.existsSync(arbitreConfig));
    assert.ok(
      vscode.workspace.textDocuments.every((d) => d.uri.fsPath !== above),
      "Should not open files outside the workspace folder",
    );
  });

  test("reports arbitre's own error when init fails", async () => {
    fs.renameSync(configPath, configBak);
    await useFakeArbitre("echo 'no repository here' >&2\nexit 3");
    await vscode.commands.executeCommand(
      "actionlint.initConfig",
      getFixtureFolderUri(),
    );
    assert.ok(
      notifications.messages.some(
        (m) =>
          m.startsWith("arbitre: Failed to initialize config.") &&
          m.includes("no repository here"),
      ),
      `Got: ${JSON.stringify(notifications.messages)}`,
    );
  });
});
