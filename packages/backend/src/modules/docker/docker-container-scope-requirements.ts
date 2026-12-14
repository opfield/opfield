import { normalizeMountDefinitionsFromInspect } from './docker-socket-mount.guard.js';

const RECREATE_EXECUTION_FIELDS = ['image', 'entrypoint', 'command', 'user', 'runtimeProfile'] as const;

/**
 * Scopes a recreate request needs beyond docker:containers:manage. A plain
 * recreate stays on manage; changing what the container executes can expose
 * its environment and secrets, so it needs the same scopes as duplicate. The
 * container's own scopes authorize pulling a new image, as creation does.
 */
export function containerRecreateRequiredScopes(config: Record<string, unknown>): string[] {
  const present = (key: string) => config[key] !== undefined;
  if (!Object.keys(config).some(present)) return [];
  const required = ['docker:containers:edit'];
  if (RECREATE_EXECUTION_FIELDS.some(present)) {
    required.push('docker:containers:environment', 'docker:containers:secrets');
  }
  return required;
}

/** A container update with a tag pulls and runs that tag (an empty tag keeps the image, as the update does). */
export function containerUpdateChangesImage(config: { tag?: unknown }): boolean {
  return typeof config.tag === 'string' && config.tag.length > 0;
}

/**
 * An env-only change of a container, on every route that makes one (PUT .../env, an update with env alone, the AI
 * tools). The recreate that applies the values is part of the change, so environment is all it needs.
 */
export const CONTAINER_ENV_CHANGE_SCOPES = ['docker:containers:environment'] as const;

/**
 * Variables the dynamic loader, a shell or a language runtime reads at start to load or run other code. Setting one
 * changes what the container executes, as a console session can, so it needs docker:containers:console as well.
 */
const EXECUTION_ENV_KEYS = new Set([
  'NODE_OPTIONS',
  'NODE_PATH',
  'JAVA_TOOL_OPTIONS',
  '_JAVA_OPTIONS',
  'JDK_JAVA_OPTIONS',
  'BASH_ENV',
  'ENV',
  'SHELLOPTS',
  'BASHOPTS',
  'PS4',
  'PROMPT_COMMAND',
  'PYTHONPATH',
  'PYTHONHOME',
  'PYTHONSTARTUP',
  'PYTHONINSPECT',
  'PYTHONUSERBASE',
  'PYTHONWARNINGS',
  'PERL5OPT',
  'PERL5LIB',
  'PERLLIB',
  'PERL5DB',
  'RUBYOPT',
  'RUBYLIB',
  'PHPRC',
  'PHP_INI_SCAN_DIR',
  'DOTNET_STARTUP_HOOKS',
  'DOTNET_ADDITIONAL_DEPS',
  'GCONV_PATH',
  'GLIBC_TUNABLES',
  'LUA_INIT',
  'LUA_PATH',
  'LUA_CPATH',
  'ERL_FLAGS',
  'ERL_AFLAGS',
  'ERL_ZFLAGS',
  'ELIXIR_ERL_OPTIONS',
]);
const EXECUTION_ENV_PREFIXES = ['LD_', 'DYLD_', 'BASH_FUNC_', 'CORECLR_', 'COR_PROFILER', 'LUA_INIT_'];

/** Whether the loader or a runtime in the container reads this variable to load or run other code. */
export function isExecutionEnvKey(key: string): boolean {
  return EXECUTION_ENV_KEYS.has(key) || EXECUTION_ENV_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/**
 * Scopes an environment change needs beyond docker:containers:environment, given the values the workload has now.
 * Only keys the change sets to a new value count, so saving the full list back with an existing loader variable in it
 * needs nothing more. A loader or interpreter variable needs docker:containers:console; any change on a workload with
 * host bind mounts needs docker:containers:mounts, as other code run against those binds does. `replace` means the
 * change is the whole environment (keys left out are removed).
 */
export function envChangeRequiredScopes(
  current: Record<string, string>,
  change: { env?: Record<string, string>; removeEnv?: readonly string[] },
  options: { hostBinds: boolean; replace?: boolean }
): string[] {
  const next = change.env ?? {};
  const setKeys = Object.keys(next).filter((key) => !Object.hasOwn(current, key) || current[key] !== next[key]);
  const removedKeys = (change.removeEnv ?? []).filter((key) => Object.hasOwn(current, key));
  if (options.replace && change.env !== undefined) {
    removedKeys.push(...Object.keys(current).filter((key) => !Object.hasOwn(next, key)));
  }
  const required: string[] = [];
  if (setKeys.some(isExecutionEnvKey)) required.push('docker:containers:console');
  if (options.hostBinds && (setKeys.length > 0 || removedKeys.length > 0)) required.push('docker:containers:mounts');
  return required;
}

/**
 * envChangeRequiredScopes for an env change of a created container (PUT .../env, an update with env), against the
 * env the container shows and the host binds it runs with.
 */
export async function containerEnvChangeRequiredScopes(
  reader: {
    getContainerEnv(nodeId: string, containerId: string): Promise<unknown>;
    inspectContainer(nodeId: string, containerId: string): Promise<unknown>;
  },
  nodeId: string,
  containerId: string,
  change: { env?: Record<string, string>; removeEnv?: readonly string[] }
): Promise<string[]> {
  if (change.env === undefined && change.removeEnv === undefined) return [];
  const [shown, inspect] = await Promise.all([
    reader.getContainerEnv(nodeId, containerId),
    reader.inspectContainer(nodeId, containerId),
  ]);
  const current: Record<string, string> = {};
  for (const entry of Array.isArray(shown) ? shown.map(String) : []) {
    const separator = entry.indexOf('=');
    if (separator === -1) current[entry] = '';
    else current[entry.slice(0, separator)] = entry.slice(separator + 1);
  }
  return envChangeRequiredScopes(current, change, { hostBinds: inspectHasHostBinds(inspect) });
}

function inspectHasHostBinds(inspect: unknown): boolean {
  return normalizeMountDefinitionsFromInspect(
    inspect as Parameters<typeof normalizeMountDefinitionsFromInspect>[0]
  ).some((definition) => definition.type === 'bind');
}

/** Whether a created container runs with host bind mounts (as envChangeRequiredScopes counts them). */
export async function containerHasHostBinds(
  reader: { inspectContainer(nodeId: string, containerId: string): Promise<unknown> },
  nodeId: string,
  containerId: string
): Promise<boolean> {
  return inspectHasHostBinds(await reader.inspectContainer(nodeId, containerId));
}

/** Whether a deployment's saved configuration mounts host paths. */
export function deploymentHasHostBinds(saved: { desiredConfig: object }): boolean {
  const mounts = (saved.desiredConfig as { mounts?: unknown }).mounts;
  return (
    Array.isArray(mounts) &&
    mounts.some((mount) => typeof mount?.hostPath === 'string' && (mount.hostPath as string).trim().length > 0)
  );
}

/** The stored secrets of a container or deployment, as DockerSecretService lists them. */
interface SecretReader {
  list(
    nodeId: string,
    containerName: string,
    reveal: boolean,
    includeManaged?: boolean
  ): Promise<Array<{ id: string; key: string; value: string }>>;
}

/**
 * envChangeRequiredScopes for one secret of a container or deployment (secrets reach the workload as env): creating
 * `key`, updating the secret `id` to `value`, or deleting it (no value). An unknown id needs nothing more: the secret
 * service answers it as not found.
 */
export async function secretChangeRequiredScopes(
  secrets: SecretReader,
  nodeId: string,
  containerName: string,
  change: { key: string; value: string } | { id: string; value?: string },
  options: { hostBinds: boolean }
): Promise<string[]> {
  const stored = await secrets.list(nodeId, containerName, true, true);
  const current = Object.fromEntries(stored.map((secret) => [secret.key, secret.value]));
  if ('key' in change) return envChangeRequiredScopes(current, { env: { [change.key]: change.value } }, options);
  const secret = stored.find((candidate) => candidate.id === change.id);
  if (!secret) return [];
  return envChangeRequiredScopes(
    current,
    change.value === undefined ? { removeEnv: [secret.key] } : { env: { [secret.key]: change.value } },
    options
  );
}

/** envChangeRequiredScopes for a deployment, whose requested env replaces the saved one. */
export function deploymentEnvChangeRequiredScopes(
  nextEnv: Record<string, string> | undefined,
  saved: { desiredConfig: object }
): string[] {
  if (nextEnv === undefined) return [];
  const savedEnv = (saved.desiredConfig as { env?: Record<string, string> | null }).env ?? {};
  return envChangeRequiredScopes(
    savedEnv,
    { env: nextEnv },
    { hostBinds: deploymentHasHostBinds(saved), replace: true }
  );
}

/**
 * Scopes a container update (pull + redeploy) needs on the container. A new tag runs other code with the container's
 * env and secrets, like a recreate with a new image; the container's own edit authorizes pulling it, as creating the
 * container authorizes its first pull. An env-only update is an env change; a plain redeploy stays on edit.
 */
export function containerUpdateRequiredScopes(config: { tag?: unknown; env?: unknown; removeEnv?: unknown }): string[] {
  if (containerUpdateChangesImage(config)) {
    return ['docker:containers:edit', 'docker:containers:environment', 'docker:containers:secrets'];
  }
  if (config.env !== undefined || config.removeEnv !== undefined) return [...CONTAINER_ENV_CHANGE_SCOPES];
  return ['docker:containers:edit'];
}

const DEPLOYMENT_EXECUTION_FIELDS = ['image', 'command', 'entrypoint', 'user', 'runtimeProfile'] as const;
const DEPLOYMENT_EXECUTION_SCOPES = [
  'docker:containers:edit',
  'docker:containers:environment',
  'docker:containers:secrets',
] as const;

/**
 * What a deploy request needs on the deployment beyond docker:containers:manage. Every rollout starts the new slot
 * with the deployment's env and secrets, so a requested image or tag (other code, as the deployment service treats it)
 * needs the scopes of a container recreate with a new image; the deployment's own scopes authorize pulling it.
 * Replacing the env needs environment.
 */
export function deploymentDeployRequiredScopes(
  input: { image?: unknown; tag?: unknown; env?: unknown },
  saved?: { desiredConfig: object }
): string[] {
  const envScopes =
    saved && input.env !== undefined && typeof input.env === 'object' && input.env !== null
      ? deploymentEnvChangeRequiredScopes(input.env as Record<string, string>, saved)
      : [];
  if (input.image !== undefined || input.tag !== undefined) return [...DEPLOYMENT_EXECUTION_SCOPES, ...envScopes];
  return input.env !== undefined ? ['docker:containers:environment', ...envScopes] : [];
}

/**
 * What an update of the saved configuration needs on the deployment. The settings page sends the execution fields
 * with every save, so only a value that differs from the saved one counts as a change. Saving the environment alone
 * needs environment, as a container env change does (the slots get it with the next rollout, which needs manage);
 * any other change needs edit, and changing what the slots execute also needs environment and secrets.
 */
export function deploymentUpdateRequiredScopes(
  input: { name?: unknown; desiredConfig?: object; routes?: unknown; health?: unknown; drainSeconds?: unknown },
  saved: { desiredConfig: object }
): string[] {
  const nextValues = (input.desiredConfig ?? {}) as Record<string, unknown>;
  const savedValues = saved.desiredConfig as Record<string, unknown>;
  const changed = (key: string) =>
    nextValues[key] !== undefined && !sameDesiredValue(key, nextValues[key], savedValues[key]);
  // Loader variables and env changes on a deployment with host binds: see envChangeRequiredScopes.
  const envScopes = changed('env')
    ? deploymentEnvChangeRequiredScopes(nextValues.env as Record<string, string> | undefined, saved)
    : [];
  if (DEPLOYMENT_EXECUTION_FIELDS.some(changed)) return [...DEPLOYMENT_EXECUTION_SCOPES, ...envScopes];
  if (!changed('env')) return ['docker:containers:edit'];
  const envOnly =
    input.name === undefined &&
    input.routes === undefined &&
    input.health === undefined &&
    input.drainSeconds === undefined &&
    Object.keys(nextValues).every((key) => key === 'env' || !changed(key));
  return envOnly
    ? ['docker:containers:environment', ...envScopes]
    : ['docker:containers:edit', 'docker:containers:environment', ...envScopes];
}

function sameDesiredValue(key: string, next: unknown, saved: unknown): boolean {
  const normalize = (value: unknown): unknown => {
    if (value === undefined || value === null || value === '') return null;
    if (key === 'runtimeProfile' && value === 'default') return null;
    if (Array.isArray(value)) return value.length > 0 ? value : null;
    if (typeof value === 'object') {
      const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
      return entries.length > 0 ? entries : null;
    }
    return value;
  };
  return JSON.stringify(normalize(next)) === JSON.stringify(normalize(saved));
}
