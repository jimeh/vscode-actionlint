import * as assert from "assert";
import * as vscode from "vscode";
import { ENGINES } from "../engines";
import { StatusBar } from "../status-bar";

suite("StatusBar", () => {
  let statusBar: StatusBar;

  setup(() => {
    statusBar = new StatusBar();
  });

  teardown(() => {
    statusBar.dispose();
  });

  test("initial state is idle", () => {
    assert.strictEqual(statusBar.state, "idle");
  });

  test("running() sets state to running", () => {
    statusBar.running("actionlint");
    assert.strictEqual(statusBar.state, "running");
  });

  test("running() without arg sets state to running", () => {
    statusBar.running();
    assert.strictEqual(statusBar.state, "running");
  });

  test("hide() sets state to hidden", () => {
    statusBar.hide();
    assert.strictEqual(statusBar.state, "hidden");
  });

  test("idle → running → idle cycle", () => {
    assert.strictEqual(statusBar.state, "idle");
    statusBar.running();
    assert.strictEqual(statusBar.state, "running");
    statusBar.idle();
    assert.strictEqual(statusBar.state, "idle");
  });

  test("idle → notInstalled → idle cycle", () => {
    assert.strictEqual(statusBar.state, "idle");
    statusBar.notInstalled("/usr/bin/actionlint");
    assert.strictEqual(statusBar.state, "notInstalled");
    statusBar.idle();
    assert.strictEqual(statusBar.state, "idle");
  });

  test("idle → unexpectedOutput → idle cycle", () => {
    assert.strictEqual(statusBar.state, "idle");
    statusBar.unexpectedOutput();
    assert.strictEqual(statusBar.state, "unexpectedOutput");
    statusBar.idle();
    assert.strictEqual(statusBar.state, "idle");
  });

  test("hide → idle restores state", () => {
    statusBar.hide();
    assert.strictEqual(statusBar.state, "hidden");
    statusBar.idle();
    assert.strictEqual(statusBar.state, "idle");
  });

  test("tooltips are untrusted markdown", () => {
    statusBar.notInstalled("actionlint`](command:evil)");
    const item = (statusBar as unknown as { item: vscode.StatusBarItem }).item;
    const tooltip = item.tooltip as vscode.MarkdownString;

    assert.ok(tooltip instanceof vscode.MarkdownString);
    assert.notStrictEqual(tooltip.isTrusted, true);
  });

  test("tooltip links to config file when present", () => {
    statusBar.idle("actionlint", [
      {
        name: "my-project",
        folderUri: "file:///home/user/my-project",
        hasConfig: true,
        configFile: "actionlint.yml",
        configUri: "file:///home/user/my-project/.github/actionlint.yml",
      },
    ]);
    const item = (statusBar as unknown as { item: vscode.StatusBarItem }).item;
    const tooltip = item.tooltip as vscode.MarkdownString;

    assert.ok(
      tooltip.value.includes("command:vscode.open"),
      "Should contain vscode.open command link",
    );
    assert.ok(
      tooltip.value.includes(".github/actionlint.yml"),
      "Should show actual config filename",
    );
    const trusted = tooltip.isTrusted as {
      enabledCommands: string[];
    };
    assert.ok(
      trusted.enabledCommands.includes("vscode.open"),
      "isTrusted should include vscode.open",
    );
  });

  test("tooltip links to init-config when config missing", () => {
    statusBar.idle("actionlint", [
      {
        name: "my-project",
        folderUri: "file:///home/user/my-project",
        hasConfig: false,
      },
    ]);
    const item = (statusBar as unknown as { item: vscode.StatusBarItem }).item;
    const tooltip = item.tooltip as vscode.MarkdownString;

    assert.ok(
      tooltip.value.includes("command:actionlint.initConfig"),
      "Should contain initConfig command link",
    );
    assert.ok(
      !tooltip.value.includes("command:vscode.open"),
      "Should not contain vscode.open link",
    );
  });

  test("multi-root tooltip shows per-folder config links", () => {
    statusBar.idle("actionlint", [
      {
        name: "app",
        folderUri: "file:///home/user/app",
        hasConfig: true,
        configFile: "actionlint.yaml",
        configUri: "file:///home/user/app/.github/actionlint.yaml",
      },
      {
        name: "lib",
        folderUri: "file:///home/user/lib",
        hasConfig: false,
      },
    ]);
    const item = (statusBar as unknown as { item: vscode.StatusBarItem }).item;
    const tooltip = item.tooltip as vscode.MarkdownString;

    assert.ok(
      tooltip.value.includes("command:vscode.open"),
      "Should contain vscode.open for folder with config",
    );
    assert.ok(
      tooltip.value.includes("command:actionlint.initConfig"),
      "Should contain initConfig for folder without config",
    );
    const trusted = tooltip.isTrusted as {
      enabledCommands: string[];
    };
    assert.ok(
      trusted.enabledCommands.includes("vscode.open"),
      "isTrusted should include vscode.open",
    );
    assert.ok(
      trusted.enabledCommands.includes("actionlint.initConfig"),
      "isTrusted should include actionlint.initConfig",
    );
  });

  test("config file link falls back when URI missing", () => {
    statusBar.idle("actionlint", [
      {
        name: "my-project",
        folderUri: "file:///home/user/my-project",
        hasConfig: true,
        configFile: "actionlint.yaml",
        // no configUri
      },
    ]);
    const item = (statusBar as unknown as { item: vscode.StatusBarItem }).item;
    const tooltip = item.tooltip as vscode.MarkdownString;

    assert.ok(
      !tooltip.value.includes("command:vscode.open"),
      "Should not contain vscode.open without URI",
    );
    assert.ok(
      tooltip.value.includes("`.github/actionlint.yaml`"),
      "Should show config filename as inline code",
    );
  });

  test("config filename with markdown chars is escaped", () => {
    statusBar.idle("actionlint", [
      {
        name: "my-project",
        folderUri: "file:///home/user/my-project",
        hasConfig: true,
        configFile: "](command:evil)",
        configUri: "file:///home/user/my-project/.github/evil",
      },
    ]);
    const item = (statusBar as unknown as { item: vscode.StatusBarItem }).item;
    const tooltip = item.tooltip as vscode.MarkdownString;

    // appendText escapes ] and ( so the injection can't break
    // out of the link display text to form a new command link.
    assert.ok(
      tooltip.value.includes("\\]\\(command"),
      "Brackets/parens in configFile must be backslash-escaped",
    );
    // The only valid command link should be the real vscode.open
    const commandLinks = tooltip.value.match(/(?<!\\)\]\(command:/g);
    assert.strictEqual(
      commandLinks?.length,
      1,
      "Should have exactly one unescaped command link",
    );
    assert.ok(
      tooltip.value.includes("command:vscode.open"),
      "The one command link should be vscode.open",
    );
  });

  test("names the engine in text and tooltip", () => {
    const item = (statusBar as unknown as { item: vscode.StatusBarItem }).item;
    const { arbitre } = ENGINES;
    const show = [
      () => statusBar.idle(undefined, undefined, arbitre),
      () => statusBar.running(undefined, undefined, arbitre),
      () => statusBar.notInstalled(undefined, undefined, arbitre),
      () => statusBar.unexpectedOutput(undefined, undefined, arbitre),
      () => statusBar.failed("boom", undefined, undefined, arbitre),
    ];
    for (const setState of show) {
      setState();
      const { value } = item.tooltip as vscode.MarkdownString;
      assert.match(item.text, / arbitre$/, statusBar.state);
      assert.ok(value.startsWith("**arbitre** - "), statusBar.state);
      assert.ok(value.includes("`arbitre`"), "Should default the binary name");
    }
  });

  test("notInstalled links to the engine's install page and setting", () => {
    statusBar.notInstalled("arbitre", undefined, ENGINES.arbitre);
    const item = (statusBar as unknown as { item: vscode.StatusBarItem }).item;
    const { value } = item.tooltip as vscode.MarkdownString;
    assert.ok(
      value.includes("[Install arbitre](https://arbitre.jdx.dev/install)"),
    );
    assert.ok(value.includes("`actionlint.arbitreExecutable`"));
  });

  test("tells when the engine was selected automatically", () => {
    const item = (statusBar as unknown as { item: vscode.StatusBarItem }).item;
    const value = () => (item.tooltip as vscode.MarkdownString).value;
    statusBar.idle("arbitre", undefined, ENGINES.arbitre, {
      engine: "arbitre",
      found: true,
    });
    assert.ok(value().includes("`arbitre` (selected automatically)"));
    statusBar.idle("arbitre", undefined, ENGINES.arbitre);
    assert.ok(!value().includes("automatically"));
  });

  test("notInstalled offers every engine when none was found", () => {
    statusBar.notInstalled(undefined, undefined, undefined, {
      engine: "actionlint",
      found: false,
    });
    const item = (statusBar as unknown as { item: vscode.StatusBarItem }).item;
    const { value } = item.tooltip as vscode.MarkdownString;
    for (const engine of Object.values(ENGINES)) {
      assert.ok(
        value.includes(`[Install ${engine.name}](${engine.installUrl})`),
      );
      assert.ok(value.includes(`\`actionlint.${engine.executableSetting}\``));
    }
  });

  test("failed shows the error as text, not markdown", () => {
    statusBar.failed("unknown key [x](command:actionlint.initConfig)", "arb", [
      {
        name: "my-project",
        folderUri: "file:///home/user/my-project",
        hasConfig: false,
      },
    ]);
    assert.strictEqual(statusBar.state, "failed");
    const item = (statusBar as unknown as { item: vscode.StatusBarItem }).item;
    const tooltip = item.tooltip as vscode.MarkdownString;

    assert.ok(tooltip.value.includes("unknown"));
    // Only the extension's own link may run a command.
    assert.strictEqual(tooltip.value.match(/(?<!\\)\]\(command:/g)?.length, 1);
    assert.deepStrictEqual(tooltip.isTrusted, {
      enabledCommands: ["actionlint.initConfig"],
    });
  });

  test("text from the workspace cannot form an autolink", () => {
    const link = "<command:vscode.open?%5B%22https://example.com%22%5D#x>";
    const folder = {
      name: link,
      folderUri: "file:///home/user/my-project",
      hasConfig: false,
    };
    statusBar.failed(`unknown key ${link}`, "arb", [folder, folder]);
    const item = (statusBar as unknown as { item: vscode.StatusBarItem }).item;
    const { value } = item.tooltip as vscode.MarkdownString;
    assert.strictEqual(value.match(/&lt;command:/g)?.length, 3);
    assert.ok(!value.includes("<"));
  });

  test("dispose does not throw", () => {
    // Dispose is called in teardown, but test explicit call.
    statusBar.dispose();
    // Create a new one for teardown to dispose.
    statusBar = new StatusBar();
  });
});
