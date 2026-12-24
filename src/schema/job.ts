import { z } from 'zod';
import { SIGNATURE_HEADER } from '../hmac.js';

/**
 * v1 request schema for `POST /v1/jobs`.
 *
 * Validation is two-staged so we can return the contract's distinct codes:
 *   - structural problems (wrong types, missing required fields) → 400
 *   - semantic problems (unknown analysis, missing output slot)  → 422
 *
 * Unknown keys are stripped (zod default), not rejected: the contract allows
 * additive fields within v1, so older/newer callers interoperate.
 */

export const KNOWN_ANALYSES = [
  'metadata',
  'loudness',
  'transcode',
  'peaks',
  'bpm',
  'key',
  'noop', // diagnostic: runs the full pipeline without analyzing anything
] as const;

const knownAnalysisSet = new Set<string>(KNOWN_ANALYSES);

/** Accept only http(s) URLs (SSRF range checks happen at fetch time, M1). */
const httpUrl = z.string().refine(
  (value) => {
    try {
      const url = new URL(value);
      return url.protocol === 'http:' || url.protocol === 'https:';
    } catch {
      return false;
    }
  },
  { message: 'must be an http(s) URL' },
);

export const transcodeOutputSchema = z.object({
  putUrl: httpUrl,
  format: z.enum(['mp3', 'opus']), // AAC is never permitted (licensing policy).
  bitrateKbps: z.number().int().positive(),
  targetLufs: z.number().optional(),
});

// A .dat/json peaks artifact holds exactly ONE zoom level, so each requested
// level carries its own signed PUT URL (see docs/decisions/0004).
export const peaksOutputSchema = z.object({
  format: z.enum(['audiowaveform-dat', 'json']),
  levels: z
    .array(
      z.object({
        /** Samples per pixel (audiowaveform -z); 2 is the tool's minimum. */
        zoom: z.number().int().min(2),
        putUrl: httpUrl,
      }),
    )
    .nonempty()
    .max(8),
  bits: z.union([z.literal(8), z.literal(16)]).optional(),
});

const MAX_CALLBACK_HEADERS = 5;
const CALLBACK_HEADERS_RULE =
  `must be an object of at most ${MAX_CALLBACK_HEADERS} headers: distinct names "x-…" ` +
  `(letters, digits, hyphens; ${SIGNATURE_HEADER} excluded), values of 1 to 1024 printable ASCII characters`;

/**
 * Extra headers for the callback POST, typically a gateway token: treat names
 * and values as secrets. Hence ONE fixed message for every violation: zod's
 * own per-key issues would echo the caller's names in the 400 response.
 */
const callbackHeaders = z.unknown().transform((input, ctx): Record<string, string> => {
  const entries =
    typeof input === 'object' && input !== null && !Array.isArray(input)
      ? Object.entries(input).map(([name, value]) => [name.toLowerCase(), value as unknown] as const)
      : null;
  const valid =
    entries !== null &&
    entries.length <= MAX_CALLBACK_HEADERS &&
    new Set(entries.map(([name]) => name)).size === entries.length &&
    entries.every(
      ([name, value]) =>
        /^x-[a-z0-9-]{1,62}$/.test(name) &&
        name !== SIGNATURE_HEADER &&
        typeof value === 'string' &&
        /^[\x20-\x7e]{1,1024}$/.test(value),
    );
  if (!valid) {
    ctx.addIssue({ code: 'custom', message: CALLBACK_HEADERS_RULE });
    return z.NEVER;
  }
  return Object.fromEntries(entries) as Record<string, string>;
});

/**
 * Loopback literals only: that traffic never leaves the machine. The production
 * address policy refuses to dial them anyway, so this only serves local tests.
 */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]']);

/** Whether secret headers may be sent to `raw` without crossing a network in clear. */
function isConfidential(raw: string): boolean {
  if (!URL.canParse(raw)) return false; // zod may run this on an already-rejected URL
  const url = new URL(raw);
  return url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname));
}

const callbackSchema = z
  .object({ url: httpUrl, headers: callbackHeaders.optional() })
  .refine(({ url, headers }) => Object.keys(headers ?? {}).length === 0 || isConfidential(url), {
    path: ['headers'],
    message: 'require an https callback url',
  });

export const jobRequestSchema = z.object({
  jobId: z.string().min(1),
  source: z.object({
    url: httpUrl,
    contentHash: z
      .string()
      .regex(/^(sha1|sha256):[0-9a-f]+$/i, 'must be "sha1:<hex>" or "sha256:<hex>"')
      .optional(),
    filenameHint: z.string().min(1).optional(),
    maxBytes: z.number().int().positive().optional(),
  }),
  analyses: z.array(z.string().min(1)).nonempty(),
  outputs: z
    .object({
      transcode: transcodeOutputSchema.optional(),
      peaks: peaksOutputSchema.optional(),
    })
    .optional(),
  callback: callbackSchema,
  limits: z
    .object({ timeoutMs: z.number().int().positive().optional() })
    .optional(),
});

export type JobRequest = z.infer<typeof jobRequestSchema>;

export type SemanticResult = { ok: true } | { ok: false; issues: string[] };

/** Analyses that require a matching entry under `outputs`. */
const OUTPUT_REQUIRED = ['transcode', 'peaks'] as const;

/**
 * Semantic validation beyond the structural schema. Failures map to 422.
 *
 * `available` is the set of analyses this build actually implements (the
 * analyzer registry). A contract-known but not-yet-implemented analysis is
 * rejected too — the engine never accepts work it cannot perform — with a
 * message that distinguishes the two cases.
 */
export function validateSemantics(
  job: JobRequest,
  available: ReadonlySet<string>,
): SemanticResult {
  const issues: string[] = [];

  for (const analysis of job.analyses) {
    if (!knownAnalysisSet.has(analysis)) {
      issues.push(`unsupported analysis: ${analysis}`);
    } else if (!available.has(analysis)) {
      issues.push(`analysis not available in this build: ${analysis}`);
    }
  }

  for (const name of OUTPUT_REQUIRED) {
    if (job.analyses.includes(name) && job.outputs?.[name] === undefined) {
      issues.push(`missing output slot: ${name}`);
    }
  }

  return issues.length > 0 ? { ok: false, issues } : { ok: true };
}
