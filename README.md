# HTML State Sync

An Obsidian plugin that saves the state of interactive HTML files back into the source `.html` file. Toggle a checkbox on your laptop, and it shows up checked on your phone — the same way `- [x]` does in markdown.

It syncs checkboxes, radio buttons, text-like inputs, `<textarea>`, single `<select>`, and `<details>` open/closed.

## Why

You render a self-contained HTML file — an interactive packing list, a custom dashboard — in Obsidian through the [HTML Reader](https://github.com/nuthrash/obsidian-html-plugin) plugin. By default such files keep their state in `localStorage`, which lives on one device: check an item on the laptop and the phone never hears about it.

This plugin puts the state in the file instead. The `<input checked>` attribute *is* the state, and your vault already syncs the file.

## How it works

There is nothing to set up per file. Install the plugin, open your HTML files in HTML Reader, and use them.

1. The plugin watches for rendered HTML files and injects a small reporter script into each iframe. HTML Reader's *UnestrictedMode* renders the iframe without a `sandbox` attribute, which keeps it same-origin and lets the plugin inject.
2. The reporter runs inside the iframe. When you change a field, it reads every field in document order and posts the values to the plugin via `postMessage`.
3. The plugin matches the message to the source `TFile`, waits 250 ms, then edits the file. It patches the matching tags in place with string surgery — no DOM round-trip — so every byte outside the changed fields stays identical.
4. Your vault carries the updated file to your other devices. Open it there and the fields already show the right values, because the browser honors `<input checked>`, `value="…"`, and the rest natively.

The plugin writes only a file you have open in HTML Reader and change a field in. It never scans or rewrites files in the background.

## Requirements

- Obsidian 1.4 or later (for `vault.process`).
- The [HTML Reader](https://github.com/nuthrash/obsidian-html-plugin) plugin in **UnestrictedMode**. This renders the file in an un-sandboxed iframe, which is what lets the plugin inject the reporter and read its messages.
- The plugin installed on every device that should *write* state. Devices without it still *read* state correctly, because the browser honors the saved attributes natively.

## Install

Copy the folder into `<vault>/.obsidian/plugins/obsidian-html-state-sync/` and enable it under Settings → Community plugins. To carry state to other devices through Obsidian Sync, turn on **Settings → Sync → Sync community plugins** and **Sync HTML files** (or "Sync all other file types").

## Development

Edit `main.js` and `manifest.json` in this repo; the scripts copy them into your vault's plugin folder. Pair with the [Hot Reload](https://github.com/pjeby/hot-reload) plugin so Obsidian restarts the plugin on every change.

```powershell
# Deploy once:
pwsh scripts/deploy.ps1

# Or watch and deploy on every save:
pwsh scripts/watch.ps1
```

These write to `C:\Vaults\My Vault (synced)\.obsidian\plugins\obsidian-html-state-sync` by default. Override with `$env:VAULT_PLUGIN_DIR`.

On macOS, run `scripts/link-mac.sh` once to symlink the files into the vault instead. The symlinks mean there is no watcher to keep running.

The deploy script also writes a `.hotreload` marker into the plugin folder, the convention Hot Reload uses to find plugins to watch.

## Tests

```
node test/applyState.test.js
```

Run this before every commit. It exercises the write-back logic against a fixture covering every field kind, and checks that the plugin patches the right fields positionally, leaves every other byte untouched, stays idempotent, and refuses to write when the reported fields don't match the source.

## Limitations

- **Positional mapping.** Fields map by document order, which is correct for static HTML. If a file's rendered fields differ from its source — a `<template>`, a scripted field — the plugin skips that file rather than risk mis-mapping, so it won't sync.
- **No opt-in.** Any HTML file you open in HTML Reader and change a field in gets written. With text fields, a stray keystroke is enough. The plugin won't protect a read-only file (a template, an answer key, a downloaded page) from edits.
- **Text and textarea fields commit on blur or Enter,** not on every keystroke, to avoid sync churn. Edit a field and close the view without leaving it, and that last edit is lost.
- **Programmatic changes sync only on click or form reset.** Reset, check-all, and clear buttons work. A field that page JavaScript changes on its own — from a `setTimeout` or `fetch` callback — won't sync, because the plugin does no background polling.
- **Depends on HTML Reader's un-sandboxed rendering.** Both injecting the reporter and reading the iframe need same-origin access. If a future HTML Reader version sandboxes the iframe, sync stops silently.
- **`<select multiple>` and non-text input types are not synced** (by design).
- **Last-write-wins** on simultaneous edits from two devices — the same conflict behavior as markdown checkboxes.
- The plugin finds the source iframe by walking the workspace. If a future Obsidian version or Mobile changes its leaf structure, this lookup may need a fallback.

## License

MIT
