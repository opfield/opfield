import { logger } from '@/lib/logger.js';

type FaultLogger = Pick<typeof logger, 'error'>;

let installed = false;

function describeFault(fault: unknown): Record<string, unknown> {
  if (fault instanceof Error) return { error: fault.message, name: fault.name, stack: fault.stack };
  return { error: String(fault) };
}

/**
 * The server's answer to a rejection nobody awaited or an exception nobody caught: log it and keep serving. One
 * failed request, frame or timer must not end the process for every console, API client and node stream.
 */
export function installProcessFaultHandlers(log: FaultLogger = logger): void {
  if (installed) return;
  installed = true;
  process.on('unhandledRejection', (reason) => {
    log.error('Unhandled promise rejection; the server keeps running', describeFault(reason));
  });
  process.on('uncaughtException', (error, origin) => {
    log.error('Uncaught exception; the server keeps running', { origin, ...describeFault(error) });
  });
}
