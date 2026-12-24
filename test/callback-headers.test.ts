import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildServer } from '../src/server.js';
import { signPayload } from '../src/hmac.js';
import { makeTestWav } from './fixtures.js';
import { fakeResolveBinaries, TEST_SECRET, testConfig } from './helpers.js';
import { MockCaller, loopbackAllowedPolicy } from './mock-caller.js';

/** `callback.headers` through the whole server, with its real logger captured. */
const NAME = 'x-gateway-token';
const VALUE = 'gateway-secret';

describe('callback.headers', () => {
  let caller: MockCaller;
  let app: FastifyInstance;
  let tmpRoot: string;
  let logs: string;

  beforeEach(async () => {
    logs = '';
    tmpRoot = await mkdtemp(join(tmpdir(), 'audiosonde-test-'));
    caller = new MockCaller();
    await caller.start();
    caller.serve('/good.wav', { data: makeTestWav() });
    app = buildServer({
      config: { ...testConfig, maxSourceBytes: 1024 * 1024, jobTimeoutMs: 5000 },
      logStream: { write: (line: string) => void (logs += line) },
      resolveBinaries: fakeResolveBinaries,
      addressPolicy: loopbackAllowedPolicy,
      tmpRoot,
      callbackBaseDelayMs: 1,
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await caller.stop();
    await rm(tmpRoot, { recursive: true, force: true });
  });

  function submit(
    headers: unknown,
    url = caller.url('/callback'),
  ): ReturnType<FastifyInstance['inject']> {
    return submitRaw(JSON.stringify({
      jobId: 'job-1',
      source: { url: caller.url('/good.wav') },
      analyses: ['noop'],
      callback: { url, headers },
    }));
  }

  function submitRaw(payload: string): ReturnType<FastifyInstance['inject']> {
    return app.inject({
      method: 'POST',
      url: '/v1/jobs',
      headers: {
        'content-type': 'application/json',
        'x-audiosonde-signature': signPayload(TEST_SECRET, payload),
      },
      payload,
    });
  }

  function expectNoLeak(text: string): void {
    expect(text.toLowerCase()).not.toContain(NAME);
    expect(text).not.toContain(VALUE);
  }

  it('reach the caller and stay out of the logs and the payload', async () => {
    expect((await submit({ 'X-Gateway-Token': VALUE })).statusCode).toBe(202);
    await caller.waitForCallbacks(1);
    await app.close();
    expect(caller.callbacks[0]?.headers[NAME]).toBe(VALUE);
    expectNoLeak(caller.callbacks[0]?.rawBody ?? '');
    expect(logs).toContain('callback delivered');
    expectNoLeak(logs);
  });

  it('stay out of the logs when delivery fails', async () => {
    caller.callbackStatuses = [500];
    expect((await submit({ [NAME]: VALUE })).statusCode).toBe(202);
    await caller.waitForCallbacks(5);
    await app.close();
    expect(logs).toContain('CALLBACK_FAILED');
    expectNoLeak(logs);
  });

  it.each(['http://callback.invalid/cb', 'http://10.0.0.1/cb', 'http://localhost.invalid/cb', 'ftp://callback.invalid/cb'])(
    '400 when they would travel in clear or the URL is invalid: %s',
    async (url) => {
      const res = await submit({ [NAME]: VALUE }, url);
      expect(res.statusCode).toBe(400);
      expectNoLeak(res.body);
      expectNoLeak(logs);
    },
  );

  it('202 over https, and over http when there is no header to protect', async () => {
    expect((await submit({ [NAME]: VALUE }, 'https://callback.invalid/cb')).statusCode).toBe(202);
    expect((await submit(undefined, 'http://callback.invalid/cb')).statusCode).toBe(202);
    expect((await submit({}, 'http://callback.invalid/cb')).statusCode).toBe(202);
  });

  it('a JSON key repeated verbatim is accepted, the last one wins', async () => {
    const payload = JSON.stringify({
      jobId: 'job-1',
      source: { url: caller.url('/good.wav') },
      analyses: ['noop'],
      callback: { url: caller.url('/callback'), headers: { [NAME]: 'LAST' } },
    }).replace(`"${NAME}":"LAST"`, `"${NAME}":"first","${NAME}":"last"`);
    expect((await submitRaw(payload)).statusCode).toBe(202);
    await caller.waitForCallbacks(1);
    expect(caller.callbacks[0]?.headers[NAME]).toBe('last');
  });

  it.each([
    ['a name outside x-', { authorization: VALUE, [NAME]: VALUE }],
    ['the signature header', { 'X-Audiosonde-Signature': VALUE, [NAME]: VALUE }],
    ['an invalid name', { [`${NAME} bad`]: VALUE }],
    ['a line break in the value', { [NAME]: `${VALUE}\r\nx-injected: 1` }],
    ['a non-string value', { [NAME]: [VALUE] }],
    ['an empty value', { [NAME]: '' }],
    ['the same name twice', { [NAME]: VALUE, 'X-Gateway-Token': VALUE }],
    ['an oversized value', { [NAME]: VALUE.repeat(200) }],
    ['too many headers', Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`${NAME}-${i}`, VALUE]))],
    ['a list', [VALUE]],
    ['null', null],
  ])('400 on %s, without echoing names or values', async (_label, headers) => {
    const res = await submit(headers);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      error: 'invalid_request',
      issues: [{ path: ['callback', 'headers'] }],
    });
    expectNoLeak(res.body);
    expectNoLeak(logs);
  });
});
