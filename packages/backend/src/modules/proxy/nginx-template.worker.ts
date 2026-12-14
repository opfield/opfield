import { parentPort } from 'node:worker_threads';
import { renderNginxTemplateNow } from './nginx-template-engine.js';

/**
 * The nginx template worker: renders one route template or advanced config at a time for nginx-template-renderer.ts,
 * which stops this thread when a render runs past its time budget. The heap limit is set where the thread starts.
 */
if (!parentPort) throw new Error('The nginx template worker runs only as a worker thread');
const port = parentPort;

port.on('message', (job: { id: number; content: string; context: Record<string, unknown> }) => {
  port.postMessage({ id: job.id, outcome: renderNginxTemplateNow(job.content, job.context) });
});
port.postMessage({ ready: true });
