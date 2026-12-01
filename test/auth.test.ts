import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isAllowed, roomAllowed, type AuthConfig, type Where } from '../src/auth.js';

const cfg: AuthConfig = { allowedRooms: ['!hands:test'], allowedUsers: ['@mk:test'], allowedResidents: ['@glassy:test'] };
const inRoom: Where = { kind: 'room', roomId: '!hands:test', roomName: 'cc-hands' };

test('room gate comes first; room ids match exactly', async () => {
  assert.equal((await isAllowed({ userId: '@mk:test', name: 'mk', kind: 'user' }, inRoom, cfg)).ok, true);
  const other: Where = { kind: 'room', roomId: '!general:test', roomName: 'cc-hands' };
  const r = await isAllowed({ userId: '@mk:test', name: 'mk', kind: 'user' }, other, cfg);
  assert.equal(r.ok, false);
  assert.match(r.reason!, /not allow-listed/);
  // A room's name is no key: only its id is.
  assert.equal(roomAllowed('!HANDS:test', cfg), false);
});

test('people only through allowedUsers', async () => {
  assert.equal((await isAllowed({ userId: '@someone:test', name: 'x', kind: 'user' }, inRoom, cfg)).ok, false);
  // A person's id in allowedResidents is not a person's grant, nor the other way round.
  assert.equal((await isAllowed({ userId: '@glassy:test', name: 'Glassy', kind: 'user' }, inRoom, cfg)).ok, false);
  assert.equal((await isAllowed({ userId: '@mk:test', name: 'mk', kind: 'resident' }, inRoom, cfg)).ok, false);
});

test('agents only through allowedResidents; direct chats skip the room gate', async () => {
  const dm: Where = { kind: 'dm', roomId: '!dm:test', userIds: ['@glassy:test'] };
  assert.equal((await isAllowed({ userId: '@glassy:test', name: 'Glassy', kind: 'resident' }, dm, cfg)).ok, true);
  assert.equal((await isAllowed({ userId: '@junga:test', name: 'Junga', kind: 'resident' }, dm, cfg)).ok, false);
});

test('empty allow-lists deny everyone', async () => {
  const empty: AuthConfig = { allowedRooms: ['!hands:test'], allowedUsers: [], allowedResidents: [] };
  assert.equal((await isAllowed({ userId: '@mk:test', name: 'mk', kind: 'user' }, inRoom, empty)).ok, false);
  const nowhere: AuthConfig = { ...cfg, allowedRooms: [] };
  assert.equal((await isAllowed({ userId: '@mk:test', name: 'mk', kind: 'user' }, inRoom, nowhere)).ok, false);
});

test('"*" allows any room the spawner joined; users are still checked', async () => {
  const any: AuthConfig = { ...cfg, allowedRooms: ['*'] };
  const general: Where = { kind: 'room', roomId: '!general:test', roomName: 'general' };
  assert.equal((await isAllowed({ userId: '@mk:test', name: 'mk', kind: 'user' }, general, any)).ok, true);
  assert.equal((await isAllowed({ userId: '@other:test', name: 'b', kind: 'user' }, general, any)).ok, false);
});

test('"*" in allowedResidents lets any agent drive the spawner', async () => {
  const anyBot: AuthConfig = { ...cfg, allowedResidents: ['*'] };
  const dm: Where = { kind: 'dm', roomId: '!dm:test', userIds: ['@ima:test'] };
  assert.equal((await isAllowed({ userId: '@ima:test', name: 'Ima', kind: 'resident' }, dm, anyBot)).ok, true);
  assert.equal((await isAllowed({ userId: '@ima:test', name: 'Ima', kind: 'resident' }, dm, cfg)).ok, false);
});
