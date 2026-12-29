import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { getConfig } from "./config";
import { EngineDetector } from "./engine-detector";
import { configFileNamesFor, ENGINES, notFoundMessage } from "./engines";
import { ActionlintLinter } from "./linter";
import { Logger } from "./logger";
import { StatusBar } from "./status-bar";
import type { ActionlintConfig } from "./types";
import { findConfigFile, showNotification, withoutLinks } from "./utils";

export function activate(context: vscode.ExtensionContext): void {
  const logger = new Logger();
  const statusBar = new StatusBar();
  const detector = new EngineDetector();

  // Register "show output" command used by status bar click.
  context.subscriptions.push(
    vscode.commands.registerCommand("actionlint.showOutput", () => {
      logger.show();
    }),
  );

  // Register "init config" command. Accepts an optional folder URI
  // string from status bar tooltip command links.
  context.subscriptions.push(
    vscode.commands.registerCommand(
      "actionlint.initConfig",
      (folderUri?: string) => initConfig(logger, detector, folderUri),
    ),
  );

  const linter = new ActionlintLinter(logger, statusBar, undefined, detector);

  context.subscriptions.push(logger);
  context.subscriptions.push(statusBar);
  context.subscriptions.push(linter);

  logger.info("actionlint extension activated");
}

/**
 * Run the selected engine's init command in a workspace folder to
 * create its config file in `.github/`. Opens the file after creation,
 * or opens the existing file if one is already present.
 *
 * The engine writes to the root of the Git repository. When that is
 * above the workspace folder, shows where the file was created instead.
 *
 * @param logger    Extension logger instance.
 * @param detector  Determines the engine for the folder.
 * @param folderUri Optional folder URI string (from tooltip command
 *                  links). When provided, the folder picker is
 *                  skipped.
 */
async function initConfig(
  logger: Logger,
  detector: EngineDetector,
  folderUri?: string,
): Promise<void> {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    vscode.window.showWarningMessage("actionlint: No workspace folder open.");
    return;
  }

  let folder: vscode.WorkspaceFolder | undefined;
  if (folderUri) {
    folder = folders.find((f) => f.uri.toString() === folderUri);
  }
  if (!folder) {
    folder =
      folders.length === 1
        ? folders[0]
        : await vscode.window.showWorkspaceFolderPick({
            placeHolder: "Select workspace folder for the linter config",
          });
  }
  if (!folder) {
    return;
  }

  const cwd = folder.uri.fsPath;
  const config = await resolveEngine(detector, cwd);
  const failure = await createConfig(logger, folder, config);
  if (!failure) {
    return;
  }
  if (config.detection?.found) {
    // The engine may be gone since it was chosen. Look for another one,
    // but report the failure if this one still runs.
    detector.invalidate(cwd);
    const next = await resolveEngine(detector, cwd);
    if (next.engine !== config.engine || !next.detection?.found) {
      (await createConfig(logger, folder, next))?.report();
      return;
    }
  }
  failure.report();
}

/** Determine the engine for a directory with the current settings. */
async function resolveEngine(
  detector: EngineDetector,
  cwd: string,
): Promise<ActionlintConfig> {
  // Settings that change during the check make its outcome obsolete.
  let config: ActionlintConfig | undefined;
  while (!config) {
    await detector.resolve(getConfig(), cwd);
    config = detector.latest(getConfig(), cwd);
  }
  return config;
}

/**
 * Open a folder's config file, after creating it with the given engine if
 * there is none. Returns the failure, not reported yet, when the engine's
 * init command fails.
 */
async function createConfig(
  logger: Logger,
  folder: vscode.WorkspaceFolder,
  config: ActionlintConfig,
): Promise<{ report(): void } | undefined> {
  const { executable } = config;
  const engine = ENGINES[config.engine];
  const ghDir = path.join(folder.uri.fsPath, ".github");

  const existing = findConfigFile(
    folder.uri.fsPath,
    configFileNamesFor(config),
  );
  if (existing) {
    const doc = await vscode.workspace.openTextDocument(existing.filePath);
    await vscode.window.showTextDocument(doc);
    return undefined;
  }

  if (config.detection?.found === false) {
    const msg = notFoundMessage(config);
    logger.error(msg);
    // Lints of open workflows can report the same check. With the same
    // text and action, only one notification stays visible.
    showNotification(logger, "error", `${engine.name}: ${msg}`);
    return undefined;
  }

  // Ensure .github/workflows/ exists — the engine requires
  // it to recognize a repo as using GitHub Actions.
  try {
    fs.mkdirSync(path.join(ghDir, "workflows"), {
      recursive: true,
    });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : String(error);
    logger.error(`Failed to create .github/workflows/: ${msg}`);
    vscode.window.showErrorMessage(
      withoutLinks(
        `${engine.name}: Failed to create .github/workflows/. ${msg}`,
      ),
    );
    return undefined;
  }

  let output: string;
  try {
    output = await new Promise<string>((resolve, reject) => {
      const proc = execFile(
        executable,
        engine.initArgs,
        { cwd: folder.uri.fsPath, timeout: 10_000 },
        (error, stdout) => {
          if (error) {
            reject(error);
          } else {
            resolve(stdout.trim());
          }
        },
      );
      // Wrappers can wait for input before they start the linter.
      proc.stdin?.on("error", () => {});
      proc.stdin?.end();
    });
  } catch (error: unknown) {
    const msg =
      error instanceof Error && "code" in error && error.code === "ENOENT"
        ? notFoundMessage(config)
        : error instanceof Error
          ? error.message
          : String(error);
    return {
      report() {
        logger.error(
          `Failed to run ${engine.name} ${engine.initArgs.join(" ")}: ${msg}`,
        );
        vscode.window.showErrorMessage(
          withoutLinks(`${engine.name}: Failed to initialize config. ${msg}`),
        );
      },
    };
  }

  const created = findConfigFile(folder.uri.fsPath, engine.configFileNames);
  if (created) {
    const doc = await vscode.workspace.openTextDocument(created.filePath);
    await vscode.window.showTextDocument(doc);
  } else {
    vscode.window.showInformationMessage(
      withoutLinks(
        `${engine.name}: ` +
          (output || "Config file created outside the workspace folder."),
      ),
    );
  }
  return undefined;
}
