<div align="center">

<img width="196px" src="https://github.com/jimeh/vscode-actionlint/raw/refs/heads/main/img/logo.png" alt="Logo">

# actionlint for VS Code

Lint GitHub Actions workflow files using
[actionlint](https://github.com/rhysd/actionlint) or
[arbitre](https://arbitre.jdx.dev).

[![GitHub Release](https://img.shields.io/github/v/release/jimeh/vscode-actionlint?logo=github&label=Release)](https://github.com/jimeh/vscode-actionlint/releases/latest)
[![VSCode](https://img.shields.io/badge/Marketplace-blue.svg?logoColor=white&logo=data:image/svg%2bxml;base64,PHN2ZyB2aWV3Qm94PSIwIDAgMTAwIDEwMyIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48cGF0aCBkPSJtOTkuOTkgOS41NXY4My4zM3MtMjMuOCA5LjUxLTIzLjggOS41MWwtNDEuNjktNDAuNDYtMjUuMDIgMTkuMDUtOS40OC00Ljc1di01MHM5LjUzLTQuNzkgOS41My00Ljc5bDI1LjA0IDE5LjA2IDQxLjYtNDAuNSAyMy44MyA5LjU1em0tMjYuMjYgMjMuODgtMjMuOCAxNy43OSAyMy44MSAxNy45M3YtMzUuNzJ6bS02MS45NCA3LjA3djIxLjRzMTEuOS0xMC43NyAxMS45LTEwLjc3bC0xMS45MS0xMC42M3oiIGZpbGw9IiNmZmYiLz48L3N2Zz4=)][vscode-ext]
[![OpenVSX](https://img.shields.io/badge/OpenVSX-purple.svg?logoColor=white&logo=data:image/svg%2bxml;base64,PHN2ZyB2aWV3Qm94PSIwIDAgMTMxIDEzMSIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48ZyBmaWxsPSIjZmZmIj48cGF0aCBkPSJtNDIuOCA0My4zNSAyMi42LTM5LjJoLTQ1LjN6bS0yNS40IDQ0LjNoNDUuM2wtMjIuNy0zOS4xem01MSAwIDIyLjYgMzkuMiAyMi42LTM5LjJ6Ii8+PHBhdGggZD0ibTY1LjQgNC4xNS0yMi42IDM5LjJoNDUuMnptLTI1LjQgNDQuNCAyMi43IDM5LjEgMjIuNi0zOS4xem01MSAwLTIyLjYgMzkuMWg0NS4yeiIvPjwvZz48L3N2Zz4=)][openvsx-ext]
[![GitHub Issues](https://img.shields.io/github/issues/jimeh/vscode-actionlint?logo=github&label=Issues)](https://github.com/jimeh/vscode-actionlint/issues)
[![GitHub Pull Requests](https://img.shields.io/github/issues-pr/jimeh/vscode-actionlint?logo=github&label=PRs)](https://github.com/jimeh/vscode-actionlint/pulls)
[![License](https://img.shields.io/github/license/jimeh/vscode-actionlint?label=License)](https://github.com/jimeh/vscode-actionlint/blob/main/LICENSE)

</div>

A Visual Studio Code extension that provides inline diagnostics for GitHub
Actions workflow files. It runs [actionlint] or [arbitre] against
your workflow files and surfaces errors directly in the editor as you work.

## Requirements

- **[actionlint]**, or **[arbitre]** 3.1 or later, must be installed and
  available on your `PATH` (or configured via `actionlint.executable` or
  `actionlint.arbitreExecutable`). See
  [Choosing a linter](#choosing-a-linter).
- **[shellcheck]** _(optional)_ — enables deeper lint checks for shell scripts
  in `run:` steps.
- **[pyflakes]** _(optional)_ — enables lint checks for Python scripts in
  `run:` steps.

## Getting Started

Install from the [VS Code Marketplace], [Open VSX], or via the CLI:

```sh
code --install-extension jimeh.actionlint
```

The extension activates automatically when a workspace contains a
`.github/workflows/` directory or when you open a GitHub Actions workflow file.

## Features

- Lint on type with configurable debounce (default) or on save.
- Regex-based error ignore patterns (`actionlint.ignoreErrors`).
- Per-rule diagnostic severity overrides (`actionlint.ruleSeverities`).
- Uses [actionlint] or [arbitre], whichever is installed.
- Configurable executable paths.
- Optional [shellcheck] and [pyflakes] integration for deeper `run:` step
  analysis, with errors resolved to exact positions within script bodies.
- Initialize Config command to scaffold the config file of the selected linter
  in `.github/`.
- Status bar indicator showing the selected linter and lint state.
- Output channel logging with configurable verbosity.

## Choosing a linter

By default, the extension uses actionlint if it runs in the workspace folder,
and otherwise arbitre. The status bar shows which one is in use. The choice is
kept until you change an `actionlint.*` setting or reload the window. If the
linter stops working, the extension reports that, and the next lint checks
again which one to use.

Set the engine to always use the same one:

```json
{
  "actionlint.engine": "arbitre"
}
```

Do this in the workspace settings if everyone working on a repository should get
the same findings, or if you use `actionlint.additionalArgs`, since the two
linters accept different options.

If you set `actionlint.executable` to a custom path, `auto` always uses
actionlint, and reports when that path does not work.

## Using arbitre

- The extension always passes `--no-online`, so checks that query GitHub or
  container registries do not run in the editor, even when your arbitre config
  enables them. Adding `--online` to `actionlint.additionalArgs` makes arbitre
  fail.
- arbitre reads the first of `arbitre.yaml`, `jactionlint.yaml` and
  `actionlint.yaml` (or `.yml`) that it finds in `.github/`. Unlike actionlint,
  it rejects a config file with unknown keys. The status bar shows the error.
- `actionlint.additionalArgs` is passed to whichever engine is selected, and
  arbitre rejects actionlint's single-dash options.

## Configuration

All settings live under the `actionlint.*` namespace.

| Setting                           | Type                                      | Default        | Description                                                                                                                                                                                                                                  |
| --------------------------------- | ----------------------------------------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `actionlint.enable`               | `boolean`                                 | `true`         | Enable or disable linting.                                                                                                                                                                                                                   |
| `actionlint.engine`               | `"auto"` \| `"actionlint"` \| `"arbitre"` | `"auto"`       | Linter to run on workflow files. It must be installed separately. `"auto"` uses actionlint if it is installed, and otherwise arbitre.                                                                                                        |
| `actionlint.executable`           | `string`                                  | `"actionlint"` | Path to the actionlint binary. With the `"auto"` engine, a custom path selects actionlint.                                                                                                                                                   |
| `actionlint.arbitreExecutable`    | `string`                                  | `"arbitre"`    | Path to the arbitre binary.                                                                                                                                                                                                                  |
| `actionlint.runTrigger`           | `"onSave"` \| `"onType"`                  | `"onType"`     | When to run the linter: on file save or on typing (with debounce).                                                                                                                                                                           |
| `actionlint.debounceDelay`        | `number`                                  | `300`          | Debounce delay in ms for `onType` trigger mode (50–5000).                                                                                                                                                                                    |
| `actionlint.ignoreErrors`         | `string[]`                                | `[]`           | Regex patterns to ignore matching errors (maps to ignore flags of the selected engine).                                                                                                                                                      |
| `actionlint.shellcheckExecutable` | `string`                                  | `""`           | Path to `shellcheck` binary. Empty = auto-detect.                                                                                                                                                                                            |
| `actionlint.pyflakesExecutable`   | `string`                                  | `""`           | Path to `pyflakes` binary. Empty = auto-detect.                                                                                                                                                                                              |
| `actionlint.additionalArgs`       | `string[]`                                | `[]`           | Additional arguments to pass to the selected engine, in its own syntax.                                                                                                                                                                      |
| `actionlint.logLevel`             | `"off"` \| `"info"` \| `"debug"`          | `"off"`        | Output channel logging verbosity.                                                                                                                                                                                                            |
| `actionlint.ruleSeverities`       | `object`                                  | `{}`           | Override diagnostic severity for specific rules. Keys are rule kinds (e.g. `syntax-check`, `credentials`) or, with arbitre, rule IDs (e.g. `unpinned-uses`), which take precedence. Values are `error`, `warning`, `information`, or `hint`. |

> **Note:** Settings marked as `restricted` (`engine`, `executable`,
> `arbitreExecutable`, `shellcheckExecutable`, `pyflakesExecutable`,
> `additionalArgs`) are ignored in [untrusted workspaces](https://code.visualstudio.com/docs/editor/workspace-trust).

## License

[MIT](LICENSE)

[vscode-ext]: https://marketplace.visualstudio.com/items?itemName=jimeh.actionlint
[openvsx-ext]: https://open-vsx.org/extension/jimeh/actionlint
[actionlint]: https://github.com/rhysd/actionlint
[arbitre]: https://arbitre.jdx.dev
[shellcheck]: https://github.com/koalaman/shellcheck
[pyflakes]: https://github.com/PyCQA/pyflakes
[VS Code Marketplace]: https://marketplace.visualstudio.com/items?itemName=jimeh.actionlint
[Open VSX]: https://open-vsx.org/extension/jimeh/actionlint
