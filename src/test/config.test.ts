import * as assert from "assert";
import * as vscode from "vscode";
import { getConfig } from "../config";

suite("getConfig", () => {
  const configSection = vscode.workspace.getConfiguration("actionlint");

  teardown(async () => {
    const keys = [
      "engine",
      "arbitreExecutable",
      "executable",
      "shellcheckExecutable",
      "pyflakesExecutable",
      "additionalArgs",
      "ruleSeverities",
    ] as const;
    for (const key of keys) {
      await configSection.update(
        key,
        undefined,
        vscode.ConfigurationTarget.Workspace,
      );
      await configSection.update(
        key,
        undefined,
        vscode.ConfigurationTarget.Global,
      );
    }
  });

  test("returns expected defaults with no overrides", () => {
    const config = getConfig(true);

    assert.strictEqual(config.enable, true);
    assert.strictEqual(config.engine, "auto");
    assert.deepStrictEqual(config.executables, {
      actionlint: "actionlint",
      arbitre: "arbitre",
    });
    assert.strictEqual(config.runTrigger, "onType");
    assert.strictEqual(config.debounceDelay, 300);
    assert.deepStrictEqual(config.ignoreErrors, []);
    assert.strictEqual(config.shellcheckExecutable, "");
    assert.strictEqual(config.pyflakesExecutable, "");
    assert.deepStrictEqual(config.additionalArgs, []);
    assert.strictEqual(config.logLevel, "off");
  });

  test("untrusted mode ignores workspace executable override", async () => {
    await configSection.update(
      "executable",
      "/usr/bin/actionlint-global",
      vscode.ConfigurationTarget.Global,
    );
    await configSection.update(
      "executable",
      "./bin/actionlint-workspace",
      vscode.ConfigurationTarget.Workspace,
    );

    const trusted = getConfig(true);
    const untrusted = getConfig(false);

    assert.strictEqual(
      trusted.executables.actionlint,
      "./bin/actionlint-workspace",
    );
    assert.strictEqual(
      untrusted.executables.actionlint,
      "/usr/bin/actionlint-global",
    );
  });

  test("global actionlint executable does not apply to arbitre", async () => {
    await configSection.update(
      "executable",
      "/usr/bin/actionlint-global",
      vscode.ConfigurationTarget.Global,
    );
    await configSection.update(
      "engine",
      "arbitre",
      vscode.ConfigurationTarget.Workspace,
    );

    const defaulted = getConfig(true);
    assert.strictEqual(defaulted.engine, "arbitre");
    assert.strictEqual(defaulted.executables.arbitre, "arbitre");

    await configSection.update(
      "arbitreExecutable",
      "/usr/bin/arbitre-global",
      vscode.ConfigurationTarget.Global,
    );
    assert.strictEqual(
      getConfig(true).executables.arbitre,
      "/usr/bin/arbitre-global",
    );
  });

  test("untrusted mode ignores workspace engine and arbitre path", async () => {
    await configSection.update(
      "executable",
      "/usr/bin/actionlint-global",
      vscode.ConfigurationTarget.Global,
    );
    await configSection.update(
      "engine",
      "arbitre",
      vscode.ConfigurationTarget.Workspace,
    );
    await configSection.update(
      "arbitreExecutable",
      "./bin/arbitre-workspace",
      vscode.ConfigurationTarget.Workspace,
    );

    const trusted = getConfig(true);
    assert.strictEqual(trusted.engine, "arbitre");
    assert.strictEqual(trusted.executables.arbitre, "./bin/arbitre-workspace");

    const untrusted = getConfig(false);
    assert.strictEqual(untrusted.engine, "auto");
    assert.strictEqual(untrusted.executables.arbitre, "arbitre");

    // The user's own choice of engine still applies.
    await configSection.update(
      "engine",
      "arbitre",
      vscode.ConfigurationTarget.Global,
    );
    const userEngine = getConfig(false);
    assert.strictEqual(userEngine.engine, "arbitre");
    assert.strictEqual(userEngine.executables.arbitre, "arbitre");
  });

  test("unknown engine falls back to auto", async () => {
    await configSection.update(
      "engine",
      "constructor",
      vscode.ConfigurationTarget.Global,
    );

    const config = getConfig(true);
    assert.strictEqual(config.engine, "auto");
  });

  test("untrusted mode ignores workspace helper path overrides", async () => {
    await configSection.update(
      "shellcheckExecutable",
      "/usr/bin/shellcheck-global",
      vscode.ConfigurationTarget.Global,
    );
    await configSection.update(
      "pyflakesExecutable",
      "/usr/bin/pyflakes-global",
      vscode.ConfigurationTarget.Global,
    );
    await configSection.update(
      "shellcheckExecutable",
      "./bin/shellcheck-workspace",
      vscode.ConfigurationTarget.Workspace,
    );
    await configSection.update(
      "pyflakesExecutable",
      "./bin/pyflakes-workspace",
      vscode.ConfigurationTarget.Workspace,
    );

    const trusted = getConfig(true);
    const untrusted = getConfig(false);

    assert.strictEqual(
      trusted.shellcheckExecutable,
      "./bin/shellcheck-workspace",
    );
    assert.strictEqual(trusted.pyflakesExecutable, "./bin/pyflakes-workspace");
    assert.strictEqual(
      untrusted.shellcheckExecutable,
      "/usr/bin/shellcheck-global",
    );
    assert.strictEqual(
      untrusted.pyflakesExecutable,
      "/usr/bin/pyflakes-global",
    );
  });

  test("untrusted mode drops additional args", async () => {
    await configSection.update(
      "additionalArgs",
      ["-debug", "--color"],
      vscode.ConfigurationTarget.Global,
    );

    const trusted = getConfig(true);
    const untrusted = getConfig(false);

    assert.deepStrictEqual(trusted.additionalArgs, ["-debug", "--color"]);
    assert.deepStrictEqual(untrusted.additionalArgs, []);
  });

  test("reads ruleSeverities setting", async () => {
    const overrides = { "syntax-check": "warning", credentials: "hint" };
    await configSection.update(
      "ruleSeverities",
      overrides,
      vscode.ConfigurationTarget.Global,
    );

    const config = getConfig(true);
    assert.deepStrictEqual(config.ruleSeverities, overrides);
  });

  test("ruleSeverities defaults to empty object", () => {
    const config = getConfig(true);
    assert.deepStrictEqual(config.ruleSeverities, {});
  });
});
