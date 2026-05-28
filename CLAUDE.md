# CLAUDE.md

Guidance for Claude Code when working in this repo.

## What this is

An Obsidian community plugin (`obsidian-html-state-sync`) that syncs checkbox state from rendered HTML files back to the source `.html` file. Pairs with the [HTML Reader](https://github.com/nuthrash/obsidian-html-plugin) plugin (Nuthrash) in its "UnestrictedMode" — that plugin renders HTML files via `iframe.srcdoc=` with no sandbox attribute, which makes the iframe same-origin so this plugin can **inject a reporter script** into it (and receive its `postMessage`s).

**Zero per-file setup.** The user pastes nothing into their HTML files — no opt-in marker, no script. The plugin injects the reporter itself. It only writes a file the user has open in HTML Reader *and* clicks a checkbox in; it never scans or rewrites files in the background.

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

```
                inject reporter on load
this plugin ──────────────────────────────►  iframe (srcdoc, no sandbox)
     ▲                                              │
     │  postMessage({type, state:[bool,...]})       │ reporter posts on checkbox change
     └──────────────────────────────────────────────┘
     │
     └─ findFileForSource → debounce(250ms) → vault.process(file, applyState) → source .html
```

- **Discovery:** `main.js` finds rendered HTML views by walking `iterateAllLeaves` (on `layout-change` / `active-leaf-change` / `onLayoutReady`) and attaches a `MutationObserver` to each HTML view's `containerEl` so it also catches in-place iframe re-renders that fire no workspace event.
- **Injection:** on each iframe `load`, the plugin appends a `<script>` (the `REPORTER_SRC` constant) into `iframe.contentDocument`. Dedup is per-document (a fresh document each render). Requires same-origin access — works because the iframe is un-sandboxed.
- **Reporting:** the injected reporter, running inside the iframe, reads `input[type="checkbox"]` in document order and posts `{type:'obsidian-html-state-sync', state:[bool,...]}` (a **positional boolean array**) on `change`.
- **Write-back:** the plugin matches `event.source` against `iframe.contentWindow` to resolve the `TFile`, debounces, and calls `app.vault.process(file, applyState)`.

There is **no keying contract** and no `${idx}-${name}` scheme anymore. One party (the plugin) controls both the read (reporter, document order) and the write (`applyState`, source order), so checkboxes map **positionally**. Nothing in the file needs to agree with anything in the plugin.

## `applyState` design

`applyState(html, desired)` takes the positional boolean array and patches the source string in place. It does **not** use DOMParser at all (the old read-side DOMParser is gone — the reporter does the DOM reading inside the iframe). Never parse and re-serialize the whole file: that churns whitespace, entity encoding, and attribute quoting, causing huge diffs and sync conflicts. Instead:

1. Walk the source with a regex for `<input ... type="checkbox" ...>` tags (note: requires **quoted** `type`, e.g. `type="checkbox"`).
2. **Strict count gate:** if the number of source checkbox tags ≠ `desired.length`, return the input unchanged and write nothing. A mismatch means DOM/source ordering can't be trusted (a `<template>` or scripted checkbox), and a partial-prefix patch would silently mis-map every checkbox after the divergence. Skipping is the safe choice.
3. Add/remove `checked` per `desired[i]`, in place.
4. Return the original string unchanged when nothing actually changed (idempotent).

Net effect: the file is byte-identical outside the few attribute changes. The offline test asserts this. There is **no opt-in marker** — every HTML file the user interacts with is eligible; the count gate plus "only write on actual change" is the only safety.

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

Run before every commit. The test file re-implements `applyState` standalone (it's a pure function of `(html, desired[])`, no Obsidian/DOM needed). If you change `applyState` in `main.js`, mirror the change in `test/applyState.test.js`. The test covers: correct checkboxes flipped (positional), no collateral byte changes, idempotency, clear-all, the count gate (mismatch → no write), and both `checked`/`checked="checked"` removal.

## Releasing

```
git tag v0.x.0
gh release create v0.x.0 main.js manifest.json
```

`main.js` and `manifest.json` are the only assets users need (BRAT and the community plugin store both expect them at the release root, not in a folder). Don't include `styles.css` unless the plugin grows one.

## Things to avoid

- **No build step** — keep main.js as plain JS that Obsidian can `require()` directly.
- **No DOMParser round-trip** for writes — `applyState` is pure regex string surgery (see above).
- **No state stored outside the file** — no `data.json`, no localStorage, no settings UI for state. The file is the state.
- **Don't generalize prematurely.** Checkbox-only is the entire current scope. The next step (a documented follow-up) is universal field types — text inputs / selects / textareas / radios / `<details>` — but it should land deliberately, not by accident.
- **Don't sandbox the iframe.** The plugin depends on HTML Reader's UnestrictedMode (no sandbox attribute) for *both* injecting the reporter and reading the iframe. If sandboxing ever lands upstream, injection and reading both break — sync silently stops.

## Known limitations

- **Positional mapping.** Checkboxes map by document order. Correct for static HTML. If a file's rendered checkbox count differs from the source (e.g. a `<template>` or scripted checkbox), the count gate makes the plugin **skip** the file rather than mis-map — so such files won't sync.
- **No opt-in.** Any HTML file the user opens in HTML Reader and clicks a checkbox in gets written. The plugin never touches files in the background, but it also won't protect a "read-only" HTML file (template, answer-key, downloaded page) from a stray click.
- Identifies the source iframe by walking `app.workspace.iterateAllLeaves` and matching `view.containerEl.contains(iframeEl)`. If Obsidian Mobile's leaf structure differs and this lookup misses, the plugin silently no-ops. Fallback if it bites: include `location.pathname` in the postMessage payload.
- Last-write-wins on simultaneous device edits — same conflict behavior as markdown checkboxes.
- Plugin must be installed on each device that should be able to *write* state. Devices without the plugin can still *read* state correctly (the browser respects `<input checked>` natively).
