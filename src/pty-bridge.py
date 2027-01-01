#!/usr/bin/env python3
import fcntl
import os
import pty
import select
import signal
import struct
import sys
import termios

argv = sys.argv[1:]
if not argv:
    sys.exit(2)

init_rows = int(os.environ.get('SAVEDSTATE_ROWS', '24') or '24')
init_cols = int(os.environ.get('SAVEDSTATE_COLS', '80') or '80')

pid, master_fd = pty.fork()
if pid == 0:
    try:
        fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack('HHHH', init_rows, init_cols, 0, 0))
    except Exception:
        pass
    try:
        os.execvp(argv[0], argv)
    except Exception as e:
        sys.stderr.write(str(e) + '\n')
        os._exit(127)

try:
    fcntl.ioctl(master_fd, termios.TIOCSWINSZ, struct.pack('HHHH', init_rows, init_cols, 0, 0))
except Exception:
    pass


def forward_sig(signum, _frame):
    try:
        os.killpg(pid, signum)
    except Exception:
        try:
            os.kill(pid, signum)
        except Exception:
            pass


for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
    signal.signal(sig, forward_sig)

has_ctrl = False
try:
    os.fstat(3)
    has_ctrl = True
except OSError:
    has_ctrl = False

ctrl_buf = b''
watch = [master_fd, 0]
if has_ctrl:
    watch.append(3)

while True:
    try:
        rlist, _, _ = select.select(watch, [], [], 0.1)
    except InterruptedError:
        continue
    except OSError:
        break

    if master_fd in rlist:
        try:
            data = os.read(master_fd, 4096)
        except OSError:
            data = b''
        if not data:
            break
        os.write(1, data)

    if 0 in rlist:
        try:
            data = os.read(0, 4096)
        except OSError:
            data = b''
        if not data:
            watch = [fd for fd in watch if fd != 0]
        else:
            try:
                os.write(master_fd, data)
            except OSError:
                break

    if has_ctrl and 3 in rlist:
        try:
            chunk = os.read(3, 256)
        except OSError:
            chunk = b''
        if not chunk:
            watch = [fd for fd in watch if fd != 3]
        else:
            ctrl_buf += chunk
            while b'\n' in ctrl_buf:
                line, ctrl_buf = ctrl_buf.split(b'\n', 1)
                text = line.decode('utf-8', 'ignore').strip()
                if text == 'KILL':
                    try:
                        os.killpg(pid, signal.SIGKILL)
                    except Exception:
                        try:
                            os.kill(pid, signal.SIGKILL)
                        except Exception:
                            pass
                    sys.exit(0)
                parts = text.split(',')
                if len(parts) == 2 and parts[0].isdigit() and parts[1].isdigit():
                    rows, cols = int(parts[0]), int(parts[1])
                    try:
                        fcntl.ioctl(master_fd, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))
                        os.killpg(pid, signal.SIGWINCH)
                    except Exception:
                        pass

    try:
        wpid, status = os.waitpid(pid, os.WNOHANG)
    except ChildProcessError:
        sys.exit(0)

    if wpid == pid:
        while True:
            try:
                r2, _, _ = select.select([master_fd], [], [], 0.02)
                if not r2:
                    break
                tail = os.read(master_fd, 4096)
                if not tail:
                    break
                os.write(1, tail)
            except OSError:
                break
        if os.WIFEXITED(status):
            sys.exit(os.WEXITSTATUS(status))
        if os.WIFSIGNALED(status):
            sys.exit(128 + os.WTERMSIG(status))
        sys.exit(0)

try:
    os.killpg(pid, signal.SIGTERM)
except Exception:
    pass

try:
    _, status = os.waitpid(pid, 0)
    if os.WIFEXITED(status):
        sys.exit(os.WEXITSTATUS(status))
    if os.WIFSIGNALED(status):
        sys.exit(128 + os.WTERMSIG(status))
except ChildProcessError:
    pass
sys.exit(0)
