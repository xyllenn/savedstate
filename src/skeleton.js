import fs from 'node:fs';
import path from 'node:path';
import { scrubText, isSensitiveEnvPath } from './scrub.js';

const IGNORE_DIRS = new Set([
  'node_modules',
  '.git',
  '.savedstate',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.svelte-kit',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
  'target',
  'vendor',
  '.idea',
  '.vscode'
]);

const CODE_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
  '.py', '.go', '.rs', '.java', '.kt', '.rb',
  '.php', '.c', '.h', '.cpp', '.hpp', '.cs', '.swift'
]);

const SYMBOL_PATTERNS = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/,
  /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:<[^>]*>)?\s*(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/,
  /^\s*(?:export\s+)?(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:public|private|protected|static|readonly|async|get|set|override|\s)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^)]*\)\s*(?::\s*[^{\n]+)?\s*\{/,
  /^\s*(?:async\s+)?def\s+([A-Za-z_][\w]*)\s*\(/,
  /^\s*class\s+([A-Za-z_][\w]*)\s*[:(<]/,
  /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_][\w]*)\s*(?:\[[^\]]*\])?\s*\(/,
  /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait)\s+([A-Za-z_][\w]*)/,
  /^\s*(?:public|private|protected|internal|final|static|suspend|\s)*(?:fun|func)\s+([A-Za-z_][\w]*)\s*\(/
];

const NON_METHOD_KEYWORDS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'with', 'return',
  'else', 'try', 'do', 'case', 'new', 'await', 'throw', 'sizeof'
]);

const SOURCE_DIRS = new Set(['src', 'lib', 'app', 'packages', 'cmd', 'internal']);

const MULTILINE_JS_METHOD = /^\s*(?:(?:public|private|protected|static|readonly|async|get|set|override)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^)]*\)\s*(?::\s*[^{;\n]+)?\s*\{/s;
const MULTILINE_JS_ARROW = /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*(?:async\s*)?(?:<[^>]*>)?\s*\([^)]*\)\s*(?::[^=\n]+)?=>/s;
const MULTILINE_JS_FUNC_EXPR = /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=\n]+)?=\s*(?:async\s+)?function\b[^(]*\([^)]*\)\s*(?::[^{;\n]+)?\s*\{/s;
const EXPORT_FROM = /^\s*export\s*\{([^}]*)\}\s*from\b/;
const MODULE_EXPORTS = /^\s*module\.exports\s*=\s*\{([^}]*)\}\s*;?\s*$/;
const MODULE_EXPORTS_PROP = /^\s*(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/;
const RUST_IMPL = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?impl(?:\s*<[^>]*>)?\s+(?:(?:[A-Za-z_][\w:]*)(?:\s*<[^>]*>)?\s+for\s+)?([A-Za-z_][\w]*)/;

function isLikelyBinary(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(512);
    const read = fs.readSync(fd, buf, 0, 512, 0);
    for (let i = 0; i < read; i++) {
      if (buf[i] === 0) return true;
    }
    return false;
  } catch {
    return true;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

export function resolveInsideRoot(root, relFile, options = {}) {
  if (typeof relFile !== 'string' || !relFile.trim()) {
    return { error: 'Invalid file path' };
  }
  let rootReal;
  try {
    rootReal = fs.realpathSync(path.resolve(root));
  } catch {
    return { error: 'Workspace root does not exist' };
  }

  const candidate = path.resolve(rootReal, relFile);
  const preRel = path.relative(rootReal, candidate);
  if (!preRel || preRel.startsWith('..') || path.isAbsolute(preRel)) {
    return { error: `Access denied outside workspace: ${relFile}` };
  }

  if (options.blockSecrets && isSensitiveEnvPath(candidate)) {
    return { error: `Sensitive secret file blocked by policy: ${relFile}` };
  }

  if (!fs.existsSync(candidate)) {
    return { error: `File not found inside workspace: ${relFile}` };
  }

  let targetReal;
  try {
    targetReal = fs.realpathSync(candidate);
    const stat = fs.statSync(targetReal);
    if (!stat.isFile()) {
      return { error: `Not a regular file: ${relFile}` };
    }
  } catch {
    return { error: `Cannot read file: ${relFile}` };
  }

  const realRel = path.relative(rootReal, targetReal);
  if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) {
    return { error: `Symlink escape blocked: ${relFile}` };
  }

  if (options.blockSecrets && isSensitiveEnvPath(targetReal)) {
    return { error: `Sensitive secret file blocked by policy: ${relFile}` };
  }

  return { full: targetReal, rel: realRel };
}

function walkFiles(dir, rootReal, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }

  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!IGNORE_DIRS.has(entry.name)) {
        walkFiles(full, rootReal, out);
      }
    } else if (entry.isFile() && CODE_EXTS.has(path.extname(entry.name).toLowerCase())) {
      try {
        const real = fs.realpathSync(full);
        const rel = path.relative(rootReal, real);
        if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
        if (isSensitiveEnvPath(real)) continue;
        const stat = fs.statSync(real);
        if (stat.size <= 250000 && !isLikelyBinary(real)) out.push(real);
      } catch {}
    }
  }
  return out;
}

function parseNameList(inner) {
  const names = [];
  for (const part of String(inner || '').split(',')) {
    const p = part.trim();
    if (!p) continue;
    const m = p.match(/([A-Za-z_$][\w$]*)(?:\s+as\s+([A-Za-z_$][\w$]*))?$/);
    if (m) names.push(m[2] || m[1]);
  }
  return names;
}

function matchSymbolNames(line, lines = null, index = -1) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('#') || trimmed.startsWith('/*')) {
    return [];
  }
  const implMatch = line.match(RUST_IMPL);
  if (implMatch && implMatch[1] && !NON_METHOD_KEYWORDS.has(implMatch[1])) {
    return [`impl ${implMatch[1]}`];
  }
  const exportFrom = line.match(EXPORT_FROM);
  if (exportFrom) {
    const names = parseNameList(exportFrom[1]);
    if (names.length) return names;
  }
  const moduleBrace = line.match(MODULE_EXPORTS);
  if (moduleBrace) {
    const names = parseNameList(moduleBrace[1]);
    if (names.length) return names;
  }
  const moduleProp = line.match(MODULE_EXPORTS_PROP);
  if (moduleProp && moduleProp[1]) return [moduleProp[1]];
  for (const regex of SYMBOL_PATTERNS) {
    const match = line.match(regex);
    if (match && match[1] && !NON_METHOD_KEYWORDS.has(match[1])) {
      return [match[1]];
    }
  }
  if (lines && index >= 0 && index < lines.length) {
    const windowText = lines.slice(index, Math.min(lines.length, index + 5)).join('\n');
    for (const regex of [MULTILINE_JS_ARROW, MULTILINE_JS_FUNC_EXPR, MULTILINE_JS_METHOD]) {
      const match = windowText.match(regex);
      if (match && match[1] && !NON_METHOD_KEYWORDS.has(match[1])) {
        return [match[1]];
      }
    }
  }
  return [];
}

function matchSymbolName(line, lines = null, index = -1) {
  const names = matchSymbolNames(line, lines, index);
  return names.length ? names[0] : null;
}

export function buildSkeleton(root, maxFiles = 150) {
  let rootReal;
  try {
    rootReal = fs.realpathSync(path.resolve(root));
  } catch {
    return { text: '', totalFiles: 0, shownFiles: 0, truncated: false };
  }

  const relOf = (full) => path.relative(rootReal, full).split(path.sep).join('/');
  const allFiles = walkFiles(rootReal, rootReal).sort((a, b) => {
    const ra = relOf(a);
    const rb = relOf(b);
    const pa = SOURCE_DIRS.has(ra.split('/')[0]) ? 0 : 1;
    const pb = SOURCE_DIRS.has(rb.split('/')[0]) ? 0 : 1;
    if (pa !== pb) return pa - pb;
    return ra < rb ? -1 : ra > rb ? 1 : 0;
  });
  const limited = allFiles.slice(0, maxFiles);
  const lines = [];

  for (const full of limited) {
    let raw;
    try {
      raw = fs.readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    const rel = path.relative(rootReal, full);
    const content = raw.split(/\r?\n/);
    const symbols = [];

    for (let i = 0; i < content.length; i++) {
      const syms = matchSymbolNames(content[i], content, i);
      for (const sym of syms) symbols.push(`${sym}:${i + 1}`);
    }
    if (symbols.length > 0) {
      lines.push(`${rel} -> ${symbols.join(', ')}`);
    }
  }

  const truncated = allFiles.length > maxFiles;
  if (truncated) {
    lines.push(`[WARNING SKELETON_TRUNCATED: showing ${limited.length} of ${allFiles.length} code files; raise maxSkeletonFiles to see more]`);
  }

  return {
    text: scrubText(lines.join('\n')),
    totalFiles: allFiles.length,
    shownFiles: limited.length,
    truncated
  };
}

function updateTripleQuoteState(line, current) {
  let state = current;
  let i = 0;
  while (i < line.length - 2) {
    if (state) {
      const idx = line.indexOf(state, i);
      if (idx === -1) break;
      state = null;
      i = idx + 3;
    } else {
      const a = line.indexOf("'''", i);
      const b = line.indexOf('"""', i);
      if (a === -1 && b === -1) break;
      let idx;
      let delim;
      if (a === -1) {
        idx = b;
        delim = '"""';
      } else if (b === -1) {
        idx = a;
        delim = "'''";
      } else if (a < b) {
        idx = a;
        delim = "'''";
      } else {
        idx = b;
        delim = '"""';
      }
      state = delim;
      i = idx + 3;
    }
  }
  return state;
}

function scanPythonBlock(lines, startIdx) {
  let begin = startIdx;
  while (begin > 0 && lines[begin - 1].trim().startsWith('@')) {
    begin--;
  }
  const baseIndent = lines[startIdx].match(/^\s*/)[0].length;
  const maxEnd = Math.min(lines.length, startIdx + 160);
  let end = startIdx + 1;
  let tripleState = null;
  while (end < maxEnd) {
    const line = lines[end];
    const trimmed = line.trim();
    if (!tripleState && trimmed !== '' && !trimmed.startsWith('#')) {
      const indent = line.match(/^\s*/)[0].length;
      if (indent <= baseIndent) break;
    }
    tripleState = updateTripleQuoteState(line, tripleState);
    end++;
  }
  while (end > begin + 1 && lines[end - 1].trim() === '') {
    end--;
  }
  return { start: begin + 1, end, text: lines.slice(begin, end).join('\n') };
}

function canStartRegex(prevNonSpace) {
  return (
    prevNonSpace === '' ||
    prevNonSpace === '(' ||
    prevNonSpace === '[' ||
    prevNonSpace === '{' ||
    prevNonSpace === '=' ||
    prevNonSpace === ',' ||
    prevNonSpace === ':' ||
    prevNonSpace === ';' ||
    prevNonSpace === '!' ||
    prevNonSpace === '&' ||
    prevNonSpace === '|' ||
    prevNonSpace === '?' ||
    prevNonSpace === '+' ||
    prevNonSpace === '-' ||
    prevNonSpace === '*' ||
    prevNonSpace === '%'
  );
}

function scanBraceBlock(lines, startIdx) {
  let begin = startIdx;
  while (begin > 0 && lines[begin - 1].trim().startsWith('@')) {
    begin--;
  }

  const maxEnd = Math.min(lines.length, startIdx + 160);
  let depth = 0;
  let seenOpen = false;
  let inSingle = false;
  let inDouble = false;
  let inBlockComment = false;
  let templateDepth = 0;
  const templateExprBraces = [];
  let end = startIdx;

  while (end < maxEnd) {
    const line = lines[end];
    let escaped = false;
    let inRegex = false;
    let inRegexClass = false;
    let prevNonSpace = '';

    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      const next = line[i + 1] || '';

      if (inBlockComment) {
        if (ch === '*' && next === '/') {
          inBlockComment = false;
          i++;
        }
        continue;
      }

      if (inSingle) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === "'") inSingle = false;
        continue;
      }

      if (inDouble) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inDouble = false;
        continue;
      }

      if (inRegex) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '[') inRegexClass = true;
        else if (ch === ']') inRegexClass = false;
        else if (ch === '/' && !inRegexClass) inRegex = false;
        continue;
      }

      if (templateDepth > 0 && templateExprBraces[templateDepth - 1] === -1) {
        if (escaped) {
          escaped = false;
          continue;
        }
        if (ch === '\\') {
          escaped = true;
          continue;
        }
        if (ch === '$' && next === '{') {
          templateExprBraces[templateDepth - 1] = 1;
          i++;
          prevNonSpace = '{';
          continue;
        }
        if (ch === '`') {
          templateExprBraces.pop();
          templateDepth--;
          prevNonSpace = '`';
        }
        continue;
      }

      if (ch === '/' && next === '/') {
        break;
      }
      if (ch === '/' && next === '*') {
        inBlockComment = true;
        i++;
        continue;
      }
      if (ch === "'") {
        inSingle = true;
        prevNonSpace = "'";
        continue;
      }
      if (ch === '"') {
        inDouble = true;
        prevNonSpace = '"';
        continue;
      }
      if (ch === '`') {
        templateDepth++;
        templateExprBraces.push(-1);
        prevNonSpace = '`';
        continue;
      }
      if (ch === '/' && canStartRegex(prevNonSpace)) {
        inRegex = true;
        inRegexClass = false;
        prevNonSpace = '/';
        continue;
      }

      if (templateDepth > 0 && templateExprBraces[templateDepth - 1] > 0) {
        if (ch === '{') {
          templateExprBraces[templateDepth - 1]++;
        } else if (ch === '}') {
          templateExprBraces[templateDepth - 1]--;
          if (templateExprBraces[templateDepth - 1] === 0) {
            templateExprBraces[templateDepth - 1] = -1;
          }
        }
        if (!/\s/.test(ch)) prevNonSpace = ch;
        continue;
      }

      if (ch === '{') {
        depth++;
        seenOpen = true;
      } else if (ch === '}') {
        depth--;
      }

      if (!/\s/.test(ch)) prevNonSpace = ch;
    }

    end++;
    if (seenOpen && depth <= 0) break;
    if (!seenOpen && !inBlockComment && templateDepth === 0 && line.trim().endsWith(';')) break;
  }

  return { start: begin + 1, end, text: lines.slice(begin, end).join('\n') };
}

function getBlastRadius(rootReal, symbolName, skipRel, limit = 25) {
  const escaped = symbolName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const matcher = new RegExp(`\\b${escaped}\\b`);
  const files = walkFiles(rootReal, rootReal);
  const refs = [];
  let totalHits = 0;

  for (const full of files) {
    const rel = path.relative(rootReal, full);
    if (rel === skipRel) continue;
    let lines;
    try {
      lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
    } catch {
      continue;
    }

    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*') || trimmed.startsWith('#')) {
        continue;
      }
      if (matcher.test(lines[i])) {
        totalHits++;
        if (refs.length < limit) {
          refs.push(`${rel}:${i + 1} | ${scrubText(trimmed).slice(0, 140)}`);
        }
      }
    }
  }

  return { totalHits, refs, truncated: totalHits > limit };
}

export function faultSymbol(root, relFile, symbolName, options = {}) {
  if (typeof symbolName !== 'string' || !symbolName.trim()) {
    return { error: 'Invalid symbol name' };
  }

  const resolved = resolveInsideRoot(root, relFile, { blockSecrets: options.guardEnvFiles !== false });
  if (resolved.error) return { error: resolved.error };

  if (isLikelyBinary(resolved.full)) {
    return { error: `Binary file cannot be faulted: ${resolved.rel}` };
  }

  let lines;
  try {
    lines = fs.readFileSync(resolved.full, 'utf8').split(/\r?\n/);
  } catch {
    return { error: `Failed to read file: ${relFile}` };
  }

  const cleanSym = symbolName.trim();
  const escaped = cleanSym.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const targetRegex = new RegExp(`\\b${escaped}\\b`);

  let startIdx = -1;
  const availableSymbols = [];
  for (let i = 0; i < lines.length; i++) {
    const founds = matchSymbolNames(lines[i], lines, i);
    for (const found of founds) {
      availableSymbols.push(`${found}:${i + 1}`);
      if (startIdx === -1 && found === cleanSym) {
        startIdx = i;
      }
    }
  }
  if (startIdx === -1) {
    startIdx = lines.findIndex((line) => targetRegex.test(line));
  }
  if (startIdx === -1) {
    const hint = availableSymbols.length ? ` Available symbols: ${availableSymbols.slice(0, 20).join(', ')}` : '';
    return { error: `Symbol ${cleanSym} not found in ${resolved.rel}.${hint}` };
  }

  const isPython = path.extname(resolved.full).toLowerCase() === '.py';
  const slice = isPython ? scanPythonBlock(lines, startIdx) : scanBraceBlock(lines, startIdx);
  const rootReal = fs.realpathSync(path.resolve(root));
  const blast = getBlastRadius(rootReal, cleanSym, resolved.rel);

  return {
    file: resolved.rel,
    symbol: cleanSym,
    lines: `${slice.start}-${slice.end}`,
    code: scrubText(slice.text),
    blastRadius: blast.refs,
    blastTotalHits: blast.totalHits,
    blastTruncated: blast.truncated
  };
}
