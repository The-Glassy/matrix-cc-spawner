import assert from 'node:assert/strict';
import { test } from 'node:test';
import { listActivity, listCode, listHome, listText, relativeActivity } from '../src/list-format.js';

const now = Date.parse('2026-11-14T12:00:00Z');
test('relative activity: boundaries, missing/invalid dates and clock skew', () => {
  for (const [seconds, expected] of [[0, 'just now'], [59, 'just now'], [60, '1 min ago'], [3599, '59 min ago'], [3600, '1 h ago'], [86399, '23 h ago'], [86400, '1 d ago'], [864000, '10 d ago'], [-3600, 'just now']] as const) {
    assert.equal(relativeActivity(new Date(now - seconds * 1000).toISOString(), now), expected);
  }
  for (const value of [undefined, '', 'invalid']) assert.equal(relativeActivity(value, now), 'activity unknown');
});

const ROOM = '!AbC-d_e:smartie.team';
const link = (roomId: string) => `https://matrix.to/#/${encodeURIComponent(roomId)}`;

test('homes: matrix.to room links, missing fields and escaped labels', () => {
  assert.equal(listHome({ roomId: ROOM, roomName: 'hands' }), `[hands](${link(ROOM)})`);
  assert.equal(listHome({ roomId: '', roomName: '' }), 'home unknown');
  assert.equal(listHome({ roomId: '', roomName: 'hands' }), 'home unknown');
  // An unnamed room is shown by its id, as text that cannot become a pill or link.
  assert.equal(listHome({ roomId: ROOM, roomName: '' }), `[&#33;AbC-d&#95;e&#58;smartie.team](${link(ROOM)})`);
  const name = 'a > **b** [x](y) / café. [[msg:123]]';
  const output = listHome({ roomId: ROOM, roomName: name });
  const [, label, url] = output.match(/^\[(.*)\]\((.*)\)$/)!;
  assert.equal(url, link(ROOM));
  assert.equal(decodeURIComponent(url.slice('https://matrix.to/#/'.length)), ROOM);
  assert.ok(!label.includes('[') && !label.includes(']') && !label.includes('('));
  assert.ok(!output.includes('[[msg:'));
  assert.ok(!listText('[[msg:123]]\n* injected').includes('[[msg:'));
  assert.ok(!listText('a\nb').includes('\n'));
});

for (const name of ['pipes | divide', 'under_score', '`code`', 'line\nbreak', 'back\\slash', '[link](https://example.test)']) {
  test(`table home escapes delimiters: ${JSON.stringify(name)}`, () => {
    const output = listHome({ roomId: ROOM, roomName: name });
    assert.ok(output.endsWith(`](${link(ROOM)})`));
    assert.equal(output.split('|').length, 1);
    assert.ok(!output.includes('\\'), 'no backslash escapes: numeric references only');
    assert.ok(!output.includes('\n'));
  });
}

// Numeric character references, not backslash escapes: they decode to the character in the rendered HTML.
const decode = (s: string) => s.replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)));
// Everything Markdown's inline/table syntax (and a Matrix id or link) keys on, outside of the `&#NN;` form itself.
const MARKUP = /[\\`*_{}[\]()<>!|~$:@]|&(?!#\d+;)|#(?<!&#)/;

const hostile = [
  'cost $$x^2$$ here', 'a ~~struck~~ b', 'at <time:2026-11-14T12:00:00Z>', '@**all** @_**Vasyl**', ':smile: :)',
  'a | b \\| c', '`code` and ``more``', 'back\\slash \\*x\\*', 'html &amp; &#42; &lt;b&gt;', '[[msg:123]] [x](y) ![i](j)',
  '#**s>t** #**s>t@123**', 'line\nbreak\r\ttab', 'nel\u0085ls\u2028ps\u2029end', '{x} ~ $ single', 'https://example.test/a_b',
];
for (const value of hostile) test(`listText renders cleanly without backslashes: ${JSON.stringify(value)}`, () => {
  const output = listText(value);
  assert.doesNotMatch(output, MARKUP, output);
  assert.ok(!/[\r\n\u0085\u2028\u2029\t]/.test(output));
  assert.equal(decode(output), value.replace(/[\s\u0085]+/g, ' '), 'renders as the original text');
});

test('table cells built from hostile text keep their column count without escapes', () => {
  const row = `| ${hostile.map(listText).join(' | ')} |`;
  assert.equal(row.split('|').length, hostile.length + 2);
  assert.ok(!row.includes('\\'));
});

for (const name of ['cost $$x$$', 'ping @room @mk:smartie.team', 'reply@123', 'a &amp; b', 'tab\there', 'nel\u0085x', 'ls x']) {
  test(`home label neutralizes Markdown/Matrix-significant room name ${JSON.stringify(name)}`, () => {
    const output = listHome({ roomId: ROOM, roomName: name });
    const [, label, url] = output.match(/^\[(.*)\]\((.*)\)$/)!;
    assert.doesNotMatch(label, MARKUP);
    assert.equal(decode(label), name.replace(/[\s\u0085]+/g, ' '));
    assert.equal(url, link(ROOM));
  });
}

test('homes link by room id, whatever the name', () => {
  for (const name of ['v2 ~ notes', 'a: b', 'deploy #3', 'x.y-z (draft)']) {
    assert.equal(listHome({ roomId: ROOM, roomName: name }), `[${listText(name)}](${link(ROOM)})`);
  }
  assert.equal(listHome({ roomId: '!x:test', roomName: 'odd $$s$$' }), `[odd &#36;&#36;s&#36;&#36;](${link('!x:test')})`);
});

test('activity: relative first, absolute UTC after the first hour', () => {
  const at = (ms: number) => new Date(now - ms).toISOString();
  assert.equal(listActivity(at(0), now), 'just now');
  assert.equal(listActivity(at(59 * 60_000), now), '59 min ago');
  assert.equal(listActivity(at(3600_000), now), '1 h ago (2026-11-14 11:00 UTC)');
  assert.equal(listActivity(at(10 * 86400_000 + 90_000), now), '10 d ago (2026-11-04 11:58 UTC)');
  assert.equal(listActivity(at(-3600_000), now), 'just now', 'clock skew shows no future absolute time');
  for (const value of [undefined, '', 'invalid']) assert.equal(listActivity(value, now), 'activity unknown');
});

test('generated command targets stay copyable code; anything else is plain text', () => {
  for (const target of ['scout', 'cc-opus-5-5-scout', 'hand:cc-Scout%2Ex%5Fy%7Ez']) assert.equal(listCode(target), `\`${target}\``);
  assert.equal(listCode('a`b|c'), 'a&#96;b&#124;c');
});
