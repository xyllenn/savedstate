import path from 'node:path';
import { VERSION, writeAtomic } from './config.js';
import { buildSkeleton } from './skeleton.js';
import { getGitDiffStat } from './checkpoint.js';
import { scrubText } from './scrub.js';

export function buildCapsule(store, root, reason, lastUserTask = '', maxSkeletonFiles = 60) {
  const slots = store.getSlots();
  const deadEnds = store.getBannedDeadEnds();
  const diffStat = getGitDiffStat(root);
  const skel = buildSkeleton(root, maxSkeletonFiles);
  const verifyCfg = store.getVerifyCheck();

  const frozenSlots = slots.length
    ? slots.map((s) => `- ${s.key}: ${s.value}${s.rejected.length ? ` (rejected: ${s.rejected.join(', ')})` : ''}`).join('\n')
    : '- none';

  const driftLines = slots
    .filter((s) => s.drifted)
    .map((s) => `- ${s.key} (${s.watchFile}): ${s.watchMissing ? 'file missing' : 'file changed outside rule, confirm with user'}`);

  const bannedBlock = deadEnds.length
    ? deadEnds.map((d) => `- [${d.error_hash}] (${d.count}x) ${d.signature}`).join('\n')
    : '- none';

  const verifyLine = verifyCfg
    ? `${verifyCfg.command} (locked files: ${Object.keys(verifyCfg.lockedFiles || {}).join(', ') || 'none'})`
    : 'not configured';

  return [
    `SAVEDSTATE_LOSSLESS_CAPSULE (${VERSION})`,
    'FROZEN_HUMAN_RULES_PREFIX:',
    frozenSlots,
    '',
    `ROLLOVER_REASON: ${reason}`,
    `LOCKED_VERIFY: ${verifyLine}`,
    'DRIFT_ALERTS:',
    driftLines.length ? driftLines.join('\n') : '- none',
    'BANNED_DEAD_ENDS_DO_NOT_RETRY:',
    bannedBlock,
    'LIVE_GIT_DIFF_STAT:',
    diffStat,
    `PROJECT_SKELETON (${skel.shownFiles}/${skel.totalFiles} files):`,
    skel.text || 'none',
    'INSTRUCTIONS:',
    'Call savedstate_fault(file, symbol) to read only the exact symbol and callers needed. Call savedstate_recall(query) or savedstate_recall(id) for verbatim past turns. Call savedstate_verify() before declaring done. Never dump whole files.',
    `RESUME_TASK: ${scrubText(lastUserTask || 'Continue the active task from the current workspace diff.')}`
  ].join('\n');
}

export function writeActiveCapsule(root, capsuleText) {
  const capsulePath = path.join(path.resolve(root), '.savedstate', 'active-capsule.md');
  writeAtomic(capsulePath, `${capsuleText}\n`);
  return capsulePath;
}
