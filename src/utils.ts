import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import type { Logger } from "./logger";

/**
 * Normalize Windows backslashes to forward slashes.
 * Used for consistent path separators in linter args
 * and regex-based path matching.
 */
export function normalizePath(filePath: string): string {
  return filePath.replace(/\\/g, "/");
}

/**
 * Checks whether a document is a GitHub Actions workflow file.
 * Matches YAML files whose path ends with
 * `.github/workflows/<name>.(yml|yaml)`.
 *
 * Accepts both "yaml" and "github-actions-workflow" language IDs
 * so the extension works regardless of whether the official
 * GitHub Actions extension is installed.
 */
export function isWorkflowFile(document: vscode.TextDocument): boolean {
  const lang = document.languageId;
  if (lang !== "yaml" && lang !== "github-actions-workflow") {
    return false;
  }
  const filePath = normalizePath(document.uri.fsPath);
  return /\.github\/workflows\/[^/]+\.(yml|yaml)$/.test(filePath);
}

/**
 * Checks whether a document is a config file with one of the given
 * basenames. Matches YAML files directly inside `.github/`.
 */
export function isConfigFile(
  document: vscode.TextDocument,
  names: readonly string[],
): boolean {
  if (document.languageId !== "yaml") {
    return false;
  }
  const filePath = normalizePath(document.uri.fsPath);
  const match = /\.github\/([^/]+)$/.exec(filePath);
  return match !== null && names.includes(match[1]!);
}

/**
 * Glob pattern for VS Code file system watchers. Covers the config
 * files of every engine.
 */
export const CONFIG_FILE_GLOB =
  "**/.github/{arbitre,jactionlint,actionlint}.{yaml,yml}";

/**
 * Find an existing config file in a workspace folder's `.github/`,
 * trying the given basenames in order.
 * Returns the full path and basename, or undefined if not found.
 */
export function findConfigFile(
  workspaceRoot: string,
  names: readonly string[],
): { filePath: string; baseName: string } | undefined {
  const dir = path.join(workspaceRoot, ".github");
  for (const name of names) {
    const file = path.join(dir, name);
    if (fs.existsSync(file)) {
      return { filePath: file, baseName: name };
    }
  }
  return undefined;
}

/**
 * Break Markdown link syntax in notification text. Notifications turn
 * `[label](command:id)` into a clickable command, and linter output can
 * quote arbitrary text from workspace files.
 */
export function withoutLinks(text: string): string {
  return text.replaceAll("](", "] (");
}

/**
 * Show an error or warning with a "Show Output" action. VS Code replaces a
 * visible notification with the same text and actions.
 */
export function showNotification(
  logger: Pick<Logger, "show">,
  level: "error" | "warning",
  message: string,
): void {
  const show =
    level === "error"
      ? vscode.window.showErrorMessage
      : vscode.window.showWarningMessage;
  void Promise.resolve(show(withoutLinks(message), "Show Output")).then(
    (choice) => {
      if (choice === "Show Output") {
        logger.show();
      }
    },
    () => {},
  );
}

/**
 * Returns a debounced version of `fn`. Pending invocations are
 * cancelled when called again within the delay window.
 */
export function debounce<T extends (...args: any[]) => void>(
  fn: T,
  delayMs: number,
): T & { cancel(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;

  const debounced = (...args: any[]) => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      timer = undefined;
      fn(...args);
    }, delayMs);
  };

  debounced.cancel = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  return debounced as T & { cancel(): void };
}
