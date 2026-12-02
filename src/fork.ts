/**
 * `spawn … from=<session id | .jsonl path>`: a new hand that starts as a fork of an earlier
 * conversation — one of the user's own Claude Code or Codex sessions. The original is never
 * touched: Claude forks with `--resume <it> --fork-session --session-id <new>` (the source is
 * copied into the hand's project directory first, since Claude resumes from its own config
 * dir), Codex with `codex fork <it>` (same CODEX_HOME), which writes a new rollout.
 *
 * Sources are looked up only under the session directories (`forkRoots`): a path elsewhere,
 * or a symlink out of them, is refused. The lookup runs as the agents user.
 */
import { join } from 'node:path';
import type { SpawnerConfig } from './config.js';
import type { AgentHost } from './host.js';

export interface ForkSource {
  engine: 'claude' | 'codex';
  id: string;
  path: string;
}

export function forkRoots(cfg: Pick<SpawnerConfig, 'agentsHome' | 'claudeConfigDir' | 'forkRoots'>): { claude: string[]; codex: string[] } {
  return {
    claude: cfg.forkRoots?.claude ?? [join(cfg.agentsHome, '.claude', 'projects'), ...(cfg.claudeConfigDir ? [join(cfg.claudeConfigDir, 'projects')] : [])],
    codex: cfg.forkRoots?.codex ?? [join(cfg.agentsHome, '.codex', 'sessions')],
  };
}

/** Self-contained: run with node as the agents user. argv[1] = {ref, claude: [...], codex: [...]}. */
export const FIND_SESSION_JS = String.raw`(() => {
const fs = require('node:fs'), path = require('node:path');
const { ref, claude, codex } = JSON.parse(process.argv[1]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const real = (p) => { try { return fs.realpathSync(p); } catch { return undefined; } };
const roots = (list) => list.map(real).filter(Boolean);
const inside = (p, root) => p.startsWith(root + path.sep);
const codexId = (file) => {
  const fd = fs.openSync(file, 'r'); const buf = Buffer.alloc(262144);
  let n; try { n = fs.readSync(fd, buf, 0, buf.length, 0); } finally { fs.closeSync(fd); }
  const line = buf.subarray(0, n).toString().split('\n')[0];
  let meta; try { meta = JSON.parse(line); } catch { return undefined; }
  return meta.type === 'session_meta' && UUID.test(meta.payload?.id ?? '') ? meta.payload.id : undefined;
};
const out = (o) => console.log(JSON.stringify(o));
const claudeRoots = roots(claude), codexRoots = roots(codex);
if (ref.startsWith('/')) {
  const p = real(ref);
  if (!p || !fs.statSync(p).isFile() || !p.endsWith('.jsonl')) { out({ error: 'no such session file' }); return; }
  const base = path.basename(p, '.jsonl');
  if (claudeRoots.some((r) => inside(p, r)) && UUID.test(base)) { out({ engine: 'claude', id: base, path: p }); return; }
  if (codexRoots.some((r) => inside(p, r))) {
    const id = codexId(p);
    out(id ? { engine: 'codex', id, path: p } : { error: 'not a Codex session file' }); return;
  }
  out({ error: 'outside the session directories' }); return;
}
const found = [];
for (const root of claudeRoots) {
  for (const project of fs.readdirSync(root, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const p = path.join(root, project.name, ref + '.jsonl');
    if (fs.existsSync(p) && fs.lstatSync(p).isFile()) found.push({ engine: 'claude', id: ref, path: p });
  }
}
const walk = (dir, depth) => {
  if (depth > 5) return;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, depth + 1);
    else if (e.isFile() && e.name.startsWith('rollout-') && e.name.endsWith('-' + ref + '.jsonl') && codexId(p) === ref) found.push({ engine: 'codex', id: ref, path: p });
  }
};
for (const root of codexRoots) walk(root, 0);
if (found.length === 0) out({ error: 'no session with that id' });
else if (new Set(found.map((f) => f.engine)).size > 1) out({ error: 'the id names both a Claude Code and a Codex session' });
else out(found[0]);
})();
`;

export async function findSession(host: AgentHost, cfg: SpawnerConfig, ref: string): Promise<ForkSource> {
  const roots = forkRoots(cfg);
  const { stdout } = await host.exec(cfg.nodeBin, ['-e', FIND_SESSION_JS, JSON.stringify({ ref, claude: roots.claude, codex: roots.codex })]);
  const result = JSON.parse(stdout) as ForkSource | { error: string };
  if ('error' in result) throw new Error(result.error);
  return result;
}
