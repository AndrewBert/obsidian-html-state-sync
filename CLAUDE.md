# CLAUDE.md

Guidance for Claude Code when working in this repo.

## What this is

An Obsidian community plugin (`obsidian-html-state-sync`) that listens for `window.postMessage` from rendered HTML files in the vault and writes their state back to the source `.html` file. Pairs with the [HTML Reader](https://github.com/nuthrash/obsidian-html-plugin) plugin (Nuthrash) in its "UnestrictedMode" — that plugin renders HTML files via `iframe.srcdoc=` with no sandbox attribute, which is what lets `parent.postMessage(...)` reach this plugin.

State lives in the file itself — `<input checked>` attributes are the source of truth. No JSON sidecar, no `data.json`, no `localStorage`. The file is what syncs across devices.

## Layout

```
manifest.json   Obsidian plugin manifest. Bump `version` for releases.
main.js         The entire plugin. Plain CommonJS — no build step.
test/
  fixture.html  Self-contained 5-checkbox HTML for tests
  applyState.test.js  `node test/applyState.test.js` — must pass before commits
scripts/
  deploy.ps1    Copy main.js + manifest.json into vault plugin folder
  watch.ps1     Run deploy.ps1 on every save (used during dev)
```

There is **no build step**, no TypeScript, no esbuild, no `package.json`. Resist the urge to add one — the plugin is small enough to live as plain JS, and the simplicity is the point.

## Architecture

Three actors, one direction of flow:

```
HTML file in vault   ──(srcdoc)──►   iframe   ──(postMessage)──►   this plugin
       ▲                                                                │
       └───────────── vault.process write-back ◄──────────────── debounce (250ms)
```

- The HTML file opts in via `<meta name="obsidian-html-state-sync" content="v1">` in `<head>`.
- The HTML's inline `<script>` builds a state object keyed by `${idx}-${itemName.slice(0,40)}` and calls `window.parent.postMessage({type:'obsidian-html-state-sync', state}, '*')` on checkbox changes.
- `main.js` listens on `window` for those messages, matches `event.source` against `iframe.contentWindow` to find the source iframe, walks up to the workspace leaf to resolve the `TFile`, debounces, and calls `app.vault.process(file, applyState)`.

## The keying contract (important)

The checkbox key format **must match** between two places:

1. The HTML file's `<script>`: `${idx}-${name.slice(0,40)}` where `name = cb.closest('.item').querySelector('.item-name').textContent.trim()`.
2. `applyState` in `main.js`: same formula, computed during write-back to know which `<input>` belongs to which state key.

If you change one, change the other, or the plugin will silently fail to apply state. The test fixture exercises this contract.

## `applyState` design

Do **not** parse and re-serialize the whole file with DOMParser + `outerHTML`. That changes whitespace, entity encoding, and attribute quoting — which causes huge diffs and sync conflicts. Instead, `applyState`:

1. Uses DOMParser only to read structure (enumerate `.item input[type="checkbox"]` and compute desired states).
2. Walks the original source string with a regex for `<input ... type="checkbox" ...>` tags, adding/removing `checked` in place.
3. Returns the original string unchanged when nothing actually changed.

Net effect: the file is byte-identical outside the few attribute changes. The offline test asserts this.

The opt-in marker (`<meta name="obsidian-html-state-sync">`) is checked first — `applyState` returns the input unchanged if the marker isn't present. This protects unrelated HTML files in the vault from accidental writes.

## Dev loop

```powershell
pwsh scripts/watch.ps1
```

Leave it running. Edit `main.js` here; it gets copied into `C:\Vaults\My Vault (synced)\.obsidian\plugins\obsidian-html-state-sync\` on save. Pair with the Hot Reload plugin (PJ Eby) installed in that vault — it restarts our plugin automatically when files change. Total feedback loop is ~1 second from save to plugin reload.

`scripts/deploy.ps1` also writes a `.hotreload` marker file into the vault plugin folder, which is the convention Hot Reload uses to identify plugins it should watch.

Override the vault path with `$env:VAULT_PLUGIN_DIR` if testing in a different vault.

## Tests

```
node test/applyState.test.js
```

Run before every commit. The test file re-implements `applyState` standalone (Node has no DOMParser) using a regex-based item-name extractor. If you change `applyState` in `main.js`, mirror the change in `test/applyState.test.js`. The test covers: correct checkboxes flipped, no collateral byte changes, idempotency, clear-all, marker-gating.

## Releasing

```
git tag v0.x.0
gh release create v0.x.0 main.js manifest.json
```

`main.js` and `manifest.json` are the only assets users need (BRAT and the community plugin store both expect them at the release root, not in a folder). Don't include `styles.css` unless the plugin grows one.

## Things to avoid

- **No build step** — keep main.js as plain JS that Obsidian can `require()` directly.
- **No DOMParser round-trip** for writes — see `applyState` design above.
- **No state stored outside the file** — no `data.json`, no localStorage, no settings UI for state. The file is the state.
- **Don't generalize prematurely.** Checkbox-only is the entire current scope. Text inputs / selects / textareas are a documented follow-up but should not land until there's a real second file using them.
- **Don't sandbox the iframe.** This plugin depends on HTML Reader's UnestrictedMode behavior (no sandbox attribute). If iframe sandboxing ever lands upstream, `parent.postMessage` may need a different route.

## Known limitations

- Identifies the source iframe by walking `app.workspace.iterateAllLeaves` and matching `view.containerEl.contains(iframeEl)`. If Obsidian Mobile's leaf structure differs and this lookup misses, the plugin silently no-ops. Fallback if it bites: include `location.pathname` in the postMessage payload.
- Last-write-wins on simultaneous device edits — same conflict behavior as markdown checkboxes.
- Plugin must be installed on each device that should be able to *write* state. Devices without the plugin can still *read* state correctly (the browser respects `<input checked>` natively).
