import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { SpawnerActions } from '../src/actions.js';
import type { Where } from '../src/auth.js';
import { parseCommand } from '../src/commands.js';
import { buildCodexPrompt, buildResumePrompt, buildSeedPrompt } from '../src/handfiles.js';
import { LocalHost } from '../src/host.js';
import { buildCommand, type ClaudeLauncher, type LaunchRequest } from '../src/launcher.js';
import { handLocalpart } from '../src/names.js';
import type { Provisioner } from '../src/provision.js';
import { Registry, type BotEntry } from '../src/registry.js';
import { briefDigest, composeBrief, defaultSeedsDir, parseFrontMatter, parseSeed, SeedError, SeedStore } from '../src/seeds.js';
import type { Tmux } from '../src/tmux.js';
import { TranscriptWatcher } from '../src/transcript-watch.js';
import { testConfig, tmp, withHandPanes } from './helpers.js';

const seed = (front: string, body = 'Do the thing.') => `---\n${front}\n---\n${body}\n`;

test('the default seeds all load; the common rules exist', () => {
  const store = new SeedStore(defaultSeedsDir());
  const { seeds, errors } = store.list();
  assert.deepEqual(errors, []);
  assert.deepEqual(seeds.map((s) => s.name), ['data-sources', 'devops', 'qa', 'release-operator', 'research']);
  const by = Object.fromEntries(seeds.map((s) => [s.name, s]));
  assert.deepEqual(by.qa.models, ['opus-5-5', 'gpt-6.2-sol']);
  assert.deepEqual(by['release-operator'].models, ['opus-5-5']);
  assert.deepEqual(by.devops.models, ['gpt-6.2-sol']);
  assert.deepEqual(by['data-sources'].models, ['gpt-6.2-sol']);
  assert.deepEqual(by.research.models, ['opus-5-5']);
  assert.deepEqual(by['release-operator'].spawners, ['@mk:smartie.team', '@glassy:smartie.team']);
  assert.ok(seeds.every((s) => s.source === 'repo' && s.description.length > 10 && s.body.length > 50));
  const common = store.common();
  for (const rule of ['No outside contact', 'No production change without the human gate', 'Check every claim', 'Never print secrets', 'Report in your home room']) {
    assert.ok(common.includes(rule), rule);
  }
});

test('every brief inherits the common rules, first', () => {
  const store = new SeedStore(defaultSeedsDir());
  for (const s of store.list().seeds) {
    const brief = composeBrief(s, store.common());
    assert.ok(brief.startsWith(`# Standing brief: seed \`${s.name}\` v${s.version}`));
    const rules = brief.indexOf('No outside contact');
    assert.ok(rules > 0 && rules < brief.indexOf(s.body.slice(0, 40)), s.name);
  }
  assert.match(briefDigest('x'), /^[0-9a-f]{12}$/);
});

test('front matter: scalars, quotes, inline and block lists, comments outside quotes', () => {
  assert.deepEqual(parseFrontMatter([
    'name: qa   # the name', 'home: "#cc-qa:smartie.team"', "description: 'a # b'", 'models: [opus-5-5, "gpt-6.2-sol"]',
    'spawners:', '  - "@mk:smartie.team"', '  - @glassy:smartie.team', '# a comment line', '',
  ].join('\n')), {
    name: 'qa', home: '#cc-qa:smartie.team', description: 'a # b', models: ['opus-5-5', 'gpt-6.2-sol'],
    spawners: ['@mk:smartie.team', '@glassy:smartie.team'],
  });
  assert.throws(() => parseFrontMatter('  - stray'), /outside a list/);
  assert.throws(() => parseFrontMatter('name: a\nname: b'), /duplicate key/);
  assert.throws(() => parseFrontMatter('models: [a, b'), /unclosed/);
  assert.throws(() => parseFrontMatter('Not YAML at all'), /cannot read/);
});

test('a seed file is checked: name = file, description, known keys, Matrix ids, one model key', () => {
  const ok = parseSeed(seed('name: x\ndescription: d\nmodel: opus-5-5\neffort: HIGH\nengine: claude\nhome: "!room:test"'), 'x.md');
  assert.deepEqual([ok.models, ok.effort, ok.engine, ok.home, ok.version, ok.spawners], [['opus-5-5'], 'high', 'claude', '!room:test', '1', []]);
  const cases: [string, string, RegExp][] = [
    ['no front matter', 'x.md', /no front matter/],
    [seed('name: y\ndescription: d'), 'x.md', /does not match the file name/],
    [seed('name: x'), 'x.md', /description is required/],
    [seed('name: x\ndescription: d\ncolour: red'), 'x.md', /unknown key `colour`/],
    [seed('name: x\ndescription: d\nspawners: [mk]'), 'x.md', /Matrix ids/],
    [seed('name: x\ndescription: d\nmodel: a\nmodels: [b]'), 'x.md', /model or models/],
    [seed('name: x\ndescription: d\nengine: gpt'), 'x.md', /engine must be/],
    [seed('name: x\ndescription: d\nhome: cc-test'), 'x.md', /room alias/],
    [seed('name: X\ndescription: d'), 'X.md', /name must be/],
    [seed('name: x\ndescription: d', ''), 'x.md', /brief is empty/],
  ];
  for (const [text, file, error] of cases) assert.throws(() => parseSeed(text, file), (e: Error) => e instanceof SeedError && error.test(e.message), String(error));
});

test('our seeds override the defaults by name; our common rules add to the repo\'s; broken files are listed, never used', () => {
  const ours = tmp();
  writeFileSync(join(ours, 'research.md'), seed('name: research\ndescription: our research\nversion: 7\nmodel: sonnet-5-5'));
  writeFileSync(join(ours, 'mine.md'), seed('name: mine\ndescription: ours only'));
  writeFileSync(join(ours, 'broken.md'), 'no front matter');
  writeFileSync(join(ours, '_common.md'), '- **Ours too.** Speak Slovak with customers.');
  const store = new SeedStore(defaultSeedsDir(), ours);
  const { seeds, errors } = store.list();
  assert.ok(seeds.some((s) => s.name === 'mine' && s.source === 'operator'));
  const research = store.get('Research');
  assert.deepEqual([research.source, research.version, research.models], ['operator', '7', ['sonnet-5-5']]);
  assert.deepEqual(errors.map((e) => e.file), ['operator:broken.md']);
  assert.throws(() => store.get('broken'), /does not load: broken.md: no front matter/);
  assert.throws(() => store.get('nope'), /no seed `nope`/);
  const common = store.common();
  assert.ok(common.indexOf('No outside contact') < common.indexOf('Ours too'), 'the repo\'s rules stay, ours follow');
  assert.throws(() => new SeedStore(tmp()).common(), /common rules are missing/);
});

test('commands: spawn with seed= (model optional), seeds, seed, reseed', () => {
  assert.deepEqual(parseCommand('spawn name=scout seed=QA'), { kind: 'spawn', model: '', friendly: 'scout', effort: undefined, seed: 'qa' });
  assert.deepEqual(parseCommand('spawn sonnet-5-5 name=scout seed=qa effort=low'),
    { kind: 'spawn', model: 'claude-sonnet-5-5', friendly: 'scout', effort: 'low', seed: 'qa' });
  assert.deepEqual(parseCommand('spawn gpt-6.2-sol seed=qa engine=codex').kind, 'spawn');
  assert.equal(parseCommand('spawn name=scout').kind, 'help', 'no model and no seed');
  assert.equal(parseCommand('spawn seed=../etc').kind, 'help');
  assert.deepEqual(parseCommand('seeds'), { kind: 'seeds' });
  assert.equal(parseCommand('seeds please').kind, 'help');
  assert.deepEqual(parseCommand('seed QA'), { kind: 'seed', name: 'qa' });
  assert.equal(parseCommand('seed').kind, 'help');
  assert.deepEqual(parseCommand('reseed scout devops'), { kind: 'reseed', target: 'scout', seed: 'devops' });
  assert.equal(parseCommand('reseed scout').kind, 'help');
  assert.equal(parseCommand('reseed scout devops now').kind, 'help');
});

test('prompts point at the brief: Claude through its system instructions, Codex gets the text', () => {
  const ctx = { personaName: 'CC opus-5-5 x', userId: '@cc-x:test', roomName: 'r', roomId: '!r:test', realm: 'test' };
  assert.doesNotMatch(buildSeedPrompt(ctx), /standing brief/);
  assert.match(buildSeedPrompt({ ...ctx, brief: { label: 'qa v1', path: '/h/brief.md' } }), /standing brief \(seed qa v1\) is in your system instructions and in \/h\/brief.md/);
  assert.match(buildResumePrompt({ ...ctx, brief: { label: 'qa v1', path: '/h/brief.md' } }), /re-read it before you act/);
  const codex = buildCodexPrompt({ ...ctx, brief: { label: 'qa v1', path: '/h/brief.md', text: 'BRIEF TEXT' } }, 0, false);
  assert.match(codex, /seed qa v1; also in \/h\/brief.md\) follows[\s\S]*BRIEF TEXT/);
  const req: LaunchRequest = { personaName: 'x', model: 'claude-opus-5-5', sessionId: 's', resume: false, tmuxSession: 'cc-x', bridgeConfig: '/h/b.json',
    seedFile: '/h/seed.md', spawnedBy: 'mk', roomName: 'r', roomId: '!r:test', briefFile: '/h/brief.md' };
  assert.match(buildCommand(testConfig(tmp()), req), /--append-system-prompt-file '\/h\/brief.md'/);
  assert.doesNotMatch(buildCommand(testConfig(tmp()), { ...req, briefFile: undefined }), /append-system-prompt/);
});

const home = { kind: 'room', roomId: '!home:test', roomName: 'cc-hands' } as const satisfies Where;

function fixture(ours?: (dir: string) => void) {
  const dir = tmp();
  const opDir = join(dir, 'our-seeds');
  mkdirSync(opDir);
  ours?.(opDir);
  const config = testConfig(dir, { allowedUsers: ['@mk:smartie.team', '@u1:test'], allowedRooms: ['*'], seedsDir: opDir });
  const registry = new Registry(join(dir, 'registry.json'));
  const launches: LaunchRequest[] = [];
  const texts: string[] = [];
  const keys: string[][] = [];
  const state = { sessions: new Set<string>(), failText: false };
  const host = new LocalHost();
  const tmux = {
    async hasSession(name: string) { return state.sessions.has(name); },
    async listSessions() { return []; },
    async killSession(name: string) { state.sessions.delete(name); },
    async capturePane() { return '? for shortcuts'; },
    async sendKeys(_p: string, ...k: string[]) { keys.push(k); },
    async sendText(_p: string, text: string) { if (state.failText) throw new Error('tmux said no'); texts.push(text); },
  } as unknown as Tmux;
  const notifier = { async postHome() { return 1; }, async dm() {}, async reply() {} };
  const watcher = new TranscriptWatcher(registry, host, withHandPanes(tmux, registry), notifier, config, () => 'spawner');
  const launcher = { async launch(req: LaunchRequest) { launches.push(req); state.sessions.add(req.tmuxSession); return {}; } } as unknown as ClaudeLauncher;
  const provisioner = {
    async ensure(_d: string, localpart: string) { return { bot: { userId: `@${localpart}:test` }, created: true }; },
    async credentials(userId: string) { return { homeserver: 'https://offline.invalid', user_id: userId, device_id: 'HANDTEST', access_token: 'offline' }; },
    async subscribe() {},
    async rename() {},
  } as unknown as Provisioner;
  const queued: string[] = [];
  const actions = new SpawnerActions({ config, registry, host, tmux, launcher, provisioner, notifier, watcher, realm: 'test',
    seeds: new SeedStore(defaultSeedsDir(), opDir),
    resolveRoom: async (ref) => (ref === '#qa:test' ? { roomId: '!qa:test', roomName: 'qa room' } : undefined),
    codexQueue: async (_e, text) => { queued.push(text); },
  });
  const run = (body: string, userId = '@mk:smartie.team', where: Where = home) =>
    actions.run({ body, cmd: parseCommand(body), where, invoker: { kind: 'user', userId, name: userId } });
  return { dir, config, registry, launches, texts, keys, state, run, queued };
}

test('spawn seed=: model and effort from the seed, brief file with the common rules, system instructions, recorded seed', async () => {
  const f = fixture();
  const r = await f.run('spawn name=scout seed=research');
  assert.match(r.content, /Spawned .* \(claude-opus-5-5, effort high, seed research v1\)/);
  const [launch] = f.launches;
  assert.deepEqual([launch.model, launch.effort], ['claude-opus-5-5', 'high']);
  const entry = f.registry.findAlive('scout')!;
  const briefPath = join(f.config.handsDir, 'cc-scout', 'brief.md');
  assert.equal(launch.briefFile, briefPath);
  const brief = readFileSync(briefPath, 'utf8');
  assert.match(brief, /^# Standing brief: seed `research` v1/);
  assert.ok(brief.includes('No outside contact') && brief.includes('You answer one research question'));
  assert.deepEqual([entry.seed?.name, entry.seed?.version, entry.seed?.source, entry.seed?.digest], ['research', '1', 'repo', briefDigest(brief)]);
  assert.match(readFileSync(join(f.config.handsDir, 'cc-scout', 'seed.md'), 'utf8'), /standing brief \(seed research v1\)/);
  assert.match((await f.run('list')).content, /\| \*\*scout\*\* \| claude-opus-5-5, effort high \| research v1 \|/);
});

test('an explicit model or effort beats the seed\'s; the seed\'s effort is dropped where the model does not take it', async () => {
  const f = fixture();
  await f.run('spawn sonnet-5-5 name=a seed=research effort=low');
  assert.deepEqual([f.launches[0].model, f.launches[0].effort], ['claude-sonnet-5-5', 'low']);
  await f.run('spawn haiku-4-5 name=b seed=research');
  assert.deepEqual([f.launches[1].model, f.launches[1].effort], ['claude-haiku-4-5', undefined], 'haiku-4-5 takes no effort');
});

test('a seed\'s allowed spawners are enforced for spawn and reseed', async () => {
  const f = fixture((dir) => writeFileSync(join(dir, 'ops.md'), seed('name: ops\ndescription: d\nmodel: opus-5-5\nspawners: ["@mk:smartie.team"]')));
  const refused = await f.run('spawn name=x seed=ops', '@u1:test');
  assert.match(refused.content, /may be spawned only by @mk:smartie.team; nothing was started/);
  assert.equal(f.launches.length, 0);
  assert.equal(f.registry.all().length, 0);
  assert.match((await f.run('spawn name=x seed=release-operator', '@u1:test')).content, /may be spawned only by @mk:smartie.team, @glassy:smartie.team/);
  assert.match((await f.run('spawn name=x seed=ops')).content, /Spawned/);
  assert.match((await f.run('spawn name=y seed=research', '@u1:test')).content, /Spawned/);
  assert.match((await f.run('reseed y ops', '@u1:test')).content, /may be given only by @mk:smartie.team; nothing was changed/);
  assert.equal(f.registry.findAlive('y')!.seed?.name, 'research');
});

test('unknown or broken seeds start nothing; a seed without a model asks for one', async () => {
  const f = fixture((dir) => {
    writeFileSync(join(dir, 'bare.md'), seed('name: bare\ndescription: d'));
    writeFileSync(join(dir, 'bad.md'), seed('name: bad\ndescription: d\ncolour: red'));
  });
  assert.match((await f.run('spawn name=x seed=nope')).content, /no seed `nope`.*nothing was started/);
  assert.match((await f.run('spawn name=x seed=bad')).content, /does not load: bad.md: unknown key/);
  assert.match((await f.run('spawn name=x seed=bare')).content, /names no model — say one/);
  assert.match((await f.run('spawn opus-5-5 name=x seed=bare')).content, /Spawned/);
});

test('from a direct chat a seed with a home spawns there; without one it is refused as before', async () => {
  const f = fixture((dir) => writeFileSync(join(dir, 'homed.md'), seed('name: homed\ndescription: d\nmodel: opus-5-5\nhome: "#qa:test"')));
  const dm: Where = { kind: 'dm', roomId: '!dm:test', userIds: ['@mk:smartie.team'] };
  assert.match((await f.run('spawn name=x seed=homed', '@mk:smartie.team', dm)).content, /Spawned .*qa room/);
  assert.equal(f.registry.findAlive('x')!.roomId, '!qa:test');
  assert.match((await f.run('spawn name=y seed=research', '@mk:smartie.team', dm)).content, /not from a direct chat/);
});

test('seeds lists them with descriptions; seed shows one, or the common rules', async () => {
  const f = fixture();
  const listing = (await f.run('seeds')).content;
  assert.match(listing, /5 seed\(s\)/);
  assert.match(listing, /\| \*\*qa\*\* v1 \| Tests a Lexahead release candidate .* \| opus-5-5 \+ gpt-6.2-sol, effort high \| anyone allowed \| default \|/);
  assert.match(listing, /\| \*\*release-operator\*\* v1 .* &#64;mk&#58;smartie.team, &#64;glassy&#58;smartie.team/);
  const qa = (await f.run('seed qa')).content;
  assert.match(qa, /^\*\*qa\*\* — Tests a Lexahead/);
  assert.match(qa, /a pair: one hand per model/);
  assert.match(qa, /argue it out with your partner/);
  assert.match((await f.run('seed common')).content, /No outside contact/);
  assert.match((await f.run('seed nope')).content, /no seed `nope`/);
});

test('reseed a running Claude hand: brief replaced, the hand told in its own pane, registry updated', async () => {
  const f = fixture();
  await f.run('spawn name=scout seed=research');
  const r = await f.run('reseed scout devops');
  assert.match(r.content, /Reseeded .* with devops v1 \(was research v1\)/);
  const path = join(f.config.handsDir, 'cc-scout', 'brief.md');
  assert.match(readFileSync(path, 'utf8'), /^# Standing brief: seed `devops` v1/);
  assert.equal(f.texts.length, 1);
  assert.match(f.texts[0], /Your standing brief has changed: it is now seed "devops" v1 .* Read .*brief.md now/);
  assert.deepEqual(f.keys.at(-1), ['Enter']);
  assert.equal(f.registry.findAlive('scout')!.seed?.name, 'devops');
});

test('a reseed that cannot be delivered leaves the old brief in place', async () => {
  const f = fixture();
  await f.run('spawn name=scout seed=research');
  const path = join(f.config.handsDir, 'cc-scout', 'brief.md');
  const before = readFileSync(path, 'utf8');
  f.state.failText = true;
  assert.match((await f.run('reseed scout devops')).content, /Could not tell .* \(tmux said no\); its brief is unchanged/);
  assert.equal(readFileSync(path, 'utf8'), before);
  assert.equal(f.registry.findAlive('scout')!.seed?.name, 'research');
});

test('reseed a Codex hand through its queue; stopped or unknown hands are pointed at spawn', async () => {
  const f = fixture();
  const entry: BotEntry = {
    suffix: 'cx', personaName: '[cx-gpt-6-2-sol/d] cx', tmuxSession: 'cx-cx', handDir: join(f.dir, 'hand-files', 'cx-cx'), botUserId: `@${handLocalpart('cx-cx')}:test`,
    roomId: '!home:test', roomName: 'cc-hands', engine: 'codex', model: 'gpt-6.2-sol', sessionId: '12345678-1234-1234-1234-123456789abc',
    status: 'alive', spawnedAt: new Date().toISOString(), lastActivity: new Date().toISOString(), seedFile: join(f.dir, 's.md'),
  };
  f.registry.add(entry);
  assert.match((await f.run('reseed cx qa')).content, /Reseeded .* with qa v1/);
  assert.match(f.queued[0], /seed "qa" v1/);
  assert.ok(existsSync(join(entry.handDir, 'brief.md')));
  f.registry.update(entry, { status: 'reaped' });
  assert.match((await f.run('reseed cx qa')).content, /takes a seed at revival: `spawn <model> name=<hand> seed=qa`/);
});

test('revival keeps the hand\'s seed and brief; a new seed= at revival replaces them', async () => {
  const f = fixture();
  await f.run('spawn name=scout seed=research');
  await f.run('stop scout');
  const r = await f.run('spawn opus-5-5 name=scout');
  assert.match(r.content, /seed research v1/);
  assert.equal(f.launches.at(-1)!.briefFile, join(f.config.handsDir, 'cc-scout', 'brief.md'));
  assert.equal(f.registry.findAlive('scout')!.seed?.name, 'research');
  await f.run('stop scout');
  await f.run('spawn opus-5-5 name=scout seed=devops');
  assert.equal(f.registry.findAlive('scout')!.seed?.name, 'devops');
  assert.match(readFileSync(join(f.config.handsDir, 'cc-scout', 'brief.md'), 'utf8'), /seed `devops`/);
});
