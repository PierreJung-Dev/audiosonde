import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Windows has no real SIGTERM delivery.
describe.skipIf(process.platform === 'win32')('graceful shutdown', () => {
  it.each(['SIGTERM', 'SIGINT'] as const)('%s lets a running subprocess finish', async (signal) => {
    const script = fileURLToPath(new URL('./shutdown-child.ts', import.meta.url));
    const child = spawn(process.execPath, ['--import', 'tsx', script]);
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      if (stdout === 'ready\n') child.kill(signal);
    });
    const [code] = (await once(child, 'close')) as [number | null];
    expect(stdout).toContain('subprocess: 0');
    expect(code).toBe(0);
  }, 15_000);
});
