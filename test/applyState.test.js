// Self-contained test for the plugin's applyState write-back logic.
// Re-implements the function here so the test runs in Node (no Obsidian /
// DOMParser needed). Mirrors main.js precisely; if you change the algorithm
// there, mirror it here.

const fs = require('fs');
const path = require('path');
const assert = require('assert');

const MARKER_RE = /<meta\s+name=["']obsidian-html-state-sync["']/i;

// Node-friendly stand-in for `.item input[type="checkbox"]` enumeration +
// item-name resolution. Mirrors textContent.trim() on the .item-name div.
function extractItemNames(html) {
  const re = /<div class="item-name">([\s\S]*?)<\/div>/g;
  const names = [];
  let m;
  while ((m = re.exec(html)) !== null) {
    const text = m[1].replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').trim();
    names.push(text);
  }
  return names;
}

function applyState(html, state) {
  if (!MARKER_RE.test(html)) return html;

  const names = extractItemNames(html);
  const desired = names.map((name, idx) => {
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

// ── Run ────────────────────────────────────────────────────────────────
const FIXTURE = path.join(__dirname, 'fixture.html');
const original = fs.readFileSync(FIXTURE, 'utf8');

const names = extractItemNames(original);
const tagCount = (original.match(/<input\b[^>]*type=["']checkbox["'][^>]*>/gi) || []).length;
assert.strictEqual(names.length, tagCount, 'name count == checkbox count');
console.log(`PASS: fixture has ${names.length} items, ${tagCount} checkboxes (1:1).`);

// Check items 0, 2, 4.
const targets = [0, 2, 4];
const state = {};
targets.forEach((i) => { state[`${i}-${names[i].slice(0, 40)}`] = true; });

const after = applyState(original, state);
const afterTags = after.match(/<input\b[^>]*type=["']checkbox["'][^>]*>/gi) || [];
afterTags.forEach((tag, i) => {
  const hasChecked = /\bchecked\b/i.test(tag);
  assert.strictEqual(hasChecked, targets.includes(i),
    `checkbox #${i} (${names[i]}): expected checked=${targets.includes(i)}, got ${hasChecked}`);
});
console.log('PASS: only the requested checkboxes are flipped to checked.');

// Bytes outside checkbox tags must be untouched.
const blank = (s) => s.replace(/<input\b[^>]*type=["']checkbox["'][^>]*>/gi, '<<<BOX>>>');
assert.strictEqual(blank(after), blank(original), 'no bytes changed outside checkbox tags');
console.log('PASS: file is byte-identical outside the modified <input> tags.');

// Idempotent.
assert.strictEqual(applyState(after, state), after, 're-applying same state is a no-op');
console.log('PASS: applyState is idempotent.');

// Clearing removes every `checked`.
const cleared = applyState(after, {});
const stillChecked = (cleared.match(/<input\b[^>]*type=["']checkbox["'][^>]*>/gi) || [])
  .filter((t) => /\bchecked\b/i.test(t)).length;
assert.strictEqual(stillChecked, 0, 'clearing state removes all checked attrs');
console.log('PASS: clearing state removes all checked attributes.');

// Marker absent → no-op.
const noMarker = original.replace(MARKER_RE, '<meta name="other"');
assert.strictEqual(applyState(noMarker, state), noMarker, 'no write without opt-in marker');
console.log('PASS: applyState refuses to write when meta marker is absent.');

console.log('\nAll checks passed.');
