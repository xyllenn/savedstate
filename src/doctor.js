import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { VERSION, loadProjectConfig } from './config.js';
import { SavedStateStore } from './store.js';
import { isGitRepo, getGitHead } from './checkpoint.js';
import { detectPtyMode } from './pty.js';
import { readJsonStrict } from './installer.js';

export async function runDoctor(root) {
  const checks = [];
  const [major, minor] = process.versions.node.split('.').map(Number);
  checks.push({
    name: 'node_version',
    ok: major > 22 || (major === 22 && minor >= 5),
    detail: `v${process.versions.node} (requires >=22.5.0)`
  });

  const ptyMode = await detectPtyMode();
  checks.push({
    name: 'pty_backend',
    ok: ptyMode !== 'pipe',
    detail: ptyMode
  });

  const gitOk = isGitRepo(root);
  const head = gitOk ? getGitHead(root) : '';
  checks.push({
    name: 'git_checkpoints',
    ok: gitOk && Boolean(head),
    detail: gitOk ? (head ? `ready (HEAD ${head.slice(0, 8)})` : 'git repo has no commits yet') : 'not a git repository'
  });

  const dbPath = path.join(root, '.savedstate', 'state.db');
  let store = null;
  if (!fs.existsSync(dbPath)) {
    checks.push({ name: 'sqlite_archive', ok: false, detail: 'not initialized yet (run: savedstate init)' });
    checks.push({
      name: 'locked_verify',
      ok: false,
      detail: 'not configured (run: savedstate lock-check "<cmd>" [files...])'
    });
  } else {
    try {
      store = new SavedStateStore(root);
      const stats = store.getStats();
      checks.push({
        name: 'sqlite_archive',
        ok: stats.integrity === 'ok',
        detail: `integrity=${stats.integrity} fts5=${stats.ftsEnabled} pages=${stats.pages} slots=${stats.slots} dead_ends=${stats.bannedDeadEnds} size=${(stats.dbBytes / 1024).toFixed(1)}KB`
      });
      const verify = store.getVerifyCheck();
      checks.push({
        name: 'locked_verify',
        ok: Boolean(verify),
        detail: verify ? `${verify.command} (${Object.keys(verify.lockedFiles || {}).length} locked files)` : 'not configured (run: savedstate lock-check "<cmd>" [files...])'
      });
    } catch (err) {
      checks.push({ name: 'sqlite_archive', ok: false, detail: err.message });
    } finally {
      if (store) store.close();
    }
  }

  const claudeSettings = path.join(os.homedir(), '.claude', 'settings.json');
  if (fs.existsSync(claudeSettings)) {
    const parsed = readJsonStrict(claudeSettings);
    const autoOff = parsed.ok && parsed.data.autoCompactEnabled === false;
    const idleOff = parsed.ok && parsed.data.idleCompaction === false;
    checks.push({
      name: 'claude_autocompact',
      ok: autoOff && idleOff,
      detail: parsed.ok
        ? `autoCompactEnabled=${parsed.data.autoCompactEnabled} idleCompaction=${parsed.data.idleCompaction}`
        : `invalid JSON: ${parsed.error}`
    });
  } else {
    checks.push({ name: 'claude_autocompact', ok: false, detail: '~/.claude/settings.json not found (run: savedstate init)' });
  }

  const cfg = loadProjectConfig(root);
  checks.push({
    name: 'project_config',
    ok: true,
    detail: `tokenLimit=${cfg.tokenLimit} rollover=${Math.round(cfg.rolloverRatio * 100)}% guardEnv=${cfg.guardEnvFiles} autoRollback=${cfg.autoRollback}`
  });

  process.stdout.write(`SavedState Doctor (${VERSION})\n`);
  for (const c of checks) {
    process.stdout.write(`  [${c.ok ? 'OK' : 'WARN'}] ${c.name}: ${c.detail}\n`);
  }
  return checks;
}
