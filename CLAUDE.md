# CLAUDE.md

Guidance for Claude Code when working in this repo.

## What this is

An Obsidian community plugin (`obsidian-html-state-sync`) that syncs interactive form state from rendered HTML files back to the source `.html` file. Supported fields: **checkboxes, radio buttons, text-like inputs (text/number/email/url/tel/search/date), `<textarea>`, single `<select>`, and `<details>` open/closed.** Pairs with the [HTML Reader](https://github.com/nuthrash/obsidian-html-plugin) plugin (Nuthrash) in its "UnestrictedMode" — that plugin renders HTML files via `iframe.srcdoc=` with no sandbox attribute, which makes the iframe same-origin so this plugin can **inject a reporter script** into it (and receive its `postMessage`s).

**Zero per-file setup.** The user pastes nothing into their HTML files — no opt-in marker, no script. The plugin injects the reporter itself. It only writes a file the user has open in HTML Reader *and* interacts with a field in; it never scans or rewrites files in the background.

State lives in the file itself — `<input checked>`, `value="…"`, `<textarea>` content, `<option selected>`, and `<details open>` are the source of truth. No JSON sidecar, no `data.json`, no `localStorage`. The file is what syncs across devices.

## Layout

```
manifest.json   Obsidian plugin manifest. Bump `version` for releases.
main.js         The entire plugin. Plain CommonJS — no build step.
test/
  fixture.html  Self-contained mixed-field HTML (checkbox/radio/text/textarea/select/details) for tests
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
     │  postMessage({type, state:[{k,v},...]})      │ reporter posts on change / toggle / click / reset
     └──────────────────────────────────────────────┘
     │
     └─ findFileForSource → debounce(250ms) → vault.process(file, applyState) → source .html
```

- **Discovery:** `main.js` finds rendered HTML views by walking `iterateAllLeaves` (on `layout-change` / `active-leaf-change` / `onLayoutReady`) and attaches a `MutationObserver` to each HTML view's `containerEl` so it also catches in-place iframe re-renders that fire no workspace event.
- **Injection:** on each iframe `load`, the plugin appends a `<script>` (the `REPORTER_SRC` constant) into `iframe.contentDocument`. Dedup is per-document (a fresh document each render). Requires same-origin access — works because the iframe is un-sandboxed.
- **Reporting:** the injected reporter, running inside the iframe, walks `input, textarea, select, details` in document order, skips non-syncable fields (see the contract below), and posts `{type:'obsidian-html-state-sync', state:[{k,v},...]}`. Each entry is `{ k: kind, v: value }` — `k` ∈ `checkbox|radio|text|textarea|select|details`; `v` is a boolean (checkbox/radio/details) or a string (text/textarea/select). It posts synchronously on `change` (form fields) and `toggle` (`<details>`), and takes a **deferred** snapshot (`setTimeout(post, 0)`) on `click` and `reset` — this catches reset/check-all/clear buttons (and native `<button type="reset">` / `form.reset()`) that set `.checked`/`.value` from JS, which fire **no** `change` event; the timeout runs after the page's handler has mutated the fields. A `last`-snapshot JSON dedupe means `post` only messages the parent when the snapshot actually differs (so clicks that change nothing, and the click+`change` pair from a normal checkbox click, don't double-post).
- **Write-back:** the plugin matches `event.source` against `iframe.contentWindow` to resolve the `TFile`, debounces, and calls `app.vault.process(file, applyState)`.

There is **no keying contract** and no `${idx}-${name}` scheme. One party (the plugin) controls both the read (reporter, document order) and the write (`applyState`, source order), so fields map **positionally**. Nothing in the file needs to agree with anything in the plugin.

**Reporter ↔ patcher contract.** Positional mapping only holds if the reporter (DOM walk) and `applyState` (raw-string walk) enumerate the *same ordered set of fields*. They must change together. Both classify by the **raw `type` attribute** (not `el.type`, which normalizes unknown types to `text`) and both **skip identically**: `password`, `hidden`, `button`, `submit`, `reset`, `image`, `file`, any input type outside the text-like allowlist, and `<select multiple>`. If they ever diverge, the count/kind gates (below) make the plugin refuse the whole write rather than mis-map.

## `applyState` design

`applyState(html, desired)` takes the positional `{k,v}[]` array and patches the source string in place. It does **not** use DOMParser at all (the reporter does all DOM reading inside the iframe). Never parse and re-serialize the whole file: that churns whitespace, entity encoding, and attribute quoting, causing huge diffs and sync conflicts. The flow:

1. **`tokenize(html)`** walks the source once, in document order, emitting one token per syncable field. It first computes **dead zones** (`<script>`/`<style>` bodies and `<!-- -->` comments via linear `indexOf`) so HTML-as-text there is ignored. A single **opening-tag-only** master regex (`/<(input|textarea|select|details)\b[^>]*>/gi`) finds candidates — **no lazy `[\s\S]*?` spans** (those are a ReDoS hazard on large minified files). For `<textarea>`/`<select>`, the close tag and span are resolved with `indexOf`, and `master.lastIndex` is advanced past the close so inner text/`<option>`s (or a literal `<input>` typed inside a textarea) are swallowed, not tokenized. Inputs are classified by their raw `type` attribute against the allowlist; non-syncable types and `<select multiple>` are skipped. Malformed input (unterminated dead zone or textarea/select) → `tokenize` returns `null`.
2. **Two gates — both refuse the *whole* write** (return `html` unchanged): the **count gate** (`tokens.length !== desired.length`) and the **kind gate** (any `tokens[i].kind !== desired[i].k`). A mismatch means DOM/source ordering can't be trusted (a `<template>`, scripted field, etc.), and a partial-prefix patch would silently mis-map every field after the divergence. Skipping is the safe choice.
3. **`patchOne`** applies per-kind, byte-minimal surgery: `setBoolAttr` (checked/open/selected), `setValueAttr` (text), `setTextareaInner` (textarea), `setSelect` (move `selected` among options). Helpers use a **precise attribute regex** (`boolAttrRe`) that requires leading whitespace so `data-checked`/`value="checked"` never false-match, and **decode-and-compare** (`decodeEntities`) so values already written stay byte-identical (idempotent, no sync churn). The only **value-level** skips (not whole-write refusals) are `<select>` with no matching option and any already-equal value.
4. Return the original string unchanged when nothing actually changed (idempotent).

Net effect: the file is byte-identical outside the touched field tokens. The offline test asserts this (via `gaps()`). There is **no opt-in marker** — every HTML file the user interacts with is eligible; the gates plus "only write on actual change" are the only safety.

## Dev loop

```powershell
pwsh scripts/watch.ps1
```

Leave it running. Edit `main.js` here; it gets copied into `C:\Vaults\My Vault (synced)\.obsidian\plugins\obsidian-html-state-sync\` on save. Pair with the Hot Reload plugin (PJ Eby) installed in that vault — it restarts our plugin automatically when files change. Total feedback loop is ~1 second from save to plugin reload.

`scripts/deploy.ps1` also writes a `.hotreload` marker file into the vault plugin folder, which is the convention Hot Reload uses to identify plugins it should watch.

Override the vault path with `$env:VAULT_PLUGIN_DIR` if testing in a different vault.

### macOS

There's no `pwsh`/Windows path on Mac. Instead of copy-on-save, **symlink** the
repo's files into the vault plugin folder once:

```bash
scripts/link-mac.sh
```

This symlinks `main.js` + `manifest.json` into
`~/ObsidianVault/My awesome vault/.obsidian/plugins/obsidian-html-state-sync/`
and drops the `.hotreload` marker. Because they're symlinks there's **no watcher
to keep running** — the vault always sees the repo's current files, and Hot
Reload restarts the plugin when you save `main.js`. Override the target with
`VAULT_PLUGIN_DIR=... scripts/link-mac.sh` for a different vault.

### Debug log (read it off disk)

When `DEBUG` is true, the plugin mirrors its dashboard feed to a plain text file
at `<plugin dir>/debug.log` — i.e. inside the same vault folder the plugin is
deployed to:

```
~/ObsidianVault/My awesome vault/.obsidian/plugins/obsidian-html-state-sync/debug.log   # macOS
C:\Vaults\My Vault (synced)\.obsidian\plugins\obsidian-html-state-sync\debug.log         # Windows
```

This exists so the log can be **read directly from the filesystem** (e.g. by a
coding agent in the dev loop) without opening Obsidian or copy-pasting from the
panel. The exact resolved path is also printed to the dev console on load
(`[html-state-sync] debug log: …`). Each line is
`[hh:mm:ss.mmm] KIND     msg  detail`, one event per line, oldest first.

Two properties make it safe to trust:

- **Fresh per session.** The file is truncated and re-headered on every plugin
  load, so it only ever holds the *current* session — never stale events from a
  prior run (Hot Reload restarts count as new sessions, so each reload starts a
  clean log).
- **Bounded.** It's rewritten in full from an in-memory ring buffer capped at
  `LOG_MAX` (2000) events, so it can't grow unbounded. Writes are coalesced on a
  `LOG_FLUSH_MS` (400 ms) debounce. The dashboard **Clear** button truncates the
  file too.

The disk log is **diagnostics, not state** — it's the one allowed exception to
"no files outside the source HTML," and it's entirely behind the `DEBUG` flag, so
a release build (`DEBUG = false`) writes nothing.

> **Synced-vault caveat.** The log lives under `.obsidian/plugins/…`, which
> Obsidian Sync replicates by default. If two devices run the `DEBUG` build
> against the same synced vault they'll each truncate/rewrite `debug.log` on
> load and may spawn Sync conflict copies (`debug.conflict.log`, which *do*
> accumulate). It's a dev-only artifact (release builds write nothing), but
> when developing on a synced vault either exclude `debug.log` in Sync's ignore
> settings or only run the `DEBUG` build on one device.

## Tests

```
node test/applyState.test.js
```

Run before every commit. The test file re-implements `applyState` **and all its helpers** standalone (they're pure functions of `(html, desired[])`, no Obsidian/DOM needed). If you change `applyState` or any helper (`tokenize`, `deadZones`, `boolAttrRe`, `setBoolAttr`, `getAttr`, `setValueAttr`, `setTextareaInner`, `setSelect`, `decodeEntities`, …) in `main.js`, **mirror the change in `test/applyState.test.js`**. The test covers all field kinds positionally, byte-identity outside touched tokens, idempotency, the count and kind gates, attribute false-match regressions (`data-checked` etc.), value escaping + decode-compare, the `</textarea>` neutralization, the textarea leading-newline quirk, select-by-value/by-text/optgroup/no-match, dead-zone masking (`<script>`/`<style>`/comments), malformed-input refusal, and a ReDoS timing guard.

## Releasing

```
git tag v0.x.0
gh release create v0.x.0 main.js manifest.json
```

`main.js` and `manifest.json` are the only assets users need (BRAT and the community plugin store both expect them at the release root, not in a folder). Don't include `styles.css` unless the plugin grows one.

## Things to avoid

- **No build step** — keep main.js as plain JS that Obsidian can `require()` directly.
- **No DOMParser round-trip** for writes — `applyState` is pure regex/`indexOf` string surgery (see above).
- **No state stored outside the file** — no `data.json`, no localStorage, no settings UI for state. The file is the state. (The `DEBUG` disk log at `<plugin dir>/debug.log` is the lone exception, and it's *diagnostics*, not state — it's never read back into sync, and a release build with `DEBUG = false` writes nothing.)
- **Keep the reporter and `applyState` in lockstep.** They share a classification/skip contract; changing one kind, allowlist entry, or skip rule on one side without the other breaks positional mapping (the gates will then refuse writes). The test mirrors `applyState` — keep it in sync too.
- **No lazy `[\s\S]*?` spans in the tokenizer regex** — resolve `<textarea>`/`<select>`/dead-zone extents with `indexOf` instead. Lazy spans on large minified files are a ReDoS hazard (there's a timing test guarding this).
- **Don't sandbox the iframe.** The plugin depends on HTML Reader's UnestrictedMode (no sandbox attribute) for *both* injecting the reporter and reading the iframe. If sandboxing ever lands upstream, injection and reading both break — sync silently stops.

## Known limitations

- **Positional mapping.** Fields map by document order. Correct for static HTML. If a file's rendered field set differs from the source (e.g. a `<template>`, scripted field, or markup that only the DOM/only the source contains), the count/kind gates make the plugin **skip** the file rather than mis-map — so such files won't sync.
- **No opt-in.** Any HTML file the user opens in HTML Reader and interacts with a field in gets written. With text inputs/textareas this means a stray keystroke (not just a stray click) can write. The plugin never touches files in the background, but it also won't protect a "read-only" HTML file (template, answer-key, downloaded page) from being edited.
- **Text/textarea commit on blur/Enter.** The reporter fires on `change`, not on every keystroke, to avoid per-keystroke write/sync churn. Editing a field and then closing the view *without blurring it* loses that last edit. (`<details>` uses `toggle`; all other fields commit immediately.)
- **Programmatic changes sync only via `click`/`reset`, not polling.** Reset/check-all/clear buttons are caught because a deferred snapshot runs after the `click` (or native form `reset`). Field changes made by page JS that is **not** triggered by a click or form reset — e.g. a `setTimeout`/`fetch`/`requestAnimationFrame` callback that sets `.checked`/`.value` on its own — still won't sync, because there's no background polling (intentional, to keep the plugin idle when the user isn't interacting).
- **`<select multiple>` and non-allowlisted input types are not synced** (intentionally — see the reporter contract). Single `<select>` value matches an option by its `value` attr, else its trimmed text; if no option matches the reported value, that one select is left untouched.
- Identifies the source iframe by walking `app.workspace.iterateAllLeaves` and matching `view.containerEl.contains(iframeEl)`. If Obsidian Mobile's leaf structure differs and this lookup misses, the plugin silently no-ops. Fallback if it bites: include `location.pathname` in the postMessage payload.
- Last-write-wins on simultaneous device edits — same conflict behavior as markdown checkboxes.
- Plugin must be installed on each device that should be able to *write* state. Devices without the plugin can still *read* state correctly (the browser respects `<input checked>` natively).
