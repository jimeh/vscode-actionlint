import * as vscode from "vscode";
import { ENGINES, type Engine } from "./engines";
import type { ActionlintError } from "./types";

/**
 * Captures details from shellcheck messages embedded by the linters.
 * Groups: [1]=SC code, [2]=severity, [3]=line, [4]=col, [5]=description.
 */
const shellcheckRe = /\b(SC\d+):(error|warning|info|style):(\d+):(\d+):\s*(.*)/;

const shellcheckSeverityMap: Record<string, vscode.DiagnosticSeverity> = {
  error: vscode.DiagnosticSeverity.Error,
  warning: vscode.DiagnosticSeverity.Warning,
  info: vscode.DiagnosticSeverity.Information,
  style: vscode.DiagnosticSeverity.Hint,
};

/** Maps user-facing severity names to VS Code DiagnosticSeverity. */
const userSeverityMap = new Map<unknown, vscode.DiagnosticSeverity>([
  ["error", vscode.DiagnosticSeverity.Error],
  ["warning", vscode.DiagnosticSeverity.Warning],
  ["information", vscode.DiagnosticSeverity.Information],
  ["hint", vscode.DiagnosticSeverity.Hint],
]);

/**
 * Derive VS Code severity from a finding.
 *
 * Priority: valid user override → the engine's own severity.
 */
function toSeverity(
  finding: ActionlintError,
  engine: Engine,
  overrides: Record<string, string>,
  shellcheckSeverity: vscode.DiagnosticSeverity | undefined,
): vscode.DiagnosticSeverity {
  for (const key of engine.ruleKeys(finding)) {
    const severity = userSeverityMap.get(overrides[key]);
    if (severity !== undefined) {
      return severity;
    }
  }
  return engine.severity(finding, shellcheckSeverity);
}

/** Unit in which a linter counts columns. */
type ColumnUnit = "utf16" | "codePoint" | "utf8";

/**
 * Convert an offset to the UTF-16 offset VS Code uses. Offsets past the
 * end of the text stay past it.
 */
function toUtf16Offset(text: string, count: number, unit: ColumnUnit): number {
  if (unit === "utf16") {
    return count;
  }
  let remaining = count;
  let offset = 0;
  for (const char of text) {
    if (remaining <= 0) {
      break;
    }
    remaining -= unit === "utf8" ? Buffer.byteLength(char) : 1;
    offset += char.length;
  }
  return offset + Math.max(0, remaining);
}

/**
 * Captures line:col and description from pyflakes messages
 * embedded by the linters.
 * Groups: [1]=line, [2]=col, [3]=description.
 */
const pyflakesRe = /^pyflakes reported issue in this script: (\d+):(\d+): (.*)/;

/** Parsed script-relative position (1-based). */
export interface ScriptPosition {
  line: number;
  col: number;
}

/**
 * Extract script-relative position from a shellcheck message.
 * Returns undefined when the message lacks the expected pattern.
 */
export function parseShellcheckPosition(
  message: string,
): ScriptPosition | undefined {
  const m = shellcheckRe.exec(message);
  if (!m) {
    return undefined;
  }
  const line = parseInt(m[3]!, 10);
  const col = parseInt(m[4]!, 10);
  if (line < 1 || col < 1) {
    return undefined;
  }
  return { line, col };
}

/**
 * Extract script-relative position from a pyflakes message.
 * Returns undefined when the message lacks the expected pattern.
 */
export function parsePyflakesPosition(
  message: string,
): ScriptPosition | undefined {
  const m = pyflakesRe.exec(message);
  if (!m) {
    return undefined;
  }
  const line = parseInt(m[1]!, 10);
  const col = parseInt(m[2]!, 10);
  if (line < 1 || col < 1) {
    return undefined;
  }
  return { line, col };
}

/**
 * Resolve a script-relative position to a document Range.
 * Returns undefined when resolution fails (caller falls back
 * to the position the engine reported).
 *
 * @param runLine    0-based document line of the `run:` keyword
 * @param scriptPos  1-based line:col within the script body
 * @param lines      Document text split by newlines
 * @param unit       What `scriptPos.col` counts
 */
export function resolveScriptRange(
  runLine: number,
  scriptPos: ScriptPosition,
  lines: string[],
  unit: ColumnUnit = "utf16",
): vscode.Range | undefined {
  if (runLine < 0 || runLine >= lines.length) {
    return undefined;
  }

  const runText = lines[runLine]!;
  const runIdx = runText.indexOf("run:");
  if (runIdx === -1) {
    return undefined;
  }

  // Everything after "run:", then skip whitespace to find value.
  const afterColon = runText.substring(runIdx + 4);
  const value = afterColon.trimStart();
  if (value.length === 0) {
    return undefined;
  }

  const valueOffset = runIdx + 4 + (afterColon.length - value.length);

  if (/^[|>]/.test(value)) {
    // Block scalar (literal | or folded >).
    // Body starts on the next line; indentation is determined
    // by the first non-empty content line.
    const bodyStart = runLine + 1;

    let indentRef = bodyStart;
    while (indentRef < lines.length && lines[indentRef]!.trim() === "") {
      indentRef++;
    }
    if (indentRef >= lines.length) {
      return undefined;
    }

    const refLine = lines[indentRef]!;
    const indent = refLine.length - refLine.trimStart().length;

    const docLine = bodyStart + (scriptPos.line - 1);
    if (docLine < 0 || docLine >= lines.length) {
      return undefined;
    }

    const docText = lines[docLine]!;
    const docCol =
      indent + toUtf16Offset(docText.slice(indent), scriptPos.col - 1, unit);
    if (docCol < 0) {
      return undefined;
    }

    const endCol = Math.max(docCol + 1, docText.trimEnd().length);
    return new vscode.Range(docLine, docCol, docLine, endCol);
  }

  // Inline scalar (plain, single-quoted, or double-quoted).
  if (scriptPos.line !== 1) {
    return undefined;
  }

  const quoteOffset = value.startsWith('"') || value.startsWith("'") ? 1 : 0;
  const lineText = lines[runLine]!;
  const scriptStart = valueOffset + quoteOffset;
  const docCol =
    scriptStart +
    toUtf16Offset(lineText.slice(scriptStart), scriptPos.col - 1, unit);
  if (docCol < 0 || docCol >= lineText.length) {
    return undefined;
  }

  const endCol = Math.max(docCol + 1, lineText.trimEnd().length);
  return new vscode.Range(runLine, docCol, runLine, endCol);
}

/**
 * Converts linter findings to VS Code Diagnostic objects.
 *
 * The linters use 1-based line/column numbers;
 * VS Code uses 0-based line/column numbers.
 *
 * Ranges always span a single line: actionlint provides no
 * `end_line`, and for a multi-line region arbitre's `end_column`
 * is the end of the region on the first line.
 *
 * When `documentText` is provided, findings reported at the `run:`
 * keyword (pyflakes, and shellcheck with actionlint) are resolved to
 * their actual position within the script body, and code point columns
 * are converted to UTF-16. It must be the text that was linted.
 */
export function toDiagnostics(
  errors: ActionlintError[],
  overrides: Record<string, string> = {},
  documentText?: string,
  engine: Engine = ENGINES.actionlint,
): vscode.Diagnostic[] {
  let splitLines: string[] | undefined;
  const getLines = (): string[] =>
    (splitLines ??= documentText?.split("\n") ?? []);

  return errors.map((err) => {
    const line = Math.max(0, err.line - 1);
    let col = Math.max(0, err.column - 1);
    // end_column is 1-based inclusive; VS Code Range end is 0-based
    // exclusive. 1-based inclusive == 0-based exclusive, so use as-is.
    let endCol = Math.max(
      col + 1,
      err.end_column > err.column ? err.end_column : col + 1,
    );

    if (engine.codePointColumns) {
      const lineText = getLines()[line] ?? "";
      col = toUtf16Offset(lineText, col, "codePoint");
      endCol = toUtf16Offset(lineText, endCol, "codePoint");
    }

    let range = new vscode.Range(line, col, line, endCol);
    let message = err.message;
    let shellcheckCode: string | undefined;
    let shellcheckSeverity: vscode.DiagnosticSeverity | undefined;
    let scriptPos: ScriptPosition | undefined;
    let scriptUnit: ColumnUnit = "utf16";

    if (err.kind === "shellcheck") {
      const m = shellcheckRe.exec(err.message);
      if (m) {
        shellcheckCode = m[1]!;
        shellcheckSeverity = shellcheckSeverityMap[m[2]!];
        if (m[5]) {
          message = m[5];
        }
        if (engine.shellcheckAtRunKey) {
          scriptPos = parseShellcheckPosition(err.message);
        }
      }
    } else if (err.kind === "pyflakes") {
      const m = pyflakesRe.exec(err.message);
      if (m) {
        if (m[3]) {
          message = m[3];
        }
        scriptPos = parsePyflakesPosition(err.message);
        // Except for syntax errors, which count code points but cannot be
        // told apart by their message.
        scriptUnit = "utf8";
      }
    }

    if (scriptPos) {
      range =
        resolveScriptRange(line, scriptPos, getLines(), scriptUnit) ?? range;
    }

    const diagnostic = new vscode.Diagnostic(
      range,
      message,
      toSeverity(err, engine, overrides, shellcheckSeverity),
    );

    diagnostic.source = engine.name;
    diagnostic.code = engine.code(err, shellcheckCode);

    return diagnostic;
  });
}
