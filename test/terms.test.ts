import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MatrixNotifier, type MatrixSender } from '../src/notifier.js';
import { applyTerms, DEFAULT_TERMS, termsOf } from '../src/terms.js';

test('the word people see is one config pair, "agent"/"agents" by default', () => {
  assert.deepEqual(termsOf({}), DEFAULT_TERMS);
  assert.deepEqual(termsOf({ agentNoun: 'worker' }), { one: 'worker', many: 'workers' });
  assert.deepEqual(termsOf({ agentNoun: 'hand', agentNounPlural: 'hands' }), { one: 'hand', many: 'hands' });
});

test('words are renamed; identifiers, paths, Matrix ids and command syntax are not', () => {
  const text = 'No hands running. Hands cannot drive the spawner. A hand-made Hand: `peek <hand>`; ' +
    '`delete hand:cc-x`; ~/.mxspawner/hands/cc-x; hands.env; handDir; hand-cc-x-1.scope; @hand:server; the hand.';
  assert.equal(applyTerms(text),
    'No agents running. Agents cannot drive the spawner. A hand-made Agent: `peek <agent>`; ' +
    '`delete hand:cc-x`; ~/.mxspawner/hands/cc-x; hands.env; handDir; hand-cc-x-1.scope; @hand:server; the agent.');
  assert.equal(applyTerms('2/3 hands:', { one: 'worker', many: 'workers' }), '2/3 workers:');
  assert.equal(applyTerms('a hand', { one: 'hand', many: 'hands' }), 'a hand');
  assert.equal(applyTerms('| Hand | Model |'), '| Agent | Model |');
});

test('every Matrix post goes through the configured word', async () => {
  const sent: string[] = [];
  const sender: MatrixSender = {
    async send(_r, body) { sent.push(body); return '$e'; },
    async serverTime() { return 1; },
    async directRoom() { return '!dm'; },
  };
  await new MatrixNotifier(sender).postHome({ roomId: '!r', roomName: 'r' }, 'No hands running.');
  await new MatrixNotifier(sender, { one: 'worker', many: 'workers' }).reply({ kind: 'room', roomId: '!r', roomName: 'r' }, 'Stopped the hand.');
  assert.deepEqual(sent, ['No agents running.', 'Stopped the worker.']);
});
