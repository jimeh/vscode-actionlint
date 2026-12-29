import { execFile } from "node:child_process";
import * as vscode from "vscode";
import { ENGINES } from "./engines";
import type {
  ActionlintConfig,
  ActionlintSettings,
  EngineDetection,
  EngineId,
} from "./types";

/** Check whether an executable runs in a directory. */
export type Probe = (executable: string, cwd: string) => Promise<boolean>;

/**
 * Ask an executable for its version. Looking it up on `PATH` is not enough:
 * version managers such as mise keep shims there that fail when the tool is
 * not active in the directory.
 */
export function probeExecutable(
  executable: string,
  cwd: string,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const proc = execFile(
      executable,
      ["--version"],
      { cwd, timeout: 10_000 },
      (error) => resolve(!error),
    );
    // Wrappers can wait for input before they start the linter.
    proc.stdin?.on("error", () => {});
    proc.stdin?.end();
    // execFile throws for paths it cannot start at all, e.g. an empty one.
  }).catch(() => false);
}

/** Engine that the settings determine without looking for executables. */
function configuredEngine(settings: ActionlintSettings): EngineId | undefined {
  if (settings.engine !== "auto") {
    return settings.engine;
  }
  // Someone who set a path wants to know when it does not work, rather than
  // get another linter.
  return settings.executables.actionlint !== ENGINES.actionlint.name
    ? "actionlint"
    : undefined;
}

type Entry = {
  /** Latest outcome. */
  last?: EngineDetection;
  /** Whether `last` can be used without checking again. */
  valid: boolean;
  /** Running check, shared by everyone who needs its outcome. */
  pending?: Promise<EngineDetection>;
};

function toConfig(
  settings: ActionlintSettings,
  engine: EngineId,
  detection?: EngineDetection,
): ActionlintConfig {
  const { executables, ...common } = settings;
  return { ...common, engine, executable: executables[engine], detection };
}

/**
 * Determines which engine to run in a directory. With the `auto` setting
 * that is actionlint if it runs there, and otherwise arbitre. The choice is
 * kept until it is cleared or invalidated, so that the engine does not
 * change while someone is working. Only {@link resolve} checks executables.
 */
export class EngineDetector {
  private entries = new Map<string, Entry>();
  private readonly changed = new vscode.EventEmitter<string>();

  /**
   * Fires with the directory when a check had another outcome than the one
   * before it, right before callers of {@link resolve} get that outcome.
   */
  readonly onDidChange = this.changed.event;

  constructor(private readonly probe: Probe = probeExecutable) {}

  /** Config for a directory, if no check is needed to determine it. */
  known(
    settings: ActionlintSettings,
    cwd: string,
  ): ActionlintConfig | undefined {
    const entry = this.entries.get(cwd);
    return configuredEngine(settings) !== undefined || entry?.valid
      ? this.latest(settings, cwd)
      : undefined;
  }

  /** Config from the latest check, even if that has to be repeated. */
  latest(
    settings: ActionlintSettings,
    cwd: string,
  ): ActionlintConfig | undefined {
    const configured = configuredEngine(settings);
    if (configured !== undefined) {
      return toConfig(settings, configured);
    }
    const last = this.entries.get(cwd)?.last;
    return last && toConfig(settings, last.engine, last);
  }

  /** Config for a directory, looking for an engine if necessary. */
  async resolve(
    settings: ActionlintSettings,
    cwd: string,
  ): Promise<ActionlintConfig> {
    const known = this.known(settings, cwd);
    if (known) {
      return known;
    }
    let entry = this.entries.get(cwd);
    if (!entry) {
      entry = { valid: false };
      this.entries.set(cwd, entry);
    }
    entry.pending ??= this.detect(settings, cwd, entry);
    const detection = await entry.pending;
    return toConfig(settings, detection.engine, detection);
  }

  /** Check a directory again the next time its engine is needed. */
  invalidate(cwd: string): void {
    const entry = this.entries.get(cwd);
    if (entry) {
      entry.valid = false;
    }
  }

  /** Forget every choice, e.g. because the settings changed. */
  clear(): void {
    this.entries.clear();
  }

  private async detect(
    settings: ActionlintSettings,
    cwd: string,
    entry: Entry,
  ): Promise<EngineDetection> {
    const { executables } = settings;
    let detection: EngineDetection = { engine: "actionlint", found: false };
    for (const engine of ["actionlint", "arbitre"] as const) {
      if (await this.probe(executables[engine], cwd)) {
        detection = { engine, found: true };
        break;
      }
    }
    const { last } = entry;
    entry.last = detection;
    // Without an engine, look again on the next lint, so that installing
    // one takes effect.
    entry.valid = detection.found;
    entry.pending = undefined;
    if (
      // Not when the choice was cleared during the check.
      this.entries.get(cwd) === entry &&
      (last?.engine !== detection.engine || last.found !== detection.found)
    ) {
      this.changed.fire(cwd);
    }
    return detection;
  }
}
