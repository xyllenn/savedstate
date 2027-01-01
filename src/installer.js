import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { VERSION, writeProjectConfig } from './config.js';
import { SavedStateStore } from './store.js';
import { captureBaseline } from './checkpoint.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.join(__dirname, 'cli.js');
const HOOKS_DIR = path.join(__dirname, 'hooks');
const HOOK_SESSION_START = path.join(HOOKS_DIR, 'session-start.js');
const HOOK_PRE_TOOL = path.join(HOOKS_DIR, 'pre-tool.js');
const HOOK_TELEMETRY = path.join(HOOKS_DIR, 'telemetry.js');
const HOOK_PRE_COMPACT = path.join(HOOKS_DIR, 'pre-compact.js');

export function readJsonStrict(filePath) {
  if (!fs.existsSync(filePath)) return { ok: true, existed: false, data: {} };
  const raw = fs.readFileSync(filePath, 'utf8');
  if (!raw.trim()) return { ok: true, existed: true, data: {} };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, existed: true, error: 'Root JSON value must be an object' };
    }
    return { ok: true, existed: true, data: parsed };
  } catch (err) {
    return { ok: false, existed: true, error: err.message };
  }
}

export function patchJsonFileSafe(filePath, mutateFn) {
  const read = readJsonStrict(filePath);
  if (!read.ok) {
    return { ok: false, skipped: true, reason: read.error };
  }

  const next = mutateFn(read.data);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });

  if (read.existed) {
    fs.copyFileSync(filePath, `${filePath}.savedstate.bak`);
  }

  const tmpPath = `${filePath}.savedstate.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, filePath);
  return { ok: true, existed: read.existed };
}

function escapeTomlString(str) {
  return JSON.stringify(String(str));
}

export function upsertCodexTomlMcp(content, nodeBin, cliPath) {
  const block = [
    '[mcp_servers.savedstate]',
    `command = ${escapeTomlString(nodeBin)}`,
    `args = [${escapeTomlString(cliPath)}, "mcp"]`
  ].join('\n');

  const lines = String(content || '').split(/\r?\n/);
  const out = [];
  let inSection = false;
  let replaced = false;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed === '[mcp_servers.savedstate]') {
      inSection = true;
      if (!replaced) {
        out.push(block);
        replaced = true;
      }
      continue;
    }
    if (inSection && /^\[/.test(trimmed)) {
      inSection = false;
    }
    if (!inSection) {
      out.push(lines[i]);
    }
  }

  if (!replaced) {
    while (out.length > 0 && out[out.length - 1].trim() === '') out.pop();
    if (out.length > 0) out.push('');
    out.push(block);
  }

  return `${out.join('\n').replace(/\n+$/, '')}\n`;
}

export function removeCodexTomlMcp(content) {
  const lines = String(content || '').split(/\r?\n/);
  const out = [];
  let inSection = false;
  let removed = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === '[mcp_servers.savedstate]') {
      inSection = true;
      removed = true;
      continue;
    }
    if (inSection && /^\[/.test(trimmed)) {
      inSection = false;
    }
    if (!inSection) {
      out.push(line);
    }
  }

  return { removed, text: `${out.join('\n').replace(/\n+$/, '')}\n` };
}

export function patchCodexTomlSafe(filePath, nodeBin, cliPath) {
  const existed = fs.existsSync(filePath);
  const raw = existed ? fs.readFileSync(filePath, 'utf8') : '';
  const next = upsertCodexTomlMcp(raw, nodeBin, cliPath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (existed) {
    fs.copyFileSync(filePath, `${filePath}.savedstate.bak`);
  }
  const tmpPath = `${filePath}.savedstate.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, next, 'utf8');
  fs.renameSync(tmpPath, filePath);
  return { ok: true, existed };
}

function attachHookEvent(settingsObj, eventName, marker, cmdStr, matcher = null) {
  settingsObj.hooks = settingsObj.hooks && typeof settingsObj.hooks === 'object' ? settingsObj.hooks : {};
  const list = Array.isArray(settingsObj.hooks[eventName]) ? settingsObj.hooks[eventName] : [];
  const filtered = list.filter((entry) =>
    !(entry && Array.isArray(entry.hooks) && entry.hooks.some((h) => h && typeof h.command === 'string' && h.command.includes(marker)))
  );
  const entry = matcher ? { matcher, hooks: [{ type: 'command', command: cmdStr }] } : { hooks: [{ type: 'command', command: cmdStr }] };
  filtered.push(entry);
  settingsObj.hooks[eventName] = filtered;
}

function detachSavedStateHooks(settingsObj) {
  if (!settingsObj || !settingsObj.hooks || typeof settingsObj.hooks !== 'object') return false;
  let changed = false;
  for (const eventName of Object.keys(settingsObj.hooks)) {
    const list = settingsObj.hooks[eventName];
    if (!Array.isArray(list)) continue;
    const kept = list.filter((entry) =>
      !(entry && Array.isArray(entry.hooks) && entry.hooks.some((h) => h && typeof h.command === 'string' && h.command.includes('savedstate')))
    );
    if (kept.length !== list.length) {
      changed = true;
      settingsObj.hooks[eventName] = kept;
    }
  }
  return changed;
}

async function askConsent(question) {
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const ans = await rl.question(`${question} [y/N]: `);
    return /^y(?:es)?$/i.test(ans.trim());
  } finally {
    rl.close();
  }
}

export async function runInit(root, flags = []) {
  const store = new SavedStateStore(root);
  const nodeBin = process.execPath;
  const home = os.homedir();
  const autoYes = flags.includes('--yes') || flags.includes('-y');
  const localOnly = flags.includes('--local-only');
  const updated = [];
  const skipped = [];

  writeProjectConfig(root, {});

  const mcpEntry = {
    command: nodeBin,
    args: [CLI_PATH, 'mcp']
  };

  const projectMcpPath = path.join(root, '.mcp.json');
  const projectRes = patchJsonFileSafe(projectMcpPath, (data) => {
    data.mcpServers = data.mcpServers && typeof data.mcpServers === 'object' ? data.mcpServers : {};
    data.mcpServers.savedstate = mcpEntry;
    return data;
  });
  if (projectRes.ok) updated.push(projectMcpPath);
  else skipped.push({ file: projectMcpPath, reason: projectRes.reason });

  const agentsDir = path.join(root, '.agents');
  const agentsRequested = flags.includes('--agents');
  if (agentsRequested || fs.existsSync(agentsDir)) {
    const agentsMcpPath = path.join(agentsDir, 'mcp.json');
    const agentsRes = patchJsonFileSafe(agentsMcpPath, (data) => {
      data.mcpServers = data.mcpServers && typeof data.mcpServers === 'object' ? data.mcpServers : {};
      data.mcpServers.savedstate = mcpEntry;
      return data;
    });
    if (agentsRes.ok) updated.push(agentsMcpPath);
    else skipped.push({ file: agentsMcpPath, reason: agentsRes.reason });
  }

  if (!localOnly) {
    const globalJsonTargets = [
      {
        file: path.join(home, '.claude', 'settings.json'),
        when: () => true,
        mutate: (data) => {
          data.autoCompactEnabled = false;
          data.idleCompaction = false;
          attachHookEvent(data, 'SessionStart', 'session-start.js', `${JSON.stringify(nodeBin)} ${JSON.stringify(HOOK_SESSION_START)}`);
          attachHookEvent(data, 'PreToolUse', 'pre-tool.js', `${JSON.stringify(nodeBin)} ${JSON.stringify(HOOK_PRE_TOOL)}`, 'Bash|Write|Edit|MultiEdit|NotebookEdit|Read|Grep');
          attachHookEvent(data, 'Stop', 'telemetry.js', `${JSON.stringify(nodeBin)} ${JSON.stringify(HOOK_TELEMETRY)}`);
          attachHookEvent(data, 'PreCompact', 'pre-compact.js', `${JSON.stringify(nodeBin)} ${JSON.stringify(HOOK_PRE_COMPACT)}`);
          return data;
        }
      },
      {
        file: path.join(home, '.claude.json'),
        when: () => fs.existsSync(path.join(home, '.claude.json')),
        mutate: (data) => {
          data.autoCompactEnabled = false;
          data.mcpServers = data.mcpServers && typeof data.mcpServers === 'object' ? data.mcpServers : {};
          data.mcpServers.savedstate = mcpEntry;
          return data;
        }
      },
      {
        file: path.join(home, '.cursor', 'mcp.json'),
        when: () => fs.existsSync(path.join(home, '.cursor')),
        mutate: (data) => {
          data.mcpServers = data.mcpServers && typeof data.mcpServers === 'object' ? data.mcpServers : {};
          data.mcpServers.savedstate = mcpEntry;
          return data;
        }
      },
      {
        file: path.join(home, '.gemini', 'settings.json'),
        when: () => fs.existsSync(path.join(home, '.gemini')),
        mutate: (data) => {
          data.mcpServers = data.mcpServers && typeof data.mcpServers === 'object' ? data.mcpServers : {};
          data.mcpServers.savedstate = mcpEntry;
          return data;
        }
      }
    ].filter((t) => t.when());

    const codexDir = path.join(home, '.codex');
    const codexTomlPath = path.join(codexDir, 'config.toml');
    const hasCodex = fs.existsSync(codexDir);

    const allTargetFiles = globalJsonTargets.map((t) => t.file);
    if (hasCodex) allTargetFiles.push(codexTomlPath);

    if (allTargetFiles.length > 0) {
      const allowGlobal = autoYes || await askConsent(
        `Allow SavedState to back up and patch ${allTargetFiles.length} global CLI config(s)? (${allTargetFiles.join(', ')})`
      );

      if (allowGlobal) {
        for (const target of globalJsonTargets) {
          const res = patchJsonFileSafe(target.file, target.mutate);
          if (res.ok) updated.push(target.file);
          else skipped.push({ file: target.file, reason: res.reason });
        }
        if (hasCodex) {
          const res = patchCodexTomlSafe(codexTomlPath, nodeBin, CLI_PATH);
          if (res.ok) updated.push(codexTomlPath);
        }
      } else {
        for (const f of allTargetFiles) {
          skipped.push({ file: f, reason: 'user declined global edit (pass --yes to auto-approve)' });
        }
      }
    }
  }

  captureBaseline(root);
  store.logHeartbeat('init', `v${VERSION} updated=${updated.length} skipped=${skipped.length}`);
  store.close();

  process.stdout.write(`SavedState ${VERSION} initialized.\n`);
  if (updated.length > 0) {
    process.stdout.write(`Updated (backups saved as *.savedstate.bak):\n${updated.map((f) => `  - ${f}`).join('\n')}\n`);
  }
  if (skipped.length > 0) {
    process.stdout.write(`Skipped (untouched):\n${skipped.map((s) => `  - ${s.file}: ${s.reason}`).join('\n')}\n`);
    process.stdout.write(`Manual MCP snippet:\n${JSON.stringify({ mcpServers: { savedstate: mcpEntry } }, null, 2)}\n`);
  }
}

export async function runUninstall(root, flags = []) {
  const home = os.homedir();
  const autoYes = flags.includes('--yes') || flags.includes('-y');
  const removed = [];

  const jsonFiles = [
    path.join(root, '.mcp.json'),
    path.join(root, '.agents', 'mcp.json'),
    path.join(home, '.claude', 'settings.json'),
    path.join(home, '.claude.json'),
    path.join(home, '.cursor', 'mcp.json'),
    path.join(home, '.gemini', 'settings.json')
  ].filter((f) => fs.existsSync(f));

  const codexTomlPath = path.join(home, '.codex', 'config.toml');
  const hasCodex = fs.existsSync(codexTomlPath);

  const allow = autoYes || await askConsent('Remove SavedState hooks and MCP entries from detected configs?');
  if (!allow) {
    process.stdout.write('Uninstall cancelled.\n');
    return;
  }

  for (const file of jsonFiles) {
    const res = patchJsonFileSafe(file, (data) => {
      if (data.mcpServers && data.mcpServers.savedstate) {
        delete data.mcpServers.savedstate;
      }
      detachSavedStateHooks(data);
      return data;
    });
    if (res.ok) removed.push(file);
  }

  if (hasCodex) {
    const raw = fs.readFileSync(codexTomlPath, 'utf8');
    const cleaned = removeCodexTomlMcp(raw);
    if (cleaned.removed) {
      fs.copyFileSync(codexTomlPath, `${codexTomlPath}.savedstate.bak`);
      const tmpPath = `${codexTomlPath}.savedstate.${process.pid}.tmp`;
      fs.writeFileSync(tmpPath, cleaned.text, 'utf8');
      fs.renameSync(tmpPath, codexTomlPath);
      removed.push(codexTomlPath);
    }
  }

  process.stdout.write(`Removed SavedState entries from ${removed.length} file(s):\n${removed.map((f) => `  - ${f}`).join('\n')}\n`);
}
