# HTML State Sync

An Obsidian plugin that persists interactive state from rendered HTML files back to the source `.html` file — so toggling a checkbox on one device shows up on every other device, the same way `- [x]` in markdown does.

## Why

Self-contained HTML files (interactive packing lists, custom dashboards, etc.) rendered in Obsidian via the [HTML Reader](https://github.com/nuthrash/obsidian-html-plugin) plugin typically persist state in `localStorage`. That's per-device — check items on the laptop, the phone doesn't know. This plugin moves state into the file itself: the `<input checked>` attribute *is* the state, and the vault syncs the file.

## How it works

1. The HTML file opts in via `<meta name="obsidian-html-state-sync" content="v1">`.
2. The file's own inline `<script>` does `window.parent.postMessage({type:'obsidian-html-state-sync', state:{...}}, '*')` whenever a checkbox toggles.
3. This plugin listens on `window` for those messages, finds the source iframe via `event.source`, resolves the corresponding `TFile`, debounces ~250 ms, then `vault.process(file, applyState)` writes `checked=""` onto the matching `<input>` tags via in-place string surgery (no DOM round-trip → file bytes outside checkbox tags are untouched).
4. Obsidian Sync (or any vault sync) carries the updated file to other devices. Loading the file again on another device just shows the right boxes already checked because the browser respects `<input checked>` natively.

## Requires

- Obsidian ≥ 1.4 (for `vault.process`).
- The [HTML Reader](https://github.com/nuthrash/obsidian-html-plugin) plugin in **UnestrictedMode** (it injects the file's `<script>` into an iframe without a `sandbox` attribute, which is what lets `postMessage` work).
- The HTML file must include the opt-in `<meta>` marker and post messages on state change.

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

## Authoring an HTML file that participates

Add to `<head>`:

```html
<meta name="obsidian-html-state-sync" content="v1">
```

The plugin keys each checkbox by its document-order index plus the first 40 characters of the nearest `.item-name` text content. Your script should use the same scheme when serializing state. Minimal pattern:

```html
<ul>
  <li class="item">
    <label><input type="checkbox"></label>
    <div class="item-content"><div class="item-name">Passport</div></div>
  </li>
  <!-- ...more .item rows... -->
</ul>

<script>
  const checkboxes = document.querySelectorAll('.item input[type="checkbox"]');
  checkboxes.forEach((cb, idx) => {
    const name = cb.closest('.item').querySelector('.item-name').textContent.trim();
    cb.dataset.key = `${idx}-${name.slice(0,40)}`;
  });
  function saveState() {
    const state = {};
    checkboxes.forEach(cb => { if (cb.checked) state[cb.dataset.key] = true; });
    window.parent.postMessage({ type: 'obsidian-html-state-sync', state }, '*');
  }
  checkboxes.forEach(cb => cb.addEventListener('change', saveState));
</script>
```

No load step is needed — `<input checked>` rendered by the browser is the initial state.

## Tests

```
node test/applyState.test.js
```

Runs the write-back logic against a synthetic fixture. Validates: correct checkboxes flipped, byte-identical outside checkbox tags, idempotent, clear-all works, marker-gating works.

## Limitations

- Checkbox state only — text inputs, selects, and textareas are not yet handled.
- Last-write-wins on sync conflict (same model as markdown checkboxes).
- Identifies the source iframe by walking the workspace; if a future Obsidian version changes leaf structure, the lookup may need a fallback.

## License

MIT
