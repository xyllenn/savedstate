import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { listTurns, rewindToTurn } from './timeline.js';
import { runContracts } from './contracts.js';
import { scanCodeContent, summarizePlainEnglish } from './shield.js';
import { VERSION } from './config.js';

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function quickWorkspaceShieldScan(cwd) {
  const root = path.resolve(cwd);
  const srcDir = path.join(root, 'src');
  const findings = [];
  if (!fs.existsSync(srcDir)) return { findings, summary: summarizePlainEnglish([]) };

  const stack = [srcDir];
  let scanned = 0;
  while (stack.length > 0 && scanned < 60) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && /\.(?:js|mjs|cjs|ts|tsx|jsx|py)$/.test(entry.name)) {
        const stat = fs.statSync(full);
        if (stat.size > 200_000) continue;
        scanned += 1;
        const rel = path.relative(root, full).replace(/\\/g, '/');
        findings.push(...scanCodeContent(rel, fs.readFileSync(full, 'utf8')));
      }
    }
  }
  return { scannedFiles: scanned, findings, summary: summarizePlainEnglish(findings) };
}

function buildUniversalHandoff(cwd, turns, contractsReport) {
  const latest = turns.length > 0 ? turns[turns.length - 1] : null;
  const lines = [
    '# SavedState Universal AI Handoff Capsule',
    `Project: ${path.basename(path.resolve(cwd))}`,
    `Generated: ${new Date().toISOString()}`,
    '',
    '## Current State',
    latest
      ? `- Latest Turn #${latest.id}: "${latest.prompt}" (${latest.plainSummary})`
      : '- No timeline snapshots recorded yet.',
    `- Feature Contracts: ${contractsReport.plainEnglishSummary}`,
    '',
    '## Instructions for Next AI Agent',
    '1. Do NOT break any locked Feature Contracts listed below.',
    '2. Continue cleanly from the latest turn without redoing completed work.',
  ];
  if (contractsReport.results.length > 0) {
    lines.push('', '## Locked Features');
    for (const r of contractsReport.results) {
      lines.push(`- [${r.ok ? 'PASS' : 'FAIL'}] ${r.name}: ${r.reason}`);
    }
  }
  return lines.join('\n');
}

function renderDashboardHtml(csrfToken, projectName) {
  const safeName = projectName.replace(/[<>&"]/g, '');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>SavedState Cockpit v${VERSION} - ${safeName}</title>
<style>
  :root { --bg:#0b0f17; --card:#131a26; --border:#233044; --text:#e6edf3; --muted:#8b9bb4; --green:#22c55e; --amber:#f59e0b; --red:#ef4444; --accent:#38bdf8; }
  * { box-sizing:border-box; }
  body { margin:0; font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif; background:var(--bg); color:var(--text); padding:24px; }
  .wrap { max-width:1080px; margin:0 auto; }
  header { display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px; margin-bottom:20px; }
  h1 { margin:0; font-size:22px; letter-spacing:-0.02em; }
  .pill { display:inline-block; padding:4px 10px; border-radius:999px; font-size:12px; font-weight:600; }
  .ok { background:rgba(34,197,94,.16); color:var(--green); }
  .warn { background:rgba(245,158,11,.16); color:var(--amber); }
  .bad { background:rgba(239,68,68,.16); color:var(--red); }
  .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(310px,1fr)); gap:16px; margin-bottom:16px; }
  .card { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:16px; }
  .card h2 { margin:0 0 12px; font-size:15px; color:var(--muted); text-transform:uppercase; letter-spacing:.06em; }
  button { background:#1e293b; color:var(--text); border:1px solid var(--border); border-radius:8px; padding:7px 12px; cursor:pointer; font-size:13px; font-weight:600; }
  button:hover { border-color:var(--accent); color:#fff; }
  button.primary { background:#0284c7; border-color:#0284c7; }
  .row { display:flex; justify-content:space-between; align-items:center; gap:10px; padding:10px 0; border-top:1px solid var(--border); }
  .row:first-of-type { border-top:none; }
  .muted { color:var(--muted); font-size:12px; }
  pre { background:#080c12; border:1px solid var(--border); padding:12px; border-radius:8px; overflow:auto; font-size:12px; white-space:pre-wrap; }
  #toast { position:fixed; bottom:18px; right:18px; background:#1e293b; border:1px solid var(--accent); padding:10px 14px; border-radius:8px; display:none; font-size:13px; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>SavedState Cockpit · ${safeName} <span class="pill ok">v${VERSION}</span></h1>
      <div class="muted" id="healthLine">Loading live state...</div>
    </div>
    <div style="display:flex;gap:8px;flex-wrap:wrap">
      <button onclick="runShield()">Scan Security</button>
      <button onclick="runContractsNow()">Check Locked Features</button>
      <button class="primary" onclick="copyHandoff()">Switch AI (Copy Handoff)</button>
    </div>
  </header>

  <div class="grid">
    <section class="card">
      <h2>Time-Machine (Per-Turn Save States)</h2>
      <div id="timelineList" class="muted">No turns recorded yet.</div>
    </section>

    <section class="card">
      <h2>Feature Contracts (Anti-Whack-a-Mole)</h2>
      <div id="contractsList" class="muted">No feature contracts configured yet.</div>
    </section>
  </div>

  <section class="card" style="margin-bottom:16px">
    <h2>Vibecoder Security Shield</h2>
    <div id="shieldList" class="muted">Click "Scan Security" to inspect your workspace.</div>
  </section>

  <section class="card">
    <h2>Universal AI Handoff Capsule</h2>
    <pre id="handoffBox">Loading...</pre>
  </section>
</div>
<div id="toast"></div>
<script>
const CSRF = ${JSON.stringify(csrfToken)};
let latestHandoff = '';

function toast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.style.display = 'block';
  setTimeout(() => { el.style.display = 'none'; }, 2800);
}

function esc(s) {
  return String(s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
}

async function loadState() {
  const res = await fetch('/api/state');
  const data = await res.json();
  latestHandoff = data.handoff || '';
  document.getElementById('handoffBox').textContent = latestHandoff;
  document.getElementById('healthLine').textContent =
    data.contracts.plainEnglishSummary + ' · ' + data.shield.summary.headline;

  const tl = document.getElementById('timelineList');
  if (!data.turns.length) {
    tl.innerHTML = '<div class="muted">No turns recorded yet.</div>';
  } else {
    tl.innerHTML = data.turns.slice().reverse().map(t =>
      '<div class="row"><div><strong>Turn #' + t.id + '</strong> ' + esc(t.prompt) +
      '<div class="muted">' + esc(t.plainSummary) + ' · ' + esc(t.isoTime) + '</div></div>' +
      '<button onclick="rewind(' + t.id + ')">Rewind Here</button></div>'
    ).join('');
  }

  const cl = document.getElementById('contractsList');
  if (!data.contracts.results.length) {
    cl.innerHTML = '<div class="muted">No feature contracts locked yet.</div>';
  } else {
    cl.innerHTML = data.contracts.results.map(r =>
      '<div class="row"><div><strong>' + esc(r.name) + '</strong><div class="muted">' +
      esc(r.reason) + '</div></div><span class="pill ' + (r.ok ? 'ok' : 'bad') + '">' +
      (r.ok ? 'PASS' : 'BROKEN') + '</span></div>'
    ).join('');
  }

  renderShield(data.shield);
}

function renderShield(shield) {
  const el = document.getElementById('shieldList');
  if (!shield.findings.length) {
    el.innerHTML = '<span class="pill ok">ALL CLEAR</span> <span class="muted">' + esc(shield.summary.headline) + '</span>';
    return;
  }
  el.innerHTML = shield.findings.map(f =>
    '<div class="row"><div><strong>' + esc(f.id) + '</strong> · ' + esc(f.file || '') +
    (f.line ? ':' + f.line : '') + '<div class="muted">' + esc(f.message) + '</div></div>' +
    '<span class="pill ' + (f.severity === 'critical' ? 'bad' : 'warn') + '">' +
    esc(f.severity.toUpperCase()) + '</span></div>'
  ).join('');
}

async function rewind(turnId) {
  if (!confirm('Rewind workspace to Turn #' + turnId + '? (An automatic safety snapshot will be saved first.)')) return;
  const res = await fetch('/api/rewind', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-savedstate-token': CSRF },
    body: JSON.stringify({ turnId }),
  });
  const data = await res.json();
  toast(data.ok ? 'Rewound to Turn #' + turnId + ' (safety snapshot #' + data.safetyTurn.id + ' saved)' : 'Error: ' + data.error);
  await loadState();
}

async function runContractsNow() {
  const res = await fetch('/api/contracts/run', {
    method: 'POST',
    headers: { 'x-savedstate-token': CSRF },
  });
  const data = await res.json();
  toast(data.plainEnglishSummary);
  await loadState();
}

async function runShield() {
  const res = await fetch('/api/shield/scan', {
    method: 'POST',
    headers: { 'x-savedstate-token': CSRF },
  });
  const data = await res.json();
  renderShield(data);
  toast(data.summary.headline);
}

async function copyHandoff() {
  try {
    await navigator.clipboard.writeText(latestHandoff);
    toast('Universal AI Handoff Capsule copied to clipboard!');
  } catch {
    toast('Select and copy the capsule box below.');
  }
}

loadState();
</script>
</body>
</html>`;
}

export function startDashboardServer(cwd = process.cwd(), opts = {}) {
  const root = path.resolve(cwd);
  const host = '127.0.0.1';
  const port = typeof opts.port === 'number' ? opts.port : 4747;
  const csrfToken = crypto.randomBytes(24).toString('hex');

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${host}`);

      if (req.method === 'GET' && url.pathname === '/') {
        const html = renderDashboardHtml(csrfToken, path.basename(root));
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(html);
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/state') {
        let turns = [];
        try {
          turns = listTurns(root, 40);
        } catch {
          turns = [];
        }
        const contracts = await runContracts(root);
        const shield = quickWorkspaceShieldScan(root);
        const handoff = buildUniversalHandoff(root, turns, contracts);
        sendJson(res, 200, { ok: true, turns, contracts, shield, handoff });
        return;
      }

      if (req.method === 'POST') {
        if (req.headers['x-savedstate-token'] !== csrfToken) {
          sendJson(res, 403, { ok: false, error: 'Missing or invalid CSRF token' });
          return;
        }

        if (url.pathname === '/api/rewind') {
          const body = await readJsonBody(req);
          const result = rewindToTurn(root, body.turnId);
          sendJson(res, 200, result);
          return;
        }

        if (url.pathname === '/api/contracts/run') {
          const report = await runContracts(root);
          sendJson(res, 200, report);
          return;
        }

        if (url.pathname === '/api/shield/scan') {
          const shield = quickWorkspaceShieldScan(root);
          sendJson(res, 200, shield);
          return;
        }
      }

      sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message });
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const addr = server.address();
      resolve({
        server,
        host,
        port: addr.port,
        url: `http://${host}:${addr.port}`,
        csrfToken,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}
