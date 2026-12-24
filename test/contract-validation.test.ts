import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { signPayload } from '../src/hmac.js';
import { jobRequestSchema } from '../src/schema/job.js';
import { buildServer } from '../src/server.js';
import { fakeResolveBinaries, TEST_SECRET, testConfig } from './helpers.js';

/**
 * Which bodies the v1 contract accepts, independently of the validation
 * library: status codes and verdicts only. The `issues` detail of a 400 is not
 * part of the contract, so it is deliberately not asserted.
 */
const valid = {
  jobId: 'job-1',
  source: { url: 'https://source.invalid/mix.wav' },
  analyses: ['noop'],
  callback: { url: 'https://callback.invalid/cb' },
};
const level = { zoom: 256, putUrl: 'https://s3.invalid/peaks' };
const withPeaks = (peaks: object): object => ({ ...valid, outputs: { peaks: { format: 'json', ...peaks } } });
const withTranscode = (transcode: object): object => ({
  ...valid,
  outputs: { transcode: { putUrl: 'https://s3.invalid/put', format: 'mp3', bitrateKbps: 128, ...transcode } },
});

const cases: ReadonlyArray<readonly [string, unknown, 202 | 400]> = [
  ['a minimal job', valid, 202],
  ['an unknown field', { ...valid, extra: 1 }, 202],
  ['an unknown field in source', { ...valid, source: { ...valid.source, extra: 1 } }, 202],
  ['a transcode without targetLufs', withTranscode({}), 202],
  ['a transcode with targetLufs', withTranscode({ targetLufs: -14 }), 202],
  ['a non-numeric targetLufs', withTranscode({ targetLufs: '-14' }), 400],
  ['the smallest bitrate', withTranscode({ bitrateKbps: 1 }), 202],
  ['a zero bitrate', withTranscode({ bitrateKbps: 0 }), 400],
  ['1 peaks level', withPeaks({ levels: [level] }), 202],
  ['8 peaks levels', withPeaks({ levels: Array(8).fill(level) }), 202],
  ['the smallest zoom', withPeaks({ levels: [{ ...level, zoom: 2 }] }), 202],
  ['a zoom of 1', withPeaks({ levels: [{ ...level, zoom: 1 }] }), 400],
  ['the smallest timeout', { ...valid, limits: { timeoutMs: 1 } }, 202],
  ['a zero timeout', { ...valid, limits: { timeoutMs: 0 } }, 400],
  ['a missing jobId', { ...valid, jobId: undefined }, 400],
  ['an empty jobId', { ...valid, jobId: '' }, 400],
  ['a numeric jobId', { ...valid, jobId: 3 }, 400],
  ['a non-http(s) URL', { ...valid, source: { url: 'ftp://source.invalid/x' } }, 400],
  ['a numeric URL', { ...valid, source: { url: 4 } }, 400],
  ['a malformed contentHash', { ...valid, source: { ...valid.source, contentHash: 'md5:a' } }, 400],
  ['no analyses', { ...valid, analyses: [] }, 400],
  ['an AAC transcode', withTranscode({ format: 'aac' }), 400],
  ['a fractional bitrate', withTranscode({ bitrateKbps: 1.5 }), 400],
  ['no peaks levels', withPeaks({ levels: [] }), 400],
  ['9 peaks levels', withPeaks({ levels: Array(9).fill(level) }), 400],
  ['9-bit peaks', withPeaks({ levels: [level], bits: 9 }), 400],
  ['an integer beyond 2^53 - 1', { ...valid, limits: { timeoutMs: 2 ** 53 } }, 400],
  ['an array body', [], 400],
  ['a null body', null, 400],
];

describe('v1 request validation', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = buildServer({
      config: { ...testConfig, maxConcurrentJobs: 50 }, // accepted cases must never hit a 429
      loggerEnabled: false,
      resolveBinaries: fakeResolveBinaries,
      callbackBaseDelayMs: 1,
    });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it.each(cases)('%s', async (_label, body, status) => {
    const payload = JSON.stringify(body);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/jobs',
      headers: {
        'content-type': 'application/json',
        'x-audiosonde-signature': signPayload(TEST_SECRET, payload),
      },
      payload,
    });
    expect(res.statusCode).toBe(status);
    if (status === 400) expect(res.json()).toMatchObject({ error: 'invalid_request' });
    expect(jobRequestSchema.safeParse(JSON.parse(payload)).success).toBe(status === 202);
  });
});
