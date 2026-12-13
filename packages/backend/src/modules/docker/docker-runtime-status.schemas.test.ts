import { describe, expect, it } from 'vitest';
import { DOCKER_RUNTIME_MESSAGE_MAX_LENGTH, DockerRuntimeStatusSchema } from './docker.schemas.js';

const status = (fields: Record<string, unknown>) => ({
  state: 'installing',
  checkedAt: '2026-01-01T00:00:00.000Z',
  ...fields,
});

describe('Docker runtime status', () => {
  it('takes the strings a daemon reports', () => {
    expect(
      DockerRuntimeStatusSchema.safeParse(
        status({
          installedVersion: '20250101.0',
          targetVersion: '20250201.0',
          reasonCode: 'verification_pending',
          message: 'm'.repeat(DOCKER_RUNTIME_MESSAGE_MAX_LENGTH),
          localInstallCommand: 'sudo bash setup-docker-node.sh --user opfield --secure-runtime',
        })
      ).success
    ).toBe(true);
  });

  it.each([
    ['installedVersion', 65],
    ['targetVersion', 65],
    ['reasonCode', 65],
    ['message', DOCKER_RUNTIME_MESSAGE_MAX_LENGTH + 1],
    ['localInstallCommand', 2049],
  ])('refuses a %s longer than its bound', (field, length) => {
    expect(DockerRuntimeStatusSchema.safeParse(status({ [field]: 'x'.repeat(length) })).success).toBe(false);
  });
});
