# HTML State Sync

An Obsidian plugin that persists interactive state from rendered HTML files back to the source `.html` file — so toggling a checkbox on one device shows up on every other device, the same way `- [x]` in markdown does.

## Why

Self-contained HTML files (interactive packing lists, custom dashboards, etc.) rendered in Obsidian via the [HTML Reader](https://github.com/nuthrash/obsidian-html-plugin) plugin typically persist state in `localStorage`. That's per-device — check items on the laptop, the phone doesn't know. This plugin moves state into the file itself: the `<input checked>` attribute *is* the state, and the vault syncs the file.

## How it works

There is **nothing to set up per file** — no marker, no script to paste. Just install the plugin and open your HTML files in HTML Reader.

1. The plugin watches for rendered HTML files and **injects a tiny reporter script** into each one's iframe (HTML Reader's *UnestrictedMode* renders the iframe without a `sandbox` attribute, so it's same-origin and injectable).
2. The injected reporter, running inside the iframe, posts the checkbox states as a positional boolean array (document order) via `window.parent.postMessage` whenever a checkbox toggles.
3. The plugin resolves the source `TFile` for that iframe, debounces ~250 ms, then `vault.process(file, applyState)` adds/removes `checked` on the matching `<input>` tags via in-place string surgery (no DOM round-trip → file bytes outside checkbox tags are untouched).
4. Obsidian Sync (or any vault sync) carries the updated file to other devices. Loading the file again on another device just shows the right boxes already checked because the browser respects `<input checked>` natively.

The plugin only ever writes a file you have **open in HTML Reader and actually click a checkbox in** — it never scans or rewrites files in the background.

## Requires

- Obsidian ≥ 1.4 (for `vault.process`).
- The [HTML Reader](https://github.com/nuthrash/obsidian-html-plugin) plugin in **UnestrictedMode** (it renders the file in an iframe without a `sandbox` attribute, which is what lets the plugin inject the reporter and receive its messages).
- The plugin installed on each device that should *write* state. Devices without it still *read* state correctly — the browser respects `<input checked>` natively.

## Install

Drop the folder into `<vault>/.obsidian/plugins/obsidian-html-state-sync/` and enable it in Settings → Community plugins. To sync to other devices via Obsidian Sync, enable **Settings → Sync → Sync community plugins** and **Sync HTML files** (or "Sync all other file types").

## Development

Edit `main.js` and `manifest.json` in this repo; they get copied into your vault's plugin folder for testing. Pair with the [Hot Reload](https://github.com/pjeby/hot-reload) plugin so Obsidian restarts the plugin automatically on file change.

```powershell
# One-shot deploy:
pwsh scripts/deploy.ps1

# Or run the watcher (deploys on every save):
pwsh scripts/watch.ps1
```

By default these write to `C:\Vaults\My Vault (synced)\.obsidian\plugins\obsidian-html-state-sync`. Override with `$env:VAULT_PLUGIN_DIR`.

The deploy script also touches a `.hotreload` marker file in the vault plugin folder, which is the convention Hot Reload uses to identify plugins it should watch.

## Tests

```
node test/applyState.test.js
```

Runs the write-back logic against a synthetic fixture. Validates: correct checkboxes flipped (positional), byte-identical outside checkbox tags, idempotent, clear-all, and the count gate (refuses to write when the reported checkbox count differs from the source's).

## Limitations

- **Checkbox state only.** Text inputs, selects, textareas, and `<details>` are a documented follow-up, not yet handled.
- **Positional mapping.** Checkboxes are matched by document order. This is correct for static HTML. If a file's rendered checkbox count differs from the source (e.g. a `<template>` or scripted checkbox), the plugin safely **skips** that file rather than risk mis-mapping — so such files won't sync.
- **Depends on HTML Reader's no-sandbox rendering.** Injection and reading both require same-origin access to the iframe. If a future HTML Reader version sandboxes the iframe, sync will silently stop working.
- **Last-write-wins** on simultaneous device edits — same conflict behavior as markdown checkboxes.
- Identifies the source iframe by walking the workspace; if a future Obsidian version (or Mobile) changes leaf structure, the lookup may need a fallback.

## License

MIT
