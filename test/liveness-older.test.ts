import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { HAND_PROCESSES_JS } from '../src/delete-hand.js';

const BOOT = 1_796_000_000; // seconds
const denied = () => { throw Object.assign(Error('EACCES'), { code: 'EACCES' }); };

/** One same-uid process (pid 20) whose environment and cwd are unreadable, like ssh-agent. */
function scan(opts: { startTicks: number; notBefore?: number; cmdline?: string; restartTicks?: number; statDenied?: boolean }) {
  let output = '';
  let statReads = 0;
  const fs = {
    statSync: () => ({ uid: 2000 }),
    readdirSync: (p: string) => (p === '/proc' ? ['20'] : ['20']),
    readFileSync(p: string) {
      if (p === '/proc/stat') return `cpu 1 2 3\nbtime ${BOOT}\nprocesses 9\n`;
      const field = p.split('/').at(-1);
      if (field === 'cmdline') return `${opts.cmdline ?? 'ssh-agent'}\0`;
      if (field === 'environ') return denied();
      if (field === 'status') return 'Uid:\t2000 2000 2000 2000\nDumpable:\t0\n';
      if (field === 'cgroup') return '0::/user.slice/user-2000.slice/user@2000.service/app.slice/ssh-agent.service\n';
      if (field === 'stat') {
        if (opts.statDenied) return denied();
        statReads += 1;
        const fields = Array(20).fill('0');
        fields[0] = 'S'; fields[1] = '1';
        fields[19] = String(statReads > 1 && opts.restartTicks !== undefined ? opts.restartTicks : opts.startTicks);
        return '20 (ssh-agent) ' + fields.join(' ');
      }
      throw Error('unexpected read ' + p);
    },
    readlinkSync: () => denied(),
  };
  const argv = ['node', JSON.stringify([{ handDir: '/hands/cc-x', workDir: '/work/cc-x', sessionId: 's' }]), '[]',
    ...(opts.notBefore !== undefined ? [String(opts.notBefore)] : [])];
  runInNewContext(HAND_PROCESSES_JS, {
    require: (n: string) => (n === 'node:fs' ? fs : path),
    process: { pid: 999, argv },
    console: { log: (s: string) => { output = s; } },
  });
  return JSON.parse(output);
}

const launchedAt = (BOOT + 3600) * 1000; // the hand's first launch, an hour after boot

test('without the opt-in every unreadable same-uid process blocks (upstream rule)', () => {
  const r = scan({ startTicks: 100 * 60 });
  assert.equal(r.error, 'unreadable-process');
  assert.equal(r.ambiguous, 1);
});

test('opt-in: a process that started before the hand\'s first launch does not block', () => {
  const r = scan({ startTicks: 100 * 60, notBefore: launchedAt }); // started a minute after boot
  assert.equal(r.error, undefined);
  assert.equal(r.running, false);
  assert.equal(r.olderThanHand, 1);
  assert.equal(r.ambiguous, 0);
});

test('opt-in: a process that started after the hand\'s first launch (or within a second of it) still blocks', () => {
  for (const startTicks of [100 * 3600 + 500, 100 * 3600 - 50]) {
    const r = scan({ startTicks, notBefore: launchedAt });
    assert.equal(r.error, 'unreadable-process', String(startTicks));
  }
});

test('opt-in: a reused pid, an unreadable start time, or hand markers on the command line are never exempt', () => {
  assert.equal(scan({ startTicks: 6000, restartTicks: 6001, notBefore: launchedAt }).error, 'unreadable-process');
  assert.equal(scan({ startTicks: 6000, statDenied: true, notBefore: launchedAt }).error, 'unreadable-process');
  const marked = scan({ startTicks: 6000, cmdline: 'claude\0--resume\0s', notBefore: launchedAt });
  assert.equal(marked.running, true);
});
