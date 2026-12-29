import * as path from "node:path";
import * as vscode from "vscode";
import { CancellableTask } from "./cancellable-task";
import { getConfig } from "./config";
import { toDiagnostics } from "./diagnostics";
import { EngineDetector } from "./engine-detector";
import {
  configFileNamesFor,
  ENGINES,
  notFoundMessage,
  type Engine,
} from "./engines";
import type { Logger } from "./logger";
import { runActionlint, type RunResult } from "./runner";
import type { StatusBar, WorkspaceConfigStatus } from "./status-bar";
import type {
  ActionlintConfig,
  ActionlintSettings,
  EngineDetection,
  RunActionlint,
} from "./types";
import {
  CONFIG_FILE_GLOB,
  debounce,
  findConfigFile,
  isConfigFile,
  isWorkflowFile,
  normalizePath,
  withoutLinks,
} from "./utils";

/** Debounced function type with cancel capability. */
type DebouncedFn = ((doc: vscode.TextDocument) => void) & { cancel(): void };

/** Per-document state: lint task, debounce function and failure. */
type DocState = {
  task: CancellableTask;
  debounce?: DebouncedFn;
  /** Set when the engine failed on the latest lint. */
  failure?: { message: string; cwd: string };
};

/** A completed run of the engine for a document. */
type Run = {
  config: ActionlintConfig;
  cwd: string;
  filePath: string;
  content: string;
  result: RunResult;
  elapsed: number;
  /** Whether the engine was replaced because it did not run. */
  replaced: boolean;
};

/** Whether the engine did not run, as opposed to failing to lint. */
function isBinaryProblem(result: RunResult): boolean {
  return (
    result.failure === "notInstalled" ||
    result.brokenBinary === true ||
    result.warning !== undefined
  );
}

/** Basenames of the config files that any engine reads. */
const ALL_CONFIG_FILE_NAMES = configFileNamesFor();

/**
 * Workspace folder of a document. Other versions of a file, such as the
 * `git:` side of a diff, belong to the folder of the file.
 */
function workspaceFolderOf(
  document: vscode.TextDocument,
): vscode.WorkspaceFolder | undefined {
  return vscode.workspace.getWorkspaceFolder(
    vscode.Uri.file(document.uri.fsPath),
  );
}

/** Directory to run the engine in for a document. */
function workingDirectory(
  document: vscode.TextDocument,
  folder = workspaceFolderOf(document),
): string {
  return folder?.uri.fsPath ?? path.dirname(document.uri.fsPath);
}

/**
 * Core linting orchestration. Manages event listeners, invokes
 * the selected engine, and updates diagnostics and status bar.
 */
export class ActionlintLinter implements vscode.Disposable {
  private readonly diagnostics: vscode.DiagnosticCollection;
  private readonly logger: Logger;
  private readonly statusBar: StatusBar;
  private readonly runner: RunActionlint;
  private readonly detector: EngineDetector;

  /**
   * Per-document state: cancellable lint task, optional debounce
   * function, and latest failure. Keyed by document URI string.
   */
  private docs = new Map<string, DocState>();

  /**
   * Disposables for trigger-specific listeners (save/change).
   * Rebuilt when configuration changes.
   */
  private triggerDisposables: vscode.Disposable[] = [];

  /** Permanent disposables (config change, close, open). */
  private permanentDisposables: vscode.Disposable[] = [];

  /** Set to true after dispose() is called. */
  private disposed = false;

  /** Cached per-folder config status. */
  private _configStatusCache?: WorkspaceConfigStatus[];

  /**
   * Problems with the engine's binary by working directory, since
   * directories can use different engines and versions.
   */
  private binaryWarnings = new Map<
    string,
    {
      kind: "notInstalled" | "unexpectedOutput";
      message: string;
      detection?: EngineDetection;
    }
  >();

  /** Settings that warnings and failures belong to. */
  private effective: Pick<ActionlintSettings, "engine" | "executables">;

  constructor(
    logger: Logger,
    statusBar: StatusBar,
    runner: RunActionlint = runActionlint,
    detector: EngineDetector = new EngineDetector(),
  ) {
    this.logger = logger;
    this.statusBar = statusBar;
    this.runner = runner;
    this.detector = detector;
    this.diagnostics =
      vscode.languages.createDiagnosticCollection("actionlint");
    this.effective = getConfig();

    this.updateStatusBarForEditor(vscode.window.activeTextEditor);
    this.registerPermanentListeners();
    this.registerTriggerListeners();
    this.lintOpenDocuments();
  }

  private registerPermanentListeners(): void {
    this.permanentDisposables.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration("actionlint")) {
          this.logger.debug("Configuration changed, re-registering listeners");
          this.applyConfigChange();
        }
      }),
    );

    // Trust changes which scopes restricted settings are read from.
    this.permanentDisposables.push(
      vscode.workspace.onDidGrantWorkspaceTrust(() => {
        this.logger.debug("Workspace trusted, re-registering listeners");
        this.applyConfigChange();
      }),
    );

    this.permanentDisposables.push(
      vscode.workspace.onDidCloseTextDocument((doc) => {
        const key = doc.uri.toString();
        this.diagnostics.delete(doc.uri);
        this.cleanupDocument(key);
        // An active config file may have shown this document's failure.
        this.updateStatusBarForEditor(vscode.window.activeTextEditor);
      }),
    );

    this.permanentDisposables.push(
      vscode.workspace.onDidOpenTextDocument((doc) => {
        this.lintDocument(doc);
      }),
    );

    this.permanentDisposables.push(
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        this.updateStatusBarForEditor(editor);
      }),
    );

    // Watch for config file changes to invalidate the cache and
    // re-lint, since the config affects the findings.
    const configWatcher =
      vscode.workspace.createFileSystemWatcher(CONFIG_FILE_GLOB);
    const onConfigFileEvent = () => {
      this.invalidateConfigStatusCache();
      this.lintOpenDocuments();
    };
    configWatcher.onDidCreate(onConfigFileEvent);
    configWatcher.onDidChange(onConfigFileEvent);
    configWatcher.onDidDelete(onConfigFileEvent);
    this.permanentDisposables.push(configWatcher);

    // Workspace folder changes affect config status, and where and
    // with which engine documents are linted.
    this.permanentDisposables.push(
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this.invalidateConfigStatusCache();
        this.lintOpenDocuments();
      }),
    );
  }

  /** Apply the current settings and re-lint open documents. */
  private applyConfigChange(): void {
    const settings = getConfig();
    const { engine, executables } = this.effective;
    if (
      settings.engine !== engine ||
      settings.executables.actionlint !== executables.actionlint ||
      settings.executables.arbitre !== executables.arbitre
    ) {
      this.effective = settings;
      this.binaryWarnings.clear();
      for (const state of this.docs.values()) {
        state.failure = undefined;
      }
    }
    this.detector.clear();
    this.invalidateConfigStatusCache();
    this.disposeTriggerListeners();
    this.registerTriggerListeners();
    this.lintOpenDocuments();
  }

  /**
   * Sync the status bar to reflect the diagnostics state of the
   * active editor's document. Hides the status bar when the active
   * file is neither a workflow file nor a config file of the engine.
   */
  private updateStatusBarForEditor(
    editor: vscode.TextEditor | undefined,
  ): void {
    const settings = getConfig();
    if (
      !editor ||
      !settings.enable ||
      !this.hasStatus(editor.document, ALL_CONFIG_FILE_NAMES)
    ) {
      this.statusBar.hide();
      return;
    }

    const cwd = workingDirectory(editor.document);
    const config = this.detector.latest(settings, cwd);
    if (!config) {
      this.statusBar.hide();
      void this.resolveConfig(settings, cwd).then(() => {
        if (!this.disposed) {
          this.updateStatusBarForEditor(vscode.window.activeTextEditor);
        }
      });
      return;
    }
    if (!this.hasStatus(editor.document, configFileNamesFor(config))) {
      this.statusBar.hide();
      return;
    }

    this.resolveStatusBarState(config, cwd);
  }

  /** Check whether the status bar is shown for a document. */
  private hasStatus(
    document: vscode.TextDocument,
    configFileNames: readonly string[],
  ): boolean {
    return isWorkflowFile(document) || isConfigFile(document, configFileNames);
  }

  /** Determine the engine for a directory, checking executables if needed. */
  private async resolveConfig(
    settings: ActionlintSettings,
    cwd: string,
  ): Promise<ActionlintConfig> {
    const config = await this.detector.resolve(settings, cwd);
    this.logger.debug(
      config.detection?.found === false
        ? `No engine found for ${cwd}`
        : `Using ${config.engine} for ${cwd}`,
    );
    // The engine decides which config files count.
    this._configStatusCache = undefined;
    return config;
  }

  private registerTriggerListeners(): void {
    const config = getConfig();

    // Always lint on save.
    this.triggerDisposables.push(
      vscode.workspace.onDidSaveTextDocument((doc) => {
        this.lintDocument(doc);
      }),
    );

    // Additionally lint on type if configured.
    if (config.runTrigger === "onType") {
      this.triggerDisposables.push(
        vscode.workspace.onDidChangeTextDocument((e) => {
          const key = e.document.uri.toString();
          const state = this.getDocState(key);
          if (!state.debounce) {
            state.debounce = debounce((doc: vscode.TextDocument) => {
              this.lintDocument(doc);
            }, config.debounceDelay);
          }
          state.debounce(e.document);
        }),
      );
    }
  }

  private disposeTriggerListeners(): void {
    for (const state of this.docs.values()) {
      state.debounce?.cancel();
      state.debounce = undefined;
    }
    for (const d of this.triggerDisposables) {
      d.dispose();
    }
    this.triggerDisposables = [];
  }

  /**
   * Clean up per-document state (debounce, cancellable task).
   */
  private cleanupDocument(key: string): void {
    const state = this.docs.get(key);
    if (state) {
      state.debounce?.cancel();
      state.task.cancel();
    }
    this.docs.delete(key);
  }

  /** Get or create a {@link DocState} for a document key. */
  private getDocState(key: string): DocState {
    let state = this.docs.get(key);
    if (!state) {
      state = { task: new CancellableTask() };
      this.docs.set(key, state);
    }
    return state;
  }

  /** Check whether a document is the active editor's document. */
  private isActiveDocument(doc: vscode.TextDocument): boolean {
    const active = vscode.window.activeTextEditor;
    return (
      active !== undefined &&
      active.document.uri.toString() === doc.uri.toString()
    );
  }

  /** Show an error or warning notification with "Show Output" action. */
  private showNotification(
    level: "error" | "warning",
    config: ActionlintConfig,
    message: string,
  ): void {
    const show =
      level === "error"
        ? vscode.window.showErrorMessage
        : vscode.window.showWarningMessage;
    const text = withoutLinks(`${config.engine}: ${message}`);
    void Promise.resolve(show(text, "Show Output")).then(
      (choice) => {
        if (choice === "Show Output") {
          this.logger.show();
        }
      },
      () => {},
    );
  }

  /**
   * Update status bar after a lint completes. Binary warnings
   * always update, unless the active document belongs to another
   * directory; per-document states only update for the active
   * document, the active config file, or when clearing a
   * previously-set binary warning.
   */
  private updateStatusBarAfterLint(
    doc: vscode.TextDocument,
    config: ActionlintConfig,
    cwd: string,
    hadWarning: boolean,
  ): void {
    const active = vscode.window.activeTextEditor?.document;
    let configFileActive = false;
    if (active && this.hasStatus(active, ALL_CONFIG_FILE_NAMES)) {
      if (workingDirectory(active) !== cwd) {
        return;
      }
      configFileActive = isConfigFile(active, configFileNamesFor(config));
    }
    if (
      this.binaryWarnings.has(cwd) ||
      hadWarning ||
      configFileActive ||
      this.isActiveDocument(doc)
    ) {
      this.resolveStatusBarState(config, cwd);
    }
  }

  /**
   * Resolve the current status bar state from the directory's
   * engine and binary warning, and the active document's lint.
   */
  private resolveStatusBarState(config: ActionlintConfig, cwd: string): void {
    const engine = ENGINES[config.engine];
    const { executable, detection } = config;
    const configStatus = this.getWorkspaceConfigStatus();
    const found = this.binaryWarnings.get(cwd);
    // A warning from before the latest check says nothing about its engine.
    const warning = found?.detection === detection ? found?.kind : undefined;
    const failure = this.activeFailure(cwd);
    const active = vscode.window.activeTextEditor?.document.uri.toString();

    if (warning === "notInstalled" || detection?.found === false) {
      this.statusBar.notInstalled(executable, configStatus, engine, detection);
    } else if (warning === "unexpectedOutput") {
      this.statusBar.unexpectedOutput(
        executable,
        configStatus,
        engine,
        detection,
      );
    } else if (active && this.docs.get(active)?.task.running) {
      this.statusBar.running(executable, configStatus, engine, detection);
    } else if (failure !== undefined) {
      this.statusBar.failed(
        failure,
        executable,
        configStatus,
        engine,
        detection,
      );
    } else {
      this.statusBar.idle(executable, configStatus, engine, detection);
    }
  }

  /**
   * Error message for the active document. Config files are not linted
   * themselves, so they show a failure of a workflow in their directory.
   */
  private activeFailure(cwd: string): string | undefined {
    const active = vscode.window.activeTextEditor?.document;
    if (!active) {
      return undefined;
    }
    if (isConfigFile(active, ALL_CONFIG_FILE_NAMES)) {
      return [...this.docs.values()].find((s) => s.failure?.cwd === cwd)
        ?.failure?.message;
    }
    return this.docs.get(active.uri.toString())?.failure?.message;
  }

  /**
   * Clear the config status cache and refresh the status bar
   * tooltip for the active editor.
   */
  private invalidateConfigStatusCache(): void {
    this._configStatusCache = undefined;
    this.updateStatusBarForEditor(vscode.window.activeTextEditor);
  }

  /**
   * Build per-folder config status for all workspace folders.
   * Each entry indicates whether a config file the folder's engine
   * reads exists there. Results are cached until invalidated by file
   * system or configuration changes, or by determining an engine.
   */
  private getWorkspaceConfigStatus(): WorkspaceConfigStatus[] {
    if (this._configStatusCache) {
      return this._configStatusCache;
    }
    const folders = vscode.workspace.workspaceFolders;
    if (!folders) {
      return [];
    }
    const settings = getConfig();
    this._configStatusCache = folders.map((folder) => {
      const config = this.detector.latest(settings, folder.uri.fsPath);
      const found = findConfigFile(
        folder.uri.fsPath,
        configFileNamesFor(config),
      );
      if (found) {
        return {
          name: folder.name,
          folderUri: folder.uri.toString(),
          hasConfig: true,
          configFile: found.baseName,
          configUri: vscode.Uri.file(found.filePath).toString(),
        };
      }
      return {
        name: folder.name,
        folderUri: folder.uri.toString(),
        hasConfig: false,
      };
    });
    return this._configStatusCache;
  }

  /**
   * Process a completed lint result: log details, update flags,
   * set diagnostics, and update the status bar.
   */
  private processResult(
    document: vscode.TextDocument,
    { config, cwd, filePath, content, result, elapsed }: Run,
  ): void {
    const { detection } = config;
    if (result.command && result.args) {
      const quoted = result.args.map((a) =>
        /[\s"'\\]/.test(a) ? `'${a}'` : a,
      );
      this.logger.debug(`$ ${result.command} ${quoted.join(" ")}`);
    }
    this.logger.debug(
      `Exit code: ${result.exitCode ?? "N/A"}, ` +
        `errors: ${result.errors.length}, ` +
        `elapsed: ${elapsed}ms`,
    );
    if (result.stderr) {
      this.logger.debug(`stderr: ${result.stderr}`);
    }

    const hadWarning = this.binaryWarnings.has(cwd);
    const state = this.getDocState(document.uri.toString());

    if (result.executionError) {
      const message = result.executionError;
      this.logger.error(message);
      this.diagnostics.set(document.uri, []);
      // Notify once per distinct error while any directory or open
      // document still has it.
      let alreadyShown: boolean;
      if (result.failure === "notInstalled") {
        alreadyShown = [...this.binaryWarnings.values()].some(
          (w) => w.message === message,
        );
        this.binaryWarnings.set(cwd, {
          kind: "notInstalled",
          message,
          detection,
        });
        state.failure = undefined;
      } else {
        alreadyShown = [...this.docs.values()].some(
          (s) => s.failure?.message === message,
        );
        // The binary was found, so an earlier warning is outdated.
        this.binaryWarnings.delete(cwd);
        state.failure = { message, cwd };
      }
      if (!alreadyShown) {
        this.showNotification("error", config, message);
      }
      this.updateStatusBarAfterLint(document, config, cwd, hadWarning);
      return;
    }

    state.failure = undefined;

    if (result.warning) {
      this.logger.info(result.warning);
      this.diagnostics.set(document.uri, []);
      if (this.binaryWarnings.get(cwd)?.kind !== "unexpectedOutput") {
        this.binaryWarnings.set(cwd, {
          kind: "unexpectedOutput",
          message: result.warning,
          detection,
        });
        this.showNotification("warning", config, result.warning);
      }
      this.updateStatusBarAfterLint(document, config, cwd, hadWarning);
      return;
    }

    this.binaryWarnings.delete(cwd);
    const diags = toDiagnostics(
      result.errors,
      config.ruleSeverities,
      content,
      ENGINES[config.engine],
    );
    this.diagnostics.set(document.uri, diags);
    this.updateStatusBarAfterLint(document, config, cwd, hadWarning);

    if (diags.length > 0) {
      this.logger.info(
        `${filePath}: ${diags.length} ` +
          `issue${diags.length !== 1 ? "s" : ""}`,
      );
    }
  }

  /**
   * Get diagnostics for a URI from this linter's collection only.
   * Returns an empty array when the URI has no diagnostics or
   * after the linter has been disposed.
   */
  getDiagnostics(uri: vscode.Uri): readonly vscode.Diagnostic[] {
    if (this.disposed) {
      return [];
    }
    return this.diagnostics.get(uri) ?? [];
  }

  /**
   * Lint a document and show the result.
   *
   * @param refreshOthers Whether to lint the directory's other documents
   *                      too when this shows that their results are
   *                      outdated. False for those lints themselves, so
   *                      that documents do not keep triggering each other.
   */
  async lintDocument(
    document: vscode.TextDocument,
    refreshOthers = true,
  ): Promise<void> {
    const settings = getConfig();

    if (!settings.enable) {
      this.docs.get(document.uri.toString())?.task.cancel();
      this.diagnostics.delete(document.uri);
      if (this.isActiveDocument(document)) {
        this.statusBar.hide();
      }
      return;
    }

    if (!isWorkflowFile(document)) {
      return;
    }

    // Skip non-file URIs (e.g. untitled, git diff).
    if (document.uri.scheme !== "file") {
      this.logger.debug(`Skipping non-file URI: ${document.uri.toString()}`);
      return;
    }

    try {
      const key = document.uri.toString();
      const task = this.getDocState(key).task;

      // Determining the engine is part of the task, so that a newer lint
      // also supersedes one that is still waiting for it.
      const run = await task.run((signal) =>
        this.runEngine(document, settings, signal),
      );

      // A newer lint was started while we were waiting —
      // discard these stale results.
      if (run === undefined) {
        this.logger.debug(`Discarding stale lint result for ${key}`);
        return;
      }

      // Guard: don't set diagnostics after dispose or doc close.
      if (this.disposed) {
        return;
      }

      // Another document's lint can check for engines meanwhile. A result
      // from before that must not affect the directory anymore.
      const current = this.detector.latest(settings, run.cwd);
      if (current && current.detection !== run.config.detection) {
        return this.lintDocument(document, refreshOthers);
      }

      // With an engine that works again, other documents may lack findings
      // or have some of the previous engine.
      const recovered =
        !isBinaryProblem(run.result) &&
        (run.replaced || this.binaryWarnings.has(run.cwd));
      this.processResult(document, run);
      if (recovered && refreshOthers) {
        for (const other of vscode.workspace.textDocuments) {
          if (other !== document && workingDirectory(other) === run.cwd) {
            this.lintDocument(other, false);
          }
        }
      }
    } catch (err) {
      this.logger.error(
        `Unexpected error linting ${document.uri.toString()}: ${err}`,
      );
      const cwd = workingDirectory(document);
      const config = this.detector.latest(settings, cwd);
      if (config && !this.disposed && this.isActiveDocument(document)) {
        this.resolveStatusBarState(config, cwd);
      }
    }
  }

  /**
   * Lint a document with the engine for its directory. When an engine that
   * was chosen automatically does not run, looks for one again and retries.
   * Returns undefined when aborted.
   */
  private async runEngine(
    document: vscode.TextDocument,
    settings: ActionlintSettings,
    signal: AbortSignal,
  ): Promise<Run | undefined> {
    const folder = workspaceFolderOf(document);
    const cwd = workingDirectory(document, folder);
    const content = document.getText();

    let config =
      this.detector.known(settings, cwd) ??
      (await this.resolveConfig(settings, cwd));
    for (let replaced = false; !signal.aborted; replaced = true) {
      const engine = ENGINES[config.engine];
      const filePath = this.stdinFilename(document, folder, engine);
      if (this.isActiveDocument(document)) {
        this.statusBar.running(
          config.executable,
          this.getWorkspaceConfigStatus(),
          engine,
          config.detection,
        );
      }
      this.logger.debug(`Linting ${filePath}`);
      const start = Date.now();
      const result: RunResult =
        config.detection?.found === false
          ? {
              errors: [],
              failure: "notInstalled",
              executionError: notFoundMessage(config),
            }
          : await this.runner(
              content,
              filePath,
              config,
              cwd,
              vscode.workspace.isTrusted,
              signal,
            );
      const elapsed = Date.now() - start;

      const { detection } = config;
      if (!signal.aborted && detection?.found && isBinaryProblem(result)) {
        this.detector.invalidate(cwd, detection);
        if (!replaced) {
          config = await this.resolveConfig(settings, cwd);
          continue;
        }
      }
      return { config, cwd, filePath, content, result, elapsed, replaced };
    }
    return undefined;
  }

  /** Name under which the engine sees the content of a document. */
  private stdinFilename(
    document: vscode.TextDocument,
    folder: vscode.WorkspaceFolder | undefined,
    engine: Engine,
  ): string {
    const filePath = folder
      ? normalizePath(path.relative(folder.uri.fsPath, document.uri.fsPath))
      : vscode.workspace.asRelativePath(document.uri, false);
    // The relative path is too short when the workspace folder is
    // `.github` or `.github/workflows` itself.
    return engine.filenameSetsFileType &&
      !filePath.includes(".github/workflows/")
      ? normalizePath(document.uri.fsPath)
      : filePath;
  }

  private lintOpenDocuments(): void {
    for (const doc of vscode.workspace.textDocuments) {
      this.lintDocument(doc);
    }
  }

  dispose(): void {
    this.disposed = true;
    this._configStatusCache = undefined;
    this.disposeTriggerListeners();
    for (const state of this.docs.values()) {
      state.task.cancel();
    }
    this.docs.clear();
    for (const d of this.permanentDisposables) {
      d.dispose();
    }
    this.diagnostics.dispose();
  }
}
