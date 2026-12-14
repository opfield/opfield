import { DOCKER_COMPOSE_CLI_IMAGE_REF } from '@/config/docker-compose-cli-image.js';
import type { Env } from '@/config/env.js';
import { composeDirectoryOf } from '@/lib/compose-directory.js';
import { createChildLogger } from '@/lib/logger.js';
import { duringRegistryRecreate } from '@/lib/registry-recreate-gate.js';
import type { RedisClient } from './cache.service.js';
import type { DockerContainerListItem, DockerService } from './docker.service.js';

const logger = createChildLogger('ControlPlaneServices');

/** The app must have run this long: install.sh and the update sidecar finish their health checks first. */
const MIN_UPTIME_MS = 2 * 60_000;
const CHECK_INTERVAL_MS = 60_000;
const REDIS_SERVICE = 'redis';
const REGISTRY_SERVICE = 'registry';
const RELAY_NETWORK = 'relay';
const REDIS_DATA_DIR = '/data';
const COMPOSE_STEP_TIMEOUT_MS = 5 * 60_000;
const SAFE_PROJECT = /^[a-zA-Z0-9_-]+$/;
const SAFE_ABSOLUTE_PATH = /^\/[a-zA-Z0-9/_.-]+$/;

/** The project's Redis container as the launcher sees it. */
export interface RedisContainerState {
  id: string;
  /** Its command asks for a password (`--requirepass`): one Compose created from the migrated file. */
  commandHasPassword: boolean;
  /** Its data lives on a volume or host directory, so a recreate keeps every key. */
  persistentData: boolean;
}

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
  /** The project's running Redis container; null when there is none or it could not be read. */
  redisContainer?: RedisContainerState | null;
  /** No update runs or may still roll back, and the app has run a while. */
  updateSettled: boolean;
}

export type ControlPlaneServicesAction =
  | { kind: 'connect-registry'; container: string; network: string }
  | { kind: 'redis-password'; password: string }
  | { kind: 'recreate-redis'; container: string };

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
 *   earlier app, whose URL has none). The change lasts until Redis restarts, so Redis is then recreated from the
 *   Compose file, the way `docker compose up -d redis` does, which puts the password into its command for good. Its
 *   data stays on its volume; only a Redis whose data is on one is recreated.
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
  const redis = state.redisContainer;
  if (
    state.updateSettled &&
    password &&
    (state.redisRequirePass === '' || state.redisRequirePass === password) &&
    redis &&
    !redis.commandHasPassword &&
    redis.persistentData
  ) {
    actions.push({ kind: 'recreate-redis', container: redis.id });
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
  /** Redis containers already found to run their Compose definition, or whose recreate failed: not tried again. */
  private readonly redisLeftAlone = new Set<string>();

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
    const labels = self.Config.Labels ?? {};
    const composeProject = labels['com.docker.compose.project'] ?? null;
    const actions = controlPlaneServicesActions({
      production: env.NODE_ENV === 'production',
      composeProject,
      appNetworks: Object.keys(self.NetworkSettings?.Networks ?? {}),
      registry: composeProject ? await this.registryOf(composeProject) : null,
      redisUrl: env.REDIS_URL,
      redisRequirePass: await this.redisRequirePass(),
      redisContainer: composeProject ? await this.redisOf(composeProject) : null,
      updateSettled: Date.now() - this.startedAt >= MIN_UPTIME_MS && !(await this.deps.updateUnderWay()),
    });
    for (const action of actions) {
      if (action.kind === 'connect-registry') {
        await docker.connectContainerToNetwork(action.container, action.network, [REGISTRY_SERVICE]);
        logger.info('Connected the registry to the relay network', { network: action.network });
      } else if (action.kind === 'redis-password') {
        await this.deps.redis.call('CONFIG', 'SET', 'requirepass', action.password);
        logger.info('Redis now asks for the password of the Redis URL');
      } else if (composeProject) {
        await this.recreateRedis(action.container, composeProject, composeDirectoryOf(env, labels));
      }
    }
  }

  /**
   * Recreates Redis from docker-compose.yml when the running container predates its definition (Compose's config
   * hash), as `docker compose up -d redis` would. Under the same gate as the registry recreate, so no update starts
   * meanwhile; skipped when an update started since the check. A container that runs its definition already, or whose
   * recreate failed, is left alone from then on.
   */
  private async recreateRedis(container: string, composeProject: string, composeDir: string | null): Promise<void> {
    if (!SAFE_PROJECT.test(composeProject) || !composeDir || !SAFE_ABSOLUTE_PATH.test(composeDir)) {
      this.redisLeftAlone.add(container);
      return;
    }
    const compose = (args: string[]) => this.compose(composeProject, composeDir, args);
    try {
      const hash = /^redis\s+([0-9a-f]+)\s*$/m.exec(await compose(['config', '--hash', REDIS_SERVICE]))?.[1];
      const running = await this.deps.docker.inspectContainerDetails(container);
      if (!hash || !running || running.Config.Labels?.['com.docker.compose.config-hash'] === hash) {
        this.redisLeftAlone.add(container);
        return;
      }
      await duringRegistryRecreate(async () => {
        if (await this.deps.updateUnderWay()) return;
        await compose(['config', '--quiet']);
        await compose(['up', '-d', '--no-deps', '--force-recreate', REDIS_SERVICE]);
        logger.info('Redis was recreated from docker-compose.yml and keeps its password from now on');
      });
    } catch (error) {
      this.redisLeftAlone.add(container);
      logger.warn('Redis was not recreated from docker-compose.yml; the password is set again after its restarts', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Runs the pinned Compose CLI on the installation's project, as the registry recreate does. */
  private async compose(composeProject: string, composeDir: string, args: string[]): Promise<string> {
    const { docker } = this.deps;
    if (!(await docker.imageExists(DOCKER_COMPOSE_CLI_IMAGE_REF)))
      await docker.pullImageRef(DOCKER_COMPOSE_CLI_IMAGE_REF);
    const result = await docker.runOneShot(
      {
        Image: DOCKER_COMPOSE_CLI_IMAGE_REF,
        Cmd: [
          'docker',
          'compose',
          '--project-name',
          composeProject,
          '--project-directory',
          composeDir,
          '-f',
          `${composeDir}/docker-compose.yml`,
          ...args,
        ],
        Labels: { 'net.opfield.helper': `control-plane-${args[0]}` },
        HostConfig: { Binds: [`${composeDir}:${composeDir}`, '/var/run/docker.sock:/var/run/docker.sock'] },
      },
      COMPOSE_STEP_TIMEOUT_MS
    );
    if (result.exitCode !== 0) {
      throw new Error(`docker compose ${args[0]} failed: ${result.output.trim().split('\n').slice(-3).join(' ')}`);
    }
    return result.output;
  }

  private async redisOf(composeProject: string): Promise<RedisContainerState | null> {
    const containers: DockerContainerListItem[] = await this.deps.docker
      .listContainersByLabel(`com.docker.compose.service=${REDIS_SERVICE}`)
      .catch(() => []);
    const redis = containers.find(
      (container) =>
        container.Labels?.['com.docker.compose.project'] === composeProject && container.State === 'running'
    );
    if (!redis || this.redisLeftAlone.has(redis.Id)) return null;
    const details = await this.deps.docker.inspectContainerDetails(redis.Id).catch(() => null);
    if (!details) return null;
    const command = details.Config.Cmd ?? [];
    return {
      id: redis.Id,
      commandHasPassword: command.some((part) => part === '--requirepass' || part.startsWith('--requirepass ')),
      persistentData: (details.Mounts ?? []).some(
        (mount) => mount.Destination === REDIS_DATA_DIR && (mount.Type === 'volume' || mount.Type === 'bind')
      ),
    };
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
