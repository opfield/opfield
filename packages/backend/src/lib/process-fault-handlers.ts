import { logger } from '@/lib/logger.js';

type FaultLogger = Pick<typeof logger, 'error'>;

const EXIT_FLUSH_MS = 100;

let installed = false;
let serverReady = false;

function describeFault(fault: unknown): Record<string, unknown> {
  if (fault instanceof Error) return { error: fault.message, name: fault.name, stack: fault.stack };
  return { error: String(fault) };
}

/** The server listens and its startup finished: from now on a stray fault is logged and the server keeps serving. */
export function markServerReady(): void {
  serverReady = true;
}

/**
 * The server's answer to a rejection nobody awaited or an exception nobody caught. Before the server is ready (its
 * listener is up and startup finished) the process exits with a failure, so the container restarts it as before; a
 * fault there, such as a late listen error, means the server did not start. Once ready, the fault is logged and the
 * server keeps serving: one failed request, frame or timer must not end the process for every console, API client
 * and node stream.
 */
export function installProcessFaultHandlers(
  log: FaultLogger = logger,
  exit: (code: number) => void = (code) => process.exit(code)
): void {
  if (installed) return;
  installed = true;
  const handle = (kind: string, details: Record<string, unknown>) => {
    if (!serverReady) {
      log.error(`${kind} before the server was ready; exiting`, details);
      // A moment for the log line to leave the logger's stream; the exit code is set already in case nothing else runs.
      process.exitCode = 1;
      setTimeout(() => exit(1), EXIT_FLUSH_MS);
      return;
    }
    log.error(`${kind}; the server keeps running`, details);
  };
  process.on('unhandledRejection', (reason) => handle('Unhandled promise rejection', describeFault(reason)));
  process.on('uncaughtException', (error, origin) => handle('Uncaught exception', { origin, ...describeFault(error) }));
}
