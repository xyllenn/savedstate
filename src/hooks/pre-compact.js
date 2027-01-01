#!/usr/bin/env node
import fs from 'node:fs';
import { SavedStateStore } from '../store.js';
import { buildCapsule, writeActiveCapsule } from '../capsule.js';
import { captureBaseline } from '../checkpoint.js';
import { readTranscriptSnapshot } from '../tokens.js';

try {
  const raw = fs.readFileSync(0, 'utf8').trim();
  const event = raw ? JSON.parse(raw) : {};
  const root = event.cwd && fs.existsSync(event.cwd) ? event.cwd : process.cwd();
  const store = new SavedStateStore(root);
  try {
    let lastTask = '';
    if (event.transcript_path) {
      const snap = readTranscriptSnapshot(event.transcript_path, 0);
      if (snap && snap.lastUserText) lastTask = snap.lastUserText;
    }
    const capsule = buildCapsule(store, root, 'PRECOMPACT_SAFETY_NET', lastTask);
    writeActiveCapsule(root, capsule);
    captureBaseline(root);
    store.logHeartbeat('precompact_net', 'Saved lossless capsule before compaction');
  } finally {
    store.close();
  }
} catch {}

process.exit(0);
