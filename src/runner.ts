import { execFile } from "node:child_process";
import { ENGINES, notFoundMessage } from "./engines";
import type { ActionlintError, ActionlintConfig } from "./types";
import { normalizePath } from "./utils";

/** Result of running the selected engine on a single file. */
export interface RunResult {
  errors: ActionlintError[];
  /** Present when the engine failed to execute (not lint errors). */
  executionError?: string;
  /** What kind of failure `executionError` describes. */
  failure?: "notInstalled" | "failed";
  /** Whether the executable itself failed to run, not the linter. */
  brokenBinary?: boolean;
  /** Non-fatal warning (e.g. exit code 1 with no parseable output). */
  warning?: string;
  /** The executable that was invoked. */
  command?: string;
  /** The full argument list passed to the executable. */
  args?: string[];
  /** Process exit code (0 = clean, 1 = lint errors, >= 2 = fatal). */
  exitCode?: number;
  /** Raw stderr output from the engine, if any. */
  stderr?: string;
}

/** Check that parsed output has the fields diagnostics depend on. */
function isFindings(parsed: unknown): parsed is ActionlintError[] {
  return (
    Array.isArray(parsed) &&
    parsed.every(
      (item) =>
        typeof item === "object" &&
        item !== null &&
        typeof item.message === "string" &&
        typeof item.line === "number" &&
        typeof item.column === "number",
    )
  );
}

/**
 * Runs the selected engine against the given file content via stdin.
 *
 * Passes a stdin filename so the engine can infer context (e.g.
 * repo-relative path for config lookup) and requests JSON output.
 *
 * @param content    Full text of the workflow file.
 * @param filePath   Workspace-relative or absolute path passed
 *                   as the stdin filename.
 * @param config     Extension configuration.
 * @param cwd        Working directory (workspace root, so
 *                   config files in `.github/` are found).
 * @param isTrusted  Whether the workspace is trusted. When false,
 *                   `additionalArgs` from config are ignored.
 * @param signal     Optional AbortSignal for cancellation.
 */
export function runActionlint(
  content: string,
  filePath: string,
  config: ActionlintConfig,
  cwd: string,
  isTrusted: boolean = true,
  signal?: AbortSignal,
): Promise<RunResult> {
  return new Promise<RunResult>((resolve) => {
    // Already aborted — resolve immediately.
    if (signal?.aborted) {
      resolve({ errors: [] });
      return;
    }
    const engine = ENGINES[config.engine];

    // Normalize Windows backslashes so the engine always sees
    // forward-slash paths for the stdin filename.
    const args = engine.lintArgs(normalizePath(filePath), config);

    if (isTrusted) {
      args.push(...(config.additionalArgs ?? []));
    }
    args.push("-");

    /** Resolve with command/args attached to every result. */
    const done = (
      result: RunResult,
      extra?: { exitCode?: number; stderr?: string },
    ): void => {
      resolve({
        ...result,
        command: config.executable,
        args,
        ...extra,
      });
    };

    const proc = execFile(
      config.executable,
      args,
      {
        cwd,
        maxBuffer: 1024 * 1024,
        timeout: 10_000,
        signal,
      },
      (error, stdout, stderr) => {
        // Aborted via signal — treat as cancellation.
        if (signal?.aborted) {
          done({ errors: [] });
          return;
        }

        // ENOENT: binary not found.
        if (error && "code" in error && error.code === "ENOENT") {
          done(
            {
              errors: [],
              failure: "notInstalled",
              executionError: notFoundMessage(config),
            },
            { stderr },
          );
          return;
        }

        // Process killed by us (timeout) or ended by a signal.
        if (error && (error.killed || error.signal)) {
          done(
            {
              errors: [],
              failure: "failed",
              // Not when we ended it. macOS kills binaries with an invalid
              // signature, for example.
              brokenBinary: !error.killed,
              executionError:
                `${engine.name} process was killed` +
                (error.signal ? ` (${error.signal})` : ""),
            },
            { stderr },
          );
          return;
        }

        // Other system-level errors (EACCES, ETIMEDOUT, etc.).
        if (
          error &&
          "code" in error &&
          typeof error.code === "string" &&
          error.code !== "ENOENT"
        ) {
          done(
            {
              errors: [],
              failure: "failed",
              // Too much output is a problem of this lint only.
              brokenBinary: error.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
              executionError:
                `${engine.name} execution failed (${error.code}): ` +
                (error.message || "unknown error"),
            },
            { stderr },
          );
          return;
        }

        // Exit code 0: no issues. 1: issues found (normal).
        // Exit code >= 2: CLI or fatal error.
        const exitCode =
          error && "code" in error && typeof error.code === "number"
            ? error.code
            : 0;

        if (exitCode >= 2) {
          done(
            {
              errors: [],
              failure: "failed",
              // Shells and shims use these for commands they cannot run.
              brokenBinary: exitCode === 126 || exitCode === 127,
              executionError:
                `${engine.name} exited with code ${exitCode}: ` +
                (stderr || stdout || "unknown error"),
            },
            { exitCode, stderr },
          );
          return;
        }

        // Shims that cannot run the linter also exit with code 1, but
        // without findings.
        const brokenBinary = exitCode === 1;

        // Parse JSON output.
        try {
          const output = stdout.trim();
          const parsed: unknown = output ? JSON.parse(output) : null;
          if (
            parsed === null ||
            (Array.isArray(parsed) && parsed.length === 0)
          ) {
            if (exitCode === 1) {
              done(
                {
                  errors: [],
                  brokenBinary,
                  warning:
                    `Unexpected output from ${engine.name} ` +
                    "(exit code 1 but no errors in output). " +
                    "This may indicate the executable is a " +
                    `shim that failed to run ${engine.name}. ` +
                    'Set "actionlint.logLevel" to "debug" ' +
                    "for details.",
                },
                { exitCode, stderr },
              );
              return;
            }
            done({ errors: [] }, { exitCode, stderr });
            return;
          }
          if (!isFindings(parsed)) {
            done(
              {
                errors: [],
                failure: "failed",
                brokenBinary,
                executionError: `${engine.name} returned unexpected output format`,
              },
              { exitCode, stderr },
            );
            return;
          }
          done({ errors: parsed }, { exitCode, stderr });
        } catch {
          const preview =
            stdout.length > 500
              ? stdout.slice(0, 500) + `... (${stdout.length} chars)`
              : stdout;
          done(
            {
              errors: [],
              failure: "failed",
              brokenBinary,
              executionError: `Failed to parse ${engine.name} output: ${preview}`,
            },
            { exitCode, stderr },
          );
        }
      },
    );

    // Write file content to stdin.
    if (proc.stdin) {
      // Writing to a process that exits without reading stdin emits
      // EPIPE here. The callback reports how the process ended.
      proc.stdin.on("error", () => {});
      try {
        proc.stdin.write(content);
        proc.stdin.end();
      } catch {
        // Process already exited; callback handles the error.
      }
    }
  }).catch((error: unknown) => ({
    // execFile throws when it cannot start a process at all, e.g. for an
    // empty executable path.
    errors: [],
    failure: "failed",
    brokenBinary: true,
    executionError:
      `${ENGINES[config.engine].name} could not be started: ` +
      (error instanceof Error ? error.message : String(error)),
    command: config.executable,
  }));
}
