#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERSION, loadProjectConfig, writeProjectConfig, writeAtomic, compileIgnorePatterns, isLineIgnored } from './config.js';
import { SavedStateStore } from './store.js';
import { stripAnsi, LineScrubber } from './scrub.js';
import { captureBaseline, rollbackToBaseline } from './checkpoint.js';
import { lockVerifyCommand, runLockedVerify } from './verify.js';
import { TokenTracker } from './tokens.js';
import { buildCapsule, writeActiveCapsule } from './capsule.js';
import { startMcpServer } from './mcp.js';
import { spawnInteractive } from './pty.js';
import { TerminalInputTracker, isMeaningfulPrompt, RolloverCircuitBreaker } from './input-filter.js';
import { runInit, runUninstall } from './installer.js';
import { runDoctor } from './doctor.js';
import { snapshotTurn, listTurns, rewindToTurn } from './timeline.js';
import { scanCodeContent, summarizePlainEnglish } from './shield.js';
import { autoDiscoverContracts, addContract, runContracts, loadContracts } from './contracts.js';
import { startDashboardServer } from './dashboard.js';

const __filename = fileURLToPath(import.meta.url);
const ERROR_REGEX = /(TypeError:|ReferenceError:|SyntaxError:|RangeError:|Error:|FAIL\s|panic:|Traceback \(most recent call last\)|AssertionError)/;

export function readTurnMarkerTimestamp(root) {
  try {
    const ts = Number(fs.readFileSync(path.join(path.resolve(root), '.savedstate', 'turn-complete'), 'utf8').trim());
    return Number.isFinite(ts) ? ts : 0;
  } catch {
    return 0;
  }
}

export function shouldTriggerGracefulRollover({ isClaude, pendingReason, softRolloverArmedAt = 0, lastOutputAt = 0, now = Date.now(), turnMarkerTs = 0 }) {
  if (!pendingReason) return false;
  if (isClaude) return turnMarkerTs > softRolloverArmedAt;
  return now - lastOutputAt >= 2000;
}

export function shouldDedupTuiLine(state, trimmed, now = Date.now()) {
  if (!trimmed) return true;
  if (!ERROR_REGEX.test(trimmed) && trimmed === state.lastLine && now - state.lastLineAt < 500) {
    return true;
  }
  state.lastLine = trimmed;
  state.lastLineAt = now;
  return false;
}

export function resetTuiDedupState(streamState) {
  for (const role of ['assistant', 'stderr']) {
    const st = streamState && streamState[role];
    if (st) {
      st.lastLine = '';
      st.lastLineAt = 0;
    }
  }
}

function assertNodeVersion() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 5)) {
    process.stderr.write(`SavedState ${VERSION} requires Node.js >= 22.5.0 (found ${process.versions.node}).\n`);
    process.exit(1);
  }
}

function writeStatusFile(root, statusObj) {
  try {
    writeAtomic(path.join(root, '.savedstate', 'status.json'), `${JSON.stringify(statusObj, null, 2)}\n`);
  } catch {}
}

function updateWindowTitle(text) {
  if (process.stderr.isTTY) {
    process.stderr.write(`\x1b]0;${text}\x07`);
  }
}

async function runWrapped(root, targetBin, targetArgs, options) {
  const cfg = loadProjectConfig(root);
  const ignoreRegexes = compileIgnorePatterns(cfg.ignorePatterns);
  let store = null;
  try {
    store = new SavedStateStore(root);
    captureBaseline(root);
  } catch {
    store = null;
  }

  const tokenLimit = options.limit || cfg.tokenLimit;
  const softRolloverAt = Math.floor(tokenLimit * cfg.rolloverRatio);
  const hardRolloverAt = Math.max(softRolloverAt, Math.floor(tokenLimit * cfg.hardRolloverRatio));
  const tracker = new TokenTracker(root, store, tokenLimit);
  const inputTracker = new TerminalInputTracker();
  const BREAKER_COOLDOWN_MS = 5 * 60 * 1000;
  const breaker = new RolloverCircuitBreaker(cfg.maxRolloversPerMinute, 60000, BREAKER_COOLDOWN_MS);
  const isClaude = path.basename(targetBin).toLowerCase().includes('claude');
  const injectMode = options.inject || 'auto';

  let sessionCount = 1;
  let activeSessionId = `s${Date.now()}_1`;
  let lastUserTask = '';
  let activeProc = null;
  let rollingOver = false;
  let shuttingDown = false;
  let passthroughOnly = false;
  let peakTokens = 0;
  let pipeWarningShown = false;
  const pendingArchive = [];
  let archiveTimer = null;
  let lastCheckedTurnMarker = readTurnMarkerTimestamp(root);
  let lastIdleBoundaryOutputAt = 0;
  let contractsCheckRunning = false;

  const runContractsAfterTurn = () => {
    if (contractsCheckRunning || loadContracts(root).length === 0) return;
    contractsCheckRunning = true;
    runContracts(root)
      .then((report) => {
        if (!report.ok) {
          process.stderr.write(`[savedstate] WARNING: ${report.plainEnglishSummary}\n`);
        }
      })
      .catch(() => {})
      .finally(() => {
        contractsCheckRunning = false;
      });
  };

  const rawModeAvailable = Boolean(process.stdin.isTTY && typeof process.stdin.setRawMode === 'function');

  const flushArchiveBatch = () => {
    if (!store || pendingArchive.length === 0) return;
    const batch = pendingArchive.splice(0, pendingArchive.length);
    try {
      store.archivePagesBatch(batch);
    } catch {}
  };
  if (store) {
    archiveTimer = setInterval(flushArchiveBatch, 400);
    archiveTimer.unref?.();
  }
  let resetDedupCache = null;

  const cleanupTerminal = () => {
    if (rawModeAvailable) {
      try {
        process.stdin.setRawMode(false);
      } catch {}
    }
    updateWindowTitle('');
  };

  const onResize = () => {
    if (activeProc && process.stdout.isTTY) {
      activeProc.resize(process.stdout.columns || 80, process.stdout.rows || 24);
    }
  };

  const forwardSignal = (sig) => {
    if (activeProc) activeProc.kill(sig);
  };

  if (rawModeAvailable) {
    try {
      process.stdin.setRawMode(true);
    } catch {}
  }
  process.stdin.resume();
  process.stdout.on('resize', onResize);
  const hardShutdown = (sig) => {
    shuttingDown = true;
    forwardSignal(sig);
    cleanupTerminal();
    const force = setTimeout(() => {
      if (activeProc) activeProc.kill('SIGKILL');
      process.exit(1);
    }, 3000);
    force.unref?.();
  };
  process.on('SIGINT', () => forwardSignal('SIGINT'));
  process.on('SIGTERM', () => hardShutdown('SIGTERM'));
  process.on('SIGHUP', () => hardShutdown('SIGHUP'));
  process.on('SIGQUIT', () => hardShutdown('SIGQUIT'));
  process.on('uncaughtException', (err) => {
    try {
      process.stderr.write(`[savedstate] Fatal error: ${err && err.message ? err.message : err}\n`);
    } catch {}
    cleanupTerminal();
    if (activeProc) {
      try {
        activeProc.kill('SIGKILL');
      } catch {}
    }
    process.exit(1);
  });
  process.on('exit', cleanupTerminal);

  const launchSession = async (capsuleText = null) => {
    rollingOver = false;
    activeSessionId = `s${Date.now()}_${sessionCount}`;
    peakTokens = 0;
    tracker.reset(capsuleText ? Math.ceil(capsuleText.length / 4) : 0);
    let pendingSoftReason = '';
    let softRolloverArmedAt = 0;
    let lastOutputAt = Date.now();
    let softTimer = null;
    const streamState = {
      assistant: { buffer: '', timer: null, scrubber: new LineScrubber(), lastLine: '', lastLineAt: 0 },
      stderr: { buffer: '', timer: null, scrubber: new LineScrubber(), lastLine: '', lastLineAt: 0 }
    };
    resetDedupCache = () => resetTuiDedupState(streamState);

    if (store) {
      try {
        store.recordSessionStart(activeSessionId, path.basename(targetBin));
      } catch {}
    }

    if (capsuleText) {
      writeActiveCapsule(root, capsuleText);
    }

    const env = {
      ...process.env,
      DISABLE_AUTO_COMPACT: '1',
      DISABLE_COMPACT: '1',
      SAVEDSTATE_ACTIVE: '1',
      SAVEDSTATE_VERSION: VERSION,
      SAVEDSTATE_SESSION: activeSessionId
    };

    const proc = await spawnInteractive(targetBin, targetArgs, {
      cwd: root,
      env,
      cols: process.stdout.isTTY ? process.stdout.columns || 80 : 80,
      rows: process.stdout.isTTY ? process.stdout.rows || 24 : 24,
      preferPty: Boolean(process.stdin.isTTY)
    });
    activeProc = proc;

    if (proc.mode === 'pipe' && process.platform === 'win32' && !pipeWarningShown) {
      pipeWarningShown = true;
      process.stderr.write('[savedstate] Warning: Windows pipe mode has limited TUI support and Ctrl+C exits the session in pipe mode. Run "npm install node-pty" for better terminal handling.\n');
    }

    let injectedStdinPointer = false;
    let readyTimer = null;
    let maxWaitTimer = null;
    const shouldInjectStdin = Boolean(capsuleText) && (injectMode === 'stdin' || (injectMode === 'auto' && !isClaude));

    const injectPointerNow = () => {
      if (injectedStdinPointer || rollingOver || shuttingDown) return;
      injectedStdinPointer = true;
      if (readyTimer) {
        clearTimeout(readyTimer);
        readyTimer = null;
      }
      if (maxWaitTimer) {
        clearTimeout(maxWaitTimer);
        maxWaitTimer = null;
      }
      proc.write('Read .savedstate/active-capsule.md and call savedstate_map to continue.\r');
    };

    if (shouldInjectStdin) {
      maxWaitTimer = setTimeout(injectPointerNow, 10000);
      maxWaitTimer.unref?.();
    }

    const scheduleStdinPointer = () => {
      if (!shouldInjectStdin || injectedStdinPointer) return;
      if (readyTimer) clearTimeout(readyTimer);
      readyTimer = setTimeout(injectPointerNow, 500);
      readyTimer.unref?.();
    };

    const triggerRollover = async (reason) => {
      if (rollingOver || shuttingDown || passthroughOnly || !store) return;

      if (!breaker.allow()) {
        passthroughOnly = true;
        store.logHeartbeat('breaker_open', `Paused auto-rollover for 5m after repeated triggers (${reason})`);
        updateWindowTitle('savedstate breaker open (fail-open passthrough, auto-reset in 5m)');
        setTimeout(() => {
          if (shuttingDown || !store) return;
          breaker.reset();
          passthroughOnly = false;
          try {
            store.logHeartbeat('breaker_reset', 'Auto-rollover resumed after cooldown');
          } catch {}
          updateWindowTitle('savedstate auto-rollover resumed');
        }, BREAKER_COOLDOWN_MS);
        return;
      }

      rollingOver = true;
      if (readyTimer) clearTimeout(readyTimer);
      if (maxWaitTimer) clearTimeout(maxWaitTimer);
      if (softTimer) {
        clearInterval(softTimer);
        softTimer = null;
      }
      flushStreams();
      flushArchiveBatch();

      const state = tracker.getState();
      const effectiveTask = state.lastUserText || lastUserTask;
      const nextCapsule = buildCapsule(store, root, reason, effectiveTask, Math.min(80, cfg.maxSkeletonFiles));

      try {
        store.recordSessionEnd(activeSessionId, reason, Math.max(peakTokens, state.tokens));
        store.logHeartbeat('rollover', `${reason} -> s#${sessionCount + 1}`);
      } catch {}

      sessionCount++;
      updateWindowTitle(`savedstate rollover -> s#${sessionCount}`);
      writeStatusFile(root, {
        version: VERSION,
        session: sessionCount,
        reason,
        tokens: state.tokens,
        limit: state.limit,
        pct: state.pct,
        source: state.source,
        mode: proc.mode,
        updatedAt: Date.now()
      });

      proc.kill('SIGTERM');
      await proc.waitForExit(3000);
      await launchSession(nextCapsule);
    };

    const processLine = (role, rawLine) => {
      const st = streamState[role];
      const cleaned = st.scrubber.scrubLine(stripAnsi(rawLine));
      const trimmed = cleaned.trim();
      if (!trimmed) return;
      if (isLineIgnored(trimmed, ignoreRegexes)) return;
      if (shouldDedupTuiLine(st, trimmed)) return;
      if (store) {
        pendingArchive.push({ sessionId: activeSessionId, role, content: cleaned });
      }

      if (store && !passthroughOnly && ERROR_REGEX.test(cleaned)) {
        try {
          const hit = store.recordError(cleaned);
          if (hit.banned && !hit.deduplicated) {
            let rbTag = '_ROLLBACK_OFF';
            if (cfg.autoRollback) {
              const rb = rollbackToBaseline(root);
              rbTag = rb.ok ? `_SAFE_ROLLBACK_${rb.archivedNewFiles}NEW` : `_NO_ROLLBACK_${rb.reason}`;
            }
            triggerRollover(`STUCK_LOOP_${hit.errorHash}${rbTag}`);
          }
        } catch {}
      }
    };

    const flushStreams = () => {
      for (const role of ['assistant', 'stderr']) {
        const st = streamState[role];
        if (st.timer) {
          clearTimeout(st.timer);
          st.timer = null;
        }
        if (st.buffer) {
          const rest = st.buffer;
          st.buffer = '';
          processLine(role, rest);
        }
      }
    };

    const appendStream = (role, text) => {
      const st = streamState[role];
      st.buffer += text;
      if (st.timer) {
        clearTimeout(st.timer);
        st.timer = null;
      }
      let nl;
      while ((nl = st.buffer.indexOf('\n')) !== -1) {
        const line = st.buffer.slice(0, nl);
        st.buffer = st.buffer.slice(nl + 1);
        processLine(role, line);
        if (rollingOver) return;
      }
      if (st.buffer) {
        st.timer = setTimeout(() => {
          st.timer = null;
          if (rollingOver) return;
          const rest = st.buffer;
          st.buffer = '';
          if (rest) processLine(role, rest);
        }, 250);
        st.timer.unref?.();
      }
    };

    const processOutput = (role, buf) => {
      const rawText = buf.toString('utf8');
      scheduleStdinPointer();
      tracker.addRawChunk(rawText);
      lastOutputAt = Date.now();
      appendStream(role, rawText);

      const state = tracker.getState();
      if (state.tokens > peakTokens) peakTokens = state.tokens;

      updateWindowTitle(`savedstate s#${sessionCount} ${state.pct}% (${state.source})`);
      writeStatusFile(root, {
        version: VERSION,
        session: sessionCount,
        sessionId: activeSessionId,
        tokens: state.tokens,
        limit: state.limit,
        pct: state.pct,
        source: state.source,
        mode: proc.mode,
        passthroughOnly,
        updatedAt: Date.now()
      });

      if (!passthroughOnly && !rollingOver) {
        if (state.tokens >= hardRolloverAt) {
          triggerRollover(`CONTEXT_${state.pct}PCT_HARD_CEILING_RELAY`);
        } else if (state.tokens >= softRolloverAt && !pendingSoftReason) {
          pendingSoftReason = `CONTEXT_${state.pct}PCT_GRACEFUL_RELAY`;
          softRolloverArmedAt = Date.now();
        }
      }
    };

    softTimer = setInterval(() => {
      if (rollingOver || shuttingDown || passthroughOnly) return;
      const state = tracker.getState();
      if (state.tokens > peakTokens) peakTokens = state.tokens;
      if (state.tokens >= hardRolloverAt) {
        triggerRollover(`CONTEXT_${state.pct}PCT_HARD_CEILING_RELAY`);
        return;
      }
      if (isClaude) {
        const turnMarkerTs = readTurnMarkerTimestamp(root);
        if (turnMarkerTs > lastCheckedTurnMarker) {
          lastCheckedTurnMarker = turnMarkerTs;
          runContractsAfterTurn();
        }
      } else if (lastOutputAt > lastIdleBoundaryOutputAt && Date.now() - lastOutputAt >= 2000) {
        lastIdleBoundaryOutputAt = lastOutputAt;
        runContractsAfterTurn();
      }
      if (!pendingSoftReason) return;
      const turnMarkerTs = isClaude ? readTurnMarkerTimestamp(root) : 0;
      if (shouldTriggerGracefulRollover({ isClaude, pendingReason: pendingSoftReason, softRolloverArmedAt, lastOutputAt, now: Date.now(), turnMarkerTs })) {
        triggerRollover(pendingSoftReason);
      }
    }, 250);
    softTimer.unref?.();

    proc.onData((buf) => {
      process.stdout.write(buf);
      processOutput('assistant', buf);
    });

    proc.onStderr((buf) => {
      process.stderr.write(buf);
      processOutput('stderr', buf);
    });

    proc.onError((err) => {
      if (maxWaitTimer) clearTimeout(maxWaitTimer);
      if (softTimer) {
        clearInterval(softTimer);
        softTimer = null;
      }
      flushStreams();
      flushArchiveBatch();
      if (archiveTimer) {
        clearInterval(archiveTimer);
        archiveTimer = null;
      }
      cleanupTerminal();
      process.stderr.write(`\n[savedstate] Failed to launch "${targetBin}": ${err.message}\n`);
      if (store) store.close();
      process.exit(127);
    });

    proc.onExit((code) => {
      if (readyTimer) clearTimeout(readyTimer);
      if (maxWaitTimer) clearTimeout(maxWaitTimer);
      if (softTimer) {
        clearInterval(softTimer);
        softTimer = null;
      }
      if (rollingOver) return;
      flushStreams();
      flushArchiveBatch();
      if (archiveTimer) {
        clearInterval(archiveTimer);
        archiveTimer = null;
      }
      cleanupTerminal();
      if (store) {
        try {
          store.recordSessionEnd(activeSessionId, 'exit', peakTokens);
        } catch {}
        store.close();
      }
      process.exit(code ?? 0);
    });
  };

  process.stdin.on('data', (buf) => {
    const lines = inputTracker.feed(buf);
    for (const line of lines) {
      if (isMeaningfulPrompt(line)) {
        lastUserTask = line;
        try {
          snapshotTurn(root, { prompt: line, agent: path.basename(targetBin) });
        } catch {}
        if (store) {
          try {
            store.archivePage(activeSessionId, 'user', lastUserTask);
            store.bumpAttemptWindow();
            if (resetDedupCache) resetDedupCache();
          } catch {}
        }
      }
    }

    if (activeProc) {
      let forwardBuf = buf;
      if (activeProc.mode === 'pipe' && process.platform === 'win32') {
        let sawCtrlC = false;
        const kept = [];
        for (const byte of buf) {
          if (byte === 0x03) sawCtrlC = true;
          else kept.push(byte);
        }
        if (sawCtrlC) {
          activeProc.kill('SIGINT');
          forwardBuf = Buffer.from(kept);
        }
      }
      if (forwardBuf.length > 0) {
        activeProc.write(forwardBuf);
      }
    }
  });

  await launchSession();
}

function parseRunArgs(rawArgs) {
  let limit = null;
  let inject = 'auto';
  const rest = [];
  let seenBin = false;

  for (const arg of rawArgs) {
    if (!seenBin && arg.startsWith('--limit=')) {
      const parsed = Number(arg.slice('--limit='.length));
      if (Number.isFinite(parsed) && parsed >= 4000) limit = parsed;
      continue;
    }
    if (!seenBin && arg.startsWith('--inject=')) {
      const mode = arg.slice('--inject='.length);
      if (mode === 'auto' || mode === 'file' || mode === 'stdin') inject = mode;
      continue;
    }
    seenBin = true;
    rest.push(arg);
  }

  return { targetBin: rest[0], targetArgs: rest.slice(1), options: { limit, inject } };
}

async function main() {
  assertNodeVersion();
  const root = process.cwd();
  const args = process.argv.slice(2);
  const command = args[0];

  if (command === 'version' || command === '--version' || command === '-v') {
    process.stdout.write(`savedstate ${VERSION}\n`);
    return;
  }

  if (command === 'init') {
    await runInit(root, args.slice(1));
    return;
  }

  if (command === 'uninstall') {
    await runUninstall(root, args.slice(1));
    return;
  }

  if (command === 'doctor') {
    await runDoctor(root);
    return;
  }

  if (command === 'mcp') {
    startMcpServer(root);
    return;
  }

  if (command === 'pin') {
    const [, slotKey, slotValue, third] = args;
    if (!slotKey || !slotValue) {
      process.stderr.write('Usage: savedstate pin <slot> <value> [watchFile|--unwatch]\n');
      process.exit(1);
    }
    const store = new SavedStateStore(root);
    const unwatch = third === '--unwatch';
    const watchFile = unwatch ? null : third || null;
    const res = store.setHumanSlot(slotKey, slotValue, watchFile, { unwatch });
    store.close();
    process.stdout.write(`Pinned ${res.key}=${res.value} (watch: ${res.watchFile || 'none'}, rejected: ${res.rejected.join(', ') || 'none'})\n`);
    return;
  }

  if (command === 'unpin') {
    const slotKey = args[1];
    if (!slotKey) {
      process.stderr.write('Usage: savedstate unpin <slot>\n');
      process.exit(1);
    }
    const store = new SavedStateStore(root);
    const removed = store.unpinSlot(slotKey);
    store.close();
    process.stdout.write(removed ? `Unpinned ${slotKey}\n` : `Slot not found: ${slotKey}\n`);
    return;
  }

  if (command === 'sync') {
    const store = new SavedStateStore(root);
    const updated = store.syncSlots(args[1] || null);
    store.close();
    if (updated.length === 0) {
      process.stdout.write('No watched slots to sync.\n');
    } else {
      process.stdout.write(updated.map((u) => `Synced ${u.key} (${u.watchFile}): ${u.synced ? 'ok' : 'missing'}`).join('\n') + '\n');
    }
    return;
  }

  if (command === 'lock-check') {
    const checkCmd = args[1];
    const rawFiles = args.slice(2);
    const exact = rawFiles.includes('--exact');
    const lockedFiles = rawFiles.filter((f) => f !== '--exact');
    if (!checkCmd) {
      process.stderr.write('Usage: savedstate lock-check "<command>" [lockedPathOrGlob...] [--exact]\n');
      process.exit(1);
    }
    const store = new SavedStateStore(root);
    const res = lockVerifyCommand(store, root, checkCmd, lockedFiles, { exact });
    store.close();
    process.stdout.write(`Locked verification command: ${res.command}\nLocked files: ${Object.keys(res.lockedFiles).join(', ') || 'none'}\n`);
    return;
  }

  if (command === 'verify') {
    const store = new SavedStateStore(root);
    const res = runLockedVerify(store, root);
    store.close();
    process.stdout.write(`${res.ok ? 'VERIFY_OK' : 'VERIFY_FAILED'}\n${res.output}\n`);
    process.exit(res.ok ? 0 : 1);
  }

  if (command === 'capsule') {
    const task = args.slice(1).join(' ');
    const store = new SavedStateStore(root);
    const cfg = loadProjectConfig(root);
    const text = buildCapsule(store, root, 'MANUAL_CLI_CAPSULE', task, Math.min(80, cfg.maxSkeletonFiles));
    const savedPath = writeActiveCapsule(root, text);
    store.close();
    process.stdout.write(`Saved lossless capsule to ${savedPath}\n`);
    return;
  }

  if (command === 'config') {
    const [, key, rawVal] = args;
    if (!key) {
      process.stdout.write(`${JSON.stringify(loadProjectConfig(root), null, 2)}\n`);
      return;
    }
    if (rawVal === undefined) {
      const current = loadProjectConfig(root);
      process.stdout.write(`${key}=${current[key]}\n`);
      return;
    }
    let val = rawVal;
    if (rawVal === 'true') val = true;
    else if (rawVal === 'false') val = false;
    else if (!Number.isNaN(Number(rawVal))) val = Number(rawVal);
    const updated = writeProjectConfig(root, { [key]: val });
    process.stdout.write(`${JSON.stringify(updated, null, 2)}\n`);
    return;
  }

  if (command === 'history') {
    const store = new SavedStateStore(root);
    const sessions = store.getRecentSessions(15);
    store.close();
    if (sessions.length === 0) {
      process.stdout.write('No recorded sessions yet.\n');
    } else {
      for (const s of sessions) {
        const started = new Date(s.started_at).toISOString();
        process.stdout.write(`${s.session_id} | ${s.cli_name} | ${started} | peak=${s.peak_tokens} | ${s.rollover_reason || 'active'}\n`);
      }
    }
    return;
  }

  if (command === 'vacuum') {
    const store = new SavedStateStore(root);
    const pruned = store.pruneArchive();
    store.vacuum();
    const stats = store.getStats();
    store.close();
    process.stdout.write(`Pruned ${pruned} old page(s). DB size: ${(stats.dbBytes / 1024).toFixed(1)}KB.\n`);
    return;
  }

  if (command === 'clear-dead-ends') {
    const store = new SavedStateStore(root);
    const count = store.clearDeadEnds();
    store.close();
    process.stdout.write(`Cleared ${count} dead-end record(s).\n`);
    return;
  }

  if (command === 'rollback') {
    const rb = rollbackToBaseline(root);
    if (!rb.ok) {
      process.stderr.write(`Rollback skipped: ${rb.reason}\n`);
      process.exit(1);
    }
    process.stdout.write(`Rolled back safely. Recovery copy saved in ${rb.recoveryDir} (restored ${rb.restoredPreSession} pre-session edit(s), archived ${rb.archivedNewFiles} new file(s)).\n`);
    return;
  }

  if (command === 'status') {
    const statusPath = path.join(root, '.savedstate', 'status.json');
    if (fs.existsSync(statusPath)) {
      process.stdout.write(fs.readFileSync(statusPath, 'utf8'));
    } else {
      process.stdout.write('No active SavedState session status found.\n');
    }
    return;
  }

  if (command === 'run') {
    const parsed = parseRunArgs(args.slice(1));
    if (!parsed.targetBin) {
      process.stderr.write('Usage: savedstate run [--limit=160000] [--inject=auto|file|stdin] <cli> [args...]\n');
      process.exit(1);
    }
    await runWrapped(root, parsed.targetBin, parsed.targetArgs, parsed.options);
    return;
  }

  if (command === 'ui') {
    let port = 4747;
    const rest = args.slice(1);
    for (let i = 0; i < rest.length; i += 1) {
      if (rest[i] === '--port' && rest[i + 1] !== undefined) {
        const n = Number(rest[i + 1]);
        if (Number.isFinite(n) && n >= 0 && n <= 65535) port = n;
        i += 1;
      } else if (rest[i].startsWith('--port=')) {
        const n = Number(rest[i].slice('--port='.length));
        if (Number.isFinite(n) && n >= 0 && n <= 65535) port = n;
      }
    }
    const dash = await startDashboardServer(root, { port });
    process.stdout.write(`SavedState dashboard: ${dash.url}\nPress Ctrl+C to stop.\n`);
    const stop = async () => {
      try {
        await dash.close();
      } catch {}
      process.exit(0);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    return;
  }

  if (command === 'timeline') {
    const limit = Number(args[1]) > 0 ? Math.floor(Number(args[1])) : 30;
    try {
      const turns = listTurns(root, limit);
      if (turns.length === 0) {
        process.stdout.write('No timeline turns recorded yet.\n');
      } else {
        for (const t of turns) {
          process.stdout.write(`#${t.id} | ${t.isoTime} | ${t.prompt}\n  ${t.plainSummary}\n`);
        }
      }
    } catch (err) {
      process.stderr.write(`Timeline unavailable: ${err && err.message ? err.message : err}\n`);
      process.exit(1);
    }
    return;
  }

  if (command === 'rewind') {
    const rawTarget = args[1];
    const dryRun = args.includes('--dry-run');
    if (!rawTarget) {
      process.stderr.write('Usage: savedstate rewind <turnId|-1> [--dry-run]\n');
      process.exit(1);
    }
    const target = Number(rawTarget);
    if (!Number.isFinite(target)) {
      process.stderr.write('Turn ID must be a number (or a negative offset like -1).\n');
      process.exit(1);
    }
    try {
      const res = rewindToTurn(root, target, { dryRun });
      if (res.dryRun) {
        process.stdout.write(`Dry run: would rewind to turn #${res.targetTurn.id} (${res.targetTurn.prompt})\n`);
        process.stdout.write(`Files changed: ${res.diffPreview.filesChanged} (+${res.diffPreview.insertions} / -${res.diffPreview.deletions} lines)\n`);
        if (res.filesToRemove.length > 0) {
          process.stdout.write(`Files to remove: ${res.filesToRemove.join(', ')}\n`);
        }
        process.stdout.write('No files were changed.\n');
      } else {
        process.stdout.write(`Rewound to turn #${res.rewoundTo.id} (${res.rewoundTo.prompt})\n`);
        process.stdout.write(`Safety snapshot saved as turn #${res.safetyTurn.id}.\n`);
        process.stdout.write(`Files changed: ${res.diffPreview.filesChanged} (+${res.diffPreview.insertions} / -${res.diffPreview.deletions} lines)\n`);
        if (res.removedFiles.length > 0) {
          process.stdout.write(`Removed files: ${res.removedFiles.join(', ')}\n`);
        }
      }
    } catch (err) {
      process.stderr.write(`Rewind failed: ${err && err.message ? err.message : err}\n`);
      process.exit(1);
    }
    return;
  }

  if (command === 'shield') {
    const findings = [];
    const srcDir = path.join(root, 'src');
    const scanDir = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) scanDir(full);
        else if (entry.isFile() && /\.(?:js|mjs|cjs|ts|tsx|jsx|py)$/.test(entry.name)) {
          const stat = fs.statSync(full);
          if (stat.size > 200000) continue;
          const rel = path.relative(root, full).replace(/\\/g, '/');
          findings.push(...scanCodeContent(rel, fs.readFileSync(full, 'utf8')));
        }
      }
    };
    if (fs.existsSync(srcDir)) scanDir(srcDir);
    for (const f of findings) {
      process.stdout.write(`${f.severity.toUpperCase()} ${f.id} ${f.file}${f.line ? `:${f.line}` : ''} - ${f.message}\n`);
    }
    const verdict = summarizePlainEnglish(findings);
    process.stdout.write(`${verdict.status.toUpperCase()}: ${verdict.headline}\n`);
    process.exit(verdict.status === 'blocked' ? 1 : 0);
  }

  if (command === 'contracts') {
    const sub = args[1] || 'run';
    if (sub === 'auto') {
      const suggestions = autoDiscoverContracts(root);
      for (const c of suggestions) addContract(root, c);
      if (suggestions.length === 0) process.stdout.write('No starter contracts discovered.\n');
      else process.stdout.write(`Saved ${suggestions.length} contract(s): ${suggestions.map((c) => c.name).join(', ')}\n`);
      return;
    }
    if (sub === 'list') {
      const saved = loadContracts(root);
      if (saved.length === 0) process.stdout.write('No feature contracts saved yet.\n');
      else for (const c of saved) process.stdout.write(`${c.name} [${c.type}] ${c.file || c.command || c.url || ''} - ${c.description}\n`);
      return;
    }
    if (sub !== 'run') {
      process.stderr.write('Usage: savedstate contracts [auto|run|list]\n');
      process.exit(1);
    }
    const report = await runContracts(root);
    process.stdout.write(`${report.plainEnglishSummary}\n`);
    for (const r of report.results) {
      process.stdout.write(`[${r.ok ? 'PASS' : 'FAIL'}] ${r.name} (${r.type}): ${r.reason}\n`);
    }
    process.exit(report.ok ? 0 : 1);
  }

  if (command === 'freeze' || command === 'unfreeze') {
    const rawPaths = args.slice(1);
    if (rawPaths.length === 0) {
      process.stderr.write(`Usage: savedstate ${command} <path...>\n`);
      process.exit(1);
    }
    const normalize = (p) => p.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    const current = loadProjectConfig(root).frozenPaths;
    let next;
    if (command === 'freeze') {
      next = [...current];
      for (const raw of rawPaths) {
        const p = normalize(raw);
        if (p && !next.includes(p)) next.push(p);
      }
    } else {
      const remove = new Set(rawPaths.map(normalize).filter(Boolean));
      next = current.filter((p) => !remove.has(p));
    }
    const updated = writeProjectConfig(root, { frozenPaths: next });
    process.stdout.write(`Frozen paths: ${updated.frozenPaths.join(', ') || 'none'}\n`);
    return;
  }

  process.stdout.write([
    `SavedState ${VERSION}`,
    'Commands:',
    '  init [--yes] [--local-only] [--agents]',
    '  uninstall [--yes]',
    '  doctor',
    '  pin <slot> <value> [watchFile|--unwatch]',
    '  unpin <slot>',
    '  sync [slot]',
    '  lock-check "<command>" [lockedPathOrGlob...] [--exact]',
    '  verify',
    '  capsule [nextTask...]',
    '  config [key] [value]',
    '  history',
    '  vacuum',
    '  clear-dead-ends',
    '  rollback',
    '  status',
    '  mcp',
    '  run [--limit=160000] [--inject=auto|file|stdin] <cli> [args...]',
    '  ui [--port 4747]',
    '  timeline [limit]',
    '  rewind <turnId|-1> [--dry-run]',
    '  shield',
    '  contracts [auto|run|list]',
    '  freeze <path...> / unfreeze <path...>',
    '  version',
    '',
    'Notes:',
    '  init --agents patches .agents/mcp.json.',
    '  lock-check auto-hashes package.json and test configs unless --exact is passed.',
    '  config keys: tokenLimit, rolloverRatio (soft, 0.75), hardRolloverRatio (hard, 0.88),',
    '               ignorePatterns, guardEnvFiles, autoRollback, maxArchiveRows, ...',
    '               shieldEnabled, frozenPaths.',
    '  MCP tools: savedstate_map, savedstate_fault, savedstate_recall, savedstate_verify,',
    '             savedstate_capsule, savedstate_contracts, savedstate_rewind.',
    '  Claude soft rollover waits for .savedstate/turn-complete from the Stop hook; non-Claude',
    '  waits for 2000ms output silence; hard ceiling interrupts immediately.',
    '  Windows: npm install node-pty for full TUI/Ctrl+C support. Pipe fallback exits the',
    '  session on Ctrl+C. Avoid OneDrive-synced folders for SQLite WAL locks.'
  ].join('\n') + '\n');
}

const isDirectEntry = process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename);
if (isDirectEntry) {
  main().catch((err) => {
    process.stderr.write(`${err && err.message ? err.message : err}\n`);
    process.exit(1);
  });
}
