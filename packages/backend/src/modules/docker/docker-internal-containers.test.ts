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
});
