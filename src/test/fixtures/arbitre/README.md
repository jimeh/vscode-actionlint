# Recorded arbitre output

`findings.json` is what arbitre 3.1.0 reports for `workflow.yml`, reformatted
by oxfmt. The files are here rather than in `.github/workflows/` so that neither
the extension nor this repository's own tooling lints them.

To regenerate it, run this in this directory with shellcheck and pyflakes on
your `PATH`, then run `pnpm run format`:

```sh
arbitre --format json --no-online --config-file config.yaml \
  --stdin-filename .github/workflows/workflow.yml - \
  < workflow.yml > findings.json
```

arbitre exits with status 1 because the workflow has findings. Its output must
not contain paths from your machine.
