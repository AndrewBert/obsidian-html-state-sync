'use strict';

const obsidian = require('obsidian');

const MSG_TYPE = 'obsidian-html-state-sync';
const DEBOUNCE_MS = 250;

// ── Dev dashboard ──────────────────────────────────────────────────────────
// A developer-only side panel that shows the sync pipeline live, PLUS a plain
// debug.log file written into the plugin folder so the log can be read off disk
// (e.g. by a coding agent in the local dev loop) without going through the UI.
// Flip DEBUG to false (or delete this flag, the DebugView class, and the
// DASHBOARD_CSS const) for a release build — normal users don't need the ribbon
// icon, the panel, or the log file. When DEBUG is false, emit() is a no-op, so
// there's zero runtime cost.
const DEBUG = true;
const VIEW_TYPE = 'html-state-sync-debug';
const FEED_MAX = 250;

// Disk log. The file lives at `<plugin dir>/debug.log` and mirrors the dashboard
// feed, but keeps more history (LOG_MAX) and survives the panel being closed —
// it's meant to be tailed/read directly from the filesystem during dev. It is
// rewritten in full from an in-memory ring (so it can never grow unbounded) and
// truncated on every plugin load (so it never carries stale data from a prior
// session). Writes are coalesced on a short debounce to avoid disk churn.
const LOG_FILE = 'debug.log';
const LOG_MAX = 2000;
const LOG_FLUSH_MS = 400;

// The reporter. Injected by the plugin into each rendered HTML iframe (HTML
// Reader's UnestrictedMode renders srcdoc with no sandbox, so the iframe is
// same-origin and we can inject). It runs *inside* the iframe and posts the
// field states as a positional array of { k, v } (kind + value), in document
// order, on change. Nothing is pasted into the user's HTML files — this lives
// in the plugin.
//
// CONTRACT: the kinds and skip rules here MUST mirror applyState's tokenizer
// exactly, or the count/kind gates will refuse otherwise-valid writes. Use the
// raw `type` attribute (not el.type, which normalizes unknown types to "text")
// so the reporter and the regex patcher classify identically.
const REPORTER_SRC = `(function () {
  var TYPE = ${JSON.stringify(MSG_TYPE)};
  var TEXT_TYPES = { text:1, number:1, email:1, url:1, tel:1, search:1, date:1 };
  function classify(el) {
    var tag = el.tagName.toLowerCase();
    if (tag === 'input') {
      var type = (el.getAttribute('type') || 'text').toLowerCase();
      if (type === 'checkbox' || type === 'radio') return { k: type, v: el.checked };
      if (TEXT_TYPES[type]) return { k: 'text', v: el.value };
      return null; // password / hidden / button / submit / file / range / ... skipped
    }
    if (tag === 'textarea') return { k: 'textarea', v: el.value };
    if (tag === 'select') {
      if (el.multiple) return null; // single-select only
      return { k: 'select', v: el.value };
    }
    if (tag === 'details') return { k: 'details', v: el.open };
    return null;
  }
  function snapshot() {
    var els = document.querySelectorAll('input, textarea, select, details');
    var out = [];
    for (var i = 0; i < els.length; i++) {
      var f = classify(els[i]);
      if (f) out.push(f);
    }
    return out;
  }
  var last = ''; // JSON of the last posted snapshot — dedupe so we only post on real change
  function post() {
    var snap = snapshot();
    var json = JSON.stringify(snap);
    if (json === last) return; // nothing changed (e.g. a click that toggled nothing)
    last = json;
    try { window.parent.postMessage({ type: TYPE, state: snap }, '*'); } catch (e) {}
  }
  function postSoon() { setTimeout(post, 0); } // run after the page's own handler mutates fields
  document.addEventListener('change', post, true); // checkbox/radio/select/text/textarea (commit)
  document.addEventListener('toggle', post, true); // <details> open/close (does not bubble)
  document.addEventListener('click', postSoon, true);  // reset/check-all/clear buttons set .checked/.value via JS — fire no 'change'
  document.addEventListener('reset', postSoon, true);  // native <button type="reset"> / form.reset()
})();`;

class HtmlStateSyncPlugin extends obsidian.Plugin {
  async onload() {
    this.debouncers = new Map();
    this.pending = new Map();

    // iframe discovery / injection bookkeeping
    this.observers = new Map();        // containerEl -> MutationObserver
    this.iframeLoaders = new Set();    // { iframe, handler } for cleanup
    this.handledIframes = new WeakSet(); // iframes we've attached a load handler to
    this.injectedDocs = new WeakSet(); // documents we've already injected into

    // Dev dashboard feed. Always allocated so the view code is simple; emit()
    // itself no-ops unless DEBUG, so this stays free in a release build.
    this.feed = [];
    this.feedListeners = new Set();
    this.stats = { injected: 0, lastWrite: null };

    // Disk-log bookkeeping (only used when DEBUG; see setupLogFile).
    this.fileLog = [];          // ring buffer the on-disk file is rendered from
    this.logReady = false;      // false until the file is initialised (or if it failed)
    this.logFlushTimer = null;  // debounce handle for coalesced writes
    this.logSessionStart = '';  // ISO timestamp pinned in the file header

    this.onMessage = this.onMessage.bind(this);
    window.addEventListener('message', this.onMessage);
    this.register(() => window.removeEventListener('message', this.onMessage));

    const rescan = () => this.scanLeaves();
    this.registerEvent(this.app.workspace.on('layout-change', rescan));
    this.registerEvent(this.app.workspace.on('active-leaf-change', rescan));
    this.app.workspace.onLayoutReady(rescan);

    if (DEBUG) {
      this.setupDashboard();
      this.setupLogFile();
    }

    console.log('[html-state-sync] loaded');
    this.emit('load', 'plugin loaded');
  }

  // ── dev dashboard ─────────────────────────────────────────────────────────
  setupDashboard() {
    this.registerView(VIEW_TYPE, (leaf) => new DebugView(leaf, this));
    this.addRibbonIcon('activity', 'HTML State Sync: dev dashboard', () => this.activateDashboard());
    this.addCommand({
      id: 'open-dashboard',
      name: 'Open dev dashboard',
      callback: () => this.activateDashboard(),
    });
    const style = document.createElement('style');
    style.textContent = DASHBOARD_CSS;
    document.head.appendChild(style);
    this.register(() => style.remove());
  }

  async activateDashboard() {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      leaf = workspace.getRightLeaf(false);
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    workspace.revealLeaf(leaf);
  }

  // ── disk log ──────────────────────────────────────────────────────────────
  // Resolve the log path under the plugin folder and start a fresh file for this
  // session. Truncating on load is deliberate: it guarantees the file only ever
  // holds the current session, so a reader never picks up stale data.
  setupLogFile() {
    const dir = this.manifest && this.manifest.dir;
    if (!dir) return; // no resolvable plugin dir — skip the file, keep the panel
    this.logPath = dir + '/' + LOG_FILE;
    this.logSessionStart = new Date().toISOString();
    this.app.vault.adapter.write(this.logPath, this.logHeader()).then(() => {
      this.logReady = true;
      console.log('[html-state-sync] debug log:', this.logPath);
      // Drain anything emitted during init — scheduleLogFlush() no-ops until
      // logReady flips, and the synchronous 'load' event (and any others in a
      // quiet session) would otherwise sit in the buffer until the next emit.
      this.scheduleLogFlush();
    }).catch((e) => {
      console.error('[html-state-sync] could not start debug log:', e);
    });
  }

  logHeader() {
    return '# html-state-sync debug log — session started ' + this.logSessionStart +
      ' (keeps the last ' + LOG_MAX + ' events)\n';
  }

  // Coalesce file writes: a burst of events flushes once. We rewrite the whole
  // file from the ring buffer rather than appending, so the file stays bounded.
  scheduleLogFlush() {
    if (!this.logReady || this.logFlushTimer) return;
    this.logFlushTimer = setTimeout(() => {
      this.logFlushTimer = null;
      this.flushLog();
    }, LOG_FLUSH_MS);
  }

  flushLog() {
    if (!this.logReady) return Promise.resolve();
    const body = this.logHeader() + this.fileLog.map(formatLogLine).join('\n') +
      (this.fileLog.length ? '\n' : '');
    return this.app.vault.adapter.write(this.logPath, body)
      .catch((e) => console.error('[html-state-sync] debug log write failed:', e));
  }

  // Record one pipeline event and push it to any open dashboard panel + the log.
  emit(kind, msg, detail) {
    if (!DEBUG) return;
    const entry = { time: stamp(true), kind, msg, detail: detail || '' };
    this.feed.push(entry);
    if (this.feed.length > FEED_MAX) this.feed.shift();
    for (const fn of this.feedListeners) {
      try { fn(entry); } catch (e) { /* view detached */ }
    }
    this.fileLog.push(entry);
    if (this.fileLog.length > LOG_MAX) this.fileLog.shift();
    this.scheduleLogFlush();
  }

  onunload() {
    // Cancel any pending flush; deliberately do NOT write on unload. On a Hot
    // Reload the successor instance truncates the file in its own
    // setupLogFile(), and a fire-and-forget write here would race that and
    // could resurrect this session's events into the next one. Losing the final
    // sub-LOG_FLUSH_MS of events is an acceptable trade for "fresh per session".
    if (this.logFlushTimer) { clearTimeout(this.logFlushTimer); this.logFlushTimer = null; }

    for (const t of this.debouncers.values()) clearTimeout(t);
    this.debouncers.clear();
    this.pending.clear();

    for (const obs of this.observers.values()) obs.disconnect();
    this.observers.clear();

    for (const { iframe, handler } of this.iframeLoaders) {
      try { iframe.removeEventListener('load', handler); } catch (e) { /* gone */ }
    }
    this.iframeLoaders.clear();
  }

  // ── iframe discovery ────────────────────────────────────────────────────
  scanLeaves() {
    this.app.workspace.iterateAllLeaves((leaf) => {
      const view = leaf.view;
      if (!view || !view.containerEl) return;
      const file = view.file;
      if (!file || (file.extension !== 'html' && file.extension !== 'htm')) return;
      this.observeContainer(view.containerEl, file);
    });
  }

  observeContainer(containerEl, file) {
    if (!this.observers.has(containerEl)) {
      // Watch for iframe insertion AND in-place re-renders (HTML Reader can
      // swap the iframe without firing a workspace event).
      const obs = new MutationObserver(() => this.processContainer(containerEl));
      obs.observe(containerEl, { childList: true, subtree: true });
      this.observers.set(containerEl, obs);
      this.emit('discover', 'watching HTML view', file ? file.name : '');
    }
    this.processContainer(containerEl);
  }

  processContainer(containerEl) {
    const iframes = containerEl.querySelectorAll('iframe');
    for (const iframe of iframes) this.attachIframe(iframe);
  }

  attachIframe(iframe) {
    if (!this.handledIframes.has(iframe)) {
      this.handledIframes.add(iframe);
      const handler = () => this.injectIntoIframe(iframe);
      iframe.addEventListener('load', handler);
      this.iframeLoaders.add({ iframe, handler });
    }
    // Inject now in case the iframe is already loaded (load already fired).
    this.injectIntoIframe(iframe);
  }

  injectIntoIframe(iframe) {
    try {
      const doc = iframe.contentDocument;
      if (!doc) return;                       // cross-origin / not ready
      if (this.injectedDocs.has(doc)) return; // once per document instance
      const mount = doc.body || doc.documentElement;
      if (!mount) return;
      this.injectedDocs.add(doc);
      const script = doc.createElement('script');
      script.textContent = REPORTER_SRC;
      mount.appendChild(script);
      this.stats.injected++;
      this.emit('inject', 'reporter injected into iframe');
    } catch (e) {
      /* cross-origin (iframe got sandboxed) — silently no-op */
    }
  }

  // ── message → write-back ────────────────────────────────────────────────
  onMessage(evt) {
    const data = evt && evt.data;
    if (!data || data.type !== MSG_TYPE) return;
    const state = data.state;
    if (!Array.isArray(state)) return;
    // Defensive: every entry must be a { k, v } field record (new message
    // shape). Bail on anything malformed rather than feed junk to applyState.
    for (const e of state) {
      if (!e || typeof e.k !== 'string') return;
    }

    this.emit('message', 'state from iframe', summarizeState(state));

    const file = this.findFileForSource(evt.source);
    if (!file) { this.emit('warn', 'message ignored: no file matched the sender'); return; }
    if (file.extension !== 'html' && file.extension !== 'htm') return;

    this.queueWrite(file, state);
  }

  findFileForSource(sourceWindow) {
    if (!sourceWindow) return null;
    const iframes = document.querySelectorAll('iframe');
    let matchEl = null;
    for (const f of iframes) {
      try {
        if (f.contentWindow === sourceWindow) { matchEl = f; break; }
      } catch (e) { /* cross-origin — ignore */ }
    }
    if (!matchEl) return null;

    let result = null;
    this.app.workspace.iterateAllLeaves((leaf) => {
      if (result) return;
      const view = leaf.view;
      if (!view || !view.containerEl) return;
      if (!view.containerEl.contains(matchEl)) return;
      if (view.file) result = view.file;
    });
    return result;
  }

  queueWrite(file, state) {
    this.emit('queue', 'debounce ' + DEBOUNCE_MS + 'ms', file.name);
    this.pending.set(file.path, state);
    const existing = this.debouncers.get(file.path);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.debouncers.delete(file.path);
      const latest = this.pending.get(file.path);
      this.pending.delete(file.path);
      this.flushWrite(file, latest).catch((err) => {
        console.error('[html-state-sync] write failed:', err);
        this.emit('error', 'write failed', String((err && err.message) || err));
      });
    }, DEBOUNCE_MS);
    this.debouncers.set(file.path, timer);
  }

  async flushWrite(file, state) {
    let diag = null;
    await this.app.vault.process(file, (txt) => {
      const next = applyState(txt, state);
      if (DEBUG) diag = diagnose(txt, state, next);
      return next;
    });
    if (!diag) return;
    if (diag.kind === 'skip') {
      this.emit('skip', diag.reason + ': page=' + diag.want + ' source=' + diag.srcCount + ' — wrote nothing', file.name);
    } else if (diag.kind === 'nochange') {
      this.emit('nochange', 'already in sync — no write', file.name);
    } else {
      this.stats.lastWrite = stamp(false);
      this.emit('write', diag.changed + ' of ' + diag.srcCount + ' field(s) updated', file.name);
    }
  }
}

// Recreate just enough of applyState's reasoning to explain, for the dashboard,
// *why* a write did or didn't happen. Read-only — never changes behaviour.
// Uses the same tokenizer applyState does, so its accounting can't drift.
function diagnose(txt, state, next) {
  const tokens = tokenize(txt);
  if (tokens === null) {
    return { kind: 'skip', reason: 'malformed source', srcCount: '?', want: state.length };
  }
  if (tokens.length !== state.length) {
    return { kind: 'skip', reason: 'count gate', srcCount: tokens.length, want: state.length };
  }
  for (let i = 0; i < tokens.length; i++) {
    if (!state[i] || tokens[i].kind !== state[i].k) {
      return { kind: 'skip', reason: 'kind gate', srcCount: tokens.length, want: state.length };
    }
  }
  if (next === txt) return { kind: 'nochange', srcCount: tokens.length };
  let changed = 0;
  for (let i = 0; i < tokens.length; i++) {
    if (patchOne(tokens[i], state[i].v) !== tokens[i].text) changed++;
  }
  return { kind: 'write', srcCount: tokens.length, changed };
}

// Compact one-line summary of a { k, v }[] state for the dashboard feed.
function summarizeState(state) {
  return '[' + state.map((e) => {
    if (typeof e.v === 'boolean') return e.k[0] + (e.v ? '✓' : '·');
    const s = String(e.v);
    return e.k[0] + ':' + (s.length > 12 ? s.slice(0, 12) + '…' : s);
  }).join(' ') + ']';
}

// One line of the on-disk log: "[hh:mm:ss.mmm] KIND     msg  detail". Fixed-width
// kind column so the file is easy to scan/grep. Newlines in the detail would
// break the one-event-per-line convention, so collapse them.
function formatLogLine(e) {
  const kind = String(e.kind).toUpperCase().padEnd(8);
  const tail = e.detail ? '  ' + e.detail : '';
  return ('[' + e.time + '] ' + kind + ' ' + e.msg + tail).replace(/[\r\n]+/g, ' ');
}

// hh:mm:ss, optionally with .mmm milliseconds.
function stamp(withMs) {
  const d = new Date();
  let s = d.toLocaleTimeString('en-US', { hour12: false });
  if (withMs) s += '.' + String(d.getMilliseconds()).padStart(3, '0');
  return s;
}

// ── Universal write-back ─────────────────────────────────────────────────────
// Map a positional array of desired field states onto the source string, in
// document order, with byte-minimal surgery (no DOMParser round-trip). Each
// `desired[i]` is a { k, v }: k is the kind ('checkbox'|'radio'|'text'|
// 'textarea'|'select'|'details') and v is a boolean (checkbox/radio/details) or
// a string (text/textarea/select).
//
// The reporter (DOM walk inside the iframe) and this patcher (raw-string walk)
// must enumerate the SAME ordered set of fields for positional mapping to hold.
// Two gates protect against divergence — both refuse the WHOLE write rather
// than risk silently mis-mapping every field after the divergence:
//   1. count gate: token count !== desired.length.
//   2. kind gate:  any token's kind !== desired[i].k.
// (`<select>` no-match and already-equal values are value-level no-ops, not
// structural ambiguities, so they skip just that element.)

const TEXT_TYPES = { text: 1, number: 1, email: 1, url: 1, tel: 1, search: 1, date: 1 };

// Regions whose contents look like markup but aren't live DOM form elements:
// <script>/<style> bodies and comments. Matches inside them must be ignored, or
// HTML-as-text there would corrupt the file and skew the count. Returns a list
// of [start, end) byte ranges, or null if a region is unterminated (→ refuse).
function deadZones(html) {
  const lower = html.toLowerCase();
  const zones = [];
  const regions = [['<script', '</script>'], ['<style', '</style>'], ['<!--', '-->']];
  for (const [open, close] of regions) {
    let i = 0;
    for (;;) {
      const s = lower.indexOf(open, i);
      if (s === -1) break;
      if (open !== '<!--') {
        // Require a real tag boundary so we don't match e.g. "<scripting".
        const c = html[s + open.length];
        if (c && !/[\s/>]/.test(c)) { i = s + open.length; continue; }
      }
      const e = lower.indexOf(close, s + open.length);
      if (e === -1) return null; // unterminated → caller refuses the write
      zones.push([s, e + close.length]);
      i = e + close.length;
    }
  }
  return zones;
}

function inDeadZone(zones, off) {
  for (const [a, b] of zones) if (off >= a && off < b) return true;
  return false;
}

// Walk the source once, in document order, producing one token per syncable
// field. Returns null if the source is malformed (unterminated dead zone or an
// unterminated <textarea>/<select>) — the caller treats null as "refuse write".
// Each token: { kind, start, end, text }; span tokens (textarea/select) also
// carry { openTag, inner, closeTag }.
function tokenize(html) {
  const zones = deadZones(html);
  if (zones === null) return null;

  const master = /<(input|textarea|select|details)\b[^>]*>/gi;
  const lower = html.toLowerCase();
  const tokens = [];
  let m;
  while ((m = master.exec(html)) !== null) {
    const off = m.index;
    if (inDeadZone(zones, off)) continue;
    const name = m[1].toLowerCase();
    const openTag = m[0];

    if (name === 'input') {
      let type = getAttr(openTag, 'type');
      type = type === null ? 'text' : type.toLowerCase();
      let kind;
      if (type === 'checkbox' || type === 'radio') kind = type;
      else if (TEXT_TYPES[type]) kind = 'text';
      else continue; // password / hidden / button / submit / file / range / ...
      tokens.push({ kind, start: off, end: off + openTag.length, text: openTag });
    } else if (name === 'textarea' || name === 'select') {
      const closeTok = '</' + name;
      const cs = lower.indexOf(closeTok, off + openTag.length);
      if (cs === -1) return null; // unterminated → refuse
      const gt = html.indexOf('>', cs);
      if (gt === -1) return null;
      const end = gt + 1;
      // Resume scanning AFTER the close tag so inner text / <option>s / a
      // literal "<input>" typed inside are swallowed, not tokenized.
      master.lastIndex = end;
      if (name === 'select' && boolAttrRe('multiple').test(openTag)) continue; // multi-select skipped
      tokens.push({
        kind: name, start: off, end, text: html.slice(off, end),
        openTag, inner: html.slice(off + openTag.length, cs), closeTag: html.slice(cs, end),
      });
    } else { // details — opening tag only (precedes its inner inputs in order)
      tokens.push({ kind: 'details', start: off, end: off + openTag.length, text: openTag });
    }
  }
  return tokens;
}

function applyState(html, desired) {
  if (!Array.isArray(desired)) return html;

  const tokens = tokenize(html);
  if (tokens === null) return html;            // malformed → refuse
  if (tokens.length !== desired.length) return html; // count gate
  for (let i = 0; i < tokens.length; i++) {
    const d = desired[i];
    if (!d || tokens[i].kind !== d.k) return html;   // kind gate
  }

  let result = '';
  let lastEnd = 0;
  let changed = false;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const newText = patchOne(t, desired[i].v);
    if (newText !== t.text) changed = true;
    result += html.slice(lastEnd, t.start) + newText;
    lastEnd = t.end;
  }
  result += html.slice(lastEnd);
  return changed ? result : html;
}

// Apply one field's desired value to its token, returning the new token text
// (byte-identical when nothing actually changes, to keep diffs minimal).
function patchOne(t, v) {
  switch (t.kind) {
    case 'checkbox':
    case 'radio': return setBoolAttr(t.text, 'checked', !!v);
    case 'details': return setBoolAttr(t.text, 'open', !!v);
    case 'text': return setValueAttr(t.text, v == null ? '' : String(v));
    case 'textarea': return setTextareaInner(t, v == null ? '' : String(v));
    case 'select': return setSelect(t, v == null ? '' : String(v));
    default: return t.text;
  }
}

// ── Attribute / value surgery helpers ────────────────────────────────────────

// Match a REAL boolean-ish attribute only: it must be preceded by whitespace
// (so `data-checked`, `aria-checked`, and `value="checked"` never match) and be
// followed by a tag-token boundary. The optional `=value` covers checked,
// checked="", checked="checked", checked='checked', and unquoted checked=checked.
function boolAttrRe(name) {
  return new RegExp(
    '\\s' + name + '(?:\\s*=\\s*(?:"[^"]*"|\'[^\']*\'|[^\\s"\'=<>`]+))?(?=[\\s/>])', 'i');
}

// Add or remove a boolean attribute in place. No-op (byte-identical) when the
// tag is already in the desired state.
function setBoolAttr(tag, name, want) {
  const has = boolAttrRe(name).test(tag);
  if (want && !has) return tag.replace(/^<([a-z]+)/i, (m) => m + ' ' + name);
  if (!want && has) return tag.replace(boolAttrRe(name), '');
  return tag;
}

// Read a real attribute's raw (still-encoded) value, or null if absent. The
// leading \s ensures `data-value` / `formvalue` don't masquerade as `value`.
function getAttr(tag, name) {
  const m = tag.match(new RegExp(
    '\\s' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s"\'=<>`]+))', 'i'));
  if (!m) return null;
  return m[1] != null ? m[1] : (m[2] != null ? m[2] : m[3]);
}

function escAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
}

function escText(s) { // for textarea inner content; escaping < neutralizes </textarea>
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
}

function safeCp(n) {
  try { return String.fromCodePoint(n); } catch (e) { return ''; }
}

// Decode the entity subset our escapers emit (plus the common named/numeric
// ones), single-pass, so a value already written as `&amp;` compares equal to a
// desired `&`. Used only for equality checks — never to build output.
function decodeEntities(s) {
  return String(s)
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => safeCp(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => safeCp(parseInt(d, 10)))
    .replace(/&(amp|lt|gt|quot|apos|#39);/gi, (_, e) => {
      const k = e.toLowerCase();
      return k === 'amp' ? '&' : k === 'lt' ? '<' : k === 'gt' ? '>'
        : k === 'quot' ? '"' : "'"; // apos / #39
    });
}

// Add or replace an <input>'s value="…" attribute. Decode-and-compare keeps it
// idempotent (and byte-identical when the value already matches, regardless of
// quote style). A function replacement avoids the $-in-replacement footgun.
function setValueAttr(tag, desired) {
  const raw = getAttr(tag, 'value');
  if (raw === null) {
    if (desired === '') return tag; // don't add value="" — would be churn
    return tag.replace(/^<input/i, (m) => m + ' value="' + escAttr(desired) + '"');
  }
  if (decodeEntities(raw) === desired) return tag;
  return tag.replace(
    /(\svalue\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)/i,
    (full, lead) => lead + '"' + escAttr(desired) + '"');
}

// Replace a <textarea>'s inner content. HTML strips one leading newline after
// the open tag, so strip it from the existing content before comparing; the
// canonical write emits no leading newline.
function setTextareaInner(token, desired) {
  const existing = token.inner.replace(/^\r\n|^\n/, '');
  if (decodeEntities(existing) === desired) return token.text;
  return token.openTag + escText(desired) + token.closeTag;
}

// Move the `selected` attribute among a <select>'s <option>s to the one whose
// value (value attr, else trimmed text) equals `desired`. No match → leave this
// select untouched (a value-level skip, structurally safe). Already-correct →
// byte-identical.
function setSelect(token, desired) {
  const inner = token.inner;
  const lower = inner.toLowerCase();
  const optRe = /<option\b[^>]*>/gi;
  const opts = [];
  let m;
  while ((m = optRe.exec(inner)) !== null) {
    const tagStart = m.index;
    const tagEnd = m.index + m[0].length;
    let textEnd = lower.indexOf('</option', tagEnd);
    if (textEnd === -1) {
      const next = lower.indexOf('<option', tagEnd);
      textEnd = next === -1 ? inner.length : next;
    }
    opts.push({ openTag: m[0], tagStart, tagEnd, textEnd });
  }
  if (!opts.length) return token.text;

  let target = -1;
  for (let j = 0; j < opts.length; j++) {
    const valAttr = getAttr(opts[j].openTag, 'value');
    const optVal = valAttr !== null
      ? decodeEntities(valAttr)
      : decodeEntities(inner.slice(opts[j].tagEnd, opts[j].textEnd)).trim();
    if (optVal === desired) { target = j; break; }
  }
  if (target === -1) return token.text; // no matching option — leave untouched

  let newInner = '';
  let last = 0;
  opts.forEach((o, j) => {
    newInner += inner.slice(last, o.tagStart) + setBoolAttr(o.openTag, 'selected', j === target);
    last = o.tagStart + o.openTag.length;
  });
  newInner += inner.slice(last);

  const newText = token.openTag + newInner + token.closeTag;
  return newText === token.text ? token.text : newText;
}

// ── Dev dashboard view ───────────────────────────────────────────────────────
// A side panel that renders the plugin's event feed live. It only reads from the
// plugin (feed buffer + stats) and subscribes for new entries — it never drives
// any sync behaviour. Registered only when DEBUG is true.
class DebugView extends obsidian.ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return 'HTML State Sync — dev'; }
  getIcon() { return 'activity'; }

  async onOpen() {
    const root = this.contentEl;
    root.empty();
    root.addClass('hss-debug');

    this.statusEl = root.createDiv({ cls: 'hss-status' });

    const controls = root.createDiv({ cls: 'hss-controls' });
    const clearBtn = controls.createEl('button', { text: 'Clear' });
    clearBtn.onclick = () => {
      this.plugin.feed.length = 0;
      this.plugin.fileLog.length = 0;
      this.plugin.flushLog(); // truncate the file too, so on-disk matches the panel
      this.listEl.empty();
      this.updateStatus();
    };

    this.listEl = root.createDiv({ cls: 'hss-feed' });

    // Render whatever's already happened, then live-append new entries.
    for (const e of this.plugin.feed) this.append(e);
    this.updateStatus();

    this.onEntry = (e) => { this.append(e); this.updateStatus(); };
    this.plugin.feedListeners.add(this.onEntry);
  }

  async onClose() {
    this.plugin.feedListeners.delete(this.onEntry);
  }

  updateStatus() {
    const s = this.plugin.stats;
    this.statusEl.setText(
      this.plugin.observers.size + ' view(s) watched · ' +
      s.injected + ' reporter(s) injected · last write: ' + (s.lastWrite || '—')
    );
  }

  append(e) {
    const row = this.listEl.createDiv({ cls: 'hss-row hss-' + e.kind });
    row.createSpan({ cls: 'hss-time', text: e.time });
    row.createSpan({ cls: 'hss-kind', text: e.kind });
    row.createSpan({ cls: 'hss-msg', text: e.msg + (e.detail ? '  ' + e.detail : '') });
    this.listEl.scrollTop = this.listEl.scrollHeight;
  }
}

const DASHBOARD_CSS = `
.hss-debug { padding: 0; }
.hss-status {
  padding: 8px 12px; font-size: 11px; color: var(--text-muted);
  border-bottom: 1px solid var(--background-modifier-border);
  position: sticky; top: 0; background: var(--background-secondary); z-index: 1;
}
.hss-controls { padding: 6px 12px; }
.hss-controls button { font-size: 11px; padding: 2px 10px; }
.hss-feed {
  font-family: var(--font-monospace); font-size: 11px; line-height: 1.5;
  padding: 4px 0 16px;
}
.hss-row {
  display: grid; grid-template-columns: 84px 62px 1fr; gap: 8px;
  padding: 3px 12px; border-left: 3px solid transparent; align-items: baseline;
}
.hss-time { color: var(--text-faint); }
.hss-kind { text-transform: uppercase; font-size: 10px; letter-spacing: .04em; font-weight: 600; }
.hss-msg  { color: var(--text-normal); word-break: break-word; }
.hss-discover { border-left-color: #7aa2f7; } .hss-discover .hss-kind { color: #7aa2f7; }
.hss-inject   { border-left-color: #bb9af7; } .hss-inject   .hss-kind { color: #bb9af7; }
.hss-message  { border-left-color: #7dcfff; } .hss-message  .hss-kind { color: #7dcfff; }
.hss-queue    { border-left-color: #565f89; } .hss-queue    .hss-kind { color: #8089b3; }
.hss-write    { border-left-color: #9ece6a; } .hss-write    .hss-kind { color: #9ece6a; }
.hss-skip     { border-left-color: #e0af68; } .hss-skip     .hss-kind { color: #e0af68; }
.hss-warn     { border-left-color: #e0af68; } .hss-warn     .hss-kind { color: #e0af68; }
.hss-nochange { border-left-color: #414868; } .hss-nochange .hss-kind { color: #6b7394; } .hss-nochange .hss-msg { color: var(--text-muted); }
.hss-error    { border-left-color: #f7768e; } .hss-error    .hss-kind { color: #f7768e; }
.hss-load     { border-left-color: #565f89; } .hss-load     .hss-kind { color: #8089b3; }
`;

module.exports = HtmlStateSyncPlugin;
