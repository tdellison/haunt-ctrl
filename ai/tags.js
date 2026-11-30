// ─── Leading reply tags: [eye:skull] [tone:sweet] Hello there… ───────────────
//
// A character's reply starts with zero or more tags, then plain spoken text.
// Plain text after the tags (not a JSON-wrapped reply) is what lets a reply be
// voiced sentence by sentence: the tags arrive in the first few tokens and the
// first sentence can go to the voice before the model has finished writing.
//
// The parser is forgiving on purpose — a model's tag that is slightly off
// still lands, and nothing it gets wrong is ever read aloud:
//   - keys and values are case/space/dash-insensitive ("Eye : Orange-Cat")
//   - a value maps through its aliases, then to the closest allowed value
//     within a small edit distance ("skul" → skull)
//   - an unknown key or a value with no close match is DROPPED (and reported)
//   - every [..] tag is stripped from the text, wherever it appears
//
// Which tags exist and what they may say is decided by the caller per prop
// (Bob has eye icons, Lily has lantern moods), never by the model.

'use strict';

const norm = (s) => String(s || '').toLowerCase().trim().replace(/[\s-]+/g, '_');

function editDistance(a, b) {
  if (a === b) return 0;
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

// vocab: { key: { values: [...allowed], aliases: { alias: value } } }
function resolveValue(spec, raw) {
  const v = norm(raw);
  if (!v) return null;
  if (spec.values.includes(v)) return v;
  if (spec.aliases && spec.aliases[v]) return spec.aliases[v];
  // Closest allowed value, only if it is clearly the one meant: at most 2
  // edits, and at most a third of the word (so "a" never becomes "angry").
  let best = null, bestD = Infinity;
  for (const cand of spec.values) {
    const d = editDistance(v, cand);
    if (d < bestD) { best = cand; bestD = d; }
  }
  return bestD <= Math.min(2, Math.floor(v.length / 3)) ? best : null;
}

const TAG_RE = /\[\s*([a-z_\- ]+?)\s*(?::\s*([^\]]*?))?\s*\]/gi;

// parseTags('[eye:skull] [wave] Boo!', vocab, { bareKey: 'move' })
//   → { tags: { eye: 'skull', move: 'wave' }, text: 'Boo!', dropped: [] }
// A bare [word] with no key is tried against `bareKey` (gestures like [wave]).
function parseTags(input, vocab, { bareKey = null } = {}) {
  const tags = {}, dropped = [];
  const text = String(input || '').replace(TAG_RE, (whole, k, v) => {
    let key = norm(k), value = v;
    if (value === undefined) {           // bare tag: [wave]
      if (!bareKey) { dropped.push(whole); return ' '; }
      value = key; key = bareKey;
    }
    const spec = vocab[key];
    const resolved = spec ? resolveValue(spec, value) : null;
    if (resolved && !(key in tags)) tags[key] = resolved;   // first tag of a kind wins
    else if (!resolved) dropped.push(whole);
    return ' ';
  }).replace(/\s+/g, ' ').trim();
  return { tags, text, dropped };
}

// For streaming: given the text received so far, are the leading tags done?
// Returns null while the start could still be a tag ("[ey", "[eye:sk"), else
// { tags, rest } where rest is the text after the leading tags — safe to start
// voicing. Tags later in the reply are still stripped by parseTags() per
// sentence, so they are never spoken either way.
function splitLeadingTags(partial, vocab, opts) {
  const s = String(partial || '');
  const m = s.match(/^(\s*\[[^\]]*\])*\s*/);
  const lead = m ? m[0] : '';
  const after = s.slice(lead.length);
  if (after.startsWith('[')) return null;           // a tag is still being written
  if (!after) return null;                          // nothing past the tags yet
  const { tags, dropped } = parseTags(lead, vocab, opts);
  return { tags, dropped, rest: after };
}

module.exports = { parseTags, splitLeadingTags, resolveValue, editDistance, norm };
