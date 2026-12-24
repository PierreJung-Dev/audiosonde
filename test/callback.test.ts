import type * as Http from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchCallback } from '../src/pipeline/callback.js';
import { verifySignature } from '../src/hmac.js';
import { MockCaller, loopbackAllowedPolicy } from './mock-caller.js';
import { TEST_SECRET } from './helpers.js';

// "https" without certificates: same host and port, spoken in clear to the mock
// caller. The code under test only sees https: URLs; no other test here uses one.
vi.mock('node:https', async () => {
  const { request } = await vi.importActual<typeof Http>('node:http');
  return {
    request: (url: URL, options: Http.RequestOptions, onResponse: (res: Http.IncomingMessage) => void) =>
      request(new URL(url.href.replace(/^https:/, 'http:')), options, onResponse),
  };
});

describe('dispatchCallback', () => {
  let caller: MockCaller;

  beforeEach(async () => {
    caller = new MockCaller();
    await caller.start();
  });

  afterEach(async () => {
    await caller.stop();
  });

  const opts = { secret: TEST_SECRET, policy: loopbackAllowedPolicy, baseDelayMs: 1 };

  it('delivers a signed payload on the first attempt', async () => {
    const outcome = await dispatchCallback(caller.url('/callback'), { jobId: 'j1' }, opts);
    expect(outcome).toMatchObject({ delivered: true, attempts: 1 });

    const received = caller.callbacks[0];
    expect(received).toBeDefined();
    expect(received?.body).toEqual({ jobId: 'j1' });
    // The signature must verify against the raw body with the shared secret.
    const header = received?.headers['x-audiosonde-signature'];
    const verdict = verifySignature([TEST_SECRET], received?.rawBody ?? '', header as string);
    expect(verdict).toEqual({ ok: true });
  });

  it('retries on non-2xx and succeeds when the caller recovers', async () => {
    caller.callbackStatuses = [500, 503, 200];
    const outcome = await dispatchCallback(caller.url('/callback'), { jobId: 'j2' }, opts);
    expect(outcome).toMatchObject({ delivered: true, attempts: 3 });
    expect(caller.callbacks).toHaveLength(3);
  });

  it('gives up after 5 attempts of non-2xx', async () => {
    caller.callbackStatuses = [500];
    const outcome = await dispatchCallback(caller.url('/callback'), { jobId: 'j3' }, opts);
    expect(outcome).toMatchObject({ delivered: false, attempts: 5, lastStatus: 500 });
    expect(caller.callbacks).toHaveLength(5);
  });

  it('does not retry an SSRF-blocked callback URL', async () => {
    const outcome = await dispatchCallback('http://169.254.169.254/callback', { jobId: 'j4' }, opts);
    expect(outcome.delivered).toBe(false);
    expect(outcome.attempts).toBe(1);
    expect(outcome.lastError).toContain('refusing to connect');
  });

  it('refuses to follow a method-changing redirect on POST', async () => {
    caller.redirect('/callback-elsewhere', caller.url('/callback'), 302);
    const outcome = await dispatchCallback(
      caller.url('/callback-elsewhere'),
      { jobId: 'j5' },
      { ...opts, attempts: 2 },
    );
    expect(outcome.delivered).toBe(false);
    expect(outcome.lastError).toContain('refusing to change method');
    expect(caller.callbacks).toHaveLength(0);
  });

  it('follows a 307 redirect, preserving method and body', async () => {
    caller.redirect('/callback-moved', caller.url('/callback'), 307);
    const outcome = await dispatchCallback(caller.url('/callback-moved'), { jobId: 'j6' }, opts);
    expect(outcome).toMatchObject({ delivered: true, attempts: 1 });
    expect(caller.callbacks[0]?.body).toEqual({ jobId: 'j6' });
  });

  describe('caller-provided headers', () => {
    const headers = { 'x-gateway-token': 'gateway-secret' };
    let otherOrigin: MockCaller;

    beforeEach(async () => {
      otherOrigin = new MockCaller();
      await otherOrigin.start();
    });

    afterEach(async () => {
      await otherOrigin.stop();
    });

    it('joins them to every attempt, next to the signature', async () => {
      caller.callbackStatuses = [500, 200];
      await dispatchCallback(caller.url('/callback'), { jobId: 'h1' }, { ...opts, headers });
      expect(caller.callbacks).toHaveLength(2);
      for (const received of caller.callbacks) {
        expect(received.headers).toMatchObject(headers);
        const signature = received.headers['x-audiosonde-signature'] as string;
        expect(verifySignature([TEST_SECRET], received.rawBody, signature)).toEqual({ ok: true });
      }
    });

    it('keeps them on a same-origin redirect', async () => {
      caller.redirect('/moved', caller.url('/callback'), 307);
      await dispatchCallback(caller.url('/moved'), { jobId: 'h2' }, { ...opts, headers });
      expect(caller.callbacks[0]?.headers).toMatchObject(headers);
    });

    it('never sends them to another origin, but still delivers there', async () => {
      caller.redirect('/away', otherOrigin.url('/callback'), 308);
      const outcome = await dispatchCallback(caller.url('/away'), { jobId: 'h3' }, { ...opts, headers });
      expect(outcome.delivered).toBe(true);
      expect(otherOrigin.callbacks[0]?.headers).not.toHaveProperty('x-gateway-token');
    });

    it('drops them on an https to http downgrade, same host and port', async () => {
      const https = (path: string): string => caller.url(path).replace('http:', 'https:');
      caller.redirect('/secure', https('/callback'), 307);
      caller.redirect('/downgrade', caller.url('/callback'), 307);

      await dispatchCallback(https('/secure'), { jobId: 'h5' }, { ...opts, headers });
      expect(caller.callbacks[0]?.headers).toMatchObject(headers); // control: https to https keeps them
      const outcome = await dispatchCallback(https('/downgrade'), { jobId: 'h6' }, { ...opts, headers });
      expect(outcome.delivered).toBe(true);
      expect(caller.callbacks[1]?.headers).not.toHaveProperty('x-gateway-token');
    });

    it.each(['x-audiosonde-signature', 'X-Audiosonde-Signature'])(
      "the engine's signature wins over a caller-provided %s",
      async (name) => {
        // The schema refuses this name; this is the second line of defense.
        await dispatchCallback(caller.url('/callback'), { jobId: 'h7' }, { ...opts, headers: { [name]: 'forged' } });
        const received = caller.callbacks[0];
        const signature = received?.headers['x-audiosonde-signature'] as string;
        expect(verifySignature([TEST_SECRET], received?.rawBody ?? '', signature)).toEqual({ ok: true });
      },
    );

    it('does not restore them when the chain comes back', async () => {
      caller.redirect('/away', otherOrigin.url('/back'), 307);
      otherOrigin.redirect('/back', caller.url('/callback'), 307);
      const outcome = await dispatchCallback(caller.url('/away'), { jobId: 'h4' }, { ...opts, headers });
      expect(outcome.delivered).toBe(true);
      expect(caller.callbacks[0]?.headers).not.toHaveProperty('x-gateway-token');
    });
  });
});
