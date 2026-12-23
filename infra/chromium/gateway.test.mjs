// SPDX-License-Identifier: AGPL-3.0-or-later
// Run: CHROME_BIN=/path/to/chrome node --test infra/chromium/gateway.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGateway, parseConfig, chromeArgs, tokenMatches } from './gateway.mjs';

const TOKEN = 'test-token-0123456789';
const CHROME = process.env.CHROME_BIN || '/usr/bin/chromium';

function start(over = {}) {
  const cfg = { ...parseConfig({ TOKEN, CHROME_BIN: CHROME, ...over.env }), ...over.cfg };
  const gw = createGateway(cfg);
  return new Promise((r) => gw.server.listen(0, '127.0.0.1', () => r({ gw, port: gw.server.address().port })));
}

/** Open the WebSocket by hand; resolves with the status line. */
function upgrade(port, query) {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    let buf = '';
    s.on('data', (d) => {
      buf += d;
      if (buf.includes('\r\n')) resolve({ status: buf.split('\r\n')[0], socket: s });
    });
    s.on('close', () => resolve({ status: buf.split('\r\n')[0] || 'closed', socket: s }));
    s.write(
      `GET /${query} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
    );
  });
}

test('config needs a real token', () => {
  assert.throws(() => parseConfig({}), /TOKEN/);
  assert.throws(() => parseConfig({ TOKEN: 'short' }), /TOKEN/);
  assert.equal(parseConfig({ TOKEN }).concurrent, 3);
  assert.equal(parseConfig({ TOKEN }).timeout, 21_600_000);
  assert.throws(() => parseConfig({ TOKEN, CONCURRENT: 'x' }), /CONCURRENT/);
});

test('token compare', () => {
  assert.equal(tokenMatches(TOKEN, TOKEN), true);
  assert.equal(tokenMatches('nope', TOKEN), false);
  assert.equal(tokenMatches(null, TOKEN), false);
});

test('launch args are limited to the allow list', () => {
  const launch = JSON.stringify({ args: ['--enable-unsafe-swiftshader', '--remote-debugging-address=0.0.0.0', '--disable-web-security'] });
  const args = chromeArgs(launch, '/tmp/x');
  assert.ok(args.includes('--enable-unsafe-swiftshader'));
  assert.ok(!args.includes('--remote-debugging-address=0.0.0.0'));
  assert.ok(!args.includes('--disable-web-security'));
  assert.equal(args.filter((a) => a === '--enable-unsafe-swiftshader').length, 1);
  assert.ok(chromeArgs('{bad json', '/tmp/x').includes('--remote-debugging-address=127.0.0.1'));
});

test('health needs no token, WebSocket does', async () => {
  const { gw, port } = await start();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(res.status, 200);
    assert.equal((await upgrade(port, '')).status, 'HTTP/1.1 401 Unauthorized');
    assert.equal((await upgrade(port, '?token=wrong')).status, 'HTTP/1.1 401 Unauthorized');
    assert.equal((await upgrade(port, `bogus?token=${TOKEN}`)).status, 'HTTP/1.1 404 Not Found');
  } finally {
    gw.close();
  }
});

test('queue is bounded', async () => {
  // A Chromium that never starts keeps its slot, so the limits show.
  const fake = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fake-')), 'chrome');
  fs.writeFileSync(fake, '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
  const { gw, port } = await start({ cfg: { chrome: fake, concurrent: 1, queued: 1, startTimeout: 30_000 } });
  try {
    const a = upgrade(port, `?token=${TOKEN}`);
    await new Promise((r) => setTimeout(r, 200));
    const b = upgrade(port, `?token=${TOKEN}`);
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(gw.stats(), { active: 1, waiting: 1 });
    const c = await upgrade(port, `?token=${TOKEN}`);
    assert.equal(c.status, 'HTTP/1.1 429 Too Many Requests');
    void a;
    void b;
  } finally {
    gw.close();
  }
});

test('a Chromium that cannot start gives the slot back', async () => {
  // No writable temp folder, as on a full /tmp: the profile folder cannot be made.
  const { gw, port } = await start({ cfg: { concurrent: 1, queued: 0 } });
  const saved = process.env.TMPDIR;
  process.env.TMPDIR = '/nonexistent-dir-for-test';
  try {
    for (let i = 0; i < 3; i += 1) {
      const r = await upgrade(port, `?token=${TOKEN}`);
      assert.equal(r.status, 'HTTP/1.1 503 Service Unavailable');
      assert.deepEqual(gw.stats(), { active: 0, waiting: 0 });
    }
  } finally {
    if (saved === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = saved;
    gw.close();
  }
});

test('a real Chromium session renders a PDF through puppeteer', async (t) => {
  let puppeteer;
  try {
    puppeteer = (await import('puppeteer-core')).default;
  } catch {
    t.skip('puppeteer-core is not installed here');
    return;
  }
  const { gw, port } = await start();
  try {
    const browser = await puppeteer.connect({ browserWSEndpoint: `ws://127.0.0.1:${port}?token=${TOKEN}` });
    const page = await browser.newPage();
    await page.setContent('<h1>hello</h1>');
    const pdf = await page.pdf({ format: 'A4' });
    assert.equal(Buffer.from(pdf).subarray(0, 4).toString(), '%PDF');
    assert.equal(gw.stats().active, 1);
    await browser.close();
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(gw.stats().active, 0);
  } finally {
    gw.close();
  }
});
