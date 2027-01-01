import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const TIMELINE_REL = path.join('.savedstate', 'timeline.json');
const MAX_TURNS = 200;

function runGit(args, cwd, envExtra = {}) {
  return execFileSync('git', args, {
    cwd,
    env: { ...process.env, ...envExtra },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
  });
}

export function getRepoRoot(cwd = process.cwd()) {
  const out = runGit(['rev-parse', '--show-toplevel'], cwd).trim();
  return path.resolve(out);
}

function hasHeadCommit(repoRoot) {
  try {
    runGit(['rev-parse', '--verify', 'HEAD'], repoRoot);
    return true;
  } catch {
    return false;
  }
}

function makeTempIndexPath() {
  return path.join(
    os.tmpdir(),
    `savedstate-idx-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`
  );
}

function captureShadowTree(repoRoot) {
  const tmpIdx = makeTempIndexPath();
  const env = { GIT_INDEX_FILE: tmpIdx };
  try {
    if (hasHeadCommit(repoRoot)) {
      runGit(['read-tree', 'HEAD'], repoRoot, env);
    }
    runGit(['add', '-A', '--', '.'], repoRoot, env);
    runGit(['rm', '-r', '--cached', '--ignore-unmatch', '-q', '--', '.savedstate'], repoRoot, env);
    const treeSha = runGit(['write-tree'], repoRoot, env).trim();
    return treeSha;
  } finally {
    try {
      fs.rmSync(tmpIdx, { force: true });
    } catch {}
  }
}

function computeTreeDiffStats(repoRoot, prevTreeSha, nextTreeSha) {
  if (!prevTreeSha || prevTreeSha === nextTreeSha) {
    return { filesChanged: 0, insertions: 0, deletions: 0, files: [] };
  }
  const raw = runGit(
    ['diff-tree', '-r', '--numstat', '-z', prevTreeSha, nextTreeSha],
    repoRoot
  );
  const tokens = raw.split('\0').filter(Boolean);
  let insertions = 0;
  let deletions = 0;
  const files = [];

  for (const token of tokens) {
    const parts = token.split('\t');
    if (parts.length < 3) continue;
    const added = parts[0] === '-' ? 0 : Number.parseInt(parts[0], 10) || 0;
    const removed = parts[1] === '-' ? 0 : Number.parseInt(parts[1], 10) || 0;
    const file = parts.slice(2).join('\t');
    if (file.startsWith('.savedstate/')) continue;
    insertions += added;
    deletions += removed;
    files.push({ file, added, removed });
  }

  return {
    filesChanged: files.length,
    insertions,
    deletions,
    files: files.slice(0, 50),
  };
}

function timelineFilePath(repoRoot) {
  return path.join(repoRoot, TIMELINE_REL);
}

export function loadTimeline(cwd = process.cwd()) {
  const repoRoot = getRepoRoot(cwd);
  const fp = timelineFilePath(repoRoot);
  if (!fs.existsSync(fp)) {
    return { version: 2, repoRoot, nextTurn: 1, turns: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
    if (!Array.isArray(parsed.turns)) parsed.turns = [];
    if (!Number.isInteger(parsed.nextTurn)) parsed.nextTurn = parsed.turns.length + 1;
    parsed.repoRoot = repoRoot;
    return parsed;
  } catch {
    return { version: 2, repoRoot, nextTurn: 1, turns: [] };
  }
}

function saveTimeline(repoRoot, data) {
  const dir = path.join(repoRoot, '.savedstate');
  fs.mkdirSync(dir, { recursive: true });
  const trimmed = {
    version: 2,
    repoRoot,
    nextTurn: data.nextTurn,
    turns: data.turns.slice(-MAX_TURNS),
  };
  const fp = timelineFilePath(repoRoot);
  const tmp = `${fp}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(trimmed, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, fp);
  return trimmed;
}

function formatPlainSummary(stats, kind) {
  if (kind === 'pre-rewind-safety') return 'Automatic safety snapshot before rewind';
  if (stats.filesChanged === 0) return 'No file changes';
  const noun = stats.filesChanged === 1 ? 'file' : 'files';
  return `Changed ${stats.filesChanged} ${noun} (+${stats.insertions} / -${stats.deletions} lines)`;
}

export function snapshotTurn(cwd = process.cwd(), opts = {}) {
  const repoRoot = getRepoRoot(cwd);
  const timeline = loadTimeline(repoRoot);
  const treeSha = captureShadowTree(repoRoot);
  const prev = timeline.turns.length > 0 ? timeline.turns[timeline.turns.length - 1] : null;
  const stats = computeTreeDiffStats(repoRoot, prev ? prev.treeSha : null, treeSha);

  const kind = opts.kind || 'turn';
  const turn = {
    id: timeline.nextTurn,
    ts: Date.now(),
    isoTime: new Date().toISOString(),
    kind,
    agent: opts.agent || 'unknown',
    prompt: String(opts.prompt || '').trim().slice(0, 240) || '(snapshot)',
    treeSha,
    stats,
    plainSummary: formatPlainSummary(stats, kind),
    shieldStatus: opts.shieldStatus || 'unknown',
    contractsStatus: opts.contractsStatus || 'unknown',
  };

  timeline.nextTurn += 1;
  timeline.turns.push(turn);
  saveTimeline(repoRoot, timeline);
  return turn;
}

export function listTurns(cwd = process.cwd(), limit = 30) {
  const timeline = loadTimeline(cwd);
  return timeline.turns.slice(-Math.max(1, limit));
}

function resolveInsideRoot(repoRoot, relPath) {
  const resolved = path.resolve(repoRoot, relPath);
  const rel = path.relative(repoRoot, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Refusing path outside repo root: ${relPath}`);
  }
  return resolved;
}

function pruneEmptyParentDirs(repoRoot, filePath) {
  let dir = path.dirname(filePath);
  const normRoot = path.resolve(repoRoot);
  while (dir.startsWith(normRoot) && dir !== normRoot) {
    try {
      const entries = fs.readdirSync(dir);
      if (entries.length === 0) {
        fs.rmdirSync(dir);
        dir = path.dirname(dir);
      } else {
        break;
      }
    } catch {
      break;
    }
  }
}

export function rewindToTurn(cwd = process.cwd(), targetIdOrOffset, opts = {}) {
  const repoRoot = getRepoRoot(cwd);
  const timeline = loadTimeline(repoRoot);
  if (timeline.turns.length === 0) {
    throw new Error('No timeline snapshots found. Run snapshotTurn() first.');
  }

  let target = null;
  if (typeof targetIdOrOffset === 'number' && targetIdOrOffset < 0) {
    const idx = timeline.turns.length - 1 + targetIdOrOffset;
    target = timeline.turns[idx] || null;
  } else {
    const id = Number(targetIdOrOffset);
    target = timeline.turns.find((t) => t.id === id) || null;
  }

  if (!target) {
    throw new Error(`Timeline turn not found: ${targetIdOrOffset}`);
  }

  const currentTree = captureShadowTree(repoRoot);
  const addedRaw = runGit(
    ['diff-tree', '-r', '--name-only', '-z', '--diff-filter=A', target.treeSha, currentTree],
    repoRoot
  );
  const filesToRemove = addedRaw
    .split('\0')
    .filter((f) => Boolean(f) && !f.startsWith('.savedstate/'));

  const diffPreview = computeTreeDiffStats(repoRoot, currentTree, target.treeSha);

  if (opts.dryRun) {
    return {
      ok: true,
      dryRun: true,
      targetTurn: target,
      filesToRemove,
      diffPreview,
    };
  }

  const safetyTurn = snapshotTurn(repoRoot, {
    kind: 'pre-rewind-safety',
    prompt: `Auto-saved before rewinding to Turn #${target.id}`,
    agent: 'savedstate',
  });

  for (const rel of filesToRemove) {
    const abs = resolveInsideRoot(repoRoot, rel);
    fs.rmSync(abs, { force: true });
    pruneEmptyParentDirs(repoRoot, abs);
  }

  const tmpIdx = makeTempIndexPath();
  const env = { GIT_INDEX_FILE: tmpIdx };
  try {
    runGit(['read-tree', target.treeSha], repoRoot, env);
    runGit(['checkout-index', '-a', '-f'], repoRoot, env);
  } finally {
    try {
      fs.rmSync(tmpIdx, { force: true });
    } catch {}
  }

  return {
    ok: true,
    dryRun: false,
    rewoundTo: target,
    safetyTurn,
    removedFiles: filesToRemove,
    diffPreview,
  };
}

export function readFileAtTurn(cwd = process.cwd(), turnId, relPath) {
  const repoRoot = getRepoRoot(cwd);
  const timeline = loadTimeline(repoRoot);
  const target = timeline.turns.find((t) => t.id === Number(turnId));
  if (!target) {
    throw new Error(`Timeline turn not found: ${turnId}`);
  }
  const normalized = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized || normalized.startsWith('..') || path.isAbsolute(normalized) || normalized.includes('..')) {
    throw new Error(`Refusing invalid path: ${relPath}`);
  }
  return runGit(['show', `${target.treeSha}:${normalized}`], repoRoot);
}
