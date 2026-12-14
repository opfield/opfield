import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseDocument } from 'yaml';
import { assertRedisPasswordDefined, redisPasswordToKeep } from './control-plane-services.js';
import { patchCompose, runFoundationMigrations } from './foundation-migrator.js';

const DOLLAR = '$';

/** The services of an installer-written docker-compose.yml from before Redis had a password. */
const INSTALLED_COMPOSE = `name: opfield
services:
  app:
    image: ${DOLLAR}{OPFIELD_IMAGE_REF}
    restart: unless-stopped
    labels:
      net.opfield.managed-service: app
    env_file: .env
    environment:
      NODE_ENV: production
      DATABASE_URL: postgres://opfield:${DOLLAR}{DB_PASSWORD}@postgres:5432/opfield
      REDIS_URL: redis://redis:6379
    volumes:
      - app_data:/var/lib/opfield
      - /var/run/docker.sock:/var/run/docker.sock
    depends_on:
      postgres:
        condition: service_healthy
      redis:
        condition: service_healthy

  postgres:
    image: ${DOLLAR}{OPFIELD_POSTGRES_IMAGE_REF}
    restart: unless-stopped
    environment:
      POSTGRES_PASSWORD: ${DOLLAR}{DB_PASSWORD}
    volumes:
      - postgres_data:/var/lib/postgresql/data

  redis:
    image: ${DOLLAR}{OPFIELD_REDIS_IMAGE_REF}
    restart: unless-stopped
    command: redis-server --appendonly yes
    volumes:
      - redis_data:/data
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 5s

volumes:
  app_data:
  postgres_data:
  redis_data:
`;

function service(compose: string, name: string): Record<string, any> {
  return (parseDocument(compose).toJS() as { services: Record<string, Record<string, any>> }).services[name]!;
}

let tempDir: string | null = null;

afterEach(async () => {
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
  tempDir = null;
});

describe('control-plane services in docker-compose.yml', () => {
  it('gives the installer Redis a password the app URL carries', () => {
    const patched = patchCompose(INSTALLED_COMPOSE);

    expect(parseDocument(patched, { uniqueKeys: true }).errors).toEqual([]);
    expect(service(patched, 'app').environment.REDIS_URL).toBe(`redis://:${DOLLAR}{REDIS_PASSWORD}@redis:6379`);
    expect(service(patched, 'redis').command).toBe(
      `redis-server --appendonly yes --requirepass ${DOLLAR}{REDIS_PASSWORD}`
    );
    expect(service(patched, 'redis').environment).toEqual({ REDISCLI_AUTH: `${DOLLAR}{REDIS_PASSWORD}` });
    expect(service(patched, 'redis').healthcheck.test).toEqual(['CMD-SHELL', 'redis-cli ping | grep -q PONG']);
    expect(patchCompose(patched)).toBe(patched);
  });

  it('labels postgres and redis as managed services', () => {
    const patched = patchCompose(INSTALLED_COMPOSE);

    expect(service(patched, 'postgres').labels).toEqual({ 'net.opfield.managed-service': 'postgres' });
    expect(service(patched, 'redis').labels).toEqual({ 'net.opfield.managed-service': 'redis' });
  });

  it('puts the relay on its own network that only the app and the registry join', () => {
    const patched = patchCompose(INSTALLED_COMPOSE);
    const document = parseDocument(patched).toJS() as { networks: Record<string, unknown> };

    expect(service(patched, 'relay').networks).toEqual(['relay']);
    expect(service(patched, 'app').networks).toEqual(['default', 'relay']);
    expect(service(patched, 'registry').networks).toEqual(['default', 'relay']);
    expect(service(patched, 'postgres').networks).toBeUndefined();
    expect(service(patched, 'redis').networks).toBeUndefined();
    expect(Object.keys(document.networks)).toEqual(['relay']);
  });

  it('keeps an operator Redis command and URL as they are', () => {
    const custom = INSTALLED_COMPOSE.replace(
      'command: redis-server --appendonly yes',
      'command: redis-server --appendonly yes --maxmemory 1gb'
    );

    const patched = patchCompose(custom);

    expect(service(patched, 'app').environment.REDIS_URL).toBe('redis://redis:6379');
    expect(service(patched, 'redis').command).toBe('redis-server --appendonly yes --maxmemory 1gb');
    expect(service(patched, 'redis').environment).toBeUndefined();
  });

  it('leaves the networks alone when the operator set the app networks', () => {
    const custom = INSTALLED_COMPOSE.replace(
      '    depends_on:\n      postgres:',
      '    networks:\n      - edge\n    depends_on:\n      postgres:'
    );

    const patched = patchCompose(custom);

    expect(service(patched, 'app').networks).toEqual(['edge']);
    expect(service(patched, 'relay').networks).toBeUndefined();
    expect(service(patched, 'registry').networks).toBeUndefined();
  });

  it('keeps the relay network through a repeated migration of the installer file', async () => {
    const installer = await readFile(path.resolve(__dirname, '../../../../scripts/install.sh'), 'utf8');
    const start = installer.indexOf("cat >docker-compose.yml <<'COMPOSE'\n");
    const fresh = installer.slice(installer.indexOf('\n', start) + 1, installer.indexOf('\nCOMPOSE\n', start) + 1);

    const patched = patchCompose(fresh);

    expect(service(patched, 'relay').networks).toEqual(['relay']);
    expect(service(patched, 'registry').networks).toEqual(['default', 'relay']);
    expect(service(patched, 'redis').command).toBe(
      `redis-server --appendonly yes --requirepass ${DOLLAR}{REDIS_PASSWORD} --maxmemory ${DOLLAR}{REDIS_MAXMEMORY:-1gb} --maxmemory-policy noeviction`
    );
    expect(patchCompose(patched)).toBe(patched);
  });

  it('writes a Redis password into .env once and keeps it on later updates', async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'opfield-control-plane-services-test-'));
    await writeFile(path.join(tempDir, '.env'), 'DB_PASSWORD=db\nOPFIELD_RELAY_IMAGE_REF=relay@sha256:abc\n');
    await writeFile(path.join(tempDir, 'docker-compose.yml'), INSTALLED_COMPOSE);
    const options = { hostDir: tempDir, sandboxWorkspaceDir: path.join(tempDir, 'sandbox') };

    await runFoundationMigrations(options);
    const first = await readFile(path.join(tempDir, '.env'), 'utf8');
    const second = await runFoundationMigrations(options);

    expect(first).toMatch(/^REDIS_PASSWORD=[0-9a-f]{64}$/m);
    expect(second.changedFiles).toEqual([]);
    expect(await readFile(path.join(tempDir, '.env'), 'utf8')).toBe(first);
  });

  it('keeps a Redis password the .env already has', async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'opfield-control-plane-services-test-'));
    await writeFile(
      path.join(tempDir, '.env'),
      'DB_PASSWORD=db\nOPFIELD_RELAY_IMAGE_REF=relay@sha256:abc\nREDIS_PASSWORD=from-installer\n'
    );
    await writeFile(path.join(tempDir, 'docker-compose.yml'), INSTALLED_COMPOSE);

    await runFoundationMigrations({ hostDir: tempDir, sandboxWorkspaceDir: path.join(tempDir, 'sandbox') });

    expect(await readFile(path.join(tempDir, '.env'), 'utf8')).toMatch(/^REDIS_PASSWORD=from-installer$/m);
  });

  it('replaces a Redis password the URL cannot carry as it is, before the Compose file uses it', async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'opfield-control-plane-services-test-'));
    await writeFile(
      path.join(tempDir, '.env'),
      'DB_PASSWORD=db\nOPFIELD_RELAY_IMAGE_REF=relay@sha256:abc\nREDIS_PASSWORD=x@127.0.0.1:1/0\n'
    );
    await writeFile(path.join(tempDir, 'docker-compose.yml'), INSTALLED_COMPOSE);

    await runFoundationMigrations({ hostDir: tempDir, sandboxWorkspaceDir: path.join(tempDir, 'sandbox') });

    const env = await readFile(path.join(tempDir, '.env'), 'utf8');
    expect(env).toMatch(/^REDIS_PASSWORD=[0-9a-f]{64}$/m);
    expect(env).not.toContain('x@127.0.0.1');
    const compose = await readFile(path.join(tempDir, 'docker-compose.yml'), 'utf8');
    expect(service(compose, 'app').environment.REDIS_URL).toBe(`redis://:${DOLLAR}{REDIS_PASSWORD}@redis:6379`);
  });

  it('keeps a Redis password the Compose file already uses, and one a URL carries as it is', () => {
    const used = `command: redis-server --appendonly yes --requirepass ${DOLLAR}{REDIS_PASSWORD}`;
    for (const value of ['p@ss/word', 'a#b', 'has space', '50%', 'user:pass', 'q?x']) {
      expect(redisPasswordToKeep(value, INSTALLED_COMPOSE)).toBeNull();
      expect(redisPasswordToKeep(value, used)).toBe(value);
    }
    for (const value of ['abc123', 'from-installer', 'a.b_c~d']) {
      expect(redisPasswordToKeep(value, INSTALLED_COMPOSE)).toBe(value);
    }
    expect(redisPasswordToKeep('  ', INSTALLED_COMPOSE)).toBeNull();
    expect(redisPasswordToKeep(undefined, used)).toBeNull();
  });

  it('refuses a file that starts Redis with an empty password', () => {
    const compose = `command: redis-server --requirepass ${DOLLAR}{REDIS_PASSWORD}`;

    expect(() => assertRedisPasswordDefined(new Map([['REDIS_PASSWORD', '']]), compose)).toThrow(/REDIS_PASSWORD/);
    expect(() => assertRedisPasswordDefined(new Map([['REDIS_PASSWORD', 'x']]), compose)).not.toThrow();
  });
});
