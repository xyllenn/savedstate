import { StringDecoder } from 'node:string_decoder';

export class TerminalInputTracker {
  constructor() {
    this.buffer = '';
    this.state = 'normal';
    this.csiBuf = '';
    this.pasteCsi = '';
    this.decoder = new StringDecoder('utf8');
  }

  feed(chunk) {
    const completed = [];
    const str = Buffer.isBuffer(chunk) ? this.decoder.write(chunk) : String(chunk || '');

    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      const code = ch.charCodeAt(0);

      if (this.state === 'paste') {
        if (ch === '\x1b') {
          this.state = 'paste_esc';
        } else {
          this.buffer += ch;
        }
        continue;
      }

      if (this.state === 'paste_esc') {
        if (ch === '[') {
          this.pasteCsi = '';
          this.state = 'paste_csi';
        } else {
          this.buffer += `\x1b${ch}`;
          this.state = 'paste';
        }
        continue;
      }

      if (this.state === 'paste_csi') {
        this.pasteCsi += ch;
        if (code >= 0x40 && code <= 0x7e) {
          if (this.pasteCsi === '201~') {
            const line = this.buffer.trim();
            this.buffer = '';
            if (line) completed.push(line);
            this.state = 'normal';
          } else {
            this.buffer += `\x1b[${this.pasteCsi}`;
            this.state = 'paste';
          }
        }
        continue;
      }

      if (this.state === 'esc') {
        if (ch === '[') {
          this.csiBuf = '';
          this.state = 'csi';
        } else if (ch === ']') {
          this.state = 'osc';
        } else if (ch === 'O') {
          this.state = 'ss3';
        } else {
          this.state = 'normal';
        }
        continue;
      }

      if (this.state === 'csi') {
        if (code >= 0x40 && code <= 0x7e) {
          if (code === 0x7e && this.csiBuf === '200') {
            this.state = 'paste';
          } else {
            this.state = 'normal';
          }
        } else {
          this.csiBuf += ch;
        }
        continue;
      }

      if (this.state === 'ss3') {
        this.state = 'normal';
        continue;
      }

      if (this.state === 'osc') {
        if (ch === '\x07') {
          this.state = 'normal';
        } else if (ch === '\x1b' && str[i + 1] === '\\') {
          this.state = 'normal';
          i++;
        }
        continue;
      }

      if (ch === '\x1b') {
        this.state = 'esc';
        continue;
      }

      if (ch === '\r' || ch === '\n') {
        const line = this.buffer.trim();
        this.buffer = '';
        if (line) completed.push(line);
        continue;
      }

      if (ch === '\x03' || ch === '\x15') {
        this.buffer = '';
        continue;
      }

      if (ch === '\x17') {
        this.buffer = this.buffer.replace(/\s*\S+\s*$/, '');
        continue;
      }

      if (ch === '\x7f' || ch === '\b') {
        this.buffer = this.buffer.slice(0, -1);
        continue;
      }

      if (code >= 0x20 && code !== 0x7f) {
        this.buffer += ch;
      }
    }

    return completed;
  }
}

export function isMeaningfulPrompt(text) {
  const clean = String(text || '').trim();
  if (clean.length < 8) return false;
  if (/^(?:y|n|yes|no|ok|k|continue|exit|quit|clear|help|status|ls|pwd)$/i.test(clean)) return false;
  if (clean.startsWith('/')) return false;
  return true;
}

export class RolloverCircuitBreaker {
  constructor(maxPerWindow = 3, windowMs = 60000, cooldownMs = windowMs) {
    this.maxPerWindow = maxPerWindow;
    this.windowMs = windowMs;
    this.cooldownMs = cooldownMs;
    this.events = [];
    this.openedAt = 0;
  }

  allow(now = Date.now()) {
    if (this.openedAt > 0) {
      if (now - this.openedAt < this.cooldownMs) {
        return false;
      }
      this.openedAt = 0;
      this.events = [];
    }
    this.events = this.events.filter((ts) => now - ts < this.windowMs);
    if (this.events.length >= this.maxPerWindow) {
      this.openedAt = now;
      return false;
    }
    this.events.push(now);
    return true;
  }

  reset() {
    this.openedAt = 0;
    this.events = [];
  }

  remaining(now = Date.now()) {
    this.events = this.events.filter((ts) => now - ts < this.windowMs);
    return Math.max(0, this.maxPerWindow - this.events.length);
  }
}
