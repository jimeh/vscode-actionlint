/** Linters the extension can run. */
export type EngineId = "actionlint" | "arbitre";

/** Value of the `actionlint.engine` setting. */
export type EngineSetting = EngineId | "auto";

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

/** Settings that do not depend on the engine. */
interface CommonSettings {
  enable: boolean;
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

/** Extension settings as declared in package.json. */
export interface ActionlintSettings extends CommonSettings {
  engine: EngineSetting;
  /** Executable of each engine. */
  executables: Record<EngineId, string>;
}

/** Settings after the engine to run has been determined. */
export interface ActionlintConfig extends CommonSettings {
  engine: EngineId;
  /** Executable of the selected engine. */
  executable: string;
  /** Check that chose the engine. Absent when the settings determine it. */
  detection?: EngineDetection;
}

/**
 * Outcome of checking for an engine that runs. Compare by reference to tell
 * whether something belongs to the current outcome for a directory.
 */
export interface EngineDetection {
  readonly engine: EngineId;
  /** When false, no engine runs and `engine` is only a stand-in. */
  readonly found: boolean;
}
