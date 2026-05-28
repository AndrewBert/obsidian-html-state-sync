'use strict';

const obsidian = require('obsidian');

const MSG_TYPE = 'obsidian-html-state-sync';
const DEBOUNCE_MS = 250;

// The reporter. Injected by the plugin into each rendered HTML iframe (HTML
// Reader's UnestrictedMode renders srcdoc with no sandbox, so the iframe is
// same-origin and we can inject). It runs *inside* the iframe and posts the
// checkbox states as a positional boolean array, in document order, on change.
// Nothing is pasted into the user's HTML files — this lives in the plugin.
const REPORTER_SRC = `(function () {
  var TYPE = ${JSON.stringify(MSG_TYPE)};
  function snapshot() {
    return [].map.call(
      document.querySelectorAll('input[type="checkbox"]'),
      function (cb) { return cb.checked; }
    );
  }
  function post() {
    try { window.parent.postMessage({ type: TYPE, state: snapshot() }, '*'); } catch (e) {}
  }
  document.addEventListener('change', post, true);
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

    this.onMessage = this.onMessage.bind(this);
    window.addEventListener('message', this.onMessage);
    this.register(() => window.removeEventListener('message', this.onMessage));

    const rescan = () => this.scanLeaves();
    this.registerEvent(this.app.workspace.on('layout-change', rescan));
    this.registerEvent(this.app.workspace.on('active-leaf-change', rescan));
    this.app.workspace.onLayoutReady(rescan);

    console.log('[html-state-sync] loaded');
  }

  onunload() {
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
      this.observeContainer(view.containerEl);
    });
  }

  observeContainer(containerEl) {
    if (!this.observers.has(containerEl)) {
      // Watch for iframe insertion AND in-place re-renders (HTML Reader can
      // swap the iframe without firing a workspace event).
      const obs = new MutationObserver(() => this.processContainer(containerEl));
      obs.observe(containerEl, { childList: true, subtree: true });
      this.observers.set(containerEl, obs);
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

    const file = this.findFileForSource(evt.source);
    if (!file) return;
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
    this.pending.set(file.path, state);
    const existing = this.debouncers.get(file.path);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.debouncers.delete(file.path);
      const latest = this.pending.get(file.path);
      this.pending.delete(file.path);
      this.flushWrite(file, latest).catch((err) => {
        console.error('[html-state-sync] write failed:', err);
      });
    }, DEBOUNCE_MS);
    this.debouncers.set(file.path, timer);
  }

  async flushWrite(file, state) {
    await this.app.vault.process(file, (txt) => applyState(txt, state));
  }
}

// Map a positional array of desired checkbox states onto the source string's
// <input type="checkbox"> tags, in document order, with byte-minimal surgery
// (no DOMParser round-trip). `desired[i]` is the wanted checked-ness of the
// i-th checkbox.
//
// Strict count gate: if the number of checkboxes the page reported differs
// from the number of checkbox tags in the source, we refuse to write. A
// mismatch means the DOM/source ordering can't be trusted (e.g. a <template>
// or scripted checkbox), and patching a partial prefix would silently mis-map
// every checkbox after the divergence. Skipping is the safe choice.
function applyState(html, desired) {
  if (!Array.isArray(desired)) return html;

  const tagRe = /<input\b[^>]*type=["']checkbox["'][^>]*>/gi;
  const matches = [...html.matchAll(tagRe)];
  if (matches.length !== desired.length) return html;

  let result = '';
  let lastEnd = 0;
  let changed = false;

  matches.forEach((m, i) => {
    const offset = m.index;
    const match = m[0];
    const want = desired[i];
    const hasChecked = /\bchecked\b/i.test(match);
    let newTag = match;
    if (want && !hasChecked) {
      newTag = match.replace(/<input\b/i, '<input checked');
      changed = true;
    } else if (!want && hasChecked) {
      newTag = match.replace(/\s+checked(?:=["'][^"']*["'])?/i, '');
      changed = true;
    }
    result += html.slice(lastEnd, offset) + newTag;
    lastEnd = offset + match.length;
  });
  result += html.slice(lastEnd);

  return changed ? result : html;
}

module.exports = HtmlStateSyncPlugin;
