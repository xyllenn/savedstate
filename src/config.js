import fs from 'node:fs';
import path from 'node:path';

export const VERSION = '1.0.0';

export const DEFAULT_CONFIG = Object.freeze({
  tokenLimit: 160000,
  rolloverRatio: 0.75,
  hardRolloverRatio: 0.88,
  errorCooldownMs: 15000,
  deadEndThreshold: 2,
  deadEndTtlHours: 24,
  maxArchiveRows: 50000,
  maxSkeletonFiles: 150,
  maxRolloversPerMinute: 3,
  guardEnvFiles: true,
  autoRollback: true,
  shieldEnabled: true,
  frozenPaths: [],
  ignorePatterns: ['^\\s*(?:Sponsored|Advertisement|Promoted)\\s*:']
});

function clampNumber(val, fallback, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function compileIgnorePatterns(patterns) {
  const list = Array.isArray(patterns) ? patterns : [];
  const compiled = [];
  for (const pat of list) {
    try {
      if (typeof pat === 'string' && pat.trim()) {
        compiled.push(new RegExp(pat, 'i'));
      } else if (pat && typeof pat === 'object' && typeof pat.pattern === 'string' && pat.pattern.trim()) {
        compiled.push(new RegExp(pat.pattern, typeof pat.flags === 'string' ? pat.flags : ''));
      }
    } catch {}
  }
  return compiled;
}

export function isLineIgnored(line, compiledPatterns) {
  if (!line || !Array.isArray(compiledPatterns) || compiledPatterns.length === 0) return false;
  for (const re of compiledPatterns) {
    if (!re) continue;
    re.lastIndex = 0;
    if (re.test(line)) return true;
  }
  return false;
}

export function normalizeConfig(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rolloverRatio = clampNumber(src.rolloverRatio, DEFAULT_CONFIG.rolloverRatio, 0.3, 0.95);
  const hardRolloverRatio = Math.max(rolloverRatio, clampNumber(src.hardRolloverRatio, DEFAULT_CONFIG.hardRolloverRatio, 0.35, 0.99));
  const ignorePatterns = Array.isArray(src.ignorePatterns)
    ? src.ignorePatterns
        .filter((p) => (typeof p === 'string' && p.trim()) || (p && typeof p === 'object' && typeof p.pattern === 'string' && p.pattern.trim()))
        .slice(0, 200)
    : [...DEFAULT_CONFIG.ignorePatterns];
  const frozenPaths = Array.isArray(src.frozenPaths)
    ? src.frozenPaths
        .filter((p) => typeof p === 'string' && p.trim())
        .map((p) => p.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, ''))
        .filter(Boolean)
        .slice(0, 200)
    : [...DEFAULT_CONFIG.frozenPaths];
  return {
    tokenLimit: Math.floor(clampNumber(src.tokenLimit, DEFAULT_CONFIG.tokenLimit, 4000, 2000000)),
    rolloverRatio,
    hardRolloverRatio,
    errorCooldownMs: Math.floor(clampNumber(src.errorCooldownMs, DEFAULT_CONFIG.errorCooldownMs, 0, 300000)),
    deadEndThreshold: Math.floor(clampNumber(src.deadEndThreshold, DEFAULT_CONFIG.deadEndThreshold, 2, 10)),
    deadEndTtlHours: Math.floor(clampNumber(src.deadEndTtlHours, DEFAULT_CONFIG.deadEndTtlHours, 1, 720)),
    maxArchiveRows: Math.floor(clampNumber(src.maxArchiveRows, DEFAULT_CONFIG.maxArchiveRows, 1000, 500000)),
    maxSkeletonFiles: Math.floor(clampNumber(src.maxSkeletonFiles, DEFAULT_CONFIG.maxSkeletonFiles, 10, 1000)),
    maxRolloversPerMinute: Math.floor(clampNumber(src.maxRolloversPerMinute, DEFAULT_CONFIG.maxRolloversPerMinute, 1, 20)),
    guardEnvFiles: typeof src.guardEnvFiles === 'boolean' ? src.guardEnvFiles : DEFAULT_CONFIG.guardEnvFiles,
    autoRollback: typeof src.autoRollback === 'boolean' ? src.autoRollback : DEFAULT_CONFIG.autoRollback,
    shieldEnabled: typeof src.shieldEnabled === 'boolean' ? src.shieldEnabled : DEFAULT_CONFIG.shieldEnabled,
    frozenPaths,
    ignorePatterns
  };
}

export function loadProjectConfig(root) {
  const cfgPath = path.join(path.resolve(root), '.savedstate', 'config.json');
  let parsed = {};
  if (fs.existsSync(cfgPath)) {
    try {
      parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    } catch {
      parsed = {};
    }
  }
  const merged = normalizeConfig(parsed);
  if (process.env.SAVEDSTATE_TOKEN_LIMIT) {
    merged.tokenLimit = Math.floor(clampNumber(process.env.SAVEDSTATE_TOKEN_LIMIT, merged.tokenLimit, 4000, 2000000));
  }
  if (process.env.SAVEDSTATE_ROLLOVER_RATIO) {
    merged.rolloverRatio = clampNumber(process.env.SAVEDSTATE_ROLLOVER_RATIO, merged.rolloverRatio, 0.3, 0.95);
  }
  return merged;
}

export function writeProjectConfig(root, partial) {
  const dir = path.join(path.resolve(root), '.savedstate');
  fs.mkdirSync(dir, { recursive: true });
  const cfgPath = path.join(dir, 'config.json');
  const current = loadProjectConfig(root);
  const next = normalizeConfig({ ...current, ...partial });
  const tmpPath = `${cfgPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, cfgPath);
  return next;
}

export function writeAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export function readRuntimeState(root) {
  const runtimePath = path.join(path.resolve(root), '.savedstate', 'runtime.json');
  if (!fs.existsSync(runtimePath)) return {};
  try {
    const data = JSON.parse(fs.readFileSync(runtimePath, 'utf8'));
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

export function updateRuntimeState(root, patch) {
  const runtimePath = path.join(path.resolve(root), '.savedstate', 'runtime.json');
  const current = readRuntimeState(root);
  const next = { ...current, ...patch, updatedAt: Date.now() };
  try {
    writeAtomic(runtimePath, `${JSON.stringify(next, null, 2)}\n`);
  } catch {}
  return next;
}
