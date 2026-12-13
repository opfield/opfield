import { describe, expect, it } from 'vitest';
import { filterOpfieldInternalContainers, isOpfieldInternalContainer } from './docker-internal-containers.js';

describe('Opfield internal containers', () => {
  it('keeps user containers', () => {
    expect(isOpfieldInternalContainer({ Labels: { 'com.docker.compose.project': 'shop' } })).toBe(false);
    expect(isOpfieldInternalContainer({ Config: { Labels: { 'net.opfield.deployment.id': 'd1' } } })).toBe(false);
  });

  // A Storage node on the same host shares the Docker Engine of the Docker node: what it runs is not a workload of
  // the Docker node, so its users can neither list, inspect, exec into nor stop a database through it.
  it('hides the engines of a Storage node that shares the Docker Engine', () => {
    const user = { Id: 'u', Labels: {} };
    const containers = [
      user,
      {
        Id: 'pg',
        Labels: { 'net.opfield.managed-database.id': 'db1', 'net.opfield.managed-database.type': 'postgres' },
      },
      { Id: 's3', Labels: { 'net.opfield.managed-storage.id': 'st1' } },
      { Id: 'helper', Labels: { 'net.opfield.availability.helper': '1' } },
      { Id: 'copy', Labels: { 'net.opfield.managed': 'storage-copy-runner' } },
      { Id: 'backup', Labels: { 'net.opfield.managed': 'backup-runner' } },
    ];
    expect(filterOpfieldInternalContainers(containers)).toEqual([user]);
  });

  it('treats the control plane database and key-value store as internal', () => {
    expect(isOpfieldInternalContainer({ Labels: { 'net.opfield.managed-service': 'postgres' } })).toBe(true);
    expect(isOpfieldInternalContainer({ Labels: { 'net.opfield.managed-service': 'redis' } })).toBe(true);
    // Installed before the services carried the label: recognised by the installer's Compose project.
    for (const service of ['postgres', 'redis', 'app', 'relay', 'registry']) {
      expect(
        isOpfieldInternalContainer({
          Config: {
            Labels: {
              'com.docker.compose.project': 'opfield',
              'com.docker.compose.service': service,
              'com.docker.compose.project.working_dir': '/opt/opfield',
            },
          },
        }),
        service
      ).toBe(true);
    }
  });

  it('keeps a user stack that only shares a service name with the control plane', () => {
    expect(
      isOpfieldInternalContainer({
        Labels: {
          'com.docker.compose.project': 'shop',
          'com.docker.compose.service': 'redis',
          'com.docker.compose.project.working_dir': '/srv/shop',
        },
      })
    ).toBe(false);
  });

  it('treats the update sidecar and the Compose sidecar as internal', () => {
    expect(isOpfieldInternalContainer({ Labels: { 'net.opfield.role': 'opfield-update' } })).toBe(true);
    expect(isOpfieldInternalContainer({ Labels: { 'net.opfield.helper': 'compose-sidecar' } })).toBe(true);
    expect(isOpfieldInternalContainer({ Labels: { 'net.opfield.compose.sidecar': 'true' } })).toBe(true);
    expect(isOpfieldInternalContainer({ Labels: { 'net.opfield.one-shot': 'migrate' } })).toBe(true);
  });
});
