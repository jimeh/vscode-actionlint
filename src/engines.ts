import * as vscode from "vscode";
import type { ActionlintConfig, ActionlintError, EngineId } from "./types";

/** Everything that differs between the supported linters. */
export interface Engine {
  /** Display name, diagnostic source, and default executable. */
  name: EngineId;
  installUrl: string;
  /** Key under `actionlint.*` holding this engine's executable. */
  executableSetting: "executable" | "arbitreExecutable";
  /** Config file basenames in `.github/`, in priority order. */
  configFileNames: readonly string[];
  /** Arguments that make the engine write a default config file. */
  initArgs: readonly string[];
  /** Arguments for linting stdin, up to the user's additionalArgs. */
  lintArgs(stdinFilename: string, config: ActionlintConfig): string[];
  /** `ruleSeverities` keys that apply to a finding, best match first. */
  ruleKeys(finding: ActionlintError): string[];
  /**
   * Severity of a finding before user overrides.
   * `shellcheckSeverity` is the level embedded in a shellcheck message.
   */
  severity(
    finding: ActionlintError,
    shellcheckSeverity?: vscode.DiagnosticSeverity,
  ): vscode.DiagnosticSeverity;
  /** `shellcheckCode` is the SC code embedded in a shellcheck message. */
  code(
    finding: ActionlintError,
    shellcheckCode?: string,
  ): vscode.Diagnostic["code"];
  /** Whether columns count Unicode code points. */
  codePointColumns: boolean;
  /**
   * Whether shellcheck findings are reported at the `run:` key and have
   * to be resolved to their position in the script body.
   */
  shellcheckAtRunKey: boolean;
  /**
   * Whether the stdin filename decides if the input is a workflow. It then
   * has to include `.github/workflows/`.
   */
  filenameSetsFileType: boolean;
}

/** Maps actionlint rule kinds to VS Code diagnostic severities. */
export const kindSeverityMap: Record<string, vscode.DiagnosticSeverity> = {
  // Error — workflow will fail
  "syntax-check": vscode.DiagnosticSeverity.Error,
  expression: vscode.DiagnosticSeverity.Error,
  action: vscode.DiagnosticSeverity.Error,
  "workflow-call": vscode.DiagnosticSeverity.Error,
  "shell-name": vscode.DiagnosticSeverity.Error,
  matrix: vscode.DiagnosticSeverity.Error,
  "job-needs": vscode.DiagnosticSeverity.Error,
  // Warning — might fail, security risk, or deprecated
  events: vscode.DiagnosticSeverity.Warning,
  "runner-label": vscode.DiagnosticSeverity.Warning,
  permissions: vscode.DiagnosticSeverity.Warning,
  credentials: vscode.DiagnosticSeverity.Warning,
  "deprecated-commands": vscode.DiagnosticSeverity.Warning,
  id: vscode.DiagnosticSeverity.Warning,
  glob: vscode.DiagnosticSeverity.Warning,
  pyflakes: vscode.DiagnosticSeverity.Warning,
  // Information — surprising behavior or style
  "if-cond": vscode.DiagnosticSeverity.Information,
  "env-var": vscode.DiagnosticSeverity.Information,
};

/** Maps arbitre levels to VS Code diagnostic severities. */
const arbitreSeverityMap: Record<string, vscode.DiagnosticSeverity> = {
  error: vscode.DiagnosticSeverity.Error,
  warn: vscode.DiagnosticSeverity.Warning,
  info: vscode.DiagnosticSeverity.Information,
};

/** Explain that the executable of the selected engine does not exist. */
export function notFoundMessage(config: ActionlintConfig): string {
  const { actionlint, arbitre } = ENGINES;
  if (config.detection?.found === false) {
    return (
      "Neither actionlint nor arbitre could be run. Install " +
      `actionlint (${actionlint.installUrl}) or ` +
      `arbitre (${arbitre.installUrl}), or set ` +
      `actionlint.${actionlint.executableSetting} or ` +
      `actionlint.${arbitre.executableSetting} in settings.`
    );
  }
  const engine = ENGINES[config.engine];
  return (
    `${engine.name} binary not found at "${config.executable}". ` +
    `Install it (${engine.installUrl}) ` +
    `or set actionlint.${engine.executableSetting} in settings.`
  );
}

/**
 * Basenames of the config files to consider, in priority order. Covers
 * every engine while it is unknown which one will run.
 */
export function configFileNamesFor(config?: ActionlintConfig): string[] {
  const engines =
    config && config.detection?.found !== false
      ? [ENGINES[config.engine]]
      : Object.values(ENGINES);
  return engines.flatMap((engine) => engine.configFileNames);
}

/** Flags both engines share, apart from the number of dashes. */
function sharedFlags(dashes: "-" | "--", config: ActionlintConfig): string[] {
  const args: string[] = [];
  for (const pattern of config.ignoreErrors ?? []) {
    args.push(`${dashes}ignore`, pattern);
  }
  if (config.shellcheckExecutable) {
    args.push(`${dashes}shellcheck`, config.shellcheckExecutable);
  }
  if (config.pyflakesExecutable) {
    args.push(`${dashes}pyflakes`, config.pyflakesExecutable);
  }
  return args;
}

/** Parse a documentation URL, accepting only http and https. */
function parseDocUrl(docUrl: unknown): vscode.Uri | undefined {
  if (typeof docUrl !== "string") {
    return undefined;
  }
  try {
    const url = new URL(docUrl);
    return url.protocol === "http:" || url.protocol === "https:"
      ? vscode.Uri.parse(url.href)
      : undefined;
  } catch {
    return undefined;
  }
}

export const ENGINES: Readonly<Record<EngineId, Engine>> = {
  actionlint: {
    name: "actionlint",
    installUrl: "https://github.com/rhysd/actionlint/blob/main/docs/install.md",
    executableSetting: "executable",
    configFileNames: ["actionlint.yaml", "actionlint.yml"],
    initArgs: ["-init-config"],
    lintArgs: (stdinFilename, config) => [
      "-format",
      "{{json .}}",
      "-stdin-filename",
      stdinFilename,
      ...sharedFlags("-", config),
    ],
    ruleKeys: (finding) => [finding.kind],
    severity: (finding, shellcheckSeverity) =>
      shellcheckSeverity ??
      kindSeverityMap[finding.kind] ??
      vscode.DiagnosticSeverity.Error,
    code: (finding, shellcheckCode) =>
      shellcheckCode ? `shellcheck:${shellcheckCode}` : finding.kind,
    codePointColumns: false,
    shellcheckAtRunKey: true,
    filenameSetsFileType: false,
  },
  arbitre: {
    name: "arbitre",
    installUrl: "https://arbitre.jdx.dev/install",
    executableSetting: "arbitreExecutable",
    configFileNames: [
      "arbitre.yaml",
      "arbitre.yml",
      "jactionlint.yaml",
      "jactionlint.yml",
      "actionlint.yaml",
      "actionlint.yml",
    ],
    initArgs: ["--init-config"],
    lintArgs: (stdinFilename, config) => [
      "--format",
      "json",
      // Online checks send requests while typing, and their retries can
      // outlast the process timeout.
      "--no-online",
      "--stdin-filename",
      stdinFilename,
      ...sharedFlags("--", config),
    ],
    ruleKeys: (finding) =>
      finding.id === undefined ? [finding.kind] : [finding.id, finding.kind],
    severity: (finding, shellcheckSeverity) => {
      const level =
        arbitreSeverityMap[finding.severity ?? ""] ??
        vscode.DiagnosticSeverity.Error;
      // DiagnosticSeverity counts up from Error to Hint, so the larger
      // value is the less severe one.
      return Math.max(level, shellcheckSeverity ?? level);
    },
    code: (finding, shellcheckCode) => {
      const value = shellcheckCode
        ? `shellcheck:${shellcheckCode}`
        : (finding.id ?? finding.kind);
      const target = parseDocUrl(finding.doc_url);
      return target ? { value, target } : value;
    },
    codePointColumns: true,
    shellcheckAtRunKey: false,
    filenameSetsFileType: true,
  },
};
