/**
 * Graceful shutdown: stop accepting, drain in-flight jobs (callbacks + tmp
 * cleanup run in the server's onClose hook), then exit. Anything still running
 * when the platform sends SIGKILL is lost, as the durability model documents
 * (callers own reconciliation).
 */
export interface Closable {
  close(): Promise<unknown>;
}

export interface ShutdownLogger {
  info(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
}

export function installShutdownHandlers(app: Closable, log: ShutdownLogger): void {
  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info({ signal }, 'shutting down: draining in-flight jobs');
    app
      .close()
      .then(() => process.exit(0))
      .catch((err: unknown) => {
        log.error({ err: err instanceof Error ? err.message : String(err) }, 'shutdown error');
        process.exit(1);
      });
  };
  // `on`, NOT `once`: execa kills its subprocesses on a signal unless another
  // listener is still registered (signal-exit counts them). A `once` listener
  // is already gone by then, so the running ffmpeg would be killed and the
  // draining job reported as a decode failure.
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}
