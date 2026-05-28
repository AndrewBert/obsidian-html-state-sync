// Self-contained test for the plugin's applyState write-back logic.
// Re-implements the functions here so the test runs in Node (no Obsidian/DOM).
// Mirrors main.js precisely; if you change the algorithm there, mirror it here.

const fs = require('fs');
const path = require('path');
const assert = require('assert');

// ── Mirror of main.js (pure write-back core) ────────────────────────────────
const TEXT_TYPES = { text: 1, number: 1, email: 1, url: 1, tel: 1, search: 1, date: 1 };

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
        const c = html[s + open.length];
        if (c && !/[\s/>]/.test(c)) { i = s + open.length; continue; }
      }
      const e = lower.indexOf(close, s + open.length);
      if (e === -1) return null;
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
      else continue;
      tokens.push({ kind, start: off, end: off + openTag.length, text: openTag });
    } else if (name === 'textarea' || name === 'select') {
      const closeTok = '</' + name;
      const cs = lower.indexOf(closeTok, off + openTag.length);
      if (cs === -1) return null;
      const gt = html.indexOf('>', cs);
      if (gt === -1) return null;
      const end = gt + 1;
      master.lastIndex = end;
      if (name === 'select' && boolAttrRe('multiple').test(openTag)) continue;
      tokens.push({
        kind: name, start: off, end, text: html.slice(off, end),
        openTag, inner: html.slice(off + openTag.length, cs), closeTag: html.slice(cs, end),
      });
    } else {
      tokens.push({ kind: 'details', start: off, end: off + openTag.length, text: openTag });
    }
  }
  return tokens;
}

function applyState(html, desired) {
  if (!Array.isArray(desired)) return html;

  const tokens = tokenize(html);
  if (tokens === null) return html;
  if (tokens.length !== desired.length) return html;
  for (let i = 0; i < tokens.length; i++) {
    const d = desired[i];
    if (!d || tokens[i].kind !== d.k) return html;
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

function boolAttrRe(name) {
  return new RegExp(
    '\\s' + name + '(?:\\s*=\\s*(?:"[^"]*"|\'[^\']*\'|[^\\s"\'=<>`]+))?(?=[\\s/>])', 'i');
}

function setBoolAttr(tag, name, want) {
  const has = boolAttrRe(name).test(tag);
  if (want && !has) return tag.replace(/^<([a-z]+)/i, (m) => m + ' ' + name);
  if (!want && has) return tag.replace(boolAttrRe(name), '');
  return tag;
}

function getAttr(tag, name) {
  const m = tag.match(new RegExp(
    '\\s' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s"\'=<>`]+))', 'i'));
  if (!m) return null;
  return m[1] != null ? m[1] : (m[2] != null ? m[2] : m[3]);
}

function escAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
}

function escText(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
}

function safeCp(n) {
  try { return String.fromCodePoint(n); } catch (e) { return ''; }
}

function decodeEntities(s) {
  return String(s)
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => safeCp(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => safeCp(parseInt(d, 10)))
    .replace(/&(amp|lt|gt|quot|apos|#39);/gi, (_, e) => {
      const k = e.toLowerCase();
      return k === 'amp' ? '&' : k === 'lt' ? '<' : k === 'gt' ? '>'
        : k === 'quot' ? '"' : "'";
    });
}

function setValueAttr(tag, desired) {
  const raw = getAttr(tag, 'value');
  if (raw === null) {
    if (desired === '') return tag;
    return tag.replace(/^<input/i, (m) => m + ' value="' + escAttr(desired) + '"');
  }
  if (decodeEntities(raw) === desired) return tag;
  return tag.replace(
    /(\svalue\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)/i,
    (full, lead) => lead + '"' + escAttr(desired) + '"');
}

function setTextareaInner(token, desired) {
  const existing = token.inner.replace(/^\r\n|^\n/, '');
  if (decodeEntities(existing) === desired) return token.text;
  return token.openTag + escText(desired) + token.closeTag;
}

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
  if (target === -1) return token.text;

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

// ── Test helpers ─────────────────────────────────────────────────────────────
let n = 0;
function ok(cond, msg) { assert.ok(cond, msg); console.log('PASS: ' + msg); n++; }
function eq(a, b, msg) { assert.strictEqual(a, b, msg); console.log('PASS: ' + msg); n++; }

const cb = (v) => ({ k: 'checkbox', v });
const radio = (v) => ({ k: 'radio', v });
const text = (v) => ({ k: 'text', v });
const area = (v) => ({ k: 'textarea', v });
const sel = (v) => ({ k: 'select', v });
const det = (v) => ({ k: 'details', v });

const isOn = (tag, attr) => boolAttrRe(attr).test(tag);

// Substrings of `html` that lie BETWEEN syncable tokens (and the head/tail).
// Byte-identical gaps after a patch ⇒ nothing outside the touched fields moved.
function gaps(html) {
  const toks = tokenize(html);
  const out = [];
  let last = 0;
  for (const t of toks) { out.push(html.slice(last, t.start)); last = t.end; }
  out.push(html.slice(last));
  return out;
}

// ── Fixture: mixed element kinds, document order ─────────────────────────────
const FIXTURE = path.join(__dirname, 'fixture.html');
const original = fs.readFileSync(FIXTURE, 'utf8');

const fixtureKinds = tokenize(original).map((t) => t.kind);
assert.deepStrictEqual(
  fixtureKinds,
  ['checkbox', 'checkbox', 'checkbox', 'checkbox', 'checkbox', 'radio', 'radio', 'text', 'textarea', 'select', 'details'],
  'fixture tokens, in document order');
console.log('PASS: fixture tokenizes to the expected ordered kinds (' + fixtureKinds.length + ').');
n++;

// Full positional round-trip across every kind.
const want = [
  cb(true), cb(false), cb(true), cb(false), cb(true),
  radio(true), radio(false),
  text('ABC123'),
  area('two\nlines'),
  sel('dl'),
  det(true),
];
const after = applyState(original, want);
const toks = tokenize(after);
eq(toks.length, want.length, 'mixed round-trip: token count preserved');
eq(isOn(toks[0].text, 'checked'), true, 'checkbox #0 checked');
eq(isOn(toks[1].text, 'checked'), false, 'checkbox #1 unchecked');
eq(isOn(toks[5].text, 'checked'), true, 'radio #0 checked');
eq(isOn(toks[6].text, 'checked'), false, 'radio #1 unchecked');
eq(getAttr(toks[7].text, 'value'), 'ABC123', 'text input value set');
eq(decodeEntities(toks[8].inner.replace(/^\n/, '')), 'two\nlines', 'textarea inner set');
ok(/value="dl"[^>]*\sselected/i.test(after) || /\sselected[^>]*value="dl"/i.test(after), 'select: Delta option marked selected');
eq(isOn(toks[10].text, 'open'), true, 'details open');

// Bytes between tokens are untouched.
assert.deepStrictEqual(gaps(after), gaps(original), 'no bytes changed outside tokens');
console.log('PASS: file is byte-identical outside the touched field tokens.'); n++;

// Idempotency on the mixed fixture.
eq(applyState(after, want), after, 'mixed fixture: re-applying same state is a no-op');

// ── Gates ────────────────────────────────────────────────────────────────────
// Count gate: a <template> checkbox the DOM wouldn't report → source has 12, page 11.
const withTemplate = original.replace('</ul>', '</ul>\n<template><input type="checkbox"></template>');
eq(tokenize(withTemplate).length, 12, 'template adds a 12th source token');
eq(applyState(withTemplate, want), withTemplate, 'count mismatch (11 vs 12) refuses the write');

// Kind gate: same count, but position 7 is a checkbox in source while desired says text.
const kindMismatch = want.slice();
kindMismatch[7] = cb(true); // source token 7 is the text input
eq(applyState(original, kindMismatch), original, 'kind mismatch at a position refuses the whole write');

// ── Classification ───────────────────────────────────────────────────────────
eq(tokenize('<input>').length, 1, 'input with no type ⇒ tokenized');
eq(tokenize('<input>')[0].kind, 'text', 'input with no type classified as text');

const skipped = '<input type="hidden"><input type="password"><input type="submit">' +
  '<input type="button"><input type="reset"><input type="image"><input type="file">' +
  '<input type="range"><input type="color">';
eq(tokenize(skipped).length, 0, 'hidden/password/submit/button/reset/image/file/range/color all skipped');

eq(tokenize('<INPUT TYPE="CHECKBOX">')[0].kind, 'checkbox', 'uppercase TYPE="CHECKBOX" classified');
eq(tokenize('<input type=checkbox>')[0].kind, 'checkbox', 'unquoted type=checkbox classified');

// <select multiple> not tokenized; its inner inputs are swallowed too.
eq(tokenize('<select multiple><option>a</option></select>').length, 0, 'select multiple skipped');

// ── Boolean attrs (the false-match regression) ───────────────────────────────
ok(!isOn('<input type="checkbox" data-checked>', 'checked'), 'data-checked is not "checked"');
ok(!isOn('<input type="checkbox" aria-checked="true">', 'checked'), 'aria-checked is not "checked"');
ok(!isOn('<details data-open-state>', 'open'), 'data-open-state is not "open"');
ok(!isOn('<input value="checked">', 'checked'), 'value="checked" is not the checked attr');
ok(isOn('<details open>', 'open'), 'real open attr detected');

// Removal handles every quoting form without eating neighbours / doubling space.
eq(setBoolAttr('<input type="checkbox" checked>', 'checked', false), '<input type="checkbox">', 'remove bare checked');
eq(setBoolAttr('<input type="checkbox" checked="">', 'checked', false), '<input type="checkbox">', 'remove checked=""');
eq(setBoolAttr('<input type="checkbox" checked="checked">', 'checked', false), '<input type="checkbox">', 'remove checked="checked"');
eq(setBoolAttr("<input type='checkbox' checked='checked'>", 'checked', false), "<input type='checkbox'>", "remove checked='checked'");
eq(setBoolAttr('<input checked=checked type="checkbox">', 'checked', false), '<input type="checkbox">', 'remove unquoted checked=checked mid-list');
// No-op when already in desired state.
eq(setBoolAttr('<input type="checkbox">', 'checked', false), '<input type="checkbox">', 'clear-already-clear is byte-identical');
eq(setBoolAttr('<input type="checkbox" checked>', 'checked', true), '<input type="checkbox" checked>', 'set-already-set is byte-identical');

// ── Text value ───────────────────────────────────────────────────────────────
eq(setValueAttr('<input type="text">', 'hi'), '<input value="hi" type="text">', 'add value when absent');
eq(setValueAttr('<input type="text">', ''), '<input type="text">', 'empty desired + no value attr ⇒ no-op');
eq(setValueAttr('<input value="old">', 'new'), '<input value="new">', 'replace double-quoted value');
eq(setValueAttr("<input value='old'>", 'new'), '<input value="new">', 'replace single-quoted value');
eq(setValueAttr('<input value=old>', 'new'), '<input value="new">', 'replace unquoted value');
eq(setValueAttr('<input type="text">', 'a & b < c "d"'),
  '<input value="a &amp; b &lt; c &quot;d&quot;" type="text">', 'escape & < " in value');
eq(setValueAttr('<input value="a &amp; b">', 'a & b'), '<input value="a &amp; b">', 'decode-compare ⇒ idempotent (no churn)');
eq(setValueAttr('<input type="text">', 'a$1b$$c$d'),
  '<input value="a$1b$$c$d" type="text">', 'literal $1/$$ written verbatim (not treated as replacement specials)');
ok(getAttr('<input data-value="x" type="text">', 'value') === null, 'data-value is not value');

// ── Textarea ─────────────────────────────────────────────────────────────────
const ta = (html) => tokenize(html)[0];
eq(setTextareaInner(ta('<textarea></textarea>'), 'a & b'), '<textarea>a &amp; b</textarea>', 'textarea inner escaped');
eq(setTextareaInner(ta('<textarea></textarea>'), 'x </textarea> y'),
  '<textarea>x &lt;/textarea> y</textarea>', 'desired containing </textarea> is neutralised (one element)');
eq(setTextareaInner(ta('<textarea>\nHELLO</textarea>'), 'HELLO'),
  '<textarea>\nHELLO</textarea>', 'leading-newline quirk ⇒ no-op when decoded-equal');
eq(setTextareaInner(ta('<textarea>\r\nHELLO</textarea>'), 'HELLO'),
  '<textarea>\r\nHELLO</textarea>', 'CRLF leading newline stripped for compare');
eq(setTextareaInner(ta('<textarea name="n" wrap="soft"></textarea>'), 'z'),
  '<textarea name="n" wrap="soft">z</textarea>', 'textarea with attributes');
// Exactly one textarea element survives after writing a </textarea>-laden value.
eq((applyState('<textarea></textarea>', [area('</textarea>')]).match(/<textarea/gi) || []).length, 1,
  'still exactly one <textarea> after corrupting value');

// ── Select ───────────────────────────────────────────────────────────────────
const selByValue = '<select><option value="a">A</option><option value="b">B</option></select>';
ok(/value="b"\s+selected|selected[^>]*value="b"/i.test(applyState(selByValue, [sel('b')])), 'select by value attr');
const selByText = '<select><option>Red</option><option>Green</option></select>';
ok(/<option selected>Green/i.test(applyState(selByText, [sel('Green')])), 'select by trimmed option text');
// Switch selection removes old, adds new.
const switched = applyState('<select><option value="a" selected>A</option><option value="b">B</option></select>', [sel('b')]);
ok(!isOn(switched.match(/<option[^>]*>A/i)[0], 'selected'), 'old selection cleared');
ok(/value="b"\s+selected|selected[^>]*value="b"/i.test(switched), 'new selection set');
// No matching option ⇒ that select untouched (rest of write still applies).
eq(applyState(selByValue, [sel('zzz')]), selByValue, 'no matching option ⇒ select byte-identical');
// Already-correct ⇒ byte-identical.
const pre = '<select><option value="a">A</option><option value="b" selected>B</option></select>';
eq(applyState(pre, [sel('b')]), pre, 'already-correct selection ⇒ byte-identical');
// Options inside <optgroup> still found.
const grouped = '<select><optgroup label="g"><option value="a">A</option><option value="b">B</option></optgroup></select>';
ok(/value="b"\s+selected|selected[^>]*value="b"/i.test(applyState(grouped, [sel('b')])), 'option inside optgroup found');

// ── Ordering / masking ───────────────────────────────────────────────────────
const detWrap = '<details><input type="checkbox"></details>';
assert.deepStrictEqual(tokenize(detWrap).map((t) => t.kind), ['details', 'checkbox'],
  'details open-tag precedes its inner checkbox');
console.log('PASS: <details> token ordered before its inner inputs.'); n++;

const masked = 'X<script>var s = "<input type=\\"checkbox\\"><select></select></textarea>";</script>Y<input type="checkbox">';
eq(tokenize(masked).length, 1, 'markup inside <script> is masked; only the real checkbox counts');
const styled = '<style>/* <input type="checkbox"> */</style><input type="checkbox">';
eq(tokenize(styled).length, 1, 'markup inside <style> is masked');
const commented = '<!-- <input type="checkbox"> --><input type="checkbox">';
eq(tokenize(commented).length, 1, 'markup inside <!-- comment --> is masked');

// ── Malformed ⇒ refuse whole write ───────────────────────────────────────────
eq(tokenize('<textarea>oops'), null, 'unterminated <textarea> ⇒ tokenize null');
eq(applyState('<textarea>oops', [area('x')]), '<textarea>oops', 'unterminated <textarea> ⇒ refuse write');
eq(tokenize('<script>oops<input type="checkbox">'), null, 'unterminated <script> ⇒ tokenize null');
eq(applyState('<script>oops<input type="checkbox">', [cb(true)]), '<script>oops<input type="checkbox">',
  'unterminated <script> ⇒ refuse write');

// ── Defensive ────────────────────────────────────────────────────────────────
eq(applyState(original, null), original, 'non-array desired ⇒ no-op');
eq(applyState(original, want.map((d) => ({ v: d.v }))), original, 'entries missing .k ⇒ kind gate refuses');

// ── Performance / ReDoS guard ────────────────────────────────────────────────
// Large minified input with thousands of inputs + a stray unterminated
// "<textarea" living inside a script string. Must finish fast and refuse safely.
let big = '<div>' + '<input type="checkbox">'.repeat(4000) + '</div>';
big += '<script>var s = "<textarea unterminated";</script>'; // closed script, fake textarea inside
const t0 = Date.now();
const bigOut = applyState(big, []); // count gate (4000 vs 0) → refuse, fast
const elapsed = Date.now() - t0;
eq(bigOut, big, 'large minified input refused via count gate');
ok(elapsed < 1000, 'large input handled quickly (' + elapsed + 'ms) — no ReDoS');

console.log('\nAll ' + n + ' checks passed.');
