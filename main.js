'use strict';

const obsidian = require('obsidian');

const MSG_TYPE = 'obsidian-html-state-sync';
const MARKER_RE = /<meta\s+name=["']obsidian-html-state-sync["']/i;
const DEBOUNCE_MS = 250;

class HtmlStateSyncPlugin extends obsidian.Plugin {
  async onload() {
    this.debouncers = new Map();
    this.pending = new Map();
    this.onMessage = this.onMessage.bind(this);
    window.addEventListener('message', this.onMessage);
    this.register(() => window.removeEventListener('message', this.onMessage));
    console.log('[html-state-sync] loaded');
  }

  onunload() {
    for (const t of this.debouncers.values()) clearTimeout(t);
    this.debouncers.clear();
    this.pending.clear();
  }

  onMessage(evt) {
    const data = evt && evt.data;
    if (!data || data.type !== MSG_TYPE) return;
    const state = data.state;
    if (!state || typeof state !== 'object') return;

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

function applyState(html, state) {
  if (!MARKER_RE.test(html)) return html;

  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');
  const boxes = Array.from(doc.querySelectorAll('.item input[type="checkbox"]'));
  if (boxes.length === 0) return html;

  const desired = boxes.map((cb, idx) => {
    const itemEl = cb.closest('.item');
    const nameEl = itemEl && itemEl.querySelector('.item-name');
    const name = nameEl ? nameEl.textContent.trim() : '';
    const key = `${idx}-${name.slice(0, 40)}`;
    return !!state[key];
  });

  const tagRe = /<input\b[^>]*type=["']checkbox["'][^>]*>/gi;
  const matches = [...html.matchAll(tagRe)];
  let result = '';
  let lastEnd = 0;
  let changed = false;

  matches.forEach((m, i) => {
    if (i >= desired.length) return;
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
