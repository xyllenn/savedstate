import path from 'node:path';

const FRONTEND_PATH_RE =
  /(?:^|\/)(?:src\/(?:components|pages|app|views|ui|client)|public|frontend|web)\//i;

const TOP_NPM_PACKAGES = [
  'react', 'react-dom', 'next', 'vue', 'svelte', 'express', 'fastify', 'koa', 'hono',
  'axios', 'lodash', 'zod', 'typescript', 'vite', 'vitest', 'jest', 'eslint', 'prettier',
  'tailwindcss', 'prisma', 'drizzle-orm', 'mongoose', 'pg', 'mysql2', 'sqlite3', 'redis',
  'ioredis', 'dotenv', 'chalk', 'commander', 'yargs', 'inquirer', 'ora', 'execa', 'glob',
  'chokidar', 'ws', 'socket.io', 'jsonwebtoken', 'bcryptjs', 'argon2', 'helmet', 'cors',
  'stripe', 'openai', 'anthropic', 'langchain', 'lucide-react', 'framer-motion', 'dayjs',
  'date-fns', 'uuid', 'nanoid', 'sharp', 'multer', 'nodemailer', 'bullmq', 'pino', 'winston',
  'supertest', 'playwright', 'puppeteer', 'cheerio', 'marked', 'yaml', 'toml', 'csv-parse',
  'semver', 'debug', 'ms', 'lru-cache', 'node-fetch', 'undici', 'cross-env', 'tsx', 'esbuild',
];

const CODE_RULES = [
  {
    id: 'HARDCODED_API_KEY',
    severity: 'critical',
    re: /\b(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{30,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b/g,
    message: 'Hardcoded cloud/API secret detected in source code',
    fix: 'Move the key to an environment variable (.env) and keep it server-side.',
  },
  {
    id: 'FRONTEND_SECRET_LEAK',
    severity: 'critical',
    re: /\b(?:NEXT_PUBLIC|VITE|REACT_APP|PUBLIC)_[A-Z0-9_]*(?:SECRET|PRIVATE|SERVICE_ROLE|PASSWORD|DB_URL|ADMIN_KEY)\b/g,
    message: 'Server secret exposed via public frontend env prefix',
    fix: 'Remove the public prefix so the key is never bundled into browser JavaScript.',
  },
  {
    id: 'SQL_INJECTION_TEMPLATE',
    severity: 'critical',
    re: /`[^`]{0,500}(?:\bSELECT\b[\s\S]{0,80}\bFROM\b|\bDELETE\s+FROM\b|\bINSERT\s+INTO\b|\bUPDATE\s+\w+\s+SET\b)[^`]{0,500}\$\{[^}]{1,120}\}[^`]{0,500}`/gi,
    message: 'Possible SQL injection: variable interpolated directly inside SQL template string',
    fix: 'Use parameterized queries (? or $1 placeholders) instead of string interpolation.',
  },
  {
    id: 'XSS_DANGEROUS_HTML',
    severity: 'high',
    re: /\b(?:dangerouslySetInnerHTML|document\.write\s*\()|\.innerHTML\s*=(?!\s*['"]['"])/g,
    message: 'Potential XSS vulnerability via raw HTML injection',
    fix: 'Render plain text (textContent) or sanitize HTML with DOMPurify first.',
  },
  {
    id: 'DYNAMIC_EVAL',
    severity: 'high',
    re: /\b(?:eval\s*\(|new\s+Function\s*\()/g,
    message: 'Unsafe dynamic code execution (eval / new Function)',
    fix: 'Replace eval with structured parsing (e.g., JSON.parse or a lookup map).',
  },
  {
    id: 'TLS_VERIFY_DISABLED',
    severity: 'high',
    re: /NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0['"]?|rejectUnauthorized\s*:\s*false/g,
    message: 'TLS certificate verification disabled',
    fix: 'Remove rejectUnauthorized: false so HTTPS connections stay encrypted and verified.',
  },
  {
    id: 'INSECURE_CORS_CREDENTIALS',
    severity: 'high',
    re: /origin\s*:\s*(?:['"]\*['"]|true)[\s\S]{0,120}credentials\s*:\s*true|credentials\s*:\s*true[\s\S]{0,120}origin\s*:\s*(?:['"]\*['"]|true)/g,
    message: 'Wildcard CORS combined with credentials: true allows cross-site session theft',
    fix: 'Specify an explicit allowlist of trusted origins.',
  },
];

const BASH_DANGER_RULES = [
  {
    id: 'DESTRUCTIVE_RM',
    severity: 'critical',
    re: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+(?:\/(?:\s|$)|~(?:\s|\/|$)|\.\/?(?:\s|$)|\*(?:\s|$))|\brm\s+-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*\s+(?:\/(?:\s|$)|~(?:\s|\/|$)|\.\/?(?:\s|$)|\*(?:\s|$))/i,
    message: 'Destructive recursive delete targeting root, home, or entire workspace',
  },
  {
    id: 'DESTRUCTIVE_SQL',
    severity: 'critical',
    re: /\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA)|TRUNCATE\s+TABLE)\b/i,
    message: 'Destructive database command (DROP / TRUNCATE)',
  },
  {
    id: 'FORCE_PUSH_OR_HARD_RESET',
    severity: 'high',
    re: /\bgit\s+(?:push\s+(?:[^\n]{0,120}--force\b|[^\n]{0,120}\s-f\b)|reset\s+--hard\b|clean\s+-[a-zA-Z]*f)/i,
    message: 'Destructive git operation that can overwrite history or uncommitted work',
  },
  {
    id: 'PIPE_TO_SHELL',
    severity: 'critical',
    re: /\b(?:curl|wget)\b[^|\n]{0,200}\|\s*(?:ba|z|da)?sh\b/i,
    message: 'Downloading and piping remote script straight into shell',
  },
  {
    id: 'WORLD_WRITABLE_CHMOD',
    severity: 'medium',
    re: /\bchmod\s+(?:-R\s+)?0?777\b/,
    message: 'Setting world-writable 777 permissions',
  },
];

function lineNumberAt(content, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (content.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

export function scanCodeContent(filePath, content) {
  const findings = [];
  const normPath = String(filePath || '').replace(/\\/g, '/');
  const text = String(content || '');

  for (const rule of CODE_RULES) {
    rule.re.lastIndex = 0;
    let match;
    while ((match = rule.re.exec(text)) !== null) {
      findings.push({
        id: rule.id,
        severity: rule.severity,
        file: normPath,
        line: lineNumberAt(text, match.index),
        message: rule.message,
        fix: rule.fix,
      });
      if (findings.length >= 25) break;
    }
  }

  if (FRONTEND_PATH_RE.test(normPath)) {
    const serverKeyRe = /process\.env\.[A-Z0-9_]*(?:SECRET|PRIVATE|SERVICE_ROLE|DATABASE_URL)/g;
    let m;
    while ((m = serverKeyRe.exec(text)) !== null) {
      findings.push({
        id: 'FRONTEND_SERVER_ENV',
        severity: 'high',
        file: normPath,
        line: lineNumberAt(text, m.index),
        message: `Server-only environment variable (${m[0]}) referenced inside frontend file`,
        fix: 'Move database/secret calls to a server API route.',
      });
    }
  }

  return findings;
}

export function scanBashCommand(command) {
  const cmd = String(command || '');
  const findings = [];
  for (const rule of BASH_DANGER_RULES) {
    if (rule.re.test(cmd)) {
      findings.push({
        id: rule.id,
        severity: rule.severity,
        command: cmd.slice(0, 160),
        message: rule.message,
      });
    }
  }

  const installRe = /\b(?:npm\s+(?:i|install)|pnpm\s+add|yarn\s+add|bun\s+add)\s+([^\n;&|]+)/gi;
  let m;
  while ((m = installRe.exec(cmd)) !== null) {
    const tokens = m[1]
      .trim()
      .split(/\s+/)
      .filter((t) => t && !t.startsWith('-') && !t.startsWith('.') && !t.includes('://'));
    for (const rawPkg of tokens) {
      const pkg = rawPkg.startsWith('@')
        ? rawPkg.replace(/@[^/]+$/, '')
        : rawPkg.split('@')[0];
      const typo = detectTypoSquat(pkg);
      if (typo) {
        findings.push({
          id: 'SLOPSQUAT_TYPO',
          severity: 'critical',
          package: pkg,
          similarTo: typo.target,
          message: `Suspicious package "${pkg}" looks like a typo of "${typo.target}" (possible slopsquatting)`,
        });
      }
    }
  }

  return findings;
}

function extractExportedNames(source) {
  const names = new Set();
  const re =
    /^\s*export\s+(?:async\s+)?(?:function|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm;
  let m;
  while ((m = re.exec(source)) !== null) {
    names.add(m[1]);
  }
  const namedRe = /^\s*export\s*\{([^}]+)\}/gm;
  while ((m = namedRe.exec(source)) !== null) {
    for (const part of m[1].split(',')) {
      const clean = part.trim().split(/\s+as\s+/).pop().trim();
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(clean)) names.add(clean);
    }
  }
  return names;
}

export function scanDiffBlastRadius(filePath, beforeContent, afterContent, opts = {}) {
  const findings = [];
  const normPath = String(filePath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  const frozenPaths = Array.isArray(opts.frozenPaths) ? opts.frozenPaths : [];
  const maxDeleteRatio = typeof opts.maxDeleteRatio === 'number' ? opts.maxDeleteRatio : 0.4;

  for (const frozen of frozenPaths) {
    const normFrozen = String(frozen).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (normPath === normFrozen || normPath.startsWith(`${normFrozen}/`)) {
      findings.push({
        id: 'FROZEN_PATH_EDIT',
        severity: 'critical',
        file: normPath,
        message: `AI attempted to edit frozen path "${normPath}" (locked by "${normFrozen}")`,
      });
    }
  }

  const beforeLines = String(beforeContent || '').split('\n');
  const afterLines = String(afterContent || '').split('\n');

  if (beforeLines.length >= 25) {
    const lost = beforeLines.length - afterLines.length;
    const ratio = lost / beforeLines.length;
    if (ratio >= maxDeleteRatio) {
      findings.push({
        id: 'MASSIVE_DELETION',
        severity: 'high',
        file: normPath,
        message: `AI deleted ${Math.round(ratio * 100)}% of "${normPath}" (${beforeLines.length} -> ${afterLines.length} lines)`,
      });
    }
  }

  const beforeExports = extractExportedNames(String(beforeContent || ''));
  const afterExports = extractExportedNames(String(afterContent || ''));
  const removedExports = [...beforeExports].filter((name) => !afterExports.has(name));
  if (removedExports.length > 0) {
    findings.push({
      id: 'SILENT_EXPORT_REMOVAL',
      severity: 'high',
      file: normPath,
      removedExports,
      message: `Removed public export(s) from "${normPath}": ${removedExports.join(', ')}`,
    });
  }

  return findings;
}

function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  const curr = new Array(b.length + 1);
  for (let i = 1; i <= a.length; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= b.length; j += 1) prev[j] = curr[j];
  }
  return prev[b.length];
}

export function detectTypoSquat(pkgName) {
  const clean = String(pkgName || '').trim().toLowerCase();
  if (!clean || clean.length < 3 || TOP_NPM_PACKAGES.includes(clean)) return null;

  for (const popular of TOP_NPM_PACKAGES) {
    if (Math.abs(clean.length - popular.length) > 2) continue;
    const dist = levenshtein(clean, popular);
    const maxAllowed = popular.length <= 4 ? 1 : 2;
    if (dist > 0 && dist <= maxAllowed) {
      return { package: clean, target: popular, distance: dist };
    }
  }
  return null;
}

function parseDeps(pkgJsonRaw) {
  try {
    const obj = typeof pkgJsonRaw === 'string' ? JSON.parse(pkgJsonRaw) : pkgJsonRaw || {};
    return {
      ...(obj.dependencies || {}),
      ...(obj.devDependencies || {}),
    };
  } catch {
    return {};
  }
}

export async function auditDependencies(beforePkgJson, afterPkgJson, opts = {}) {
  const before = parseDeps(beforePkgJson);
  const after = parseDeps(afterPkgJson);
  const added = Object.keys(after).filter((name) => !(name in before));
  const findings = [];

  for (const pkg of added) {
    const typo = detectTypoSquat(pkg);
    if (typo) {
      findings.push({
        id: 'SLOPSQUAT_TYPO',
        severity: 'critical',
        package: pkg,
        similarTo: typo.target,
        message: `New dependency "${pkg}" closely mimics "${typo.target}" (possible typosquat/slopsquat)`,
      });
    }

    if (opts.checkRegistry) {
      const fetchFn = opts.fetchImpl || globalThis.fetch;
      if (typeof fetchFn === 'function') {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), opts.timeoutMs || 2500);
        try {
          const url = `https://registry.npmjs.org/${encodeURIComponent(pkg)}`;
          const res = await fetchFn(url, {
            headers: { Accept: 'application/json' },
            signal: controller.signal,
          });
          if (res.status === 404) {
            findings.push({
              id: 'HALLUCINATED_PACKAGE',
              severity: 'critical',
              package: pkg,
              message: `Package "${pkg}" does not exist on npm (AI hallucinated dependency)`,
            });
          } else if (res.ok) {
            const meta = await res.json();
            const createdIso = meta?.time?.created;
            if (createdIso) {
              const ageDays = (Date.now() - Date.parse(createdIso)) / (1000 * 60 * 60 * 24);
              if (Number.isFinite(ageDays) && ageDays < 14) {
                findings.push({
                  id: 'BRAND_NEW_PACKAGE',
                  severity: 'high',
                  package: pkg,
                  ageDays: Math.max(0, Math.round(ageDays)),
                  message: `Package "${pkg}" is only ${Math.max(0, Math.round(ageDays))} day(s) old on npm, verify before installing`,
                });
              }
            }
          }
        } catch {} finally {
          clearTimeout(timer);
        }
      }
    }
  }

  return { added, findings };
}

export function summarizePlainEnglish(findings) {
  const list = Array.isArray(findings) ? findings : [];
  if (list.length === 0) {
    return { status: 'safe', headline: 'All clear: 0 security or blast-radius issues found.' };
  }
  const critical = list.filter((f) => f.severity === 'critical');
  const high = list.filter((f) => f.severity === 'high');
  if (critical.length > 0) {
    return {
      status: 'blocked',
      headline: `BLOCKED: ${critical.length} critical issue(s) found: ${critical[0].message}`,
    };
  }
  if (high.length > 0) {
    return {
      status: 'warn',
      headline: `WARNING: ${high.length} risky change(s) detected: ${high[0].message}`,
    };
  }
  return {
    status: 'warn',
    headline: `${list.length} minor warning(s): ${list[0].message}`,
  };
}
