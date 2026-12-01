# @kabane/outcome

This data module declares three session outcome kinds and their templates. Core stores them as
timeline entries and renders them in Discussion. Historical `outcome.finding` entries still
render there as ordinary undeclared entries. Keep the kinds and templates in `README.md`
aligned with `module.ts`.

## Verify

```bash
bun test packages/outcome
bun run layers
bun run --cwd packages/worker test
```

A new kind needs its declaration, template,
README row and a test that writes it through `Planner.addEntry` and reads it in the brief.
