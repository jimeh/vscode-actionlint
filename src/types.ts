/** Linters the extension can run. */
export type EngineId = "actionlint" | "arbitre";

/**
 * A single error from the JSON output of actionlint or arbitre.
 * Field names match the linters' JSON serialization (snake_case).
 */
export interface ActionlintError {
  message: string;
  filepath: string;
  /** 1-based line number. */
  line: number;
  /** 1-based column number (start). */
  column: number;
  /** 1-based column number (end). 0 if unavailable. */
  end_column: number;
  /** Rule kind, e.g. "syntax-check", "expression", "action". */
  kind: string;
  /** Source code snippet with error indicator. */
  snippet: string;
  /** Rule ID, more specific than `kind`. arbitre only. */
  id?: string;
  /** Rule level: "error", "warn" or "info". arbitre only. */
  severity?: string;
  /** Documentation of the rule. arbitre only, absent for custom rules. */
  doc_url?: string;
}

/** Signature of the runner function used by ActionlintLinter. */
export type RunActionlint = (
  content: string,
  filePath: string,
  config: ActionlintConfig,
  cwd: string,
  isTrusted?: boolean,
  signal?: AbortSignal,
) => Promise<import("./runner").RunResult>;

/**
 * Extension configuration resolved from package.json settings.
 */
export interface ActionlintConfig {
  enable: boolean;
  engine: EngineId;
  /** Executable of the selected engine. */
  executable: string;
  runTrigger: "onSave" | "onType";
  debounceDelay: number;
  ignoreErrors: string[];
  shellcheckExecutable: string;
  pyflakesExecutable: string;
  additionalArgs: string[];
  logLevel: "off" | "info" | "debug";
  /** User overrides mapping rule kind or ID → severity name. */
  ruleSeverities: Record<string, string>;
}
