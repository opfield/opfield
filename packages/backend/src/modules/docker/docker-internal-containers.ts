import {
  LEGACY_MANAGED_CLICKHOUSE_LABEL,
  LEGACY_MANAGED_CLICKHOUSE_OWNER_LABEL,
  LEGACY_MANAGED_SERVICE_LABEL,
  MANAGED_CLICKHOUSE_LABEL,
  MANAGED_CLICKHOUSE_OWNER_LABEL,
  MANAGED_SERVICE_LABEL,
  OPFIELD_COMPOSE_PROJECT,
  OPFIELD_INSTALL_DIR_NAME,
} from '@/foundation/opfield-names.js';
import { labelString } from './docker-managed-labels.js';

function nonEmpty(value: unknown): boolean {
  return typeof value === 'string' && value !== '';
}

/**
 * Labels of the short-lived containers Opfield and its daemons run for one operation: the self-update and host
 * move containers (`net.opfield.role`), the app's one-off runs, registry storage steps, and the daemon's helpers
 * (`net.opfield.helper`: the Compose sidecar with the Docker socket and the project's secrets, volume file
 * helpers, extension bundles). The Compose sidecar of earlier daemons carried `net.opfield.compose.sidecar`.
 */
const HELPER_LABELS = ['role', 'one-shot', 'registry-storage', 'helper'] as const;
const CONTROL_PLANE_SERVICES = new Set(['app', 'relay', 'registry', 'postgres', 'redis']);

function isOpfieldHelperContainer(labels: Record<string, unknown>): boolean {
  return (
    HELPER_LABELS.some((suffix) => labelString(labels, suffix) !== '') ||
    labelString(labels, 'compose.sidecar') === 'true'
  );
}

/**
 * A service of the installer's Compose project of the control plane on its own host (project and directory
 * `opfield`), recognised without the managed-service label: postgres and redis of installations from before the
 * label get it only when Compose recreates them.
 */
function isControlPlaneComposeService(labels: Record<string, unknown>): boolean {
  const project = labels['com.docker.compose.project'];
  const service = labels['com.docker.compose.service'];
  const workingDir = labels['com.docker.compose.project.working_dir'];
  if (typeof project !== 'string' || typeof service !== 'string' || typeof workingDir !== 'string') return false;
  const dirName = workingDir.replace(/\/+$/, '').split('/').pop() ?? '';
  return (
    project === OPFIELD_COMPOSE_PROJECT && dirName === OPFIELD_INSTALL_DIR_NAME && CONTROL_PLANE_SERVICES.has(service)
  );
}
const SANDBOX_LABEL = 'net.opfield.sandbox';
// legacy-name: the legacy sandbox marker of sandbox containers created before 2.12.1 — remove once no installation runs one
const INTERNAL_MARKERS = new Set([
  'secure-link-connector',
  'backup-runner',
  'backup-redis-stage',
  'connector-cleanup',
  'storage-copy-runner',
]);

function containerLabels(container: Record<string, any>): Record<string, unknown> {
  return container?.Config?.Labels ?? container?.Labels ?? container?.labels ?? {};
}

/**
 * Opfield-owned implementation containers must remain available to internal
 * reconciliation, but must not be exposed as user-managed Docker resources.
 */
export function isOpfieldInternalContainer(container: Record<string, any>): boolean {
  const labels = containerLabels(container);
  return (
    INTERNAL_MARKERS.has(labelString(labels, 'managed')) ||
    // Backup runners carry storage credentials in their config while a run is active.
    labelString(labels, 'backup-run-id') !== '' ||
    // A Storage node installed on the same host as this Docker node shares its Docker Engine: its database and
    // storage engines, and their helpers belong to that node and are reached only through it.
    labelString(labels, 'managed-database.id') !== '' ||
    labelString(labels, 'managed-storage.id') !== '' ||
    labelString(labels, 'availability.helper') !== '' ||
    labelString(labels, 'managed-database.connector') === 'true' ||
    labelString(labels, 'managed-storage.connector') === 'true' ||
    labelString(labels, 'internal-workload') === 'managed-storage-connector' ||
    (labels[MANAGED_CLICKHOUSE_LABEL] === 'clickhouse' && nonEmpty(labels[MANAGED_CLICKHOUSE_OWNER_LABEL])) ||
    // legacy-name: the labels of a local ClickHouse and of Compose services created before 2.12.1.
    (labels[LEGACY_MANAGED_CLICKHOUSE_LABEL] === 'clickhouse' &&
      nonEmpty(labels[LEGACY_MANAGED_CLICKHOUSE_OWNER_LABEL])) ||
    nonEmpty(labels[MANAGED_SERVICE_LABEL]) ||
    nonEmpty(labels[LEGACY_MANAGED_SERVICE_LABEL]) ||
    labels[SANDBOX_LABEL] === 'true' ||
    labels[LEGACY_SANDBOX_LABEL] === 'true' ||
    labelString(labels, 'availability.managed') === 'true' ||
    isOpfieldHelperContainer(labels) ||
    isControlPlaneComposeService(labels)
  );
}

export function filterOpfieldInternalContainers<T extends Record<string, any>>(containers: T[]): T[] {
  return containers.filter((container) => !isOpfieldInternalContainer(container));
}

export function assertUserContainerAccessible(container: Record<string, any> | null | undefined): void {
  if (container && isOpfieldInternalContainer(container)) {
    throw new AppError(404, 'OPFIELD_INTERNAL_CONTAINER', 'Container not found');
  }
}

export async function inspectUserContainer(
  inspector: { inspectContainer(nodeId: string, containerId: string): Promise<any> },
  nodeId: string,
  containerId: string
) {
  const data = await inspector.inspectContainer(nodeId, containerId);
  assertUserContainerAccessible(data);
  return data;
}

import { LEGACY_SANDBOX_LABEL } from '@/lib/legacy-compat.js';
import { AppError } from '@/middleware/error-handler.js';
