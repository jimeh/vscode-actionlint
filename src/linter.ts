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
  RunActionlint,
} from "./types";
import {
  CONFIG_FILE_GLOB,
  debounce,
  findConfigFile,
  isConfigFile,
  isWorkflowFile,
  normalizePath,
  showNotification,
} from "./utils";

/** Debounced function type with cancel capability. */
type DebouncedFn = ((doc: vscode.TextDocument) => void) & { cancel(): void };

/** Why a document could not be linted. */
type LintFailure = {
  kind: "notInstalled" | "unexpectedOutput" | "failed";
  message: string;
  cwd: string;
  /** Whether the engine did not run, as opposed to failing to lint. */
  brokenEngine: boolean;
  /** Same for failures that are the same news to the user. */
  key: string;
};

/** Per-document state: lint task, debounce function and failure. */
type DocState = {
  task: CancellableTask;
  debounce?: DebouncedFn;
  /** Set when the latest lint failed. */
  failure?: LintFailure;
  /** Whether the newest lint waits for the check for engines. */
  awaitingEngine?: boolean;
};

/** A completed run of the engine for a document. */
type Run = {
  config: ActionlintConfig;
  cwd: string;
  filePath: string;
  content: string;
  result: RunResult;
  elapsed: number;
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
   * Keys of the failures the user was notified of, by working directory.
   * Kept while a document has them, and otherwise until the directory's next
   * successful lint or different failure. A directory that was never linted
   * has no entry.
   */
  private notified = new Map<string, Set<string>>();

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

    this.updateStatusBar();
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
        this.updateStatusBar();
      }),
    );

    this.permanentDisposables.push(
      vscode.workspace.onDidOpenTextDocument((doc) => {
        this.lintDocument(doc);
      }),
    );

    this.permanentDisposables.push(
      vscode.window.onDidChangeActiveTextEditor(() => {
        this.updateStatusBar();
      }),
    );

    this.permanentDisposables.push(
      this.detector.onDidChange((cwd) => this.onEngineChange(cwd)),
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
    this.detector.clear();
    this.invalidateConfigStatusCache();
    this.disposeTriggerListeners();
    this.registerTriggerListeners();
    this.lintOpenDocuments();
  }

  /**
   * Lint a directory's documents with its new engine, so that none keeps
   * the results of the previous one. Documents that wait for the check are
   * linted with the new engine anyway.
   */
  private onEngineChange(cwd: string): void {
    // The engine decides which config files count.
    this.invalidateConfigStatusCache();
    const config = this.detector.latest(getConfig(), cwd);
    this.logger.debug(
      config?.detection?.found === false
        ? `No engine found for ${cwd}`
        : `Using ${config?.engine} for ${cwd}`,
    );
    for (const doc of vscode.workspace.textDocuments) {
      if (
        workingDirectory(doc) === cwd &&
        !this.docs.get(doc.uri.toString())?.awaitingEngine
      ) {
        this.lintDocument(doc, config);
      }
    }
  }

  /**
   * Show the state of the active document. Hides the status bar when that
   * is neither a workflow file nor a config file of the engine.
   *
   * @param linted Document whose lint completed. Without an active document
   *               to show, a problem with its engine is shown instead.
   */
  private updateStatusBar(linted?: vscode.TextDocument): void {
    const settings = getConfig();
    if (!settings.enable) {
      this.statusBar.hide();
      return;
    }

    const active = vscode.window.activeTextEditor?.document;
    if (active && this.hasStatus(active, ALL_CONFIG_FILE_NAMES)) {
      const cwd = workingDirectory(active);
      const config = this.detector.latest(settings, cwd);
      if (!config) {
        this.statusBar.hide();
        // Reports a change, which updates the status bar.
        void this.detector.resolve(settings, cwd);
        return;
      }
      if (this.hasStatus(active, configFileNamesFor(config))) {
        this.showStatus(active, config, cwd);
        return;
      }
    }

    const failure = linted && this.docs.get(linted.uri.toString())?.failure;
    const config = failure && this.detector.latest(settings, failure.cwd);
    if (config && failure.brokenEngine) {
      this.showStatus(linted, config, failure.cwd);
    } else {
      this.statusBar.hide();
    }
  }

  /** Check whether the status bar is shown for a document. */
  private hasStatus(
    document: vscode.TextDocument,
    configFileNames: readonly string[],
  ): boolean {
    return isWorkflowFile(document) || isConfigFile(document, configFileNames);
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

  /** Notify of a failure, unless the user already knows about it. */
  private notify(
    level: "error" | "warning",
    config: ActionlintConfig,
    failure: LintFailure,
  ): void {
    const { cwd, key, message } = failure;
    const own = this.notified.get(cwd);
    // Another directory's notification covers this one too, unless linting
    // worked here before and the other directory has no such document open.
    const known =
      own?.has(key) ||
      [...this.docs.values()].some(
        (state) => state.failure !== failure && state.failure?.key === key,
      ) ||
      (!own && [...this.notified.values()].some((keys) => keys.has(key)));
    this.forgetSolvedFailures(cwd);
    if (!known) {
      showNotification(this.logger, level, `${config.engine}: ${message}`);
    }
  }

  /** Only remember a directory's failures that documents still have. */
  private forgetSolvedFailures(cwd: string): void {
    const keys = new Set<string>();
    for (const { failure } of this.docs.values()) {
      if (failure?.cwd === cwd) {
        keys.add(failure.key);
      }
    }
    this.notified.set(cwd, keys);
  }

  /** Show the state of a document in the status bar. */
  private showStatus(
    document: vscode.TextDocument,
    config: ActionlintConfig,
    cwd: string,
  ): void {
    const engine = ENGINES[config.engine];
    const { executable, detection } = config;
    const configStatus = this.getWorkspaceConfigStatus();
    const failure = this.failureOf(document, cwd);

    if (detection?.found === false) {
      this.statusBar.notInstalled(executable, configStatus, engine, detection);
    } else if (this.docs.get(document.uri.toString())?.task.running) {
      this.statusBar.running(executable, configStatus, engine, detection);
    } else if (failure?.kind === "failed") {
      this.statusBar.failed(
        failure.message,
        executable,
        configStatus,
        engine,
        detection,
      );
    } else {
      const state = failure?.kind ?? "idle";
      this.statusBar[state](executable, configStatus, engine, detection);
    }
  }

  /**
   * Why a document could not be linted. Config files are not linted
   * themselves, so they have the failure of a workflow in their directory.
   * Nor are other versions of a file, such as the `git:` side of a diff,
   * but only problems with the engine itself concern those.
   */
  private failureOf(
    document: vscode.TextDocument,
    cwd: string,
  ): LintFailure | undefined {
    const isConfig = isConfigFile(document, ALL_CONFIG_FILE_NAMES);
    if (isConfig || document.uri.scheme !== "file") {
      return [...this.docs.values()].find(
        ({ failure }) =>
          failure?.cwd === cwd && (isConfig || failure.brokenEngine),
      )?.failure;
    }
    return this.docs.get(document.uri.toString())?.failure;
  }

  /**
   * Clear the config status cache and refresh the status bar
   * for the active editor.
   */
  private invalidateConfigStatusCache(): void {
    this._configStatusCache = undefined;
    this.updateStatusBar();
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
   * Process a completed lint result: log details, record a failure,
   * set diagnostics, and update the status bar.
   */
  private processResult(
    document: vscode.TextDocument,
    state: DocState,
    { config, cwd, filePath, content, result, elapsed }: Run,
  ): void {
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

    const brokenEngine = isBinaryProblem(result);
    if (config.detection?.found && brokenEngine) {
      // The next lint looks for an engine that works. Repeating this one
      // could go on forever with engines that only work sometimes.
      this.detector.invalidate(cwd);
    }

    const message = result.executionError ?? result.warning;
    if (message !== undefined) {
      const isError = result.executionError !== undefined;
      this.logger[isError ? "error" : "info"](message);
      this.diagnostics.set(document.uri, []);
      const kind = isError ? (result.failure ?? "failed") : "unexpectedOutput";
      const key = [config.engine, config.executable, message].join("\n");
      state.failure = { kind, message, cwd, brokenEngine, key };
      this.notify(isError ? "error" : "warning", config, state.failure);
      this.updateStatusBar(document);
      return;
    }

    state.failure = undefined;
    this.forgetSolvedFailures(cwd);
    const diags = toDiagnostics(
      result.errors,
      config.ruleSeverities,
      content,
      ENGINES[config.engine],
    );
    this.diagnostics.set(document.uri, diags);
    this.updateStatusBar(document);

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
   * @param config Config to use instead of determining the engine. Lints
   *               that follow from a check for engines pass its outcome, so
   *               that they never cause another check.
   */
  async lintDocument(
    document: vscode.TextDocument,
    config?: ActionlintConfig,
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
      const state = this.getDocState(key);

      // Determining the engine is part of the task, so that a newer lint
      // also supersedes one that is still waiting for it.
      const run = await state.task.run((signal) =>
        this.runEngine(document, state, settings, signal, config),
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

      this.processResult(document, state, run);
    } catch (err) {
      this.logger.error(
        `Unexpected error linting ${document.uri.toString()}: ${err}`,
      );
      if (!this.disposed) {
        this.updateStatusBar(document);
      }
    }
  }

  /**
   * Run the engine for a document's directory once. Returns undefined when
   * aborted while determining that engine.
   */
  private async runEngine(
    document: vscode.TextDocument,
    state: DocState,
    settings: ActionlintSettings,
    signal: AbortSignal,
    config?: ActionlintConfig,
  ): Promise<Run | undefined> {
    const folder = workspaceFolderOf(document);
    const cwd = workingDirectory(document, folder);
    const content = document.getText();

    config ??= this.detector.known(settings, cwd);
    state.awaitingEngine = config === undefined;
    if (!config) {
      config = await this.detector.resolve(settings, cwd);
      if (signal.aborted) {
        // The state belongs to a newer lint.
        return undefined;
      }
      state.awaitingEngine = false;
    }

    const engine = ENGINES[config.engine];
    const filePath = this.stdinFilename(document, folder, engine);
    this.updateStatusBar();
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
    return { config, cwd, filePath, content, result, elapsed };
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
