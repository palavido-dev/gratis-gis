// SPDX-License-Identifier: AGPL-3.0-or-later
import { createServer, request, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import express from 'express';

import {
  clientAddress,
  normalizeForwardedFor,
  stripForwardedPorts,
  stripPort,
  trustProxySetting,
  trustedProxyHops,
} from './client-address.js';

const before = process.env.TRUSTED_PROXY_HOPS;
afterEach(() => {
  if (before === undefined) delete process.env.TRUSTED_PROXY_HOPS;
  else process.env.TRUSTED_PROXY_HOPS = before;
});

describe('TRUSTED_PROXY_HOPS', () => {
  it('is off by default, so Caddy alone is trusted, as before', () => {
    delete process.env.TRUSTED_PROXY_HOPS;
    expect(trustedProxyHops()).toBe(0);
    expect(trustProxySetting()).toBe(1);
  });

  it('adds that many proxies in front of Caddy', () => {
    process.env.TRUSTED_PROXY_HOPS = '2';
    expect(trustProxySetting()).toBe(3);
  });

  it.each(['', 'abc', '-1'])('ignores %j', (v) => {
    process.env.TRUSTED_PROXY_HOPS = v;
    expect(trustProxySetting()).toBe(1);
  });

  it('is capped, so a typo cannot trust the whole header', () => {
    process.env.TRUSTED_PROXY_HOPS = '500';
    expect(trustedProxyHops()).toBe(5);
  });
});

describe('ports on forwarded addresses', () => {
  it('takes a port off IPv4 and bracketed IPv6, and leaves other values alone', () => {
    expect(stripPort('203.0.113.7:51234')).toBe('203.0.113.7');
    expect(stripPort('[2001:db8::1]:51234')).toBe('2001:db8::1');
    expect(stripPort('[2001:db8::1]')).toBe('2001:db8::1');
    expect(stripPort('2001:db8::1')).toBe('2001:db8::1');
    expect(stripPort(' 203.0.113.7 ')).toBe('203.0.113.7');
    expect(stripPort('not-an-address')).toBe('not-an-address');
  });

  it('cleans every entry of the header', () => {
    expect(stripForwardedPorts('9.9.9.9, 203.0.113.7:51234, 10.0.0.4')).toBe('9.9.9.9, 203.0.113.7, 10.0.0.4');
  });
});

describe('clientAddress', () => {
  const req = (xff: string | undefined, ip = '172.18.0.9') =>
    ({ headers: xff === undefined ? {} : { 'x-forwarded-for': xff }, ip, socket: {} }) as never;

  it('reads the entry Caddy wrote when nothing sits in front of Caddy', () => {
    delete process.env.TRUSTED_PROXY_HOPS;
    expect(clientAddress(req('9.9.9.9, 203.0.113.7'))).toBe('203.0.113.7');
  });

  it('reads past the proxies in front of Caddy and ignores what the caller forged', () => {
    process.env.TRUSTED_PROXY_HOPS = '1';
    // forged, client:port written by the WAF, WAF written by Caddy
    expect(clientAddress(req('9.9.9.9, 203.0.113.7:51234, 10.1.0.4'))).toBe('203.0.113.7');
  });

  it('falls back to the connection when there is no header', () => {
    expect(clientAddress(req(undefined, '172.18.0.9'))).toBe('172.18.0.9');
  });
});

/** A real Express app set up as main.ts sets it up, answering with req.ip. */
async function withApp(hops: number, run: (get: (xff?: string) => Promise<string>) => Promise<void>): Promise<void> {
  process.env.TRUSTED_PROXY_HOPS = String(hops);
  const app = express();
  app.set('trust proxy', trustProxySetting());
  if (trustedProxyHops() > 0) app.use(normalizeForwardedFor());
  app.get('/ip', (r, res) => {
    res.send(r.ip);
  });
  const server: Server = createServer(app);
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const { port } = server.address() as AddressInfo;
  const get = (xff?: string) =>
    new Promise<string>((ok, fail) => {
      const rq = request({ host: '127.0.0.1', port, path: '/ip', headers: xff ? { 'x-forwarded-for': xff } : {} }, (res) => {
        let body = '';
        res.on('data', (c: Buffer) => (body += c.toString()));
        res.on('end', () => ok(body));
      });
      rq.on('error', fail);
      rq.end();
    });
  try {
    await run(get);
  } finally {
    await new Promise((ok) => server.close(ok));
  }
}

describe('req.ip behind the shipped proxy chain', () => {
  it('no proxy in front of Caddy: the entry Caddy wrote, whatever the caller forged', async () => {
    await withApp(0, async (get) => {
      expect(await get('203.0.113.7')).toBe('203.0.113.7');
      expect(await get('9.9.9.9, 203.0.113.7')).toBe('203.0.113.7');
    });
  });

  it('a WAF in front of Caddy: the person, not the WAF, and a forged value still gets nothing', async () => {
    await withApp(1, async (get) => {
      // WAF writes client:port, Caddy appends the WAF's address.
      expect(await get('203.0.113.7:51234, 10.1.0.4')).toBe('203.0.113.7');
      expect(await get('9.9.9.9, 203.0.113.7:51234, 10.1.0.4')).toBe('203.0.113.7');
      expect(await get('[2001:db8::7]:4000, 10.1.0.4')).toBe('2001:db8::7');
    });
  });

  it('a WAF that is not declared: everyone looks like the WAF (the problem the setting fixes)', async () => {
    await withApp(0, async (get) => {
      expect(await get('203.0.113.7, 10.1.0.4')).toBe('10.1.0.4');
      expect(await get('198.51.100.9, 10.1.0.4')).toBe('10.1.0.4');
    });
  });
});
