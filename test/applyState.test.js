// Self-contained test for the plugin's applyState write-back logic.
// Re-implements the function here so the test runs in Node (no Obsidian).
// Mirrors main.js precisely; if you change the algorithm there, mirror it here.

const fs = require('fs');
const path = require('path');
const assert = require('assert');

// ── Mirror of applyState in main.js ──────────────────────────────────────
function applyState(html, desired) {
  if (!Array.isArray(desired)) return html;

  const tagRe = /<input\b[^>]*type=["']checkbox["'][^>]*>/gi;
  const matches = [...html.matchAll(tagRe)];
  if (matches.length !== desired.length) return html; // strict count gate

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

const BOX_RE = /<input\b[^>]*type=["']checkbox["'][^>]*>/gi;
const boxes = (s) => s.match(BOX_RE) || [];

// ── Run ───────────────────────────────────────────────────────────────────
const FIXTURE = path.join(__dirname, 'fixture.html');
const original = fs.readFileSync(FIXTURE, 'utf8');

const tagCount = boxes(original).length;
assert.strictEqual(tagCount, 5, 'fixture has 5 checkboxes');
console.log(`PASS: fixture has ${tagCount} checkboxes.`);

// Check boxes 0, 2, 4 (positional, document order).
const desired = [true, false, true, false, true];
const after = applyState(original, desired);
boxes(after).forEach((tag, i) => {
  const hasChecked = /\bchecked\b/i.test(tag);
  assert.strictEqual(hasChecked, desired[i],
    `checkbox #${i}: expected checked=${desired[i]}, got ${hasChecked}`);
});
console.log('PASS: only the requested checkboxes are flipped to checked.');

// Bytes outside checkbox tags must be untouched.
const blank = (s) => s.replace(BOX_RE, '<<<BOX>>>');
assert.strictEqual(blank(after), blank(original), 'no bytes changed outside checkbox tags');
console.log('PASS: file is byte-identical outside the modified <input> tags.');

// Idempotent.
assert.strictEqual(applyState(after, desired), after, 're-applying same state is a no-op');
console.log('PASS: applyState is idempotent.');

// Clearing (all-false) removes every `checked`.
const cleared = applyState(after, [false, false, false, false, false]);
const stillChecked = boxes(cleared).filter((t) => /\bchecked\b/i.test(t)).length;
assert.strictEqual(stillChecked, 0, 'clearing state removes all checked attrs');
console.log('PASS: all-false state removes all checked attributes.');

// ── Count gate: mismatch → refuse to write ─────────────────────────────────
// Source has a hidden <template> checkbox that the rendered DOM would not
// report, so the reported count (5) < source count (6). Must no-op.
const withTemplate = original.replace(
  '</ul>',
  '</ul>\n<template><input type="checkbox"></template>'
);
assert.strictEqual(boxes(withTemplate).length, 6, 'template adds a 6th source checkbox');
assert.strictEqual(applyState(withTemplate, desired), withTemplate,
  'count mismatch (5 reported vs 6 in source) must not write');
console.log('PASS: count mismatch refuses to write (no partial-prefix corruption).');

// Too many reported relative to source also no-ops.
assert.strictEqual(applyState(original, [true, true, true, true, true, true]), original,
  'more reported than source must not write');
console.log('PASS: over-count also refuses to write.');

// ── Removal regex covers both bare and valued `checked` ─────────────────────
const valued = '<input type="checkbox" checked="checked"><input type="checkbox" checked>';
const off = applyState(valued, [false, false]);
assert.strictEqual(/\bchecked\b/i.test(off), false, 'removes checked="checked" and bare checked');
console.log('PASS: removes both checked="checked" and bare checked.');

// ── Minified single-line HTML (quoted attrs, no whitespace) ─────────────────
const mini = '<div><input type="checkbox"><input type="checkbox"><input type="checkbox"></div>';
const miniOn = applyState(mini, [false, true, false]);
const miniBoxes = boxes(miniOn);
assert.strictEqual(/\bchecked\b/i.test(miniBoxes[0]), false, 'mini #0 unchecked');
assert.strictEqual(/\bchecked\b/i.test(miniBoxes[1]), true, 'mini #1 checked');
assert.strictEqual(/\bchecked\b/i.test(miniBoxes[2]), false, 'mini #2 unchecked');
console.log('PASS: minified single-line HTML patched correctly.');

// Non-array input is a no-op (defensive).
assert.strictEqual(applyState(original, null), original, 'non-array desired is a no-op');
console.log('PASS: non-array state is a no-op.');

console.log('\nAll checks passed.');
