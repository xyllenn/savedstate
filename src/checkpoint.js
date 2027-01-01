import fs from 'node:fs';
import path from 'node:path';
import { execSync, spawnSync } from 'node:child_process';

export function getGitTopLevel(root) {
  const res = spawnSync('git', ['rev-parse', '--show-toplevel'], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore']
  });
  return res.status === 0 && res.stdout.trim() ? path.resolve(res.stdout.trim()) : '';
}

export function isGitRepo(root) {
  const res = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore']
  });
  return res.status === 0 && res.stdout.trim() === 'true';
}

export function getGitHead(cwd) {
  const res = spawnSync('git', ['rev-parse', 'HEAD'], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore']
  });
  return res.status === 0 ? res.stdout.trim() : '';
}

export function getGitDiffStat(root) {
  const repoRoot = getGitTopLevel(root) || path.resolve(root);
  if (!isGitRepo(repoRoot)) return 'no-git';
  try {
    return execSync('git diff --stat', { cwd: repoRoot, stdio: ['ignore', 'pipe', 'ignore'] }).toString('utf8').trim() || 'clean';
  } catch {
    return 'no-git';
  }
}

function getPorcelainEntries(repoRoot, savedstateRel = '') {
  const res = spawnSync('git', ['status', '--porcelain', '-z', '--untracked-files=all'], {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore']
  });
  if (res.status !== 0) return [];
  const raw = res.stdout || '';
  const parts = raw.split('\0').filter(Boolean);
  const entries = [];
  for (let i = 0; i < parts.length; i++) {
    const item = parts[i];
    const code = item.slice(0, 2);
    const filePath = item.slice(3);
    if (!filePath) continue;
    if (filePath === '.savedstate' || filePath.startsWith('.savedstate/')) continue;
    if (savedstateRel && (filePath === savedstateRel || filePath.startsWith(`${savedstateRel}/`))) continue;
    entries.push({ code, filePath });
    if (code.includes('R') || code.includes('C')) i++;
  }
  return entries;
}

function copyFileSafe(src, dst) {
  if (!fs.existsSync(src)) return false;
  const stat = fs.statSync(src);
  if (!stat.isFile()) return false;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  return true;
}

function pruneEmptyParents(startDir, stopRoot) {
  const rootReal = path.resolve(stopRoot);
  let current = path.resolve(startDir);
  while (current !== rootReal && current.startsWith(rootReal + path.sep)) {
    try {
      const items = fs.readdirSync(current);
      if (items.length > 0) break;
      fs.rmdirSync(current);
      current = path.dirname(current);
    } catch {
      break;
    }
  }
}

export function captureBaseline(root) {
  const rootAbs = path.resolve(root);
  const repoRoot = getGitTopLevel(rootAbs);
  if (!repoRoot) return { ok: false, reason: 'no-git' };

  const head = getGitHead(repoRoot);
  if (!head) return { ok: false, reason: 'no-commits' };

  const savedstateDir = path.join(rootAbs, '.savedstate');
  const baselineDir = path.join(savedstateDir, 'checkpoints', 'baseline');
  const filesDir = path.join(baselineDir, 'files');
  fs.rmSync(baselineDir, { recursive: true, force: true });
  fs.mkdirSync(filesDir, { recursive: true });

  const savedstateRel = path.relative(repoRoot, savedstateDir).split(path.sep).join('/');
  const entries = getPorcelainEntries(repoRoot, savedstateRel);
  const dirtyTracked = [];
  const deletedTracked = [];
  const stagedFiles = [];
  const initialUntracked = [];

  for (const entry of entries) {
    const abs = path.join(repoRoot, entry.filePath);
    const idx = entry.code[0];
    const wt = entry.code[1];

    if (entry.code === '??') {
      initialUntracked.push(entry.filePath);
      continue;
    }
    if (idx !== ' ' && idx !== '?') {
      stagedFiles.push(entry.filePath);
    }
    if (wt === 'D' || (idx === 'D' && wt === ' ')) {
      deletedTracked.push(entry.filePath);
    } else {
      dirtyTracked.push(entry.filePath);
      copyFileSafe(abs, path.join(filesDir, entry.filePath));
    }
  }

  const manifest = {
    repoRoot,
    head,
    dirtyTracked,
    deletedTracked,
    stagedFiles,
    initialUntracked,
    createdAt: Date.now()
  };

  fs.writeFileSync(path.join(baselineDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return {
    ok: true,
    head,
    dirtyCount: dirtyTracked.length,
    stagedCount: stagedFiles.length,
    untrackedCount: initialUntracked.length
  };
}

export function rollbackToBaseline(root) {
  const rootAbs = path.resolve(root);
  const savedstateDir = path.join(rootAbs, '.savedstate');
  const baselineDir = path.join(savedstateDir, 'checkpoints', 'baseline');
  const manifestPath = path.join(baselineDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, reason: 'no-baseline' };
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const repoRoot = getGitTopLevel(rootAbs) || (manifest.repoRoot ? path.resolve(manifest.repoRoot) : '');
  if (!repoRoot) return { ok: false, reason: 'no-git' };

  const currentHead = getGitHead(repoRoot);
  if (!manifest.head || !currentHead) {
    return { ok: false, reason: 'no-commits' };
  }
  if (manifest.head !== currentHead) {
    return { ok: false, reason: 'head-changed-since-baseline' };
  }

  const savedstateRel = path.relative(repoRoot, savedstateDir).split(path.sep).join('/');
  const initialUntrackedSet = new Set(manifest.initialUntracked || []);
  const recoveryDir = path.join(savedstateDir, 'checkpoints', `recovery-${Date.now()}`);
  const recoveryTrackedDir = path.join(recoveryDir, 'tracked');
  const recoveryUntrackedDir = path.join(recoveryDir, 'untracked');
  fs.mkdirSync(recoveryTrackedDir, { recursive: true });
  fs.mkdirSync(recoveryUntrackedDir, { recursive: true });

  const currentEntries = getPorcelainEntries(repoRoot, savedstateRel);
  const newUntrackedSet = new Set();

  for (const entry of currentEntries) {
    const abs = path.join(repoRoot, entry.filePath);
    if (entry.code === '??') {
      if (!initialUntrackedSet.has(entry.filePath)) {
        copyFileSafe(abs, path.join(recoveryUntrackedDir, entry.filePath));
        newUntrackedSet.add(entry.filePath);
      }
    } else {
      copyFileSafe(abs, path.join(recoveryTrackedDir, entry.filePath));
    }
  }

  const preStagedSet = new Set(manifest.stagedFiles || []);
  const unstageCandidates = currentEntries
    .filter((e) => e.code !== '??' && e.code[0] !== ' ' && !preStagedSet.has(e.filePath))
    .map((e) => e.filePath);

  if (unstageCandidates.length > 0) {
    spawnSync('git', ['reset', '-q', 'HEAD', '--', ...unstageCandidates], {
      cwd: repoRoot,
      stdio: 'ignore'
    });
    const postUnstage = getPorcelainEntries(repoRoot, savedstateRel);
    for (const entry of postUnstage) {
      if (entry.code === '??' && !initialUntrackedSet.has(entry.filePath)) {
        copyFileSafe(path.join(repoRoot, entry.filePath), path.join(recoveryUntrackedDir, entry.filePath));
        newUntrackedSet.add(entry.filePath);
      }
    }
  }

  const checkoutRes = spawnSync('git', ['checkout', '--', '.'], {
    cwd: repoRoot,
    stdio: 'ignore'
  });
  if (checkoutRes.status !== 0) {
    return { ok: false, reason: 'git-checkout-failed', recoveryDir: path.relative(rootAbs, recoveryDir) };
  }

  let restoredPreSession = 0;
  for (const rel of manifest.dirtyTracked || []) {
    const saved = path.join(baselineDir, 'files', rel);
    if (copyFileSafe(saved, path.join(repoRoot, rel))) {
      restoredPreSession++;
    }
  }

  for (const rel of manifest.deletedTracked || []) {
    const abs = path.join(repoRoot, rel);
    try {
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        fs.unlinkSync(abs);
      }
    } catch {}
  }

  let archivedNewFiles = 0;
  for (const rel of newUntrackedSet) {
    const abs = path.join(repoRoot, rel);
    try {
      if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
        fs.unlinkSync(abs);
        pruneEmptyParents(path.dirname(abs), repoRoot);
        archivedNewFiles++;
      }
    } catch {}
  }

  return {
    ok: true,
    recoveryDir: path.relative(rootAbs, recoveryDir),
    restoredPreSession,
    archivedNewFiles
  };
}
