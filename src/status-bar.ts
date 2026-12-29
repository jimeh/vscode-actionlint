import * as vscode from "vscode";
import { ENGINES, type Engine } from "./engines";
import type { EngineDetection } from "./types";

/** Per-folder config file status for multi-root workspaces. */
export interface WorkspaceConfigStatus {
  /** Display name of the workspace folder. */
  name: string;
  /** Folder URI string (passed to initConfig command). */
  folderUri: string;
  /** Whether the folder has a config file the engine reads. */
  hasConfig: boolean;
  /** Basename of the config file when present (e.g. `"actionlint.yml"`). */
  configFile?: string;
  /** Full file URI string for opening the config file. */
  configUri?: string;
}

/**
 * Append text that can quote workspace files. `appendText` escapes
 * `[label](command:id)` but not `<command:id>`, which is a link too.
 */
function appendUntrustedText(md: vscode.MarkdownString, text: string): void {
  md.appendText(text.replaceAll("<", "&lt;"));
}

/** Observable status bar states for testing. */
export type StatusBarState =
  | "idle"
  | "running"
  | "notInstalled"
  | "unexpectedOutput"
  | "failed"
  | "hidden";

/**
 * Manages a status bar item that shows the state of the selected engine.
 *
 * States, followed by the engine name:
 * - idle:              $(check)
 * - running:           $(sync~spin)
 * - not installed:     $(warning)
 * - unexpected output: $(warning)
 * - failed:            $(warning)
 */
export class StatusBar implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private readonly onClickCommand = "actionlint.showOutput";
  private _state: StatusBarState = "idle";

  /** Current observable state. */
  get state(): StatusBarState {
    return this._state;
  }

  constructor() {
    this.item = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Right,
      0,
    );
    this.item.command = this.onClickCommand;
    this.idle();
  }

  /** Show idle state (no errors, not running). */
  idle(
    executable?: string,
    configStatus?: WorkspaceConfigStatus[],
    engine: Engine = ENGINES.actionlint,
    detection?: EngineDetection,
  ): void {
    this._state = "idle";
    this.item.text = `$(check) ${engine.name}`;
    this.item.tooltip = this.buildTooltip(
      engine,
      "No issues",
      executable,
      configStatus,
      detection,
    );
    this.item.backgroundColor = undefined;
    this.item.show();
  }

  /** Show spinner while the engine is running. */
  running(
    executable?: string,
    configStatus?: WorkspaceConfigStatus[],
    engine: Engine = ENGINES.actionlint,
    detection?: EngineDetection,
  ): void {
    this._state = "running";
    this.item.text = `$(sync~spin) ${engine.name}`;
    this.item.tooltip = this.buildTooltip(
      engine,
      "Running...",
      executable,
      configStatus,
      detection,
    );
    this.item.backgroundColor = undefined;
    this.item.show();
  }

  /** Show warning that the engine is not installed. */
  notInstalled(
    executable?: string,
    configStatus?: WorkspaceConfigStatus[],
    engine: Engine = ENGINES.actionlint,
    detection?: EngineDetection,
  ): void {
    this.setWarningState(
      engine,
      "notInstalled",
      "Binary not found",
      (md) => {
        const candidates =
          detection === "notFound" ? Object.values(ENGINES) : [engine];
        const installs = candidates.map(
          (e) => `[Install ${e.name}](${e.installUrl})`,
        );
        const settings = candidates.map(
          (e) => `\`actionlint.${e.executableSetting}\``,
        );
        md.appendMarkdown(
          `${installs.join(" or ")}, or update ` +
            `${settings.join(" or ")} in settings.`,
        );
      },
      executable,
      configStatus,
      detection,
    );
  }

  /** Show warning that the engine produced unexpected output. */
  unexpectedOutput(
    executable?: string,
    configStatus?: WorkspaceConfigStatus[],
    engine: Engine = ENGINES.actionlint,
    detection?: EngineDetection,
  ): void {
    this.setWarningState(
      engine,
      "unexpectedOutput",
      "Unexpected output",
      (md) =>
        md.appendMarkdown(
          "The executable exited with errors but produced " +
            "no lint output. This may indicate it is a shim " +
            `that failed to run ${engine.name}.\n\n` +
            'Set `actionlint.logLevel` to `"debug"` for details.',
        ),
      executable,
      configStatus,
      detection,
    );
  }

  /** Show warning that the engine failed to lint a document. */
  failed(
    message: string,
    executable?: string,
    configStatus?: WorkspaceConfigStatus[],
    engine: Engine = ENGINES.actionlint,
    detection?: EngineDetection,
  ): void {
    this.setWarningState(
      engine,
      "failed",
      "Failed to run",
      (md) => appendUntrustedText(md, message),
      executable,
      configStatus,
      detection,
    );
  }

  /** Hide the status bar item. */
  hide(): void {
    this._state = "hidden";
    this.item.hide();
  }

  dispose(): void {
    this.item.dispose();
  }

  /** Shared implementation for warning states. */
  private setWarningState(
    engine: Engine,
    state: "notInstalled" | "unexpectedOutput" | "failed",
    title: string,
    appendBody: (md: vscode.MarkdownString) => void,
    executable?: string,
    configStatus?: WorkspaceConfigStatus[],
    detection?: EngineDetection,
  ): void {
    this._state = state;
    this.item.text = `$(warning) ${engine.name}`;
    this.item.tooltip = this.buildWarningTooltip(
      engine,
      title,
      appendBody,
      executable,
      configStatus,
      detection,
    );
    this.item.backgroundColor = new vscode.ThemeColor(
      "statusBarItem.warningBackground",
    );
    this.item.show();
  }

  /**
   * Build a MarkdownString tooltip with a status line
   * and optional binary path.
   */
  private buildTooltip(
    engine: Engine,
    status: string,
    executable?: string,
    configStatus?: WorkspaceConfigStatus[],
    detection?: EngineDetection,
  ): vscode.MarkdownString {
    const md = new vscode.MarkdownString(undefined, true);
    md.appendMarkdown(`**${engine.name}** - `);
    md.appendText(status);
    md.appendMarkdown("\n\nBinary: `");
    md.appendText(executable || engine.name);
    md.appendMarkdown("`");
    if (detection === "found") {
      md.appendMarkdown(" (selected automatically)");
    }
    this.appendConfigSection(md, configStatus);
    return md;
  }

  /**
   * Build a MarkdownString tooltip for warning states
   * (notInstalled, unexpectedOutput, failed).
   */
  private buildWarningTooltip(
    engine: Engine,
    title: string,
    appendBody: (md: vscode.MarkdownString) => void,
    executable?: string,
    configStatus?: WorkspaceConfigStatus[],
    detection?: EngineDetection,
  ): vscode.MarkdownString {
    const md = new vscode.MarkdownString(undefined, true);
    md.appendMarkdown(`**${engine.name}** - `);
    md.appendText(title);
    md.appendMarkdown("\n\nConfigured: `");
    md.appendText(executable || engine.name);
    md.appendMarkdown("`");
    if (detection === "found") {
      md.appendMarkdown(" (selected automatically)");
    }
    this.appendConfigSection(md, configStatus);
    md.appendMarkdown("\n\n");
    appendBody(md);
    return md;
  }

  /**
   * Append config file status section to a tooltip.
   * Single-folder: inline. Multi-root: per-folder list.
   */
  private appendConfigSection(
    md: vscode.MarkdownString,
    configStatus?: WorkspaceConfigStatus[],
  ): void {
    if (!configStatus || configStatus.length === 0) {
      return;
    }

    const enabledCommands: string[] = [];
    if (configStatus.some((s) => !s.hasConfig)) {
      enabledCommands.push("actionlint.initConfig");
    }
    if (configStatus.some((s) => s.hasConfig && s.configUri)) {
      enabledCommands.push("vscode.open");
    }
    if (enabledCommands.length > 0) {
      md.isTrusted = { enabledCommands };
    }

    const single = configStatus.length === 1 ? configStatus[0] : undefined;
    if (single) {
      md.appendMarkdown("\n\nConfig: ");
      if (single.hasConfig) {
        this.appendConfigFileLink(md, single);
      } else {
        this.appendInitConfigLink(md, single.folderUri);
      }
      return;
    }

    md.appendMarkdown("\n\nConfig:");
    for (const entry of configStatus) {
      md.appendMarkdown("\n- **");
      appendUntrustedText(md, entry.name);
      md.appendMarkdown("**: ");
      if (entry.hasConfig) {
        this.appendConfigFileLink(md, entry);
      } else {
        this.appendInitConfigLink(md, entry.folderUri);
      }
    }
  }

  /**
   * Append a command link to open an existing config file.
   * Falls back to plain inline code if URI is missing.
   *
   * Uses appendText for user-controlled display text to prevent
   * markdown injection via crafted config filenames.
   */
  private appendConfigFileLink(
    md: vscode.MarkdownString,
    entry: WorkspaceConfigStatus,
  ): void {
    const name = entry.configFile ?? "actionlint.yaml";
    if (!entry.configUri) {
      md.appendMarkdown("`.github/");
      md.appendText(name);
      md.appendMarkdown("`");
      return;
    }
    const args = encodeURIComponent(JSON.stringify([entry.configUri]));
    md.appendMarkdown(`[.github/`);
    md.appendText(name);
    md.appendMarkdown(`](command:vscode.open?${args})`);
  }

  /**
   * Append a command link for `actionlint.initConfig`.
   */
  private appendInitConfigLink(
    md: vscode.MarkdownString,
    folderUri: string,
  ): void {
    const args = encodeURIComponent(JSON.stringify([folderUri]));
    md.appendMarkdown(
      `[Initialize config](command:actionlint.initConfig?${args})`,
    );
  }
}
