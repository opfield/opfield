import {
  findDirectNestedBlock,
  findNestedBlock,
  findServiceBlock,
  findTopLevelBlock,
  firstChildIndent,
  upsertServiceKeyedEntries,
} from './foundation-migrator.js';
import { LEGACY_MANAGED_SERVICE_LABEL, MANAGED_SERVICE_LABEL } from './opfield-names.js';

/**
 * The control plane's own services in docker-compose.yml: Redis asks for a password, postgres and redis carry the
 * managed-service label, and the relay runs on a network of its own that only the app and the registry join.
 * Each step changes only what the installer wrote; a service an operator changed keeps the operator's definition.
 */

export const REDIS_PASSWORD_KEY = 'REDIS_PASSWORD';
export const RELAY_NETWORK = 'relay';

const APP_NETWORKS = ['default', RELAY_NETWORK];
const STOCK_REDIS_URL = 'redis://redis:6379';
const PASSWORD_REDIS_URL = `redis://:\${${REDIS_PASSWORD_KEY}}@redis:6379`;
const STOCK_REDIS_COMMAND = 'redis-server --appendonly yes';
const PASSWORD_REDIS_COMMAND = `${STOCK_REDIS_COMMAND} --requirepass \${${REDIS_PASSWORD_KEY}}`;
const STOCK_REDIS_HEALTHCHECK = '["CMD", "redis-cli", "ping"]';
// redis-cli exits 0 on a refused command too: only a PONG is healthy.
const PASSWORD_REDIS_HEALTHCHECK = '["CMD-SHELL", "redis-cli ping | grep -q PONG"]';
const LABELLED_SERVICES = ['postgres', 'redis'] as const;

type Block = { start: number; end: number; indent: number };

function unquote(value: string): string {
  return value.trim().replace(/^(["'])(.*)\1$/, '$2');
}

/** A direct `key: value` entry of a block, with the value unquoted. */
function directEntry(
  lines: string[],
  block: Block,
  key: string
): { index: number; indent: string; value: string } | null {
  const indent = firstChildIndent(lines, block);
  if (indent === null) return null;
  const pattern = new RegExp(`^(\\s{${indent}})${key}\\s*:\\s*(.*)$`);
  for (let index = block.start + 1; index < block.end; index += 1) {
    const match = pattern.exec(lines[index]);
    if (match) return { index, indent: match[1], value: unquote(match[2]) };
  }
  return null;
}

/** The networks the app joins: null without any, 'custom' when the operator set them up in another way. */
function appNetworks(lines: string[]): string[] | null | 'custom' {
  const app = findServiceBlock(lines, 'app');
  if (!app) return 'custom';
  if (directEntry(lines, app, 'network_mode')) return 'custom';
  const block = findDirectNestedBlock(lines, app, 'networks');
  if (!block) return directEntry(lines, app, 'networks') ? 'custom' : null;
  const names: string[] = [];
  for (const line of lines.slice(block.start + 1, block.end)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const item = /^-\s*["']?([A-Za-z0-9_.-]+)["']?\s*(?:#.*)?$/.exec(trimmed);
    if (!item) return 'custom';
    names.push(item[1]);
  }
  return names;
}

/** Whether the app is on the default and the relay network as the installer puts it (and nothing else). */
export function appUsesRelayNetwork(lines: string[]): boolean {
  const networks = appNetworks(lines);
  return Array.isArray(networks) && [...networks].sort().join(',') === [...APP_NETWORKS].sort().join(',');
}

/** The app joins the default and the relay network, unless its networks are the operator's. */
export function upsertAppRelayNetwork(lines: string[]): string[] {
  if (appNetworks(lines) !== null) return lines;
  const app = findServiceBlock(lines, 'app')!;
  const indent = ' '.repeat(app.indent + 2);
  return [
    ...lines.slice(0, app.end),
    `${indent}networks:`,
    ...APP_NETWORKS.map((network) => `${indent}  - ${network}`),
    ...lines.slice(app.end),
  ];
}

/** Networks of the installer's relay service block: only its own. */
export function relayServiceNetworks(relayNetwork: boolean): string[] {
  return relayNetwork ? ['    networks:', `      - ${RELAY_NETWORK}`] : [];
}

/** Networks of the installer's registry service block: the app's and the relay's. */
export function registryServiceNetworks(relayNetwork: boolean): string[] {
  return relayNetwork ? ['    networks:', ...APP_NETWORKS.map((network) => `      - ${network}`)] : [];
}

export function ensureTopLevelRelayNetwork(lines: string[]): string[] {
  const networks = findTopLevelBlock(lines, 'networks');
  if (!networks) {
    const separator = lines.length > 0 && lines.at(-1)?.trim() ? [''] : [];
    return [...lines, ...separator, 'networks:', `  ${RELAY_NETWORK}:`];
  }
  const pattern = new RegExp(`^\\s+${RELAY_NETWORK}\\s*:`);
  if (lines.slice(networks.start + 1, networks.end).some((line) => pattern.test(line))) return lines;
  return [...lines.slice(0, networks.end), `  ${RELAY_NETWORK}:`, ...lines.slice(networks.end)];
}

/** The app's REDIS_URL entry, in mapping (`REDIS_URL: …`) or list (`- REDIS_URL=…`) style. */
function appRedisUrl(lines: string[]): { index: number; value: string; render(value: string): string } | null {
  const app = findServiceBlock(lines, 'app');
  const environment = app ? findNestedBlock(lines, app, 'environment') : null;
  if (!environment) return null;
  for (let index = environment.start + 1; index < environment.end; index += 1) {
    const mapping = /^(\s*)REDIS_URL\s*:\s*(.*)$/.exec(lines[index]);
    if (mapping) {
      return { index, value: unquote(mapping[2]), render: (value) => `${mapping[1]}REDIS_URL: ${value}` };
    }
    const list = /^(\s*-\s*)(["']?)REDIS_URL=(.*?)\2\s*$/.exec(lines[index]);
    if (list) return { index, value: list[3], render: (value) => `${list[1]}REDIS_URL=${value}` };
  }
  return null;
}

/**
 * Redis asks for REDIS_PASSWORD and the app's REDIS_URL carries it. Only for the installer's Redis and URL: with
 * another command or URL both stay as they are.
 */
export function patchRedisPassword(lines: string[]): string[] {
  const redis = findServiceBlock(lines, 'redis');
  const url = appRedisUrl(lines);
  const command = redis ? directEntry(lines, redis, 'command') : null;
  if (
    !redis ||
    !url ||
    !command ||
    ![STOCK_REDIS_URL, PASSWORD_REDIS_URL].includes(url.value) ||
    ![STOCK_REDIS_COMMAND, PASSWORD_REDIS_COMMAND].includes(command.value)
  ) {
    return lines;
  }
  const next = [...lines];
  next[url.index] = url.render(PASSWORD_REDIS_URL);
  next[command.index] = `${command.indent}command: ${PASSWORD_REDIS_COMMAND}`;
  const healthcheck = findDirectNestedBlock(next, redis, 'healthcheck');
  const test = healthcheck ? directEntry(next, healthcheck, 'test') : null;
  if (test && test.value === STOCK_REDIS_HEALTHCHECK) {
    next[test.index] = `${test.indent}test: ${PASSWORD_REDIS_HEALTHCHECK}`;
  }
  // redis-cli in the container (the healthcheck, a configuration restore) reads the password from here.
  return upsertServiceKeyedEntries(
    next,
    'redis',
    'environment',
    ['REDISCLI_AUTH'],
    [`REDISCLI_AUTH: \${${REDIS_PASSWORD_KEY}}`]
  );
}

/** postgres and redis carry the managed-service label like the app, the relay and the registry. */
export function patchManagedServiceLabels(lines: string[]): string[] {
  let next = lines;
  for (const service of LABELLED_SERVICES) {
    if (!findServiceBlock(next, service)) continue;
    next = upsertServiceKeyedEntries(
      next,
      service,
      'labels',
      [MANAGED_SERVICE_LABEL, LEGACY_MANAGED_SERVICE_LABEL],
      [`${MANAGED_SERVICE_LABEL}: ${service}`]
    );
  }
  return next;
}

/**
 * The REDIS_PASSWORD of .env the migration keeps; null to generate one. Compose puts it into the app's REDIS_URL as
 * it is and into the Redis command line, so a value with a character a URL does not carry as it is (`@`, `/`, `#`,
 * `%`, `:`, a space and the like; letters, digits and `-._~` are fine) would break the URL or the command. Such a
 * value is replaced while docker-compose.yml does not use it yet: Opfield did not read it before, so nothing depends
 * on it. Once the file uses it, Redis may already ask for it, and it is kept.
 */
export function redisPasswordToKeep(value: string | null | undefined, composeContent: string): string | null {
  const password = value?.trim();
  if (!password) return null;
  if (/^[A-Za-z0-9._~-]+$/.test(password)) return password;
  return composeContent.includes(`\${${REDIS_PASSWORD_KEY}}`) ? password : null;
}

/** docker-compose.yml must not start Redis or the app with an empty REDIS_PASSWORD. */
export function assertRedisPasswordDefined(envValues: Map<string, string>, composeContent: string): void {
  if (!composeContent.includes(`\${${REDIS_PASSWORD_KEY}}`)) return;
  if (!envValues.get(REDIS_PASSWORD_KEY)?.trim()) {
    throw new Error(`foundation migration left docker-compose.yml referring to ${REDIS_PASSWORD_KEY} without a value`);
  }
}
