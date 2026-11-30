// node ai/tags.test.js
'use strict';
const assert = require('assert');
const { parseTags, splitLeadingTags } = require('./tags');
const { HALLOWEEN_EYES, eyeIconFor, cmdEyeIcon, EYE_ICONS } = require('../lily/protocol');

const vocab = {
  eye: { values: Object.keys(HALLOWEEN_EYES), aliases: { cat: 'orange_cat', flames: 'fire', dizzy: 'spiral' } },
  tone: { values: ['normal', 'sweet', 'angry', 'whisper'] },
  move: { values: ['wave', 'nod', 'look'] },
};
let n = 0;
const t = (name, fn) => { fn(); n++; console.log('ok -', name); };

t('plain leading tags', () => {
  const r = parseTags('[eye:skull] [tone:sweet] Well hello there.', vocab);
  assert.deepStrictEqual(r.tags, { eye: 'skull', tone: 'sweet' });
  assert.strictEqual(r.text, 'Well hello there.');
});
t('case, spaces and dashes', () => {
  assert.strictEqual(parseTags('[ Eye : Orange-Cat ] Meow.', vocab).tags.eye, 'orange_cat');
});
t('alias', () => assert.strictEqual(parseTags('[eye:flames] Hot!', vocab).tags.eye, 'fire'));
t('near miss maps', () => assert.strictEqual(parseTags('[eye:skul] Boo.', vocab).tags.eye, 'skull'));
t('far miss dropped, never spoken', () => {
  const r = parseTags('[eye:hearts] Aww.', vocab);   // hearts is not a Halloween eye
  assert.strictEqual(r.tags.eye, undefined);
  assert.strictEqual(r.text, 'Aww.');
  assert.strictEqual(r.dropped.length, 1);
});
t('unknown key dropped', () => {
  const r = parseTags('[lasers:on] Pew.', vocab);
  assert.deepStrictEqual(r.tags, {});
  assert.strictEqual(r.text, 'Pew.');
});
t('bare gesture tag', () => {
  assert.strictEqual(parseTags('[wave] Hi!', vocab, { bareKey: 'move' }).tags.move, 'wave');
  assert.strictEqual(parseTags('[wave] Hi!', vocab).text, 'Hi!');   // no bareKey: stripped
});
t('tags mid-text stripped', () => {
  assert.strictEqual(parseTags('Hello [tone:angry] there.', vocab).text, 'Hello there.');
});
t('first tag of a kind wins', () => {
  assert.strictEqual(parseTags('[eye:fire][eye:skull] Hm.', vocab).tags.eye, 'fire');
});
t('short value never fuzzes into a word', () => {
  assert.strictEqual(parseTags('[tone:a] x', vocab).tags.tone, undefined);
});
t('streaming split waits for unfinished tag', () => {
  assert.strictEqual(splitLeadingTags('[eye:sk', vocab), null);
  assert.strictEqual(splitLeadingTags('[eye:skull] ', vocab), null);
  const r = splitLeadingTags('[eye:skull] Bo', vocab);
  assert.deepStrictEqual(r.tags, { eye: 'skull' });
  assert.strictEqual(r.rest, 'Bo');
  assert.strictEqual(splitLeadingTags('No tags here', vocab).rest, 'No tags here');
});

// Ultra Skelly eye whitelist (lily/protocol.js)
t('halloween eyes are real icon indexes', () => {
  for (const [name, idx] of Object.entries(HALLOWEEN_EYES)) assert.strictEqual(EYE_ICONS[idx], name);
});
t('eyeIconFor forgiving, whitelist only', () => {
  assert.strictEqual(eyeIconFor('Skull'), 12);
  assert.strictEqual(eyeIconFor('orange cat'), 8);
  assert.strictEqual(eyeIconFor('american_flag'), null);   // real icon, not a Halloween one
  assert.strictEqual(eyeIconFor('nonsense'), null);
});
t('eye command frames', () => {
  assert.ok(/^aaf90c/i.test(cmdEyeIcon(12).toString('hex')));
});

console.log(`\n${n} passed`);
