import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { snapshotTurn, listTurns, rewindToTurn, readFileAtTurn } from '../src/timeline.js';
import {
  scanCodeContent,
  scanBashCommand,
  scanDiffBlastRadius,
  detectTypoSquat,
  auditDependencies,
  summarizePlainEnglish,
} from '../src/shield.js';
import {
  addContract,
  runContracts,
  autoDiscoverContracts,
} from '../src/contracts.js';
import { startDashboardServer } from '../src/dashboard.js';
import { evaluatePreTool } from '../src/hooks/pre-tool.js';
import { handleMcpRequest } from '../src/mcp.js';
import { SavedStateStore } from '../src/store.js';

const CLI_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js');

function makeTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'savedstate-modules-'));
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@savedstate.local'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'SavedState Test'], { cwd: dir });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'src', 'app.js'),
    'export function calculateTotal(a, b) {\n  return a + b;\n}\n',
    'utf8'
  );
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

test('timeline captures per-turn shadow snapshots without polluting git log and rewinds cleanly', () => {
  const dir = makeTempGitRepo();
  try {
    const commitsBefore = execFileSync('git', ['rev-list', '--count', 'HEAD'], {
      cwd: dir,
      encoding: 'utf8',
    }).trim();

    const t1 = snapshotTurn(dir, { prompt: 'baseline working app', agent: 'claude' });
    assert.equal(t1.id, 1);

    fs.writeFileSync(
      path.join(dir, 'src', 'app.js'),
      'export function calculateTotal(a, b) {\n  return a + b + 100;\n}\n',
      'utf8'
    );
    fs.writeFileSync(path.join(dir, 'src', 'broken.js'), 'throw new Error("oops");\n', 'utf8');
    const t2 = snapshotTurn(dir, { prompt: 'add discount bug', agent: 'claude' });
    assert.equal(t2.id, 2);
    assert.equal(t2.stats.filesChanged, 2);

    const commitsAfter = execFileSync('git', ['rev-list', '--count', 'HEAD'], {
      cwd: dir,
      encoding: 'utf8',
    }).trim();
    assert.equal(commitsBefore, commitsAfter);

    const oldSrc = readFileAtTurn(dir, 1, 'src/app.js');
    assert.match(oldSrc, /return a \+ b;/);

    const res = rewindToTurn(dir, 1);
    assert.equal(res.ok, true);
    assert.equal(fs.existsSync(path.join(dir, 'src', 'broken.js')), false);
    assert.match(fs.readFileSync(path.join(dir, 'src', 'app.js'), 'utf8'), /return a \+ b;/);

    const turns = listTurns(dir);
    assert.equal(turns.length, 3);
    assert.equal(turns[2].kind, 'pre-rewind-safety');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('shield catches OWASP vulns, destructive bash, silent deletions, and slopsquatting', async () => {
  const codeFindings = scanCodeContent(
    'src/components/Checkout.tsx',
    [
      'const key = "sk-proj-1234567890abcdefghijklmnop";',
      'const pub = process.env.NEXT_PUBLIC_STRIPE_SECRET;',
      'const q = `SELECT * FROM users WHERE id = ${userId}`;',
      'el.innerHTML = userBio;',
    ].join('\n')
  );
  const ids = new Set(codeFindings.map((f) => f.id));
  assert.equal(ids.has('HARDCODED_API_KEY'), true);
  assert.equal(ids.has('FRONTEND_SECRET_LEAK'), true);
  assert.equal(ids.has('SQL_INJECTION_TEMPLATE'), true);
  assert.equal(ids.has('XSS_DANGEROUS_HTML'), true);
  assert.equal(summarizePlainEnglish(codeFindings).status, 'blocked');

  const bashFindings = scanBashCommand('rm -rf / && npm install lodahs');
  assert.equal(bashFindings.some((f) => f.id === 'DESTRUCTIVE_RM'), true);
  assert.equal(bashFindings.some((f) => f.id === 'SLOPSQUAT_TYPO' && f.similarTo === 'lodash'), true);

  assert.equal(detectTypoSquat('lodash'), null);
  assert.equal(detectTypoSquat('expres')?.target, 'express');

  const before = Array.from({ length: 40 }, (_, i) => `const x${i} = ${i};`).join('\n') +
    '\nexport function criticalCheckout() {}\n';
  const after = 'const x0 = 0;\n';
  const blast = scanDiffBlastRadius('src/payments/core.js', before, after, {
    frozenPaths: ['src/payments'],
  });
  const blastIds = new Set(blast.map((f) => f.id));
  assert.equal(blastIds.has('FROZEN_PATH_EDIT'), true);
  assert.equal(blastIds.has('MASSIVE_DELETION'), true);
  assert.equal(blastIds.has('SILENT_EXPORT_REMOVAL'), true);

  const depAudit = await auditDependencies(
    { dependencies: { express: '^4.19.0' } },
    { dependencies: { express: '^4.19.0', 'totally-fake-ai-pkg-999': '^1.0.0' } },
    {
      checkRegistry: true,
      fetchImpl: async () => ({ status: 404, ok: false }),
    }
  );
  assert.equal(depAudit.findings.some((f) => f.id === 'HALLUCINATED_PACKAGE'), true);
});

test('contracts detect feature regressions and auto-discover starter contracts', async () => {
  const dir = makeTempGitRepo();
  try {
    const discovered = autoDiscoverContracts(dir);
    assert.equal(discovered.some((c) => c.type === 'exports' && c.file === 'src/app.js'), true);

    addContract(dir, {
      name: 'checkout-math',
      type: 'exports',
      file: 'src/app.js',
      symbols: ['calculateTotal'],
    });

    const passReport = await runContracts(dir);
    assert.equal(passReport.ok, true);
    assert.equal(passReport.passed, 1);

    fs.writeFileSync(path.join(dir, 'src', 'app.js'), 'export function other() {}\n', 'utf8');
    const failReport = await runContracts(dir);
    assert.equal(failReport.ok, false);
    assert.equal(failReport.failed, 1);
    assert.match(failReport.plainEnglishSummary, /calculateTotal/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('dashboard serves live state over localhost and enforces CSRF on rewind', async () => {
  const dir = makeTempGitRepo();
  const dash = await startDashboardServer(dir, { port: 0 });
  try {
    snapshotTurn(dir, { prompt: 'initial safe state' });

    const stateRes = await fetch(`${dash.url}/api/state`);
    assert.equal(stateRes.status, 200);
    const state = await stateRes.json();
    assert.equal(state.ok, true);
    assert.equal(state.turns.length, 1);

    const blocked = await fetch(`${dash.url}/api/rewind`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ turnId: 1 }),
    });
    assert.equal(blocked.status, 403);

    const allowed = await fetch(`${dash.url}/api/rewind`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-savedstate-token': dash.csrfToken,
      },
      body: JSON.stringify({ turnId: 1 }),
    });
    assert.equal(allowed.status, 200);
    const payload = await allowed.json();
    assert.equal(payload.ok, true);
  } finally {
    await dash.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PreToolUse blocks destructive bash, slopsquat installs, and frozen path edits', () => {
  const dir = makeTempGitRepo();
  try {
    const rm = evaluatePreTool({ tool_name: 'Bash', tool_input: { command: 'rm -rf /' } }, dir);
    assert.equal(rm.block, true);
    assert.match(rm.reason, /Safety Shield/i);

    const typo = evaluatePreTool({ tool_name: 'Bash', tool_input: { command: 'npm install lodahs' } }, dir);
    assert.equal(typo.block, true);
    assert.match(typo.reason, /Safety Shield/i);

    const freeze = spawnSync(process.execPath, [CLI_PATH, 'freeze', 'src'], { cwd: dir, encoding: 'utf8' });
    assert.equal(freeze.status, 0, freeze.stderr);

    const edit = evaluatePreTool(
      {
        tool_name: 'Edit',
        tool_input: { file_path: 'src/app.js', old_string: 'return a + b;', new_string: 'return a - b;' }
      },
      dir
    );
    assert.equal(edit.block, true);
    assert.match(edit.reason, /frozen/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP exposes savedstate_contracts and dry-run savedstate_rewind', async () => {
  const dir = makeTempGitRepo();
  try {
    snapshotTurn(dir, { prompt: 'first turn', agent: 'claude' });
    addContract(dir, { name: 'checkout-math', type: 'exports', file: 'src/app.js', symbols: ['calculateTotal'] });
    const store = new SavedStateStore(dir);
    try {
      const call = (name, args = {}) =>
        handleMcpRequest(
          { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
          dir,
          store
        );

      const contracts = await call('savedstate_contracts');
      assert.equal(contracts.result.isError, false);
      assert.match(contracts.result.content[0].text, /1\/1/);
      assert.match(contracts.result.content[0].text, /PASS/);

      const list = await call('savedstate_rewind', { action: 'list' });
      assert.equal(list.result.isError, false);
      assert.match(list.result.content[0].text, /TURN #1/);

      const preview = await call('savedstate_rewind', { action: 'preview', turnId: 1 });
      assert.equal(preview.result.isError, false);
      const parsed = JSON.parse(preview.result.content[0].text);
      assert.equal(parsed.dryRun, true);
      assert.equal(fs.existsSync(path.join(dir, 'src', 'app.js')), true);
      const turnsAfter = listTurns(dir);
      assert.equal(turnsAfter.length, 1);
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI freeze/unfreeze, contracts auto and run, and shield commands work', () => {
  const dir = makeTempGitRepo();
  try {
    const freeze = spawnSync(process.execPath, [CLI_PATH, 'freeze', 'src', 'package.json'], { cwd: dir, encoding: 'utf8' });
    assert.equal(freeze.status, 0, freeze.stderr);
    let cfg = JSON.parse(fs.readFileSync(path.join(dir, '.savedstate', 'config.json'), 'utf8'));
    assert.deepEqual(cfg.frozenPaths, ['src', 'package.json']);

    const unfreeze = spawnSync(process.execPath, [CLI_PATH, 'unfreeze', 'src'], { cwd: dir, encoding: 'utf8' });
    assert.equal(unfreeze.status, 0, unfreeze.stderr);
    cfg = JSON.parse(fs.readFileSync(path.join(dir, '.savedstate', 'config.json'), 'utf8'));
    assert.deepEqual(cfg.frozenPaths, ['package.json']);

    const auto = spawnSync(process.execPath, [CLI_PATH, 'contracts', 'auto'], { cwd: dir, encoding: 'utf8' });
    assert.equal(auto.status, 0, auto.stderr);
    assert.match(auto.stdout, /Saved 1 contract/);

    const run = spawnSync(process.execPath, [CLI_PATH, 'contracts', 'run'], { cwd: dir, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /All 1\/1 locked features still work/);

    fs.writeFileSync(path.join(dir, 'src', 'app.js'), 'export function other() {}\n', 'utf8');
    const broken = spawnSync(process.execPath, [CLI_PATH, 'contracts', 'run'], { cwd: dir, encoding: 'utf8' });
    assert.equal(broken.status, 1);
    assert.match(broken.stdout, /REGRESSION/);

    const shield = spawnSync(process.execPath, [CLI_PATH, 'shield'], { cwd: dir, encoding: 'utf8' });
    assert.equal(shield.status, 0, shield.stderr);
    assert.match(shield.stdout, /SAFE/);

    fs.writeFileSync(path.join(dir, 'src', 'leak.js'), 'const key = "sk-proj-1234567890abcdefghijklmnop";\n', 'utf8');
    const blocked = spawnSync(process.execPath, [CLI_PATH, 'shield'], { cwd: dir, encoding: 'utf8' });
    assert.equal(blocked.status, 1);
    assert.match(blocked.stdout, /HARDCODED_API_KEY/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
