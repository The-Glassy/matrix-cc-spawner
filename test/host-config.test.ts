import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { SudoHost } from '../src/host.js';
import { tmp } from './helpers.js';

/** A stand-in `sudo` that checks the exact flags SudoHost uses, then runs the command as us. */
function fakeSudo(): { dir: string; log: string } {
  const dir = tmp('ccsudo-');
  const log = join(dir, 'sudo.log');
  writeFileSync(
    join(dir, 'sudo'),
    `#!/bin/sh
[ "$1" = "-n" ] && [ "$2" = "-H" ] && [ "$3" = "-u" ] && [ "$5" = "--" ] || { echo "bad sudo flags: $*" >&2; exit 64; }
echo "$4 $6" >> "${log}"
shift 5
exec "$@"
`,
  );
  chmodSync(join(dir, 'sudo'), 0o755);
  return { dir, log };
}

test('SudoHost runs everything through sudo -n -H -u <user>, content via stdin', async () => {
  const { dir, log } = fakeSudo();
  const oldPath = process.env.PATH;
  process.env.PATH = `${dir}:${oldPath}`;
  try {
    const h = new SudoHost('cc-agents');
    const work = tmp();
    const f = join(work, 'deep', 'dir', 'matrix.json');
    await h.writeFile(f, 'secret=1\n', 0o600);
    assert.equal(readFileSync(f, 'utf8'), 'secret=1\n');
    assert.equal(statSync(f).mode & 0o777, 0o600);
    assert.equal(await h.exists(f), true);
    assert.equal(await h.exists(join(work, 'nope')), false);
    assert.equal(await h.size(f), 9);
    assert.equal(await h.size(join(work, 'nope')), undefined);
    assert.equal((await h.readFrom(f, 7)).toString(), '1\n');
    assert.equal((await h.readFrom(f, 9)).length, 0);
    await h.mkdirp(join(work, 'm'));
    assert.ok(existsSync(join(work, 'm')));
    const calls = readFileSync(log, 'utf8');
    assert.match(calls, /^cc-agents sh$/m);
    assert.ok(!calls.includes('secret=1'), 'file content never appears on a command line');
  } finally {
    process.env.PATH = oldPath;
  }
});

test('config: template on first run, deny-all warnings, OS split enforced', async () => {
  const dir = tmp();
  const cfgPath = join(dir, 'config.json');
  process.env.CC_SPAWNER_CONFIG = cfgPath;
  const { loadConfig } = await import('../src/config.js');
  try {
    assert.throws(() => loadConfig(), /appserviceFile: nothing at/);
    assert.ok(existsSync(cfgPath), 'template written');
    assert.equal(statSync(cfgPath).mode & 0o777, 0o600);
    const template = JSON.parse(readFileSync(cfgPath, 'utf8'));
    assert.deepEqual([template.allowedRooms, template.allowedUsers, template.maxSessions, template.handMemoryMax, template.botChainLimit, template.ignoreAgentChatter],
      [[], [], 'auto', '4G', 30, false]);
    writeFileSync(join(dir, 'as.json'), '{"homeserver":"https://x","server_name":"x","as_token":"t"}');
    const base = { appserviceFile: join(dir, 'as.json') };
    writeFileSync(cfgPath, JSON.stringify(base));
    assert.throws(() => loadConfig(), /agentsUser is unset/);
    writeFileSync(cfgPath, JSON.stringify({ ...base, agentsUser: 'cc-agents', devMode: true }));
    assert.throws(() => loadConfig(), /not both/);
    writeFileSync(cfgPath, JSON.stringify({ ...base, agentsUser: 'cc-agents' }));
    process.env.CC_SPAWNER_INACTIVITY_MS = '5000';
    const cfg = loadConfig();
    assert.equal(cfg.inactivityMs, 5000);
    assert.deepEqual(cfg.attributionHeaders, {});
    process.env.CC_SPAWNER_INACTIVITY_MS = 'soon';
    assert.throws(() => loadConfig(), /bad CC_SPAWNER_INACTIVITY_MS/);
  } finally {
    delete process.env.CC_SPAWNER_CONFIG;
    delete process.env.CC_SPAWNER_INACTIVITY_MS;
  }
});

test('config: collaborative controls default, optional owner, strict boolean validation', async () => {
  const dir = tmp(); const cfgPath = join(dir, 'config.json');
  const previous = process.env.CC_SPAWNER_CONFIG;
  process.env.CC_SPAWNER_CONFIG = cfgPath;
  const { loadConfig } = await import('../src/config.js');
  writeFileSync(join(dir, 'as.json'), '{"homeserver":"https://x","server_name":"x","as_token":"t"}');
  const base = { appserviceFile: join(dir, 'as.json'), devMode: true,
    allowedRooms: ['!hands:test'], allowedUsers: ['@mk:test'] };
  const load = (patch: Record<string, unknown> = {}) => {
    writeFileSync(cfgPath, JSON.stringify({ ...base, ...patch }));
    return loadConfig();
  };
  try {
    assert.equal(load().adminUserIds, undefined);
    assert.deepEqual(load({ adminUserIds: [] }).adminUserIds, []);
    assert.deepEqual(load({ adminUserIds: ['@mk:test', '@glassy:test'] }).adminUserIds, ['@mk:test', '@glassy:test']);
    for (const adminUserIds of [null, 9, '9', {}, [0], ['mk'], ['@mk'], ['*'], [false], [1]]) {
      assert.throws(() => load({ adminUserIds }), /adminUserIds/);
    }
    assert.equal(load().creatorOnlyControls, false);
    assert.equal(load().ownerUserId, undefined, 'no implicit owner');
    assert.equal(load({ ownerUserId: null }).ownerUserId, null);
    assert.equal(load({ ownerUserId: '@mk:test', creatorOnlyControls: true }).ownerUserId, '@mk:test');
    assert.equal(load({ creatorOnlyControls: true }).creatorOnlyControls, true);
    for (const ownerUserId of [0, -1, 10, '9', 'mk', '@mk', false]) assert.throws(() => load({ ownerUserId }), /ownerUserId/);
    for (const allowedUsers of [[1], ['mk'], ['*'], 'mk']) assert.throws(() => load({ allowedUsers }), /allowedUsers/);
    assert.deepEqual(load({ allowedResidents: ['*', '@glassy:test'] }).allowedResidents, ['*', '@glassy:test']);
    for (const allowedRooms of [['cc-hands'], [7], '*']) assert.throws(() => load({ allowedRooms }), /allowedRooms/);
    assert.throws(() => load({ handPrefix: 'cc' }), /handPrefix/);
    assert.throws(() => load({ spawnerLocalpart: 'spawner' }), /spawnerLocalpart/);
    assert.throws(() => load({ handMemoryMax: 'lots' }), /handMemoryMax/);
    assert.equal(load({ handMemoryMax: '' }).handMemoryMax, '');
    assert.throws(() => load({ maxSessions: 0 }), /maxSessions/);
    assert.throws(() => load({ maxSessions: 'lots' }), /maxSessions/);
    assert.equal(load({ maxSessions: 7 }).maxSessions, 7);
    assert.ok(load({ maxSessions: 'auto' }).maxSessions >= 1, 'auto: derived from this host');
    assert.throws(() => load({ memoryHeadroom: 'some' }), /memoryHeadroom/);
    assert.throws(() => load({ botChainLimit: -1 }), /botChainLimit/);
    assert.equal(load({ botChainLimit: 0 }).botChainLimit, 0);
    for (const creatorOnlyControls of [null, 0, 1, 'false', 'true']) assert.throws(() => load({ creatorOnlyControls }), /creatorOnlyControls must be a boolean/);
  } finally {
    if (previous === undefined) delete process.env.CC_SPAWNER_CONFIG;
    else process.env.CC_SPAWNER_CONFIG = previous;
  }
});

test('config: a hand\'s terminal is 50 rows unless said otherwise; sizes are validated', async () => {
  const dir = tmp(); const cfgPath = join(dir, 'config.json');
  const previous = process.env.CC_SPAWNER_CONFIG;
  process.env.CC_SPAWNER_CONFIG = cfgPath;
  const { loadConfig } = await import('../src/config.js');
  writeFileSync(join(dir, 'as.json'), '{"homeserver":"https://x","server_name":"x","as_token":"t"}');
  const base = { appserviceFile: join(dir, 'as.json'), devMode: true, allowedRooms: ['!hands:test'], allowedUsers: ['@mk:test'] };
  const load = (patch: Record<string, unknown> = {}) => {
    writeFileSync(cfgPath, JSON.stringify({ ...base, ...patch }));
    return loadConfig();
  };
  try {
    const cfg = load();
    assert.equal(cfg.paneRows, 50);
    assert.equal(cfg.paneCols, undefined); // tmux's default-size decides the width
    assert.equal(cfg.paneMaxRows, 1000);
    assert.deepEqual([load({ paneRows: 24 }).paneRows, load({ paneCols: 120 }).paneCols, load({ paneRows: 60, paneMaxRows: 60 }).paneMaxRows], [24, 120, 60]);
    for (const paneRows of [0, 23, 1001, 50.5, '50', null]) assert.throws(() => load({ paneRows }), /paneRows must be a whole number from 24 to 1000/);
    for (const paneCols of [0, 39, 501, 80.5, '80']) assert.throws(() => load({ paneCols }), /paneCols must be a whole number from 40 to 500/);
    for (const paneMaxRows of [49, 5001, 100.5, '100']) assert.throws(() => load({ paneMaxRows }), /paneMaxRows must be a whole number from 50 to 5000/);
    assert.throws(() => load({ paneRows: 200, paneMaxRows: 100 }), /paneMaxRows must be a whole number from 200 to 5000/);
  } finally {
    if (previous === undefined) delete process.env.CC_SPAWNER_CONFIG;
    else process.env.CC_SPAWNER_CONFIG = previous;
  }
});

test('concurrency from the hardware: (RAM − headroom) ÷ per-hand cap, at most one per CPU, at least one', async () => {
  const { deriveMaxSessions, hostMemoryBytes, parseSize } = await import('../src/config.js');
  assert.equal(parseSize('4G'), 4 * 2 ** 30);
  assert.equal(parseSize('512M'), 512 * 2 ** 20);
  assert.equal(parseSize('2.5G'), Math.floor(2.5 * 2 ** 30));
  assert.throws(() => parseSize('lots'), /bad size/);
  const GiB = 2 ** 30;
  assert.equal(deriveMaxSessions(18 * GiB, 6, '4G', '2G'), 4);
  assert.equal(deriveMaxSessions(64 * GiB, 4, '4G', '2G'), 4, 'one per CPU at most');
  assert.equal(deriveMaxSessions(3 * GiB, 8, '4G', '2G'), 1, 'at least one');
  assert.equal(deriveMaxSessions(18 * GiB, 8, '', '2G'), 4, 'no cap configured: counted at 4G');
  assert.equal(deriveMaxSessions(18 * GiB, 8, '50%', '2G'), 4);
  assert.equal(hostMemoryBytes('MemTotal:       18874368 kB\nMemFree: 1 kB\n'), 18 * GiB, 'Incus scopes /proc/meminfo to the container');
});
