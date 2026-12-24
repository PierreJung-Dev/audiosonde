import { defineRailway, github, project, service } from 'railway/iac';

/**
 * Railway deployment of audiosonde (Infrastructure as Code — the replacement
 * for railway.json, which new services can no longer use).
 *
 * Preview with `railway config plan`; nothing changes until
 * `railway config apply`. See README "Deploying > Railway".
 */

const MAX_CONCURRENT_JOBS = 2;
const JOB_TIMEOUT_SECONDS = 600;

/**
 * SIGTERM → SIGKILL delay. Railway's default is 0 s, which would drop every
 * in-flight job on each deploy. On SIGTERM the engine drains: worst case is a
 * full job (600 s) plus the callback retries (5 × 30 s + 15 s of backoff).
 * An idle engine exits at once, so a long window costs nothing by itself.
 */
const DRAINING_SECONDS = JOB_TIMEOUT_SECONDS + 5 * 30 + 15 + 15;

export default defineRailway(() => {
  const engine = service('audiosonde', {
    // Deploying a fork? Change the repository here.
    source: github('PierreJung-Dev/audiosonde', { branch: 'main', checkSuites: true }),
    build: { builder: 'DOCKERFILE', dockerfilePath: 'Dockerfile' },
    healthcheck: '/readyz',
    healthcheckTimeout: 120,
    // One replica, in Amsterdam.
    replicas: { 'europe-west4-drams3a': 1 },
    deploy: {
      restartPolicyType: 'ALWAYS',
      drainingSeconds: DRAINING_SECONDS,
      // Jobs live in memory: a sleeping container would lose them.
      sleepApplication: false,
      // Ceiling, not a reservation: Railway bills actual usage.
      limitOverride: { containers: { cpu: 2, memoryBytes: 1_000_000_000 } },
    },
    env: {
      // Generated on the first apply, then kept. Copy it to the caller.
      AUDIOSONDE_SECRET: { generator: '${{secret(64)}}' },
      MAX_CONCURRENT_JOBS: String(MAX_CONCURRENT_JOBS),
      JOB_TIMEOUT_MS: String(JOB_TIMEOUT_SECONDS * 1000),
      // The service has a public domain and /metrics is unauthenticated.
      METRICS_ENABLED: 'false',
    },
  });

  return project('audiosonde', { resources: [engine] });
});
