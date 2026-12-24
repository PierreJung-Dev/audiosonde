import { execa } from 'execa';
import { installShutdownHandlers } from '../src/shutdown.js';

/**
 * Child process of shutdown.test.ts: "drains" by waiting for a subprocess.
 * Order matters: like the engine, handlers are installed BEFORE the subprocess
 * starts, so execa's own signal listener runs after ours.
 */
const log = { info: (): void => {}, error: (): void => {} };
installShutdownHandlers(
  {
    close: async () => {
      const result = await subprocess;
      console.log(`subprocess: ${result.signal ?? result.exitCode}`);
    },
  },
  log,
);
const subprocess = execa('sleep', ['1'], { reject: false });
console.log('ready');
