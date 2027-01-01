import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';

const ANSI_OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const ANSI_ESC = /\x1b[@-Z\\-_]/g;

const SECRET_PATTERNS = [
  [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    '[REDACTED_PRIVATE_KEY]'
  ],
  [/sk-ant-[A-Za-z0-9_-]{16,}/g, '[REDACTED_ANTHROPIC_KEY]'],
  [/sk-(?:proj-|live-|test-|svcacct-)?[A-Za-z0-9_-]{20,}/g, '[REDACTED_API_KEY]'],
  [/(?:pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/g, '[REDACTED_STRIPE_KEY]'],
  [/whsec_[A-Za-z0-9]{16,}/g, '[REDACTED_WEBHOOK_SECRET]'],
  [/gh[pousr]_[A-Za-z0-9]{20,}/g, '[REDACTED_GITHUB_TOKEN]'],
  [/github_pat_[A-Za-z0-9_]{20,}/g, '[REDACTED_GITHUB_PAT]'],
  [/glpat-[A-Za-z0-9_-]{16,}/g, '[REDACTED_GITLAB_TOKEN]'],
  [/AKIA[0-9A-Z]{16}/g, '[REDACTED_AWS_KEY]'],
  [/ASIA[0-9A-Z]{16}/g, '[REDACTED_AWS_TEMP_KEY]'],
  [/xox[baprs]-[A-Za-z0-9-]{16,}/g, '[REDACTED_SLACK_TOKEN]'],
  [/AIza[0-9A-Za-z_-]{35}/g, '[REDACTED_GOOGLE_KEY]'],
  [/npm_[A-Za-z0-9]{20,}/g, '[REDACTED_NPM_TOKEN]'],
  [/SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g, '[REDACTED_SENDGRID_KEY]'],
  [/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '[REDACTED_JWT]'],
  [
    /((?:postgres|postgresql|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|https?):\/\/[^:\s/@]+:)([^@\s/]+)(@)/gi,
    '$1[REDACTED_DB_PASS]$3'
  ],
  [/((?:Bearer|Basic|Token)\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[REDACTED_AUTH]'],
  [
    /(?<![A-Za-z0-9_])((?:[A-Z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|AUTH|CREDENTIAL|DSN|CONNSTR)|(?:[A-Z0-9_]*_)?PASS)\s*=\s*)(["'`])([^"'`\r\n]{4,})\2/gi,
    '$1$2[REDACTED_SECRET]$2'
  ],
  [
    /(?<![A-Za-z0-9_])((?:[A-Z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|AUTH|CREDENTIAL|DSN|CONNSTR)|(?:[A-Z0-9_]*_)?PASS)\s*=\s*)([^\s"'`\r\n]{4,})/gi,
    '$1[REDACTED_SECRET]'
  ],
  [
    /("(?:[A-Za-z0-9_-]*(?:key|secret|token|password|passwd|auth|apiKey|accessToken|refreshToken|privateKey|clientSecret|dsn))"\s*:\s*")([^"\r\n]{4,})(")/gi,
    '$1[REDACTED_SECRET]$3'
  ]
];

export function stripAnsi(input) {
  if (!input) return '';
  const cleaned = String(input)
    .replace(ANSI_OSC, '')
    .replace(ANSI_CSI, '')
    .replace(ANSI_ESC, '')
    .replace(/\x07/g, '')
    .replace(/\r\n/g, '\n');

  return cleaned
    .split('\n')
    .map((line) => {
      if (!line.includes('\r')) return line;
      const frames = line.split('\r').filter((part) => part.length > 0);
      return frames.length > 0 ? frames[frames.length - 1] : '';
    })
    .join('\n');
}

export function scrubText(input) {
  if (!input) return '';
  let out = String(input);
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

const PRIVATE_KEY_BEGIN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const PRIVATE_KEY_END = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;

export class LineScrubber {
  constructor() {
    this.inPrivateKey = false;
  }

  scrubLine(line) {
    const text = String(line ?? '');
    if (this.inPrivateKey) {
      if (PRIVATE_KEY_END.test(text)) {
        this.inPrivateKey = false;
      }
      return '[REDACTED_PRIVATE_KEY]';
    }
    if (PRIVATE_KEY_BEGIN.test(text) && !PRIVATE_KEY_END.test(text)) {
      this.inPrivateKey = true;
      return scrubText(text.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$/, '[REDACTED_PRIVATE_KEY]'));
    }
    return scrubText(text);
  }
}

export function isSensitiveEnvPath(filePath) {
  const base = path.basename(String(filePath || '')).toLowerCase();
  if (!base) return false;
  if (base === '.env.example' || base === '.env.sample' || base === '.env.template') return false;
  if (base === '.env' || base.startsWith('.env.')) return true;
  if (base.endsWith('.pem') || base.endsWith('.key') || base === 'id_rsa' || base === 'id_ed25519') return true;
  return false;
}

export function findGitRoot(root) {
  try {
    const out = execSync('git rev-parse --show-toplevel', {
      cwd: root,
      stdio: ['ignore', 'pipe', 'ignore']
    }).toString('utf8').trim();
    if (out) return path.resolve(out);
  } catch {}
  return path.resolve(root);
}

export function ensureGitignore(root) {
  const gitRoot = findGitRoot(root);
  const ignorePath = path.join(gitRoot, '.gitignore');
  const validEntries = new Set(['.savedstate', '.savedstate/', '/.savedstate', '/.savedstate/']);

  if (!fs.existsSync(ignorePath)) {
    fs.writeFileSync(ignorePath, '.savedstate/\n', 'utf8');
    return ignorePath;
  }

  const current = fs.readFileSync(ignorePath, 'utf8');
  const lines = current.split(/\r?\n/).map((line) => line.trim());
  if (!lines.some((line) => validEntries.has(line))) {
    const prefix = current.endsWith('\n') || current.length === 0 ? '' : '\n';
    fs.writeFileSync(ignorePath, `${current}${prefix}.savedstate/\n`, 'utf8');
  }
  return ignorePath;
}
