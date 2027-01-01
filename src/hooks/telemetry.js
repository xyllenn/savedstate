#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { updateRuntimeState } from '../config.js';
import { SavedStateStore } from '../store.js';
import { ingestTranscriptIncremental } from '../tokens.js';

try {
  const raw = fs.readFileSync(0, 'utf8').trim();
  if (raw) {
    const event = JSON.parse(raw);
    const root = event.cwd && fs.existsSync(event.cwd) ? event.cwd : process.cwd();
    try {
      const markerDir = path.join(root, '.savedstate');
      fs.mkdirSync(markerDir, { recursive: true });
      fs.writeFileSync(path.join(markerDir, 'turn-complete'), String(Date.now()), 'utf8');
    } catch {}
    if (event.transcript_path) {
      updateRuntimeState(root, {
        transcriptPath: event.transcript_path,
        claudeSessionId: event.session_id || null
      });
      if (fs.existsSync(path.join(root, '.savedstate', 'state.db'))) {
        const store = new SavedStateStore(root);
        try {
          ingestTranscriptIncremental(store, event.transcript_path, event.session_id || 'hook');
        } finally {
          store.close();
        }
      }
    }
  }
} catch {}

process.exit(0);
