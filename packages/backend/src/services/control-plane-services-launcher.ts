import type { Env } from '@/config/env.js';
import { createChildLogger } from '@/lib/logger.js';
import type { RedisClient } from './cache.service.js';
import type { DockerContainerListItem, DockerService } from './docker.service.js';

const logger = createChildLogger('ControlPlaneServices');

/** The app must have run this long: install.sh and the update sidecar finish their health checks first. */
const MIN_UPTIME_MS = 2 * 60_000;
const CHECK_INTERVAL_MS = 60_000;
const REDIS_SERVICE = 'redis';
const REGISTRY_SERVICE = 'registry';
const RELAY_NETWORK = 'relay';

export interface ControlPlaneServicesState {
  production: boolean;
  composeProject: string | null;
  /** Networks the app container is on. */
  appNetworks: string[];
  /** The project's registry container and its networks. */
  registry: { id: string; networks: string[] } | null;
  redisUrl: string;
  /** The password the running Redis asks for: '' when none, null when it could not be read. */
  redisRequirePass: string | null;
  /** No update runs or may still roll back, and the app has run a while. */
  updateSettled: boolean;
}

export type ControlPlaneServicesAction =
  | { kind: 'connect-registry'; container: string; network: string }
  | { kind: 'redis-password'; password: string };

/** The password of the app's Redis URL when it names the installation's own Redis service, else ''. */
export function installationRedisPassword(redisUrl: string): string {
  try {
    const url = new URL(redisUrl);
    return url.hostname === REDIS_SERVICE ? decodeURIComponent(url.password) : '';
  } catch {
    return '';
  }
}

/**
 * What the running control-plane services still need after the Compose file gained them (foundation migrator):
 * an update leaves Redis and the registry running as they were, and they get the new definition only when Compose
 * next recreates them.
 * - The registry joins the relay network as soon as the app is on it: a relay recreated on that network reaches the
 *   registry by its service name. Joining a network changes nothing for a rollback.
 * - Redis starts asking for the password of the app's Redis URL once the update has settled (a rollback runs the
 *   earlier app, whose URL has none). The change lasts until Redis restarts; its next recreate makes it permanent.
 */
export function controlPlaneServicesActions(state: ControlPlaneServicesState): ControlPlaneServicesAction[] {
  if (!state.production || !state.composeProject) return [];
  const actions: ControlPlaneServicesAction[] = [];
  const relayNetwork = `${state.composeProject}_${RELAY_NETWORK}`;
  if (state.appNetworks.includes(relayNetwork) && state.registry && !state.registry.networks.includes(relayNetwork)) {
    actions.push({ kind: 'connect-registry', container: state.registry.id, network: relayNetwork });
  }
  const password = installationRedisPassword(state.redisUrl);
  if (state.updateSettled && password && state.redisRequirePass === '') {
    actions.push({ kind: 'redis-password', password });
  }
  return actions;
}

export interface ControlPlaneServicesLauncherDeps {
  docker: DockerService;
  env: Env;
  redis: RedisClient;
  /** An Opfield or Relay Pool update runs or may still roll back. */
  updateUnderWay(): Promise<boolean>;
}

export class ControlPlaneServicesLauncher {
  private timer: ReturnType<typeof setInterval> | null = null;
  private checking = false;
  private readonly startedAt = Date.now();

  constructor(private readonly deps: ControlPlaneServicesLauncherDeps) {}

  start(): void {
    if (this.timer || this.deps.env.NODE_ENV !== 'production') return;
    void this.check();
    this.timer = setInterval(() => void this.check(), CHECK_INTERVAL_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async check(): Promise<void> {
    if (this.checking) return;
    this.checking = true;
    try {
      await this.checkOnce();
    } catch (error) {
      logger.warn('Could not check the control-plane services', {
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.checking = false;
    }
  }

  private async checkOnce(): Promise<void> {
    const { docker, env } = this.deps;
    const self = await docker.inspectSelf();
    const composeProject = self.Config.Labels?.['com.docker.compose.project'] ?? null;
    const actions = controlPlaneServicesActions({
      production: env.NODE_ENV === 'production',
      composeProject,
      appNetworks: Object.keys(self.NetworkSettings?.Networks ?? {}),
      registry: composeProject ? await this.registryOf(composeProject) : null,
      redisUrl: env.REDIS_URL,
      redisRequirePass: await this.redisRequirePass(),
      updateSettled: Date.now() - this.startedAt >= MIN_UPTIME_MS && !(await this.deps.updateUnderWay()),
    });
    for (const action of actions) {
      if (action.kind === 'connect-registry') {
        await docker.connectContainerToNetwork(action.container, action.network, [REGISTRY_SERVICE]);
        logger.info('Connected the registry to the relay network', { network: action.network });
      } else {
        await this.deps.redis.call('CONFIG', 'SET', 'requirepass', action.password);
        logger.info('Redis now asks for the password of the Redis URL');
      }
    }
  }

  private async registryOf(composeProject: string): Promise<{ id: string; networks: string[] } | null> {
    const containers: DockerContainerListItem[] = await this.deps.docker.listContainersByLabel(
      `com.docker.compose.service=${REGISTRY_SERVICE}`
    );
    const registry = containers.find(
      (container) =>
        container.Labels?.['com.docker.compose.project'] === composeProject && container.State === 'running'
    );
    return registry ? { id: registry.Id, networks: Object.keys(registry.NetworkSettings?.Networks ?? {}) } : null;
  }

  private async redisRequirePass(): Promise<string | null> {
    try {
      const reply = (await this.deps.redis.call('CONFIG', 'GET', 'requirepass')) as unknown;
      return Array.isArray(reply) && typeof reply[1] === 'string' ? reply[1] : null;
    } catch {
      return null;
    }
  }
}
