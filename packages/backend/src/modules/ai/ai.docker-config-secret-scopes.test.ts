import 'reflect-metadata';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { container } from '@/container.js';
import { DockerDeploymentService } from '@/modules/docker/docker-deployment.service.js';
import { DockerSecretService } from '@/modules/docker/docker-secret.service.js';
import type { User } from '@/types.js';
import { manageDockerContainerConfigTool } from './ai.docker-config-tools.js';

const NODE = '11111111-1111-4111-8111-111111111111';
const DEPLOYMENT = '22222222-2222-4222-8222-222222222222';

function setup(mounts: unknown[] = []) {
  container.registerInstance(DockerDeploymentService, {
    get: vi.fn(async () => ({ id: DEPLOYMENT, desiredConfig: { image: 'app:1', mounts } })),
  } as never);
  const secrets = {
    list: vi.fn(async () => [{ id: 'secret-1', key: 'RUBYOPT', value: '-W0' }]),
    create: vi.fn(async () => ({ id: 'secret-2' })),
    update: vi.fn(async () => ({ id: 'secret-1' })),
    delete: vi.fn(async () => undefined),
  };
  container.registerInstance(DockerSecretService, secrets as never);
  return secrets;
}

const user = (scopes: string[]) => ({ id: 'user-1', isBlocked: false, scopes }) as User;
const run = (scopes: string[], args: Record<string, unknown>) =>
  manageDockerContainerConfigTool({ dockerService: {} as never }, user(scopes), {
    nodeId: NODE,
    targetType: 'deployment',
    deploymentId: DEPLOYMENT,
    ...args,
  });

afterEach(() => container.reset());

describe('manage_docker_container_config secrets that alter what the workload runs', () => {
  const secretsScope = `docker:containers:secrets:${NODE}/${DEPLOYMENT}`;

  it('refuses a new loader or interpreter variable value without the console scope', async () => {
    const secrets = setup();

    await expect(
      run([secretsScope], { operation: 'create_secret', key: 'LD_PRELOAD', value: '/tmp/x.so' })
    ).rejects.toThrow('docker:containers:console');
    await expect(
      run([secretsScope], { operation: 'update_secret', secretId: 'secret-1', value: '-r/tmp/x.rb' })
    ).rejects.toThrow('docker:containers:console');
    expect(secrets.create).not.toHaveBeenCalled();
    expect(secrets.update).not.toHaveBeenCalled();

    await run([secretsScope], { operation: 'update_secret', secretId: 'secret-1', value: '-W0' });
    await run([secretsScope], { operation: 'delete_secret', secretId: 'secret-1' });
    expect(secrets.update).toHaveBeenCalledOnce();
    expect(secrets.delete).toHaveBeenCalledOnce();
  });

  it('refuses a secret change on a deployment that mounts host paths without the mounts scope', async () => {
    const secrets = setup([{ hostPath: '/srv/data', containerPath: '/data' }]);

    await expect(run([secretsScope], { operation: 'create_secret', key: 'API_KEY', value: 'k' })).rejects.toThrow(
      'docker:containers:mounts'
    );
    expect(secrets.create).not.toHaveBeenCalled();
  });
});
