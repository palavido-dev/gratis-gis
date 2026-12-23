// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Print, report and map book Chromium service.
//
// portal-api and portal-worker open one WebSocket per job
// (puppeteer.connect). This gateway answers it the way the old
// third-party wrapper did: it checks the token, holds the connection
// until one of CONCURRENT slots is free, starts a fresh Chromium for
// that connection, passes the DevTools traffic through untouched, and
// kills Chromium when the connection ends or TIMEOUT runs out. It
// depends on Node's own modules only, so there is no package to keep
// patched beside Chromium itself.
//
// Environment:
//   TOKEN            required, 16 characters or more
//   PORT             default 3000
//   CONCURRENT       Chromium processes at once, default 3
//   QUEUED           connections that may wait for a slot, default 10
//   QUEUE_TIMEOUT    ms a connection may wait, default 120000
//   TIMEOUT          ms one session may last, default 21600000 (a map
//                    book keeps one session for the whole book)
//   CHROME_BIN       default /usr/bin/chromium

import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const WS_PATHS = new Set(['/', '/chromium', '/chrome']);

/** The only flags a caller's `launch` parameter may add. */
const ALLOWED_LAUNCH_ARGS = new Set(['--enable-unsafe-swiftshader']);

/** Always on. Chrome 160 does not fall back to software WebGL by itself. */
const BASE_ARGS = [
  '--headless',
  // The container is the boundary: unprivileged user, no capabilities,
  // no new privileges, own network. The namespace sandbox would need
  // SYS_ADMIN, which is the larger risk.
  '--no-sandbox',
  '--enable-unsafe-swiftshader',
  '--disable-dev-shm-usage',
  '--disable-extensions',
  '--disable-sync',
  '--disable-component-update',
  '--disable-background-networking',
  '--disable-breakpad',
  '--disable-crash-reporter',
  '--no-first-run',
  '--no-default-browser-check',
  '--hide-scrollbars',
  // The profile folder is a memory-backed /tmp, and a map book is one long
  // session. Keep the tile cache small so it cannot fill the container.
  '--disk-cache-size=33554432',
  '--media-cache-size=1',
  '--mute-audio',
  '--remote-debugging-address=127.0.0.1',
  '--remote-debugging-port=0',
];

export function parseConfig(env = process.env) {
  const num = (name, dflt) => {
    const raw = env[name];
    if (raw === undefined || raw === '') return dflt;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a whole number`);
    return n;
  };
  const token = env.TOKEN ?? '';
  if (token.length < 16) throw new Error('TOKEN must be set and at least 16 characters');
  return {
    token,
    port: num('PORT', 3000),
    concurrent: Math.max(1, num('CONCURRENT', 3)),
    queued: num('QUEUED', 10),
    queueTimeout: num('QUEUE_TIMEOUT', 120_000),
    timeout: num('TIMEOUT', 21_600_000),
    chrome: env.CHROME_BIN || '/usr/bin/chromium',
    startTimeout: num('CHROME_START_TIMEOUT', 20_000),
  };
}

function digest(s) {
  return crypto.createHash('sha256').update(s).digest();
}

export function tokenMatches(given, expected) {
  return given != null && crypto.timingSafeEqual(digest(given), digest(expected));
}

/** Flags for one session: the base set plus allowed `launch` args. */
export function chromeArgs(launchParam, userDataDir) {
  const args = [...BASE_ARGS, `--user-data-dir=${userDataDir}`];
  if (launchParam) {
    try {
      const extra = JSON.parse(launchParam)?.args;
      if (Array.isArray(extra)) {
        for (const a of extra) {
          if (typeof a === 'string' && ALLOWED_LAUNCH_ARGS.has(a) && !args.includes(a)) args.push(a);
        }
      }
    } catch {
      /* an unreadable launch value adds nothing */
    }
  }
  args.push('about:blank');
  return args;
}

function log(line) {
  console.log(`${new Date().toISOString()} ${line}`);
}

function reject(socket, code, text) {
  if (socket.destroyed) return;
  socket.end(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

export function createGateway(cfg) {
  let active = 0;
  const waiting = [];
  const sessions = new Set();

  function acquire(socket) {
    return new Promise((resolve, reject_) => {
      if (active < cfg.concurrent) {
        active += 1;
        resolve();
        return;
      }
      if (waiting.length >= cfg.queued) {
        reject_(Object.assign(new Error('full'), { code: 429 }));
        return;
      }
      const entry = { resolve, reject: reject_, timer: null };
      entry.timer = setTimeout(() => {
        waiting.splice(waiting.indexOf(entry), 1);
        reject_(Object.assign(new Error('queue timeout'), { code: 503 }));
      }, cfg.queueTimeout);
      entry.onClose = () => {
        const i = waiting.indexOf(entry);
        if (i >= 0) {
          waiting.splice(i, 1);
          clearTimeout(entry.timer);
          reject_(Object.assign(new Error('gone'), { code: 0 }));
        }
      };
      socket.once('close', entry.onClose);
      waiting.push(entry);
    });
  }

  function release() {
    const next = waiting.shift();
    if (next) {
      clearTimeout(next.timer);
      next.resolve(); // the slot passes straight on
    } else {
      active -= 1;
    }
  }

  function startChrome(launchParam) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chrome-'));
    const child = spawn(cfg.chrome, chromeArgs(launchParam, dir), {
      detached: true, // own process group, so helpers die with it
      stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, HOME: dir },
    });
    const kill = () => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
      fs.rm(dir, { recursive: true, force: true }, () => {});
    };
    const endpoint = new Promise((resolve, rejectEp) => {
      let buf = '';
      const timer = setTimeout(() => rejectEp(new Error('Chromium did not start')), cfg.startTimeout);
      child.stderr.on('data', (d) => {
        buf = (buf + d).slice(-4000);
        const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)(\/devtools\/browser\/[\w-]+)/.exec(buf);
        if (m) {
          clearTimeout(timer);
          resolve({ port: Number(m[1]), path: m[2] });
        }
      });
      child.once('error', (e) => {
        clearTimeout(timer);
        rejectEp(e);
      });
      child.once('exit', () => {
        clearTimeout(timer);
        rejectEp(new Error('Chromium exited'));
      });
    });
    return { child, kill, endpoint };
  }

  async function onUpgrade(req, socket, head) {
    socket.on('error', () => {});
    let url;
    try {
      url = new URL(req.url ?? '/', 'http://gateway');
    } catch {
      return reject(socket, 400, 'Bad Request');
    }
    if (!tokenMatches(url.searchParams.get('token'), cfg.token)) return reject(socket, 401, 'Unauthorized');
    if (!WS_PATHS.has(url.pathname)) return reject(socket, 404, 'Not Found');

    try {
      await acquire(socket);
    } catch (e) {
      if (e.code) reject(socket, e.code, e.code === 429 ? 'Too Many Requests' : 'Service Unavailable');
      else socket.destroy();
      return;
    }
    // The client may have left while it waited.
    if (socket.destroyed) {
      release();
      return;
    }

    let started;
    try {
      started = startChrome(url.searchParams.get('launch'));
    } catch (e) {
      // For example a full /tmp: no profile folder, so no Chromium. The
      // slot taken above must go back, or three of these lock the service.
      log(`session refused: could not start Chromium (${e.code || e.message})`);
      release();
      reject(socket, 503, 'Service Unavailable');
      return;
    }
    const { child, kill, endpoint } = started;
    const began = Date.now();
    log(`session start (${active} of ${cfg.concurrent} slots, ${waiting.length} waiting)`);
    let upstream = null;
    let done = false;
    const session = { socket };
    sessions.add(session);
    const timer = setTimeout(() => finish(), cfg.timeout);
    function finish() {
      if (done) return;
      done = true;
      log(`session end after ${Math.round((Date.now() - began) / 1000)}s`);
      clearTimeout(timer);
      sessions.delete(session);
      socket.destroy();
      upstream?.destroy();
      kill();
      release();
    }
    session.finish = finish;
    socket.once('close', finish);
    child.once('exit', finish);

    let ep;
    try {
      ep = await endpoint;
    } catch {
      if (!done) reject(socket, 503, 'Service Unavailable');
      finish();
      return;
    }
    if (done) return;
    upstream = net.connect(ep.port, '127.0.0.1');
    upstream.on('error', finish);
    upstream.once('close', finish);
    upstream.once('connect', () => {
      // Replay the client's upgrade request at Chromium's own address.
      let raw = `${req.method} ${ep.path} HTTP/1.1\r\n`;
      raw += `Host: 127.0.0.1:${ep.port}\r\n`;
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i];
        const lower = name.toLowerCase();
        if (lower === 'host' || lower === 'origin') continue;
        raw += `${name}: ${req.rawHeaders[i + 1]}\r\n`;
      }
      raw += '\r\n';
      upstream.write(raw);
      if (head?.length) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
  }

  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.on('upgrade', (req, socket, head) => {
    onUpgrade(req, socket, head).catch(() => socket.destroy());
  });

  return {
    server,
    stats: () => ({ active, waiting: waiting.length }),
    close() {
      for (const s of [...sessions]) s.finish();
      server.close();
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let cfg;
  try {
    cfg = parseConfig();
  } catch (e) {
    console.error(`chromium gateway: ${e.message}`);
    process.exit(1);
  }
  const gw = createGateway(cfg);
  gw.server.listen(cfg.port, '0.0.0.0', () => {
    console.log(`chromium gateway listening on ${cfg.port} (${cfg.concurrent} at once)`);
  });
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => {
      gw.close();
      setTimeout(() => process.exit(0), 200).unref();
    });
  }
}
