import * as path from "node:path";
import * as vscode from "vscode";
import { CancellableTask } from "./cancellable-task";
import { getConfig } from "./config";
import { toDiagnostics } from "./diagnostics";
import { ENGINES } from "./engines";
import type { Logger } from "./logger";
import { runActionlint, type RunResult } from "./runner";
import type { StatusBar, WorkspaceConfigStatus } from "./status-bar";
import type { ActionlintConfig, RunActionlint } from "./types";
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
  /** Error message when the engine failed on the latest lint. */
  failure?: string;
};

/**
 * Core linting orchestration. Manages event listeners, invokes
 * the selected engine, and updates diagnostics and status bar.
 */
export class ActionlintLinter implements vscode.Disposable {
  private readonly diagnostics: vscode.DiagnosticCollection;
  private readonly logger: Logger;
  private readonly statusBar: StatusBar;
  private readonly runner: RunActionlint;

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
   * Tracks global warning state for the engine's binary.
   * "notInstalled" and "unexpectedOutput" are mutually
   * exclusive; "none" means no global warning is active.
   */
  private _globalWarning: "none" | "notInstalled" | "unexpectedOutput" = "none";

  /** Engine and executable that warnings and failures belong to. */
  private effective: Pick<ActionlintConfig, "engine" | "executable">;

  constructor(logger: Logger, statusBar: StatusBar, runner?: RunActionlint) {
    this.logger = logger;
    this.statusBar = statusBar;
    this.runner = runner ?? runActionlint;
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

    // Workspace folder changes affect config status.
    this.permanentDisposables.push(
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this.invalidateConfigStatusCache();
      }),
    );
  }

  /** Apply the current settings and re-lint open documents. */
  private applyConfigChange(): void {
    const config = getConfig();
    if (
      config.engine !== this.effective.engine ||
      config.executable !== this.effective.executable
    ) {
      this.effective = config;
      this._globalWarning = "none";
      for (const state of this.docs.values()) {
        state.failure = undefined;
      }
    }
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
    const config = getConfig();
    if (!editor || !config.enable) {
      this.statusBar.hide();
      return;
    }
    if (
      !isWorkflowFile(editor.document) &&
      !isConfigFile(editor.document, ENGINES[config.engine].configFileNames)
    ) {
      this.statusBar.hide();
      return;
    }

    this.resolveStatusBarState(config);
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
   * Update status bar after a lint completes. Global warnings
   * always update; per-document states only update for the active
   * document or when clearing a previously-set global warning.
   */
  private updateStatusBarAfterLint(
    doc: vscode.TextDocument,
    config: ActionlintConfig,
    hadGlobalWarning: boolean,
  ): void {
    if (this._globalWarning !== "none") {
      this.resolveStatusBarState(config);
      return;
    }
    if (!this.isActiveDocument(doc) && !hadGlobalWarning) {
      return;
    }
    this.resolveStatusBarState(config);
  }

  /**
   * Resolve the current status bar state from global warnings
   * and the active document's failure.
   */
  private resolveStatusBarState(config: ActionlintConfig): void {
    const engine = ENGINES[config.engine];
    const { executable } = config;
    const configStatus = this.getWorkspaceConfigStatus(config);
    const active = vscode.window.activeTextEditor?.document.uri.toString();
    const failure =
      active !== undefined ? this.docs.get(active)?.failure : undefined;

    if (this._globalWarning === "notInstalled") {
      this.statusBar.notInstalled(executable, configStatus, engine);
    } else if (this._globalWarning === "unexpectedOutput") {
      this.statusBar.unexpectedOutput(executable, configStatus, engine);
    } else if (failure !== undefined) {
      this.statusBar.failed(failure, executable, configStatus, engine);
    } else {
      this.statusBar.idle(executable, configStatus, engine);
    }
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
   * Each entry indicates whether a config file the engine reads
   * exists in that folder. Results are cached until invalidated
   * by file system or configuration changes.
   */
  private getWorkspaceConfigStatus(
    config: ActionlintConfig,
  ): WorkspaceConfigStatus[] {
    if (this._configStatusCache) {
      return this._configStatusCache;
    }
    const folders = vscode.workspace.workspaceFolders;
    if (!folders) {
      return [];
    }
    const { configFileNames } = ENGINES[config.engine];
    this._configStatusCache = folders.map((folder) => {
      const found = findConfigFile(folder.uri.fsPath, configFileNames);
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
    config: ActionlintConfig,
    filePath: string,
    result: RunResult,
    elapsed: number,
    content: string,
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

    const hadGlobalWarning = this._globalWarning !== "none";
    const state = this.getDocState(document.uri.toString());

    if (result.executionError) {
      const message = result.executionError;
      this.logger.error(message);
      this.diagnostics.set(document.uri, []);
      // Notify once per not-found state, and once per distinct error
      // while any open document still has it.
      let alreadyShown: boolean;
      if (result.failure === "notInstalled") {
        alreadyShown = this._globalWarning === "notInstalled";
        this._globalWarning = "notInstalled";
        state.failure = undefined;
      } else {
        alreadyShown = [...this.docs.values()].some(
          (s) => s.failure === message,
        );
        // The binary was found, so an earlier warning is outdated.
        this._globalWarning = "none";
        state.failure = message;
      }
      if (!alreadyShown) {
        this.showNotification("error", config, message);
      }
      this.updateStatusBarAfterLint(document, config, hadGlobalWarning);
      return;
    }

    state.failure = undefined;

    if (result.warning) {
      this.logger.info(result.warning);
      this.diagnostics.set(document.uri, []);
      if (this._globalWarning !== "unexpectedOutput") {
        this._globalWarning = "unexpectedOutput";
        this.showNotification("warning", config, result.warning);
      }
      this.updateStatusBarAfterLint(document, config, hadGlobalWarning);
      return;
    }

    this._globalWarning = "none";
    const diags = toDiagnostics(
      result.errors,
      config.ruleSeverities,
      content,
      ENGINES[config.engine],
    );
    this.diagnostics.set(document.uri, diags);
    this.updateStatusBarAfterLint(document, config, hadGlobalWarning);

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

  async lintDocument(document: vscode.TextDocument): Promise<void> {
    const config = getConfig();

    if (!config.enable) {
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
      const workspaceFolder = vscode.workspace.getWorkspaceFolder(document.uri);
      const cwd =
        workspaceFolder?.uri.fsPath ?? path.dirname(document.uri.fsPath);

      const key = document.uri.toString();
      const task = this.getDocState(key).task;

      const content = document.getText();
      let filePath = workspaceFolder
        ? normalizePath(
            path.relative(workspaceFolder.uri.fsPath, document.uri.fsPath),
          )
        : vscode.workspace.asRelativePath(document.uri, false);
      // The relative path is too short when the workspace folder is
      // `.github` or `.github/workflows` itself.
      if (
        ENGINES[config.engine].filenameSetsFileType &&
        !filePath.includes(".github/workflows/")
      ) {
        filePath = normalizePath(document.uri.fsPath);
      }

      if (this.isActiveDocument(document)) {
        this.statusBar.running(
          config.executable,
          this.getWorkspaceConfigStatus(config),
          ENGINES[config.engine],
        );
      }
      this.logger.debug(`Linting ${filePath}`);
      const start = Date.now();

      const result = await task.run((signal) =>
        this.runner(
          content,
          filePath,
          config,
          cwd,
          vscode.workspace.isTrusted,
          signal,
        ),
      );

      // A newer lint was started while we were waiting —
      // discard these stale results.
      if (result === undefined) {
        this.logger.debug(`Discarding stale lint result for ${filePath}`);
        return;
      }

      // Guard: don't set diagnostics after dispose or doc close.
      if (this.disposed) {
        return;
      }

      this.processResult(
        document,
        config,
        filePath,
        result,
        Date.now() - start,
        content,
      );
    } catch (err) {
      this.logger.error(
        `Unexpected error linting ${document.uri.toString()}: ${err}`,
      );
      if (!this.disposed && this.isActiveDocument(document)) {
        this.resolveStatusBarState(config);
      }
    }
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
