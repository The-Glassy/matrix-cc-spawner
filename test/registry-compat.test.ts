import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { matrixDisplayName } from '../src/names.js';
import { Registry, type BotEntry } from '../src/registry.js';
import { tmp } from './helpers.js';

/**
 * The fixtures are records of upstream (Zulip) revisions. This fork starts
 * with an empty registry, so they are read here in their Matrix shape: the
 * same entries with roomId/roomName for the home and Matrix ids for users.
 */
function matrixShaped(raw: string): string {
  const entries = JSON.parse(raw) as Record<string, unknown>[];
  return JSON.stringify(entries.map((e) => {
    const { botEmail: _email, streamName, streamId, topic: _topic, botUserId, spawnedBy, ...rest } = e as Record<string, unknown> & { spawnedBy?: { userId: number; username: string } };
    return {
      ...rest,
      botUserId: `@user${String(botUserId)}:test`,
      roomName: streamName,
      roomId: `!room${String(streamId)}:test`,
      ...(spawnedBy ? { spawnedBy: { userId: `@user${spawnedBy.userId}:test`, username: spawnedBy.username } } : {}),
    };
  }), null, 2) + '\n';
}
const fixture = (revision: string): string => matrixShaped(readFileSync(new URL(`./fixtures/registry-${revision}.json`, import.meta.url), 'utf8'));

// Synthetic offline entries using only fields supported by the named revisions.
// The actual historical reader below is verbatim `git show b4bc984f:src/registry.ts`.
for (const revision of ['b4bc984f', '0e76875']) test(`${revision} registry loads and round-trips without migration or dropped fields`, () => {
  const source = fixture(revision);
  const path = join(tmp(), 'registry.json');
  writeFileSync(path, source);
  const registry = new Registry(path);
  registry.load();
  assert.equal(readFileSync(path, 'utf8'), source, 'load never writes');
  assert.deepEqual(registry.all(), JSON.parse(source));
  const e = registry.all()[0];
  assert.equal(registry.latestFor(e.personaName), e);
  assert.equal(e.friendlyName, undefined); assert.equal(e.nameAliases, undefined);
  registry.save();
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), JSON.parse(source));
  if (revision === '0e76875') assert.equal(e.spawnedBy, undefined, 'unknown authorship stays absent');
});

// Upstream checked that its previous release (b4bc984f, verbatim in
// fixtures/registry-b4bc984f.ts.txt) keeps metadata it does not know. That
// reader is Zulip's and cannot read Matrix records; the same property is
// checked on this fork's reader against fields of a later version.
for (const revision of ['b4bc984f', '0e76875']) test(`this reader preserves unknown later metadata on ${revision} format`, () => {
  const path = join(tmp(), 'registry.json');
  const later = (JSON.parse(fixture(revision)) as Record<string, unknown>[])
    .map((e, i) => ({ ...e, laterField: { version: 2, index: i } }));
  writeFileSync(path, JSON.stringify(later, null, 2) + '\n');
  const registry = new Registry(path); registry.load();
  const entry = registry.all()[0];
  registry.update(entry, { personaName: '[cc-sonnet-5-5/h] Pathfinder', friendlyName: 'Pathfinder', nameAliases: ['Scout', '[cc-sonnet-5-5] Scout'], status: 'alive' });
  const reloaded = new Registry(path); reloaded.load();
  assert.deepEqual((reloaded.all()[0] as unknown as { laterField: unknown }).laterField, { version: 2, index: 0 }, 'unknown fields survive a save');
  assert.equal(reloaded.findAlive('scout')?.sessionId, entry.sessionId, 'original suffix still usable');
  assert.equal(reloaded.findAlive('Pathfinder')?.sessionId, entry.sessionId);
  assert.equal(reloaded.latestFor(entry.personaName)?.sessionId, entry.sessionId);
  assert.deepEqual(reloaded.all().slice(1), later.slice(1), 'unrelated entries untouched');
});

test('lookup aliases belong only to the renamed stable identity, across launch history', () => {
  const path = join(tmp(), 'registry.json');
  const entries: BotEntry[] = JSON.parse(fixture('b4bc984f'));
  const registry = new Registry(path);
  registry.add(entries[0]);
  const history = structuredClone(entries[0]);
  const current = { ...entries[0], personaName: '[cc-opus-5-5/h] Pathfinder', friendlyName: 'Pathfinder',
    nameAliases: ['Scout', entries[0].personaName], status: 'alive' as const };
  registry.add(current);
  const other = { ...entries[1], status: 'alive' as const }; registry.add(other);
  // The fixture's two identities share one Matrix id (a historical collision):
  // an id names both, so it selects neither.
  for (const target of ['scout', 'Pathfinder', entries[0].personaName, current.personaName, matrixDisplayName(current), current.botUserId, current.tmuxSession]) {
    const shared = target === current.botUserId && other.botUserId === current.botUserId;
    assert.equal(registry.findAlive(target), shared ? undefined : current, target);
    if (!target.startsWith('@') && target !== current.tmuxSession && target !== current.personaName && target !== matrixDisplayName(current)) assert.equal(registry.renamedHands(target)[0], current, target);
  }
  assert.equal(registry.findAlive('legacy'), other);
  assert.equal(registry.findAlive('[cc-opus-5-5/h] Scout'), undefined, 'aliases are exact names, not a global substitution');
  assert.deepEqual(registry.all()[0], history, 'history is never rewritten');
});

test('spawn renamed fallback matches only the hand’s own friendly name and aliases', () => {
  const registry = new Registry(join(tmp(), 'registry.json'));
  const [entry]: BotEntry[] = JSON.parse(fixture('b4bc984f'));
  const current = { ...entry, friendlyName: 'Guide', nameAliases: ['OldFriendly', '[cc-opus-5-5/h] OldFriendly'] };
  registry.add(current);
  for (const target of [current.suffix, current.tmuxSession, current.botUserId, current.personaName]) {
    assert.deepEqual(registry.renamedHands(target), [], target);
  }
  for (const target of ['guide', 'OLDFRIENDLY', '[cc-opus-5-5/d] OldFriendly']) {
    assert.deepEqual(registry.renamedHands(target), [current], target);
  }
});

test('unrenamed command targets: names, Matrix id and display name; another id never selects it', () => {
  const registry = new Registry(join(tmp(), 'registry.json'));
  const [entry]: BotEntry[] = JSON.parse(fixture('b4bc984f'));
  const current = { ...entry, status: 'alive' as const }; registry.add(current);
  for (const target of [current.suffix, current.botUserId, current.botUserId.toUpperCase(), current.tmuxSession, current.personaName, matrixDisplayName(current)]) {
    assert.equal(registry.findAlive(target), current, target);
  }
  // A Matrix id selects exactly that user, never a hand whose name merely reads like one.
  for (const target of ['@user999:test', `@${current.suffix}:test`, `@**${current.personaName}**`, `@**${current.personaName}|${current.botUserId}**`]) {
    assert.equal(registry.findAlive(target), undefined, target);
  }
});

test('spawn busy guard uses suffix/own names only and cannot override selected exact identity with an alias', () => {
  const registry = new Registry(join(tmp(), 'registry.json'));
  const [entry]: BotEntry[] = JSON.parse(fixture('b4bc984f'));
  const current = { ...entry, status: 'alive' as const, friendlyName: 'Guide', nameAliases: ['OldFriendly'] };
  registry.add(current);
  for (const target of [current.tmuxSession, current.botUserId, current.personaName]) assert.equal(registry.busy(target), undefined, target);
  for (const target of [current.suffix, 'guide', 'oldfriendly']) assert.equal(registry.busy(target), current, target);
  assert.equal(registry.busy('OldFriendly', 'another-selected-session'), undefined);
  assert.equal(registry.busy(current.suffix, 'another-selected-session'), current, 'legacy suffix guard unchanged');
});

test('a recorded Matrix id reserves its localpart for new hands, whatever that hand\'s tmux name', async () => {
  const { Registry } = await import('../src/registry.js');
  const { join } = await import('node:path');
  const { tmp } = await import('./helpers.js');
  const registry = new Registry(join(tmp(), 'registry.json'));
  const base = {
    suffix: 'old', personaName: '[cc-opus-5-5/d] old', botUserId: '@cc-fresh:test', tmuxSession: 'cc-old', roomId: '!r:test', roomName: 'r',
    handDir: '/h/cc-old', model: 'claude-opus-5-5', sessionId: 's', spawnedAt: '2026-12-01T00:00:00Z', lastActivity: '2026-12-01T00:00:00Z',
    status: 'reaped', seedFile: '/h/cc-old/seed.md',
  } as const;
  registry.add({ ...base });
  const fresh = { ...base, suffix: 'fresh', personaName: '[cc-opus-5-5/d] fresh', botUserId: '', tmuxSession: 'cc-fresh', handDir: '/h/cc-fresh', status: 'provisioning' as const };
  assert.equal(registry.nameCollision(fresh, true), true);
  assert.equal(registry.nameCollision({ ...fresh, suffix: 'other', personaName: '[cc-opus-5-5/d] other', tmuxSession: 'cc-other' }, true), false);
});
