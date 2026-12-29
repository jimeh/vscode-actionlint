import { execFile } from "node:child_process";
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

function withEngine(
  settings: ActionlintSettings,
  engine: EngineId,
  detection?: EngineDetection,
): ActionlintConfig {
  const { executables, ...common } = settings;
  return { ...common, engine, executable: executables[engine], detection };
}

type Detected = { engine: EngineId; detection: EngineDetection };

type Entry = {
  /** Latest outcome. */
  last?: Detected;
  /** Whether `last` can be used without checking again. */
  valid: boolean;
  /** Running check, shared by everyone who needs its outcome. */
  pending?: Promise<Detected>;
};

/**
 * Determines which engine to run in a directory. With the `auto` setting
 * that is actionlint if it runs there, and otherwise arbitre. The choice is
 * kept until it is cleared or invalidated, so that the engine does not
 * change while someone is working.
 */
export class EngineDetector {
  private entries = new Map<string, Entry>();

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
      return withEngine(settings, configured);
    }
    const last = this.entries.get(cwd)?.last;
    return last && withEngine(settings, last.engine, last.detection);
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
    const { engine, detection } = await entry.pending;
    return withEngine(settings, engine, detection);
  }

  /** Check again the next time a directory's engine is needed. */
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
  ): Promise<Detected> {
    const { executables } = settings;
    let result: Detected = { engine: "actionlint", detection: "notFound" };
    for (const engine of ["actionlint", "arbitre"] as const) {
      if (await this.probe(executables[engine], cwd)) {
        result = { engine, detection: "found" };
        break;
      }
    }
    entry.last = result;
    // Without an engine, look again on the next lint, so that installing
    // one takes effect.
    entry.valid = result.detection === "found";
    entry.pending = undefined;
    return result;
  }
}
