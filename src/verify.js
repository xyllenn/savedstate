import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { hashFile } from './store.js';
import { scrubText, stripAnsi } from './scrub.js';
import { captureBaseline } from './checkpoint.js';

const DIR_SENTINEL = 'DIR';
const GLOB_SENTINEL = 'GLOB';
const IGNORE_DIRS = new Set(['node_modules', '.git', '.savedstate']);

export function globToRegExp(pattern) {
  let out = '^';
  const p = String(pattern).replace(/\\/g, '/');
  for (let i = 0; i < p.length; i++) {
    const ch = p[i];
    if (ch === '*') {
      if (p[i + 1] === '*') {
        if (p[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if (ch === '[') {
      const end = p.indexOf(']', i + 1);
      if (end !== -1) {
        out += p.slice(i, end + 1);
        i = end;
      } else {
        out += '\\[';
      }
    } else if ('.+^${}()|\\'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return new RegExp(`${out}$`);
}

function resolveLockPath(rootReal, relFile) {
  const candidate = path.resolve(rootReal, relFile);
  const preRel = path.relative(rootReal, candidate);
  if (!preRel || preRel.startsWith('..') || path.isAbsolute(preRel)) {
    throw new Error(`Access denied outside workspace: ${relFile}`);
  }
  if (!fs.existsSync(candidate)) {
    throw new Error(`Locked path not found inside workspace: ${relFile}`);
  }
  const real = fs.realpathSync(candidate);
  const realRel = path.relative(rootReal, real);
  if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) {
    throw new Error(`Symlink escape blocked: ${relFile}`);
  }
  return { full: real, rel: realRel.split(path.sep).join('/') };
}

function walkFiles(dir, rootReal, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (IGNORE_DIRS.has(entry.name)) continue;
      walkFiles(full, rootReal, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
}

function listRepoFiles(rootReal) {
  const files = [];
  walkFiles(rootReal, rootReal, files);
  return files;
}

function isGlobInput(input) {
  return /[*?[]/.test(input);
}

function addFileToMap(map, rootReal, absPath) {
  const real = fs.realpathSync(absPath);
  const rel = path.relative(rootReal, real);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return;
  const relPosix = rel.split(path.sep).join('/');
  const digest = hashFile(real);
  if (digest) map[relPosix] = digest;
}

function expandLockInputs(rootReal, inputs) {
  const map = {};
  const repoFiles = listRepoFiles(rootReal);
  for (const raw of inputs) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const input = raw.trim();
    if (isGlobInput(input)) {
      const normalized = input.replace(/\\/g, '/').replace(/^\.\//, '');
      const matcher = globToRegExp(normalized);
      map[`glob:${normalized}`] = GLOB_SENTINEL;
      for (const full of repoFiles) {
        const rel = path.relative(rootReal, full).split(path.sep).join('/');
        if (matcher.test(rel)) addFileToMap(map, rootReal, full);
      }
      continue;
    }
    const resolved = resolveLockPath(rootReal, input);
    const stat = fs.statSync(resolved.full);
    if (stat.isDirectory()) {
      map[`${resolved.rel}/`] = DIR_SENTINEL;
      const files = [];
      walkFiles(resolved.full, rootReal, files);
      for (const full of files) addFileToMap(map, rootReal, full);
    } else {
      addFileToMap(map, rootReal, resolved.full);
    }
  }
  return map;
}

function getAutoLockTargets(rootReal) {
  const targets = [];
  const addIfFile = (rel) => {
    try {
      if (fs.statSync(path.join(rootReal, rel)).isFile()) targets.push(rel);
    } catch {}
  };
  addIfFile('package.json');
  addIfFile('pytest.ini');
  addIfFile('pyproject.toml');
  try {
    for (const entry of fs.readdirSync(rootReal, { withFileTypes: true })) {
      if (entry.isFile() && (/^vitest\.config\./.test(entry.name) || /^jest\.config\./.test(entry.name))) {
        targets.push(entry.name);
      }
    }
  } catch {}
  return targets;
}

export function lockVerifyCommand(store, root, command, lockedFiles = [], options = {}) {
  const rootReal = fs.realpathSync(path.resolve(root));
  const inputs = lockedFiles.filter((f) => typeof f === 'string' && f.trim() && f !== '--exact');
  if (!options.exact) {
    for (const auto of getAutoLockTargets(rootReal)) {
      if (!inputs.includes(auto)) inputs.push(auto);
    }
  }
  const map = expandLockInputs(rootReal, inputs);
  return store.setVerifyCheck(command, map);
}

export function isLockedVerifyFile(store, root, targetPath) {
  const cfg = store.getVerifyCheck();
  if (!cfg || !cfg.lockedFiles) return false;
  if (!targetPath) return false;
  const rootResolved = path.resolve(root);
  const rel = path.relative(rootResolved, path.resolve(rootResolved, targetPath)).split(path.sep).join('/');
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  for (const [key, val] of Object.entries(cfg.lockedFiles)) {
    if (key === rel) return true;
    if (val === DIR_SENTINEL && key.endsWith('/') && rel.startsWith(key)) return true;
    if (val === GLOB_SENTINEL && key.startsWith('glob:')) {
      try {
        if (globToRegExp(key.slice(5)).test(rel)) return true;
      } catch {}
    }
  }
  return false;
}

export function runLockedVerify(store, root) {
  const cfg = store.getVerifyCheck();
  if (!cfg) {
    return {
      ok: false,
      unconfigured: true,
      output: 'No locked verification command configured. Human must run: savedstate lock-check "<command>" [testFile...]'
    };
  }

  const rootReal = fs.realpathSync(path.resolve(root));
  const changedFiles = [];
  for (const [rel, expectedHash] of Object.entries(cfg.lockedFiles || {})) {
    if (expectedHash === DIR_SENTINEL || expectedHash === GLOB_SENTINEL) continue;
    const currentHash = hashFile(path.join(rootReal, rel));
    if (!currentHash || currentHash !== expectedHash) {
      changedFiles.push(rel);
    }
  }

  const addedFiles = [];
  for (const [key, val] of Object.entries(cfg.lockedFiles || {})) {
    if (val === DIR_SENTINEL && key.endsWith('/')) {
      const dirFull = path.join(rootReal, key);
      const files = [];
      walkFiles(dirFull, rootReal, files);
      for (const full of files) {
        const rel = path.relative(rootReal, full).split(path.sep).join('/');
        if (!Object.prototype.hasOwnProperty.call(cfg.lockedFiles, rel)) addedFiles.push(rel);
      }
    } else if (val === GLOB_SENTINEL && key.startsWith('glob:')) {
      let matcher;
      try {
        matcher = globToRegExp(key.slice(5));
      } catch {
        continue;
      }
      for (const full of listRepoFiles(rootReal)) {
        const rel = path.relative(rootReal, full).split(path.sep).join('/');
        if (matcher.test(rel) && !Object.prototype.hasOwnProperty.call(cfg.lockedFiles, rel)) addedFiles.push(rel);
      }
    }
  }
  const addedUnique = [...new Set(addedFiles)];

  if (changedFiles.length > 0 || addedUnique.length > 0) {
    const allTainted = [...changedFiles, ...addedUnique];
    store.logHeartbeat('verify_tamper', allTainted.join(','));
    const parts = [];
    if (changedFiles.length > 0) parts.push(`modified: ${changedFiles.join(', ')}`);
    if (addedUnique.length > 0) parts.push(`newly added: ${addedUnique.join(', ')}`);
    return {
      ok: false,
      tampered: true,
      changedFiles: allTainted,
      addedFiles: addedUnique,
      output: `TAMPER_DETECTED: Locked verification path(s) changed outside human control (${parts.join('; ')})`
    };
  }

  const res = spawnSync(cfg.command, {
    cwd: root,
    shell: true,
    encoding: 'utf8',
    timeout: 60000,
    maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, CI: '1' }
  });

  const combined = scrubText(stripAnsi(`${res.stdout || ''}\n${res.stderr || ''}`)).trim().slice(-4000);
  if (res.error) {
    return {
      ok: false,
      exitCode: -1,
      output: `VERIFY_EXEC_ERROR: ${res.error.message}\n${combined}`.trim()
    };
  }

  if (res.status === 0) {
    store.markVerifyPassed();
    store.clearDeadEnds();
    captureBaseline(root);
    store.logHeartbeat('verify_pass', cfg.command);
    return {
      ok: true,
      exitCode: 0,
      output: combined || 'VERIFY_PASSED'
    };
  }

  store.logHeartbeat('verify_fail', `exit=${res.status}`);
  return {
    ok: false,
    exitCode: res.status ?? 1,
    output: combined || `Verification failed with exit code ${res.status}`
  };
}
