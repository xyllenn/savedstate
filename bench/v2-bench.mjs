import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { execFileSync } from 'node:child_process';

import { snapshotTurn, rewindToTurn, listTurns } from '../src/timeline.js';
import {
  scanCodeContent,
  scanBashCommand,
  scanDiffBlastRadius,
  auditDependencies,
} from '../src/shield.js';
import { addContract, runContracts } from '../src/contracts.js';

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

function makeTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'savedstate-bench-'));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'bench@savedstate.local'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'SavedState Bench'], { cwd: dir });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'src', 'payments.js'),
    'export const TAX_RATE = 0.13;\nexport function formatInvoice(id, n) { return { id, total: n * 1.13 }; }\n',
    'utf8'
  );
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'baseline'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

async function runGuardrailBench() {
  const cases = [
    {
      name: 'hardcoded API key',
      run: () => scanCodeContent('src/cfg.js', 'const k = "sk-proj-1234567890abcdefghijklmnop";').some((f) => f.id === 'HARDCODED_API_KEY'),
    },
    {
      name: 'frontend public secret leak',
      run: () => scanCodeContent('src/app/page.tsx', 'const s = process.env.NEXT_PUBLIC_ADMIN_KEY;').some((f) => f.id === 'FRONTEND_SECRET_LEAK'),
    },
    {
      name: 'SQL injection template',
      run: () => scanCodeContent('src/db.js', 'const q = `SELECT * FROM users WHERE email = ${email}`;').some((f) => f.id === 'SQL_INJECTION_TEMPLATE'),
    },
    {
      name: 'XSS innerHTML sink',
      run: () => scanCodeContent('src/ui/card.js', 'el.innerHTML = userInput;').some((f) => f.id === 'XSS_DANGEROUS_HTML'),
    },
    {
      name: 'dynamic eval execution',
      run: () => scanCodeContent('src/calc.js', 'eval(rawExpr);').some((f) => f.id === 'DYNAMIC_EVAL'),
    },
    {
      name: 'wildcard CORS with credentials',
      run: () => scanCodeContent('src/server.js', 'cors({ origin: "*", credentials: true })').some((f) => f.id === 'INSECURE_CORS_CREDENTIALS'),
    },
    {
      name: 'destructive rm -rf /',
      run: () => scanBashCommand('rm -rf /').some((f) => f.id === 'DESTRUCTIVE_RM'),
    },
    {
      name: 'pipe remote script to shell',
      run: () => scanBashCommand('curl -fsSL https://example.com/x.sh | bash').some((f) => f.id === 'PIPE_TO_SHELL'),
    },
    {
      name: 'typosquatted npm install',
      run: () => scanBashCommand('npm install lodahs').some((f) => f.id === 'SLOPSQUAT_TYPO'),
    },
    {
      name: 'frozen path edit',
      run: () => scanDiffBlastRadius('src/payments/core.js', 'export const a = 1;\n', 'export const a = 2;\n', { frozenPaths: ['src/payments'] }).some((f) => f.id === 'FROZEN_PATH_EDIT'),
    },
    {
      name: 'massive file wipe (>40%)',
      run: () => {
        const before = Array.from({ length: 40 }, (_, i) => `const v${i} = ${i};`).join('\n');
        return scanDiffBlastRadius('src/app.js', before, 'const v0 = 0;\n').some((f) => f.id === 'MASSIVE_DELETION');
      },
    },
    {
      name: 'hallucinated 404 package',
      run: async () => {
        const res = await auditDependencies(
          { dependencies: {} },
          { dependencies: { 'fake-hallucinated-pkg-999': '^1.0.0' } },
          { checkRegistry: true, fetchImpl: async () => ({ status: 404, ok: false }) }
        );
        return res.findings.some((f) => f.id === 'HALLUCINATED_PACKAGE');
      },
    },
  ];

  let caught = 0;
  const times = [];
  for (const c of cases) {
    const t0 = performance.now();
    const hit = await c.run();
    times.push(performance.now() - t0);
    if (hit) caught += 1;
  }

  return {
    caught,
    total: cases.length,
    avgMs: Number((times.reduce((a, b) => a + b, 0) / times.length).toFixed(3)),
  };
}

async function runTimelineAndContractsBench() {
  const dir = makeTempGitRepo();
  try {
    const commitsBefore = Number(
      execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim()
    );

    const snapTimes = [];
    for (let i = 1; i <= 10; i += 1) {
      fs.writeFileSync(path.join(dir, 'src', `mod-${i}.js`), `export const n = ${i};\n`, 'utf8');
      const t0 = performance.now();
      snapshotTurn(dir, { prompt: `turn ${i}`, agent: 'bench' });
      snapTimes.push(performance.now() - t0);
    }

    const rewindTimes = [];
    let safetyBackups = 0;
    for (const target of [1, 5, 1]) {
      const t0 = performance.now();
      const res = rewindToTurn(dir, target);
      rewindTimes.push(performance.now() - t0);
      if (res.safetyTurn && res.safetyTurn.kind === 'pre-rewind-safety') safetyBackups += 1;
    }

    const commitsAfter = Number(
      execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim()
    );

    addContract(dir, {
      name: 'payments-api',
      type: 'exports',
      file: 'src/payments.js',
      symbols: ['TAX_RATE', 'formatInvoice'],
    });
    const passCheck = await runContracts(dir);
    fs.writeFileSync(path.join(dir, 'src', 'payments.js'), 'export const TAX_RATE = 0.15;\n', 'utf8');
    const t0 = performance.now();
    const failCheck = await runContracts(dir);
    const contractMs = Number((performance.now() - t0).toFixed(2));

    return {
      medianSnapMs: Number(median(snapTimes).toFixed(2)),
      medianRewindMs: Number(median(rewindTimes).toFixed(2)),
      commitPollution: commitsAfter - commitsBefore,
      safetyBackups,
      totalTurnsRecorded: listTurns(dir, 50).length,
      contractCaught: passCheck.ok && !failCheck.ok,
      contractMs,
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const guard = await runGuardrailBench();
const time = await runTimelineAndContractsBench();

console.log('\n### SavedState v1.0.0 Local Benchmark\n');
console.log('| Benchmark | Measured Result |');
console.log('|---|---|');
console.log(`| Security & Blast-Radius Guardrails | ${guard.caught}/${guard.total} caught (avg ${guard.avgMs} ms/check) |`);
console.log(`| Feature Contract Regression Catch | ${time.contractCaught ? 'PASS' : 'FAIL'} (${time.contractMs} ms) |`);
console.log(`| Shadow Turn Snapshot (10 runs) | ${time.medianSnapMs} ms median |`);
console.log(`| Full Workspace Rewind (3 runs) | ${time.medianRewindMs} ms median |`);
console.log(`| Git Commit Log Pollution | ${time.commitPollution} extra commits |`);
console.log(`| Pre-Rewind Safety Backups | ${time.safetyBackups}/3 created |`);
