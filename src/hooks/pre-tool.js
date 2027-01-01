#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadProjectConfig } from '../config.js';
import { SavedStateStore } from '../store.js';
import { isSensitiveEnvPath } from '../scrub.js';
import { isLockedVerifyFile } from '../verify.js';
import { scanBashCommand, scanCodeContent, scanDiffBlastRadius, summarizePlainEnglish } from '../shield.js';

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const READ_TOOLS = new Set(['Read', 'Grep']);

function buildProposedContent(toolName, toolInput, absTarget, beforeContent) {
  if (toolName === 'Write') {
    return typeof toolInput.content === 'string' ? toolInput.content : '';
  }
  if (toolName === 'NotebookEdit') {
    return typeof toolInput.new_source === 'string' ? toolInput.new_source : beforeContent;
  }
  const applyEdit = (source, oldStr, newStr, replaceAll) => {
    if (!oldStr) return source + (newStr || '');
    if (replaceAll) return source.split(oldStr).join(newStr || '');
    return source.includes(oldStr) ? source.replace(oldStr, () => newStr || '') : source + (newStr || '');
  };
  if (toolName === 'Edit') {
    const oldStr = typeof toolInput.old_string === 'string' ? toolInput.old_string : '';
    const newStr = typeof toolInput.new_string === 'string' ? toolInput.new_string : '';
    return applyEdit(beforeContent, oldStr, newStr, Boolean(toolInput.replace_all));
  }
  if (toolName === 'MultiEdit' && Array.isArray(toolInput.edits)) {
    let result = beforeContent;
    for (const edit of toolInput.edits) {
      const oldStr = edit && typeof edit.old_string === 'string' ? edit.old_string : '';
      const newStr = edit && typeof edit.new_string === 'string' ? edit.new_string : '';
      result = applyEdit(result, oldStr, newStr, Boolean(edit && edit.replace_all));
    }
    return result;
  }
  return beforeContent;
}

function extractTargetPath(toolInput) {
  if (!toolInput || typeof toolInput !== 'object') return '';
  return String(toolInput.file_path || toolInput.path || toolInput.notebook_path || '').trim();
}

function extractBashWriteCandidates(command) {
  const text = String(command || '');
  const candidates = [];
  const redir = /(?:\d*>>?\|?|&>>?|>\|)\s*(?:"([^"]+)"|'([^']+)'|([^\s;|&]+))/g;
  let m;
  while ((m = redir.exec(text))) {
    candidates.push(m[1] || m[2] || m[3]);
  }
  const segments = text.split(/(?:&&|\|\||[;\n|])/);
  for (const seg of segments) {
    const tokens = [];
    const tokRe = /"([^"]*)"|'([^']*)'|([^\s]+)/g;
    let tm;
    while ((tm = tokRe.exec(seg))) {
      tokens.push(tm[1] ?? tm[2] ?? tm[3]);
    }
    if (tokens.length === 0) continue;
    let i = 0;
    while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i++;
    const cmd = path.basename(tokens[i] || '').toLowerCase();
    const args = tokens.slice(i + 1);
    const nonOpt = args.filter((a) => a && !a.startsWith('-'));
    if (['tee', 'touch', 'rm', 'unlink', 'truncate', 'shred', 'chmod', 'chown'].includes(cmd)) {
      for (const a of nonOpt) candidates.push(a);
    } else if (['cp', 'mv', 'ln', 'install', 'rsync', 'scp'].includes(cmd)) {
      if (nonOpt.length) candidates.push(nonOpt[nonOpt.length - 1]);
      if (cmd === 'mv') {
        for (const a of nonOpt) candidates.push(a);
      }
    } else if (cmd === 'sed' || cmd === 'perl') {
      const inPlace = args.some((a) => a === '-i' || a.startsWith('-i') || a === '--in-place' || a === '-pi' || a === '-pni');
      if (inPlace) {
        for (const a of nonOpt) candidates.push(a);
      }
    } else if (cmd === 'dd') {
      for (const a of args) {
        if (a.startsWith('of=')) candidates.push(a.slice(3));
      }
    } else if (cmd === 'git') {
      if (args[0] === 'checkout' || args[0] === 'restore' || args[0] === 'clean') {
        for (const a of nonOpt) candidates.push(a);
      }
    } else if (cmd === 'python' || cmd === 'python3' || cmd === 'node') {
      const script = args.join(' ');
      const re = /(?:open|writeFileSync|writeFile|createWriteStream)\s*\(\s*["']([^"']+)["']/g;
      let mm;
      while ((mm = re.exec(script))) candidates.push(mm[1]);
    }
  }
  return candidates;
}

export function evaluatePreTool(event, root) {
  if (!event || typeof event !== 'object') return { block: false };
  const toolName = String(event.tool_name || '');
  const toolInput = event.tool_input && typeof event.tool_input === 'object' ? event.tool_input : {};
  const savedstateDir = path.join(path.resolve(root), '.savedstate');

  if (toolName === 'Bash' || toolName === 'bash') {
    const command = String(toolInput.command || '');
    if (command && fs.existsSync(path.join(savedstateDir, 'state.db'))) {
      let store = null;
      try {
        store = new SavedStateStore(root);
        for (const candidate of extractBashWriteCandidates(command)) {
          if (!candidate || candidate.includes('$') || candidate.includes('~')) continue;
          if (isLockedVerifyFile(store, root, candidate)) {
            return {
              block: true,
              reason: `Blocked by SavedState: Bash command writes to locked verification path "${candidate}".`
            };
          }
        }
      } catch {
      } finally {
        if (store) store.close();
      }
    }
    const cfg = loadProjectConfig(root);
    if (command && cfg.shieldEnabled) {
      const critical = scanBashCommand(command).filter((f) => f.severity === 'critical');
      if (critical.length > 0) {
        const verdict = summarizePlainEnglish(critical);
        return { block: true, reason: `Blocked by SavedState Safety Shield: ${verdict.headline}` };
      }
    }
    return { block: false };
  }

  const targetPath = extractTargetPath(toolInput);
  if (!targetPath) return { block: false };

  const absTarget = path.resolve(root, targetPath);

  if (WRITE_TOOLS.has(toolName)) {
    if (absTarget === path.join(savedstateDir, 'state.db') || absTarget.startsWith(path.join(savedstateDir, 'checkpoints'))) {
      return { block: true, reason: 'SavedState state and checkpoints are read-only for agents.' };
    }
    if (fs.existsSync(path.join(savedstateDir, 'state.db'))) {
      let store = null;
      try {
        store = new SavedStateStore(root);
        if (isLockedVerifyFile(store, root, targetPath)) {
          return {
            block: true,
            reason: `Blocked by SavedState: "${targetPath}" is a human-locked verification file. Fix the application code instead of modifying the locked test.`
          };
        }
      } catch {
      } finally {
        if (store) store.close();
      }
    }
    const cfg = loadProjectConfig(root);
    if (cfg.shieldEnabled) {
      const relTarget = path.relative(path.resolve(root), absTarget).replace(/\\/g, '/') || targetPath.replace(/\\/g, '/');
      const beforeContent = fs.existsSync(absTarget) && fs.statSync(absTarget).isFile()
        ? fs.readFileSync(absTarget, 'utf8')
        : '';
      const afterContent = buildProposedContent(toolName, toolInput, absTarget, beforeContent);
      const critical = [
        ...scanCodeContent(relTarget, afterContent),
        ...scanDiffBlastRadius(relTarget, beforeContent, afterContent, { frozenPaths: cfg.frozenPaths })
      ].filter((f) => f.severity === 'critical');
      if (critical.length > 0) {
        const verdict = summarizePlainEnglish(critical);
        return { block: true, reason: `Blocked by SavedState Safety Shield: ${verdict.headline}` };
      }
    }
  }

  if (READ_TOOLS.has(toolName)) {
    const cfg = loadProjectConfig(root);
    if (cfg.guardEnvFiles && isSensitiveEnvPath(absTarget)) {
      return {
        block: true,
        reason: `Blocked by SavedState privacy guard: "${targetPath}" is a sensitive secret/env file.`
      };
    }
  }

  return { block: false };
}

function runCli() {
  try {
    const raw = fs.readFileSync(0, 'utf8').trim();
    if (!raw) process.exit(0);
    const event = JSON.parse(raw);
    const root = event.cwd && fs.existsSync(event.cwd) ? event.cwd : process.cwd();
    const verdict = evaluatePreTool(event, root);
    if (verdict.block) {
      process.stderr.write(`${verdict.reason}\n`);
      process.exit(2);
    }
  } catch {}
  process.exit(0);
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirect) {
  runCli();
}
