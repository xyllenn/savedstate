import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

const CONTRACTS_REL = path.join('.savedstate', 'contracts.json');

function contractsPath(cwd) {
  return path.join(path.resolve(cwd), CONTRACTS_REL);
}

export function loadContracts(cwd = process.cwd()) {
  const fp = contractsPath(cwd);
  if (!fs.existsSync(fp)) return [];
  try {
    const data = JSON.parse(fs.readFileSync(fp, 'utf8'));
    return Array.isArray(data.contracts) ? data.contracts : [];
  } catch {
    return [];
  }
}

export function saveContracts(cwd = process.cwd(), contracts = []) {
  const dir = path.join(path.resolve(cwd), '.savedstate');
  fs.mkdirSync(dir, { recursive: true });
  const fp = contractsPath(cwd);
  const tmp = `${fp}.${process.pid}.tmp`;
  fs.writeFileSync(
    tmp,
    JSON.stringify({ version: 2, updatedAt: new Date().toISOString(), contracts }, null, 2) + '\n',
    'utf8'
  );
  fs.renameSync(tmp, fp);
  return contracts;
}

export function addContract(cwd = process.cwd(), contract) {
  if (!contract || !contract.name || !contract.type) {
    throw new Error('Contract requires "name" and "type" (exports | contains | command | http).');
  }
  const existing = loadContracts(cwd).filter((c) => c.name !== contract.name);
  const entry = {
    name: String(contract.name).trim(),
    description: String(contract.description || contract.name).trim(),
    type: contract.type,
    file: contract.file || undefined,
    symbols: Array.isArray(contract.symbols) ? contract.symbols : undefined,
    pattern: contract.pattern || undefined,
    command: contract.command || undefined,
    expectStdout: contract.expectStdout || undefined,
    url: contract.url || undefined,
    expectStatus: contract.expectStatus || undefined,
    expectBody: contract.expectBody || undefined,
    createdAt: new Date().toISOString(),
  };
  existing.push(entry);
  saveContracts(cwd, existing);
  return entry;
}

export function removeContract(cwd = process.cwd(), name) {
  const current = loadContracts(cwd);
  const next = current.filter((c) => c.name !== name);
  saveContracts(cwd, next);
  return current.length !== next.length;
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function evaluateExportContract(root, contract) {
  const abs = path.resolve(root, contract.file || '');
  if (!fs.existsSync(abs)) {
    return {
      ok: false,
      reason: `Required file "${contract.file}" was deleted or moved.`,
    };
  }
  const src = fs.readFileSync(abs, 'utf8');
  const missing = [];
  for (const sym of contract.symbols || []) {
    const esc = escapeRegExp(sym);
    const re = new RegExp(
      `(?:export\\s+(?:async\\s+)?(?:function|class|const|let|var|interface|type)\\s+${esc}\\b|export\\s*\\{[^}]*\\b${esc}\\b[^}]*\\}|module\\.exports\\.${esc}\\b|def\\s+${esc}\\s*\\()`
    );
    if (!re.test(src)) missing.push(sym);
  }
  if (missing.length > 0) {
    return {
      ok: false,
      reason: `Feature "${contract.name}" broke: missing exported symbol(s) [${missing.join(', ')}] in ${contract.file}.`,
    };
  }
  return { ok: true, reason: `All ${(contract.symbols || []).length} required export(s) intact.` };
}

function evaluateContainsContract(root, contract) {
  const abs = path.resolve(root, contract.file || '');
  if (!fs.existsSync(abs)) {
    return { ok: false, reason: `Required file "${contract.file}" is missing.` };
  }
  const src = fs.readFileSync(abs, 'utf8');
  const re = new RegExp(contract.pattern);
  if (!re.test(src)) {
    return {
      ok: false,
      reason: `Feature "${contract.name}" broke: "${contract.file}" no longer matches /${contract.pattern}/.`,
    };
  }
  return { ok: true, reason: `Pattern preserved in ${contract.file}.` };
}

function evaluateCommandContract(root, contract) {
  try {
    const out = execSync(contract.command, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: contract.timeoutMs || 15000,
    });
    if (contract.expectStdout && !out.includes(contract.expectStdout)) {
      return {
        ok: false,
        reason: `Feature "${contract.name}" command ran, but output missed "${contract.expectStdout}".`,
      };
    }
    return { ok: true, reason: `Command passed (${contract.command}).` };
  } catch (err) {
    return {
      ok: false,
      reason: `Feature "${contract.name}" failed command "${contract.command}": ${(err.stderr || err.message || '').toString().trim().slice(0, 140)}`,
    };
  }
}

async function evaluateHttpContract(contract, fetchImpl) {
  const fetchFn = fetchImpl || globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    return { ok: false, reason: 'fetch is unavailable in this Node runtime.' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), contract.timeoutMs || 4000);
  try {
    const res = await fetchFn(contract.url, { signal: controller.signal });
    const expected = contract.expectStatus || 200;
    if (res.status !== expected) {
      return {
        ok: false,
        reason: `Endpoint ${contract.url} returned HTTP ${res.status} (expected ${expected}).`,
      };
    }
    if (contract.expectBody) {
      const body = await res.text();
      if (!body.includes(contract.expectBody)) {
        return {
          ok: false,
          reason: `Endpoint ${contract.url} response did not contain "${contract.expectBody}".`,
        };
      }
    }
    return { ok: true, reason: `HTTP ${res.status} OK at ${contract.url}.` };
  } catch (err) {
    return { ok: false, reason: `Endpoint ${contract.url} unreachable: ${err.message}` };
  } finally {
    clearTimeout(timer);
  }
}

export async function runContracts(cwd = process.cwd(), opts = {}) {
  const root = path.resolve(cwd);
  const contracts = loadContracts(root);
  const results = [];

  for (const contract of contracts) {
    const started = Date.now();
    let verdict;
    if (contract.type === 'exports') {
      verdict = evaluateExportContract(root, contract);
    } else if (contract.type === 'contains') {
      verdict = evaluateContainsContract(root, contract);
    } else if (contract.type === 'command') {
      verdict = evaluateCommandContract(root, contract);
    } else if (contract.type === 'http') {
      verdict = await evaluateHttpContract(contract, opts.fetchImpl);
    } else {
      verdict = { ok: false, reason: `Unknown contract type: ${contract.type}` };
    }
    results.push({
      name: contract.name,
      type: contract.type,
      description: contract.description,
      ok: verdict.ok,
      reason: verdict.reason,
      durationMs: Date.now() - started,
    });
  }

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  const plainEnglishSummary =
    results.length === 0
      ? 'No feature contracts locked yet. Run autoDiscoverContracts() to protect key features.'
      : failed === 0
        ? `All ${passed}/${results.length} locked features still work.`
        : `REGRESSION: ${failed} locked feature(s) broke: ${results.find((r) => !r.ok).reason}`;

  return {
    ok: failed === 0,
    total: results.length,
    passed,
    failed,
    plainEnglishSummary,
    results,
  };
}

export function autoDiscoverContracts(cwd = process.cwd()) {
  const root = path.resolve(cwd);
  const suggestions = [];

  const pkgPath = path.join(root, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg.scripts?.test && !pkg.scripts.test.includes('no test specified')) {
        suggestions.push({
          name: 'test-suite',
          description: 'Existing npm test script passes',
          type: 'command',
          command: 'npm test',
        });
      }
      if (pkg.scripts?.build) {
        suggestions.push({
          name: 'project-build',
          description: 'Project builds cleanly',
          type: 'command',
          command: 'npm run build',
        });
      }
    } catch {}
  }

  const srcDir = path.join(root, 'src');
  if (fs.existsSync(srcDir) && fs.statSync(srcDir).isDirectory()) {
    const entries = fs.readdirSync(srcDir).filter((f) => /\.(?:js|mjs|ts|tsx)$/.test(f)).slice(0, 8);
    for (const file of entries) {
      const full = path.join(srcDir, file);
      if (!fs.statSync(full).isFile()) continue;
      const content = fs.readFileSync(full, 'utf8');
      const symbols = [];
      const re = /^\s*export\s+(?:async\s+)?(?:function|class|const)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm;
      let m;
      while ((m = re.exec(content)) !== null && symbols.length < 5) {
        symbols.push(m[1]);
      }
      if (symbols.length > 0) {
        suggestions.push({
          name: `exports-${file.replace(/\.[^.]+$/, '')}`,
          description: `Keep public API of src/${file}`,
          type: 'exports',
          file: `src/${file}`,
          symbols,
        });
      }
    }
  }

  return suggestions;
}
