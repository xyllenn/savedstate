import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_SCRIPT = path.join(__dirname, 'pty-bridge.py');

let cachedPython = undefined;

export function hasPython3() {
  if (cachedPython !== undefined) return cachedPython;
  if (process.platform === 'win32') {
    cachedPython = false;
    return false;
  }
  const check = spawnSync('python3', ['--version'], { stdio: 'ignore' });
  cachedPython = check.status === 0;
  return cachedPython;
}

export async function loadNodePty() {
  try {
    const mod = await import('node-pty');
    return mod.default || mod;
  } catch {
    return null;
  }
}

export async function detectPtyMode() {
  const np = await loadNodePty();
  if (np) return 'node-pty';
  if (hasPython3()) return 'python-pty';
  return 'pipe';
}

function killChildTree(child, sig = 'SIGTERM') {
  if (!child || typeof child.kill !== 'function') {
    return { ok: false, error: 'no child process available' };
  }
  if (process.platform === 'win32' && child.pid) {
    const res = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    if (!res.error && res.status === 0) {
      return { ok: true, method: 'taskkill' };
    }
    const taskkillIssue = res.error ? res.error.message : `taskkill exited with ${res.status}`;
    try {
      child.kill(sig);
      return { ok: true, method: 'child.kill', taskkillIssue };
    } catch (err) {
      return { ok: false, error: `${taskkillIssue}; child.kill: ${err && err.message ? err.message : err}` };
    }
  }
  try {
    child.kill(sig);
    return { ok: true, method: 'child.kill' };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

export async function spawnInteractive(targetBin, targetArgs, options) {
  const { cwd, env, cols = 80, rows = 24, preferPty = true } = options;
  const dataListeners = [];
  const stderrListeners = [];
  const exitListeners = [];
  const errorListeners = [];
  let exited = false;
  let exitCode = null;
  const exitResolvers = [];

  const emitExit = (code) => {
    if (exited) return;
    exited = true;
    exitCode = code ?? 0;
    for (const fn of exitListeners) fn(exitCode);
    for (const resolve of exitResolvers) resolve(exitCode);
  };

  if (preferPty) {
    const nodePty = await loadNodePty();
    if (nodePty) {
      let proc;
      try {
        proc = nodePty.spawn(targetBin, targetArgs, {
          name: 'xterm-256color',
          cols,
          rows,
          cwd,
          env
        });
      } catch (err) {
        queueMicrotask(() => {
          for (const fn of errorListeners) fn(err);
        });
        return {
          mode: 'node-pty',
          onData: (fn) => dataListeners.push(fn),
          onStderr: (fn) => stderrListeners.push(fn),
          onExit: (fn) => exitListeners.push(fn),
          onError: (fn) => errorListeners.push(fn),
          write: () => {},
          resize: () => {},
          kill: () => {},
          waitForExit: async () => 1
        };
      }

      proc.onData((str) => {
        const buf = Buffer.from(str, 'utf8');
        for (const fn of dataListeners) fn(buf);
      });
      proc.onExit(({ exitCode: code }) => emitExit(code));

      return {
        mode: 'node-pty',
        onData: (fn) => dataListeners.push(fn),
        onStderr: (fn) => stderrListeners.push(fn),
        onExit: (fn) => exitListeners.push(fn),
        onError: (fn) => errorListeners.push(fn),
        write: (data) => {
          if (!exited) proc.write(Buffer.isBuffer(data) ? data.toString('utf8') : String(data));
        },
        resize: (c, r) => {
          if (!exited) {
            try {
              proc.resize(c, r);
            } catch {}
          }
        },
        kill: (sig = 'SIGTERM') => {
          if (!exited) {
            try {
              proc.kill(sig);
            } catch {}
          }
        },
        waitForExit: (timeoutMs = 3000) => {
          if (exited) return Promise.resolve(exitCode);
          return new Promise((resolve) => {
            const timer = setTimeout(() => {
              if (!exited) {
                try {
                  proc.kill('SIGKILL');
                } catch {}
              }
              resolve(exitCode ?? 1);
            }, timeoutMs);
            exitResolvers.push((code) => {
              clearTimeout(timer);
              resolve(code);
            });
          });
        }
      };
    }

    if (hasPython3()) {
      const pyEnv = {
        ...env,
        SAVEDSTATE_COLS: String(cols),
        SAVEDSTATE_ROWS: String(rows)
      };
      const child = spawn('python3', ['-u', BRIDGE_SCRIPT, targetBin, ...targetArgs], {
        cwd,
        env: pyEnv,
        stdio: ['pipe', 'pipe', 'pipe', 'pipe']
      });
      const ctrlStream = child.stdio[3];

      child.stdout.on('data', (buf) => {
        for (const fn of dataListeners) fn(buf);
      });
      child.stderr.on('data', (buf) => {
        for (const fn of stderrListeners) fn(buf);
      });
      child.on('error', (err) => {
        for (const fn of errorListeners) fn(err);
      });
      child.on('exit', (code) => emitExit(code));

      return {
        mode: 'python-pty',
        onData: (fn) => dataListeners.push(fn),
        onStderr: (fn) => stderrListeners.push(fn),
        onExit: (fn) => exitListeners.push(fn),
        onError: (fn) => errorListeners.push(fn),
        write: (data) => {
          if (!exited && child.stdin && !child.stdin.destroyed) {
            child.stdin.write(data);
          }
        },
        resize: (c, r) => {
          if (!exited && ctrlStream && !ctrlStream.destroyed) {
            try {
              ctrlStream.write(`${r},${c}\n`);
            } catch {}
          }
        },
        kill: (sig = 'SIGTERM') => {
          if (!exited) {
            const sent = sig === 'SIGKILL' && ctrlStream && !ctrlStream.destroyed;
            if (sent) {
              try {
                ctrlStream.write('KILL\n');
              } catch {}
              return;
            }
            try {
              child.kill(sig);
            } catch {}
          }
        },
        waitForExit: (timeoutMs = 3000) => {
          if (exited) return Promise.resolve(exitCode);
          return new Promise((resolve) => {
            let timer = null;
            const done = (code) => {
              if (timer) clearTimeout(timer);
              resolve(code);
            };
            timer = setTimeout(() => {
              let sent = false;
              if (!exited) {
                try {
                  if (ctrlStream && !ctrlStream.destroyed) {
                    ctrlStream.write('KILL\n');
                    sent = true;
                  }
                } catch {}
              }
              const finish = () => {
                if (!exited) {
                  try {
                    child.kill('SIGKILL');
                  } catch {}
                }
                done(exitCode ?? 1);
              };
              if (sent) setTimeout(finish, 100);
              else finish();
            }, timeoutMs);
            exitResolvers.push((code) => done(code));
          });
        }
      };
    }
  }

  const child = spawn(targetBin, targetArgs, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe']
  });

  child.stdout.on('data', (buf) => {
    for (const fn of dataListeners) fn(buf);
  });
  child.stderr.on('data', (buf) => {
    for (const fn of stderrListeners) fn(buf);
  });
  child.on('error', (err) => {
    for (const fn of errorListeners) fn(err);
  });
  child.on('exit', (code) => emitExit(code));

  return {
    mode: 'pipe',
    onData: (fn) => dataListeners.push(fn),
    onStderr: (fn) => stderrListeners.push(fn),
    onExit: (fn) => exitListeners.push(fn),
    onError: (fn) => errorListeners.push(fn),
    write: (data) => {
      if (!exited && child.stdin && !child.stdin.destroyed) {
        child.stdin.write(data);
      }
    },
    resize: () => {},
    kill: (sig = 'SIGTERM') => {
      if (!exited) {
        killChildTree(child, sig);
      }
    },
    waitForExit: (timeoutMs = 3000) => {
      if (exited) return Promise.resolve(exitCode);
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (!exited) {
            killChildTree(child, 'SIGKILL');
          }
          resolve(exitCode ?? 1);
        }, timeoutMs);
        exitResolvers.push((code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
    }
  };
}
