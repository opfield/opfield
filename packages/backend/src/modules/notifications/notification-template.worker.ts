import { parentPort } from 'node:worker_threads';
import { renderTemplateNow } from './notification-template-engine.js';

/**
 * The notification template worker: renders one template at a time for notification-template-renderer.ts, which
 * stops this thread when a render runs past its time budget. The heap limit is set where the thread starts.
 */
if (!parentPort) throw new Error('The notification template worker runs only as a worker thread');
const port = parentPort;

port.on('message', (job: { id: number; template: string; context: object }) => {
  port.postMessage({ id: job.id, outcome: renderTemplateNow(job.template, job.context) });
});
port.postMessage({ ready: true });
