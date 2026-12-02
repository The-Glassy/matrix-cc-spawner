import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { SpawnerActions } from '../src/actions.js';
import type { Where } from '../src/auth.js';
import { codexArgs, codexScreen } from '../src/codex.js';
import { parseCommand } from '../src/commands.js';
import { findSession, forkRoots } from '../src/fork.js';
import { LocalHost } from '../src/host.js';
import { buildCommand, type ClaudeLauncher, type LaunchRequest } from '../src/launcher.js';
import type { Provisioner } from '../src/provision.js';
import { Registry } from '../src/registry.js';
import type { Tmux } from '../src/tmux.js';
import { TranscriptWatcher } from '../src/transcript-watch.js';
import { testConfig, tmp, withHandPanes } from './helpers.js';

const CLAUDE_ID = '3d4d70e8-729e-401a-9f58-5465515787f7';
const CODEX_ID = '01a2340a-63f2-7653-a3e1-9800db677ea2';

function sessions() {
  const dir = tmp();
  const claude = join(dir, 'claude-projects');
  const codex = join(dir, 'codex-sessions');
  mkdirSync(join(claude, '-home-x-jobs-a'), { recursive: true });
  mkdirSync(join(codex, '2026', '12', '01'), { recursive: true });
  writeFileSync(join(claude, '-home-x-jobs-a', `${CLAUDE_ID}.jsonl`), '{"type":"user","message":"remember pineapple"}\n');
  writeFileSync(join(codex, '2026', '12', '01', `rollout-2026-12-01T23-57-05-${CODEX_ID}.jsonl`),
    JSON.stringify({ type: 'session_meta', payload: { id: CODEX_ID, cwd: '/x' } }) + '\n');
  const outside = join(dir, 'elsewhere.jsonl');
  writeFileSync(outside, '{}\n');
  return { dir, claude, codex, outside };
}

test('from= takes a session id or an absolute .jsonl path', () => {
  assert.equal((parseCommand(`spawn opus-5-5 name=f from=${CLAUDE_ID}`) as { from?: string }).from, CLAUDE_ID);
  assert.equal((parseCommand('spawn opus-5-5 name=f from=/home/x/.claude/projects/p/a.jsonl') as { from?: string }).from, '/home/x/.claude/projects/p/a.jsonl');
  for (const bad of ['from=abc', 'from=relative/a.jsonl', 'from=/etc/passwd', 'from=/a/b.jsonl;rm']) {
    assert.equal(parseCommand(`spawn opus-5-5 name=f ${bad}`).kind, 'help', bad);
  }
  assert.equal(parseCommand(`spawn opus-5-5 name=f seed=research from=${CLAUDE_ID}`).kind, 'help', 'no seeds any more');
});

test('sessions are found by id or path, only inside the session directories', async () => {
  const s = sessions();
  const cfg = testConfig(tmp(), { forkRoots: { claude: [s.claude], codex: [s.codex] } });
  const host = new LocalHost();
  assert.deepEqual(await findSession(host, cfg, CLAUDE_ID), { engine: 'claude', id: CLAUDE_ID, path: join(s.claude, '-home-x-jobs-a', `${CLAUDE_ID}.jsonl`) });
  assert.equal((await findSession(host, cfg, CODEX_ID)).engine, 'codex');
  const byPath = await findSession(host, cfg, join(s.codex, '2026', '12', '01', `rollout-2026-12-01T23-57-05-${CODEX_ID}.jsonl`));
  assert.equal(byPath.id, CODEX_ID, 'a Codex file names its session in its first line');
  await assert.rejects(findSession(host, cfg, s.outside), /outside the session directories/);
  symlinkSync(s.outside, join(s.claude, '-home-x-jobs-a', '11111111-2222-3333-4444-555555555555.jsonl'));
  await assert.rejects(findSession(host, cfg, join(s.claude, '-home-x-jobs-a', '11111111-2222-3333-4444-555555555555.jsonl')), /outside the session directories/, 'a symlink out is refused');
  await assert.rejects(findSession(host, cfg, '99999999-9999-9999-9999-999999999999'), /no session with that id/);
  writeFileSync(join(s.codex, '2026', '12', '01', `rollout-x-${CLAUDE_ID}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id: CLAUDE_ID } }) + '\n');
  await assert.rejects(findSession(host, cfg, CLAUDE_ID), /both a Claude Code and a Codex session/);
  const defaults = forkRoots(testConfig(tmp(), { claudeConfigDir: '/h/.mxspawner/claude' }));
  assert.ok(defaults.claude[0].endsWith('/.claude/projects') && defaults.claude[1] === '/h/.mxspawner/claude/projects');
  assert.ok(defaults.codex[0].endsWith('/.codex/sessions'));
});

test('a fork launches with the CLIs\' own fork options; Codex is told to stay in the hand\'s directory', () => {
  const cfg = testConfig(tmp());
  const req: LaunchRequest = { personaName: 'x', model: 'claude-opus-5-5', sessionId: 'new-id', resume: false, tmuxSession: 'cc-x',
    bridgeConfig: '/h/cc-x/mcpl-bridge.json', seedFile: '/h/s.md', spawnedBy: 'mk', roomName: 'r', roomId: '!r', forkFrom: CLAUDE_ID };
  assert.match(buildCommand(cfg, req), new RegExp(`--resume '${CLAUDE_ID}' --fork-session --session-id 'new-id'`));
  const args = codexArgs(cfg, { ...req, model: 'gpt-6.2-sol', forkFrom: CODEX_ID, sessionId: '' });
  assert.equal(args[0], 'fork');
  assert.deepEqual(args.slice(-2), ['--', CODEX_ID]);
  assert.equal(codexScreen('  Current = your current working directory\n› 1. Use session directory (/a)\n  2. Use current directory (/b)\n'), 'fork-dir');
});

const home = { kind: 'room', roomId: '!home:test', roomName: 'cc-hands' } as const satisfies Where;

function fixture() {
  const s = sessions();
  const dir = tmp();
  const config = testConfig(dir, { allowedUsers: ['@mk:test'], allowedRooms: ['*'], forkRoots: { claude: [s.claude], codex: [s.codex] } });
  const registry = new Registry(join(dir, 'registry.json'));
  const launches: { req: LaunchRequest; copyThere: boolean }[] = [];
  const live = new Set<string>();
  const host = new LocalHost();
  const tmux = {
    async hasSession(n: string) { return live.has(n); }, async listSessions() { return []; },
    async killSession(n: string) { live.delete(n); }, async capturePane() { return '? for shortcuts'; },
  } as unknown as Tmux;
  const notifier = { async postHome() { return 1; }, async dm() {}, async reply() {} };
  const watcher = new TranscriptWatcher(registry, host, withHandPanes(tmux, registry), notifier, config, () => 'spawner');
  const launcher = { async launch(req: LaunchRequest) {
    const copy = req.forkFrom ? watcher.transcriptPath(req.forkFrom, req.workDir) : '';
    launches.push({ req, copyThere: Boolean(copy) && existsSync(copy) });
    live.add(req.tmuxSession);
    return {};
  } } as unknown as ClaudeLauncher;
  const provisioner = {
    async ensure(_d: string, l: string) { return { bot: { userId: `@${l}:test` }, created: true }; },
    async credentials(u: string) { return { homeserver: 'https://h', user_id: u, device_id: 'D', access_token: 't' }; },
    async subscribe() {},
  } as unknown as Provisioner;
  const actions = new SpawnerActions({ config, registry, host, tmux, launcher, provisioner, notifier, watcher, realm: 'test' });
  const run = (body: string) => actions.run({ body, cmd: parseCommand(body), where: home, invoker: { kind: 'user', userId: '@mk:test', name: 'mk' } });
  return { config, registry, launches, run, watcher };
}

test('spawn from= a Claude session: a new hand, forked under its own id, the copy removed, the prompt says so', async () => {
  const f = fixture();
  const r = await f.run(`spawn opus-5-5 name=fork1 from=${CLAUDE_ID}`);
  assert.match(r.content, new RegExp(`forked from Claude Code session ${CLAUDE_ID}`));
  const [{ req, copyThere }] = f.launches;
  assert.equal(req.forkFrom, CLAUDE_ID);
  assert.notEqual(req.sessionId, CLAUDE_ID);
  assert.match(req.sessionId, /^[0-9a-f-]{36}$/);
  assert.ok(copyThere, 'the source was in the hand\'s project dir when Claude started');
  assert.ok(!existsSync(f.watcher.transcriptPath(CLAUDE_ID, req.workDir)), 'and is gone afterwards');
  const entry = f.registry.findAlive('fork1')!;
  assert.deepEqual(entry.forkedFrom, { engine: 'claude', id: CLAUDE_ID });
  assert.match(readFileSync(entry.seedFile, 'utf8'), new RegExp(`^You are a fork of an earlier conversation \\(Claude Code session ${CLAUDE_ID}\\)`));
});

test('from= refuses the wrong engine, an unknown session and an existing hand', async () => {
  const f = fixture();
  assert.match((await f.run(`spawn gpt-6.2-sol name=x from=${CLAUDE_ID}`)).content, /is a Claude Code session — fork it with a Claude model/);
  assert.match((await f.run(`spawn opus-5-5 name=x from=${CODEX_ID}`)).content, /is a Codex session — fork it with a gpt-\* model/);
  assert.match((await f.run('spawn opus-5-5 name=x from=99999999-9999-9999-9999-999999999999')).content, /Cannot fork .* no session with that id; nothing was started/);
  await f.run('spawn opus-5-5 name=taken');
  await f.run('stop taken');
  assert.match((await f.run(`spawn opus-5-5 name=taken from=${CLAUDE_ID}`)).content, /is an existing hand; from= starts a new one/);
  assert.equal(f.launches.length, 1);
});

test('codexEnabled: false refuses Codex spawns and Codex forks clearly, Claude still spawns', async () => {
  const f = fixture();
  f.config.codexEnabled = false;
  for (const body of ['spawn gpt-6.2-sol name=cx1', 'spawn some-model engine=codex name=cx2', `spawn gpt-6.2-sol name=cx3 from=${CODEX_ID}`]) {
    assert.match((await f.run(body)).content, /Codex bots are not enabled here yet .* use a Claude model.*Nothing was started/, body);
  }
  assert.equal(f.launches.length, 0);
  assert.match((await f.run('models')).content, /Codex \(`gpt-\*`\) is not enabled on this host/);
  await f.run('spawn opus-5-5 name=c1');
  assert.equal(f.launches.length, 1);
});
