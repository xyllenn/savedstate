#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { updateRuntimeState } from '../config.js';

function readStdinSafe() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

try {
  const raw = readStdinSafe().trim();
  let event = {};
  if (raw) {
    try {
      event = JSON.parse(raw);
    } catch {
      event = {};
    }
  }

  const root = event.cwd && fs.existsSync(event.cwd) ? event.cwd : process.cwd();
  if (event.transcript_path || event.session_id) {
    updateRuntimeState(root, {
      transcriptPath: event.transcript_path || null,
      claudeSessionId: event.session_id || null
    });
  }

  const activePath = path.join(root, '.savedstate', 'active-capsule.md');
  const consumedPath = path.join(root, '.savedstate', 'last-capsule.md');

  if (fs.existsSync(activePath)) {
    const content = fs.readFileSync(activePath, 'utf8').trim();
    if (content) {
      process.stdout.write(`${content}\n`);
    }
    try {
      fs.renameSync(activePath, consumedPath);
    } catch {}
  }
} catch {}

process.exit(0);
