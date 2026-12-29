import * as assert from "assert";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import type { ActionlintError } from "../types";

/** Assert array element exists and return it. */
export function at<T>(arr: readonly T[], index: number): T {
  const val = arr[index];
  assert.ok(val !== undefined, `Expected element at index ${index}`);
  return val;
}

/** Wait for a given number of milliseconds. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Poll until a condition is met or a timeout is reached.
 * Throws if the condition is not met within the timeout.
 */
export async function waitFor(
  condition: () => boolean,
  message: string,
  timeoutMs = 2000,
  intervalMs = 10,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline) {
      assert.fail(`waitFor timed out: ${message}`);
    }
    await sleep(intervalMs);
  }
}

/** Create an ActionlintError with optional overrides. */
export function makeError(
  overrides: Partial<ActionlintError> = {},
): ActionlintError {
  return {
    message: "test error",
    filepath: ".github/workflows/ci.yml",
    line: 5,
    column: 3,
    end_column: 10,
    kind: "syntax-check",
    snippet: "  |  foo: bar\n  |  ^~~~",
    ...overrides,
  };
}

/** Write a sh script that stands in for a linter. Returns its path. */
export function writeFakeExecutable(dir: string, body: string): string {
  const file = path.join(dir, "fake-linter");
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
}

/**
 * Wait until VS Code has reported every earlier file change in the
 * workspace. Config file changes re-lint open documents, so a test that
 * restores one has to call this to not disturb the next test.
 */
export async function settleFileEvents(): Promise<void> {
  const folder = at(vscode.workspace.workspaceFolders ?? [], 0);
  const marker = path.join(folder.uri.fsPath, ".vscode", "settled");
  fs.mkdirSync(path.dirname(marker), { recursive: true });

  const watcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(folder, ".vscode/settled"),
  );
  let settled = false;
  watcher.onDidCreate(() => (settled = true));
  watcher.onDidChange(() => (settled = true));
  try {
    let writes = 0;
    await waitFor(
      () => {
        if (!settled) {
          fs.writeFileSync(marker, `${writes++}`);
        }
        return settled;
      },
      "File events should arrive",
      4000,
      100,
    );
  } finally {
    watcher.dispose();
    fs.rmSync(marker, { force: true });
  }
}

type MessageFunction =
  | "showErrorMessage"
  | "showWarningMessage"
  | "showInformationMessage";

/**
 * Record notifications instead of showing them. The extension under
 * development runs in the same host and shares `vscode.window`, so
 * filter by a text only the test uses.
 */
export function captureNotifications(): {
  messages: string[];
  /** Actions of each message. */
  actions: unknown[][];
  restore(): void;
} {
  const messages: string[] = [];
  const actions: unknown[][] = [];
  const names: MessageFunction[] = [
    "showErrorMessage",
    "showWarningMessage",
    "showInformationMessage",
  ];
  const window = vscode.window as unknown as Record<string, unknown>;
  const originals = names.map((name) => window[name]);
  for (const name of names) {
    window[name] = (message: string, ...items: unknown[]) => {
      messages.push(message);
      actions.push(items);
      return Promise.resolve(undefined);
    };
  }
  return {
    messages,
    actions,
    restore() {
      names.forEach((name, i) => {
        window[name] = originals[i];
      });
    },
  };
}

/** Minimal Logger stub that satisfies the Logger interface. */
export function createLogger() {
  const errors: string[] = [];
  return {
    errors,
    info(_msg: string) {},
    debug(_msg: string) {},
    error(msg: string) {
      errors.push(msg);
    },
    show() {},
    dispose() {},
  };
}
