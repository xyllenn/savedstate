import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stripAnsi } from './scrub.js';
import { readRuntimeState, loadProjectConfig, compileIgnorePatterns, isLineIgnored } from './config.js';

function encodeClaudeProjectPath(root) {
  return path.resolve(root).replace(/[^A-Za-z0-9]/g, '-');
}

function extractMessageText(content) {
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    const parts = [];
    for (const item of content) {
      if (item && item.type === 'text' && typeof item.text === 'string' && item.text.trim()) {
        parts.push(item.text.trim());
      }
    }
    return parts.join('\n').trim();
  }
  return '';
}

export function findLatestTranscript(root) {
  if (process.env.SAVEDSTATE_TRANSCRIPT_PATH && fs.existsSync(process.env.SAVEDSTATE_TRANSCRIPT_PATH)) {
    return process.env.SAVEDSTATE_TRANSCRIPT_PATH;
  }

  const runtime = readRuntimeState(root);
  if (runtime.transcriptPath && fs.existsSync(runtime.transcriptPath)) {
    return runtime.transcriptPath;
  }

  const projectsDir = path.join(os.homedir(), '.claude', 'projects');
  if (!fs.existsSync(projectsDir)) return null;

  const encoded = encodeClaudeProjectPath(root);
  const candidates = [path.join(projectsDir, encoded)];

  if (!fs.existsSync(candidates[0])) {
    try {
      const dirs = fs.readdirSync(projectsDir);
      const base = path.basename(path.resolve(root)).toLowerCase();
      for (const d of dirs) {
        if (d.toLowerCase().endsWith(base)) {
          candidates.push(path.join(projectsDir, d));
        }
      }
    } catch {}
  }

  let newestFile = null;
  let newestMtime = 0;

  for (const dir of candidates) {
    if (!fs.existsSync(dir)) continue;
    let entries;
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const file of entries) {
      if (!file.endsWith('.jsonl')) continue;
      const full = path.join(dir, file);
      try {
        const stat = fs.statSync(full);
        if (stat.mtimeMs > newestMtime) {
          newestMtime = stat.mtimeMs;
          newestFile = full;
        }
      } catch {}
    }
  }

  return newestFile;
}

export function readTranscriptSnapshot(filePath, minMtimeMs = 0) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  let fd = null;
  try {
    const stat = fs.statSync(filePath);
    if (minMtimeMs > 0 && stat.mtimeMs < minMtimeMs) return null;

    const readBytes = Math.min(stat.size, 131072);
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(readBytes);
    fs.readSync(fd, buf, 0, readBytes, stat.size - readBytes);

    const lines = buf.toString('utf8').split(/\r?\n/).filter(Boolean);
    let latestTokens = null;
    let latestUserText = null;

    for (let i = lines.length - 1; i >= 0; i--) {
      let obj;
      try {
        obj = JSON.parse(lines[i]);
      } catch {
        continue;
      }

      if (latestTokens === null) {
        const usage = (obj.message && obj.message.usage) || obj.usage;
        if (usage && typeof usage === 'object') {
          const total =
            (Number(usage.input_tokens) || 0) +
            (Number(usage.cache_creation_input_tokens) || 0) +
            (Number(usage.cache_read_input_tokens) || 0) +
            (Number(usage.output_tokens) || 0);
          if (total > 0) latestTokens = total;
        }
      }

      if (latestUserText === null && (obj.type === 'user' || (obj.message && obj.message.role === 'user'))) {
        const content = obj.message ? obj.message.content : obj.content;
        const text = extractMessageText(content);
        if (text.length >= 8) latestUserText = text;
      }

      if (latestTokens !== null && latestUserText !== null) break;
    }

    return { tokens: latestTokens, lastUserText: latestUserText, filePath };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

export function ingestTranscriptIncremental(store, filePath, sessionId = 'hook') {
  if (!store || !filePath || !fs.existsSync(filePath)) return 0;
  let fd = null;
  try {
    const stat = fs.statSync(filePath);
    const metaKey = `offset:${filePath}`;
    const prevOffset = Number(store.getMeta(metaKey, '0')) || 0;
    const startOffset = prevOffset <= stat.size ? prevOffset : 0;
    const delta = stat.size - startOffset;
    if (delta <= 0) return 0;

    const toRead = Math.min(delta, 524288);
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(toRead);
    const bytesRead = fs.readSync(fd, buf, 0, toRead, startOffset);
    const chunk = buf.slice(0, bytesRead).toString('utf8');

    const lastNewline = chunk.lastIndexOf('\n');
    if (lastNewline === -1) return 0;

    const completeText = chunk.slice(0, lastNewline);
    const nextOffset = startOffset + Buffer.byteLength(chunk.slice(0, lastNewline + 1), 'utf8');
    const lines = completeText.split(/\r?\n/).filter(Boolean);
    let archived = 0;

    for (const line of lines) {
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      const role = (obj.message && obj.message.role) || obj.type || '';
      if (role !== 'user' && role !== 'assistant') continue;
      const content = obj.message ? obj.message.content : obj.content;
      const text = extractMessageText(content);
      if (text) {
        store.archivePage(sessionId, role, text);
        archived++;
      }
    }

    store.setMeta(metaKey, String(nextOffset));
    return archived;
  } catch {
    return 0;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

export class TokenTracker {
  constructor(root, store, limit) {
    this.root = root;
    this.store = store;
    this.limit = limit;
    this.sessionStartedAt = Date.now();
    this.streamTokens = 0;
    this.lastTranscriptTokens = null;
    this.lastTranscriptUserText = null;
    this.lastPollAt = 0;
    this.ignoreRegexes = compileIgnorePatterns(loadProjectConfig(root).ignorePatterns);
    this.tokenLineBuf = '';
    this.lastTokenLine = '';
  }

  reset(seedTokens = 0) {
    this.sessionStartedAt = Date.now();
    this.streamTokens = seedTokens;
    this.lastTranscriptTokens = null;
    this.lastPollAt = 0;
    this.tokenLineBuf = '';
    this.lastTokenLine = '';
    if (this.store) {
      try {
        this.store.resetMetaCounter('mcp_bytes');
      } catch {}
    }
  }

  addRawChunk(rawText) {
    const clean = stripAnsi(rawText);
    if (!clean) return;
    this.tokenLineBuf += clean;
    const parts = this.tokenLineBuf.split('\n');
    this.tokenLineBuf = parts.pop() || '';
    for (const part of parts) this.countTokenLine(part);
    if (this.tokenLineBuf.length >= 4096) {
      this.countTokenLine(this.tokenLineBuf);
      this.tokenLineBuf = '';
    }
  }

  countTokenLine(line) {
    const trimmed = String(line || '').trim();
    if (!trimmed) {
      this.lastTokenLine = '';
      return;
    }
    if (isLineIgnored(trimmed, this.ignoreRegexes)) return;
    if (trimmed === this.lastTokenLine) return;
    this.lastTokenLine = trimmed;
    this.streamTokens += Math.ceil((line.length + 1) / 4);
  }

  pollTranscript() {
    const now = Date.now();
    if (now - this.lastPollAt < 1500) return;
    this.lastPollAt = now;
    const file = findLatestTranscript(this.root);
    if (!file) return;
    const snap = readTranscriptSnapshot(file, this.sessionStartedAt - 2000);
    if (!snap) return;
    if (snap.tokens !== null) this.lastTranscriptTokens = snap.tokens;
    if (snap.lastUserText) this.lastTranscriptUserText = snap.lastUserText;
  }

  getState() {
    this.pollTranscript();
    let mcpTokens = 0;
    if (this.store) {
      try {
        mcpTokens = Math.ceil(this.store.getMetaCounter('mcp_bytes') / 4);
      } catch {}
    }

    const useTranscript = this.lastTranscriptTokens !== null;
    const tokens = useTranscript ? this.lastTranscriptTokens : this.streamTokens + mcpTokens;
    const pct = Math.min(100, Math.round((tokens / this.limit) * 100));
    return {
      tokens,
      limit: this.limit,
      pct,
      source: useTranscript ? 'transcript' : 'hybrid',
      lastUserText: this.lastTranscriptUserText
    };
  }
}
