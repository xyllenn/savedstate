import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { scrubText, stripAnsi, isSensitiveEnvPath } from '../src/scrub.js';
import { SavedStateStore } from '../src/store.js';
import { buildSkeleton, faultSymbol } from '../src/skeleton.js';
import { lockVerifyCommand, runLockedVerify } from '../src/verify.js';
import { handleMcpRequest } from '../src/mcp.js';
import { patchJsonFileSafe, upsertCodexTomlMcp, removeCodexTomlMcp } from '../src/installer.js';
import { captureBaseline, rollbackToBaseline, isGitRepo } from '../src/checkpoint.js';
import { TerminalInputTracker, isMeaningfulPrompt, RolloverCircuitBreaker } from '../src/input-filter.js';
import { evaluatePreTool } from '../src/hooks/pre-tool.js';
import { readTranscriptSnapshot, ingestTranscriptIncremental } from '../src/tokens.js';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'savedstate-rc1-'));
}

test('secret scrubbing covers env, json, jwt, db urls, pem, and sensitive path guard', () => {
  const sample = [
    '\x1b[31mAPI_KEY="super_secret_12345"\x1b[0m',
    "DB_PASS='another_secret_99'",
    '{"refreshToken": "tok_live_987654321"}',
    'postgres://admin:mySecretPass@db.internal:5432/app',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturevalue12345',
    'whsec_abcdefghijklmnopqrstuvwxyz123456',
    'npm_1234567890abcdefghijklmnop',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----'
  ].join('\n');

  const out = scrubText(stripAnsi(sample));
  assert.doesNotMatch(out, /super_secret_12345/);
  assert.doesNotMatch(out, /another_secret_99/);
  assert.doesNotMatch(out, /tok_live_987654321/);
  assert.doesNotMatch(out, /mySecretPass/);
  assert.doesNotMatch(out, /signaturevalue12345/);
  assert.doesNotMatch(out, /whsec_abc/);
  assert.doesNotMatch(out, /npm_12345/);
  assert.doesNotMatch(out, /MIIEowIBAAKCAQEA/);
  assert.doesNotMatch(out, /\x1b/);

  assert.equal(isSensitiveEnvPath('.env'), true);
  assert.equal(isSensitiveEnvPath('.env.production'), true);
  assert.equal(isSensitiveEnvPath('.env.example'), false);
});

test('skeleton blocks traversal, handles regex/template braces, scrubs code, and suggests symbols', () => {
  const dir = makeTempDir();
  const sibling = `${dir}-secret`;
  fs.mkdirSync(sibling, { recursive: true });
  fs.writeFileSync(path.join(sibling, 'leak.js'), 'export function steal() { return 1; }\n');

  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'pay.js'), [
    'export function applyPromo(code) {',
    '  const re = /\\{foo\\}/;',
    '  const tpl = `prefix } ${code ? "{ok}" : "}"} suffix`;',
    '  const key = "sk-ant-1234567890abcdef1234";',
    '  if (re.test(tpl) && code === "SAVE10") {',
    '    return 0.9;',
    '  }',
    '  return 1;',
    '}'
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'src', 'checkout.js'), 'export function run() { return applyPromo("SAVE10"); }\n');
  fs.writeFileSync(path.join(dir, '.env'), 'SECRET_KEY=topsecret\n');

  const escapeAttempt = faultSymbol(dir, `../${path.basename(sibling)}/leak.js`, 'steal');
  assert.ok(escapeAttempt.error);

  const envAttempt = faultSymbol(dir, '.env', 'SECRET_KEY');
  assert.ok(envAttempt.error);

  const miss = faultSymbol(dir, 'src/pay.js', 'doesNotExist');
  assert.match(miss.error, /Available symbols: applyPromo:1/);

  const ok = faultSymbol(dir, 'src/pay.js', 'applyPromo');
  assert.equal(ok.error, undefined);
  assert.match(ok.code, /return 1;/);
  assert.doesNotMatch(ok.code, /sk-ant-1234567890abcdef1234/);
  assert.equal(ok.blastTotalHits, 1);

  const skel = buildSkeleton(dir, 1);
  assert.equal(skel.truncated, true);
  assert.match(skel.text, /SKELETON_TRUNCATED/);

  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(sibling, { recursive: true, force: true });
});

test('store handles slot flipping, drift, safe FTS5 pruning, and error cooldown', () => {
  const dir = makeTempDir();
  const watched = path.join(dir, 'ui.js');
  fs.writeFileSync(watched, 'export const color = "red";\n');

  const store = new SavedStateStore(dir);
  store.setHumanSlot('button_color', 'red', 'ui.js');
  store.setHumanSlot('button_color', 'blue');

  let slots = store.getSlots();
  assert.equal(slots[0].value, 'blue');
  assert.deepEqual(slots[0].rejected, ['red']);
  assert.equal(slots[0].drifted, false);

  fs.writeFileSync(watched, 'export const color = "purple";\n');
  slots = store.getSlots();
  assert.equal(slots[0].drifted, true);

  store.syncSlots('button_color');
  slots = store.getSlots();
  assert.equal(slots[0].drifted, false);

  const p1 = store.archivePage('s1', 'assistant', 'oldest ephemeral note alpha');
  const p2 = store.archivePage('s1', 'assistant', 'TypeError: auto-compact NOT working in checkout/promo');
  assert.equal(store.getPageById(p2).id, p2);

  const pruned = store.pruneArchive(1);
  assert.equal(pruned, 1);
  assert.equal(store.getPageById(p1), null);
  assert.equal(store.searchArchive('TypeError: auto-compact NOT').length, 1);
  assert.equal(store.getStats().integrity, 'ok');

  const first = store.recordError('TypeError: cannot read x at a.js:12:4', 15000, 2);
  const dup = store.recordError('TypeError: cannot read x at a.js:99:1', 15000, 2);
  assert.equal(first.count, 1);
  assert.equal(dup.deduplicated, true);
  assert.equal(dup.banned, false);

  store.bumpAttemptWindow();
  const second = store.recordError('TypeError: cannot read x at a.js:12:4', 15000, 2);
  assert.equal(second.count, 2);
  assert.equal(second.banned, true);

  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('locked verify detects tampering and PreToolUse hook blocks edits to locked tests', () => {
  const dir = makeTempDir();
  const testFile = path.join(dir, 'check.js');
  fs.writeFileSync(testFile, 'process.exit(0);\n');

  const store = new SavedStateStore(dir);
  lockVerifyCommand(store, dir, `${JSON.stringify(process.execPath)} check.js`, ['check.js']);
  store.close();

  const blockEdit = evaluatePreTool({ tool_name: 'Edit', tool_input: { file_path: 'check.js' } }, dir);
  assert.equal(blockEdit.block, true);

  const blockEnv = evaluatePreTool({ tool_name: 'Read', tool_input: { file_path: '.env' } }, dir);
  assert.equal(blockEnv.block, true);

  const store2 = new SavedStateStore(dir);
  const pass = runLockedVerify(store2, dir);
  assert.equal(pass.ok, true);

  fs.writeFileSync(testFile, 'process.exit(0); const cheated = true;\n');
  const tampered = runLockedVerify(store2, dir);
  assert.equal(tampered.ok, false);
  assert.equal(tampered.tampered, true);

  store2.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('dual-era MCP handles 2024/2025 initialize and 2026-07-28 server/discover + stateless calls', () => {
  const dir = makeTempDir();
  const store = new SavedStateStore(dir);

  const legacyInit = handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }, dir, store);
  assert.equal(legacyInit.result.protocolVersion, '2025-11-25');

  const discover = handleMcpRequest({ jsonrpc: '2.0', id: 2, method: 'server/discover' }, dir, store);
  assert.equal(discover.result.resultType, 'complete');
  assert.ok(discover.result.protocolVersions.includes('2026-07-28'));

  const modernCall = handleMcpRequest({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {
      name: 'savedstate_capsule',
      arguments: { reason: 'TEST', task: 'Fix checkout' },
      _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' }
    }
  }, dir, store);
  assert.equal(modernCall.result.resultType, 'complete');
  assert.equal(fs.existsSync(path.join(dir, '.savedstate', 'active-capsule.md')), true);

  const badMethod = handleMcpRequest({ jsonrpc: '2.0', id: 4, method: 'unknown/rpc' }, dir, store);
  assert.equal(badMethod.error.code, -32601);

  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('safe JSON and Codex TOML patchers preserve unrelated config sections', () => {
  const dir = makeTempDir();
  const cfg = path.join(dir, 'settings.json');
  const jsonc = '{\n  // comment\n  "theme": "dark",\n}\n';
  fs.writeFileSync(cfg, jsonc);

  const res = patchJsonFileSafe(cfg, (d) => {
    d.autoCompactEnabled = false;
    return d;
  });
  assert.equal(res.ok, false);
  assert.equal(fs.readFileSync(cfg, 'utf8'), jsonc);

  const tomlIn = 'model = "gpt-5.6-sol"\n\n[mcp_servers.other]\ncommand = "echo"\n';
  const tomlAdded = upsertCodexTomlMcp(tomlIn, '/usr/bin/node', '/opt/savedstate/src/cli.js');
  assert.match(tomlAdded, /\[mcp_servers\.other\]/);
  assert.match(tomlAdded, /\[mcp_servers\.savedstate\]/);
  const tomlRemoved = removeCodexTomlMcp(tomlAdded);
  assert.equal(tomlRemoved.removed, true);
  assert.doesNotMatch(tomlRemoved.text, /\[mcp_servers\.savedstate\]/);
  assert.match(tomlRemoved.text, /\[mcp_servers\.other\]/);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('terminal input filter strips ANSI arrow sequences and circuit breaker limits rapid rollovers', () => {
  const tracker = new TerminalInputTracker();
  const lines = tracker.feed('\x1b[A\x1b[Dfix promo\x7f\x7f\x7f\x7f\x7fcheckout math\r');
  assert.deepEqual(lines, ['fix checkout math']);
  assert.equal(isMeaningfulPrompt('y'), false);
  assert.equal(isMeaningfulPrompt('/clear'), false);
  assert.equal(isMeaningfulPrompt('fix checkout math'), true);

  const breaker = new RolloverCircuitBreaker(2, 60000);
  assert.equal(breaker.allow(1000), true);
  assert.equal(breaker.allow(2000), true);
  assert.equal(breaker.allow(3000), false);
  assert.equal(breaker.allow(65000), true);
});

test('transcript snapshot and incremental archiver read usage without duplicating rows', () => {
  const dir = makeTempDir();
  const jsonl = path.join(dir, 'session.jsonl');
  const line1 = JSON.stringify({ type: 'user', message: { role: 'user', content: 'Fix the Stripe promo discount bug' } });
  const line2 = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'Checking applyPromo now', usage: { input_tokens: 45000, cache_read_input_tokens: 20000, output_tokens: 1500 } } });
  fs.writeFileSync(jsonl, `${line1}\n${line2}\n`);

  const snap = readTranscriptSnapshot(jsonl, 0);
  assert.equal(snap.tokens, 66500);
  assert.equal(snap.lastUserText, 'Fix the Stripe promo discount bug');

  const store = new SavedStateStore(dir);
  assert.equal(ingestTranscriptIncremental(store, jsonl, 's1'), 2);
  assert.equal(ingestTranscriptIncremental(store, jsonl, 's1'), 0);
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('checkpoint rollback preserves pre-session edits, cleans staged AI files, and refuses rollback after new commit', () => {
  const dir = makeTempDir();
  try {
    execSync('git init', { cwd: dir, stdio: 'ignore' });
    execSync('git config user.email "test@example.com"', { cwd: dir, stdio: 'ignore' });
    execSync('git config user.name "Tester"', { cwd: dir, stdio: 'ignore' });
  } catch {
    fs.rmSync(dir, { recursive: true, force: true });
    return;
  }

  fs.writeFileSync(path.join(dir, 'app.js'), 'export const v = 1;\n');
  execSync('git add app.js && git commit -m "init"', { cwd: dir, stdio: 'ignore' });

  fs.writeFileSync(path.join(dir, 'app.js'), 'export const v = 2;\n');
  assert.equal(isGitRepo(dir), true);
  captureBaseline(dir);

  fs.writeFileSync(path.join(dir, 'app.js'), 'export const v = 999;\n');
  fs.mkdirSync(path.join(dir, 'junkdir'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'junkdir', 'bad.js'), 'broken();\n');
  fs.writeFileSync(path.join(dir, 'staged_ai.js'), 'bad();\n');
  execSync('git add staged_ai.js', { cwd: dir, stdio: 'ignore' });

  const rb = rollbackToBaseline(dir);
  assert.equal(rb.ok, true);
  assert.equal(fs.readFileSync(path.join(dir, 'app.js'), 'utf8'), 'export const v = 2;\n');
  assert.equal(fs.existsSync(path.join(dir, 'junkdir')), false);
  assert.equal(fs.existsSync(path.join(dir, 'staged_ai.js')), false);
  assert.equal(fs.existsSync(path.join(dir, rb.recoveryDir, 'untracked', 'junkdir', 'bad.js')), true);
  assert.equal(fs.existsSync(path.join(dir, rb.recoveryDir, 'untracked', 'staged_ai.js')), true);

  fs.writeFileSync(path.join(dir, 'app.js'), 'export const v = 3;\n');
  execSync('git add app.js && git commit -m "user commit"', { cwd: dir, stdio: 'ignore' });
  const blocked = rollbackToBaseline(dir);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, 'head-changed-since-baseline');

  fs.rmSync(dir, { recursive: true, force: true });
});
