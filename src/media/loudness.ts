import { execa } from 'execa';
import { JobFailure } from '../errors.js';
import type { JobRequest } from '../schema/job.js';

/**
 * EBU R128 measurement via ffmpeg's `loudnorm` filter (measurement pass:
 * decode to null muxer, parse the JSON block the filter prints on stderr).
 * The `input_*` fields are properties of the INPUT only — they do not depend
 * on normalization targets — so one memoized measurement per job, run with the
 * job's targets, serves both the `loudness` analyzer and `transcode`'s
 * two-pass normalization (see docs/decisions/0003).
 */

export interface LoudnessMeasurement {
  /** Integrated loudness (LUFS). Null for e.g. digital silence (-inf). */
  readonly inputI: number | null;
  /** True peak (dBTP). */
  readonly inputTp: number | null;
  /** Loudness range (LU). */
  readonly inputLra: number | null;
  /** Gating threshold (LUFS) — needed by loudnorm's second pass. */
  readonly inputThresh: number | null;
}

export interface MeasureOptions {
  readonly ffmpegPath: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}

function finiteOrNull(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/** Extract the last JSON object loudnorm printed on stderr. */
export function parseLoudnormJson(stderr: string): Record<string, string> {
  const start = stderr.lastIndexOf('{');
  const end = stderr.lastIndexOf('}');
  if (start === -1 || end === -1 || end < start) {
    throw new JobFailure('ANALYSIS_FAILED', 'loudnorm printed no measurement JSON', {
      retryable: false,
    });
  }
  try {
    return JSON.parse(stderr.slice(start, end + 1)) as Record<string, string>;
  } catch {
    throw new JobFailure('ANALYSIS_FAILED', 'loudnorm measurement JSON is unparseable', {
      retryable: false,
    });
  }
}

export interface LoudnormTargets {
  readonly I: number;
  readonly TP: number;
  readonly LRA: number;
}

export interface TargetedMeasurement extends LoudnessMeasurement {
  /**
   * loudnorm's `target_offset` for THESE targets — the residual gain the
   * second pass must apply on top of the linear gain. Target-dependent: only
   * meaningful for the targets the measurement ran with.
   */
  readonly targetOffset: number | null;
}

async function runMeasurement(
  path: string,
  filter: string,
  options: MeasureOptions,
): Promise<Record<string, string>> {
  const result = await execa(
    options.ffmpegPath,
    ['-hide_banner', '-nostats', '-i', path, '-af', filter, '-f', 'null', '-'],
    { reject: false, timeout: options.timeoutMs, cancelSignal: options.signal },
  );

  if (result.timedOut || result.isCanceled) {
    throw new JobFailure(
      'TIMEOUT',
      result.timedOut ? 'loudness measurement timed out' : 'loudness measurement aborted at the job deadline',
      { retryable: true },
    );
  }
  if (result.failed || result.exitCode !== 0) {
    const tail = (result.stderr ?? '').trim().split('\n').slice(-2).join(' ');
    throw new JobFailure('UNSUPPORTED_FORMAT', `ffmpeg could not decode the source: ${tail}`, {
      retryable: false,
    });
  }

  return parseLoudnormJson(result.stderr ?? '');
}

function toMeasurement(json: Record<string, string>): LoudnessMeasurement {
  return {
    inputI: finiteOrNull(json['input_i']),
    inputTp: finiteOrNull(json['input_tp']),
    inputLra: finiteOrNull(json['input_lra']),
    inputThresh: finiteOrNull(json['input_thresh']),
  };
}

/** Streaming-platform conventions; only `I` is the caller's (docs/decisions/0003). */
const TRUE_PEAK_CEILING = -1.5;
const TARGET_LRA = 11;

/** What the job normalizes its derivative to; null when it does not normalize. */
export function normalizationTargets(job: JobRequest): LoudnormTargets | null {
  const targetLufs = job.analyses.includes('transcode') ? job.outputs?.transcode?.targetLufs : undefined;
  return targetLufs === undefined ? null : { I: targetLufs, TP: TRUE_PEAK_CEILING, LRA: TARGET_LRA };
}

/**
 * Measure the source, with loudnorm's default targets when `targets` is null.
 * A normalizing second pass needs the measurement made with its own targets.
 */
export async function measureLoudness(
  path: string,
  options: MeasureOptions,
  targets: LoudnormTargets | null = null,
): Promise<TargetedMeasurement> {
  const filter =
    targets === null ? 'loudnorm=' : `loudnorm=I=${targets.I}:TP=${targets.TP}:LRA=${targets.LRA}:`;
  const json = await runMeasurement(path, `${filter}print_format=json`, options);
  return { ...toMeasurement(json), targetOffset: finiteOrNull(json['target_offset']) };
}
