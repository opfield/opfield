import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { HostingProviderError, type HostingRequestOptions } from '../hosting-http.js';
import type { HostingResourceSnapshot } from '../hosting-provider.types.js';
import { ProxmoxFirewallAdapter } from './proxmox-firewall.js';

type Rule = Record<string, string | number>;

/** Deleting a cluster-wide security group another firewall still uses would silently change that firewall. */
describe('Proxmox firewall group pruning', () => {
  const resource = { remoteId: '13204', location: 'pve1', kind: 'vm', incarnation: 'a' } as HostingResourceSnapshot;

  const setup = (options: { vmAudit?: boolean; unreadable?: string } = {}) => {
    const groups = new Map<string, Rule[]>();
    const comments = new Map<string, string>();
    const guests: Record<string, Rule[]> = { '/nodes/pve1/qemu/13204/firewall/rules': [] };
    const deleted: string[] = [];
    const request = async <T>(path: string, init: HostingRequestOptions = {}): Promise<T> => {
      if (path === options.unreadable) throw new HostingProviderError(595, false, 'host unreachable');
      if (path === '/cluster/firewall/groups')
        return [...groups.keys()].map((group) => ({ group, comment: comments.get(group), digest: 'd' })) as T;
      if (path === '/access/permissions') return { '/vms': options.vmAudit === false ? {} : { 'VM.Audit': 1 } } as T;
      if (path === '/cluster/firewall/rules') return [] as T;
      if (path === '/cluster/resources')
        return [
          { type: 'node', node: 'pve1' },
          { type: 'qemu', node: 'pve1', vmid: 13204 },
          { type: 'qemu', node: 'pve2', vmid: 13999 },
        ] as T;
      if (path === '/nodes/pve1/firewall/rules') return [] as T;
      if (path in guests) return guests[path] as T;
      const group = path.match(/^\/cluster\/firewall\/groups\/([^/]+)(?:\/(\d+))?$/);
      if (group) {
        const name = decodeURIComponent(group[1]!);
        if (init.method === 'DELETE' && group[2] !== undefined) {
          groups.set(
            name,
            groups.get(name)!.filter((rule) => rule.pos !== Number(group[2]))
          );
          return null as T;
        }
        if (init.method === 'DELETE') {
          if (groups.get(name)!.length) throw new HostingProviderError(500, false, 'group is not empty');
          groups.delete(name);
          deleted.push(name);
          return null as T;
        }
        return groups.get(name) as T;
      }
      throw new Error(`unexpected request ${path}`);
    };
    const adapter = new ProxmoxFirewallAdapter({ request, getResource: async () => resource });
    return { adapter, groups, comments, guests, deleted };
  };
  it('deletes unused earlier groups, keeps one a clone still uses and leaves the current one alone', async () => {
    const state = setup();
    const marker = await ownerMarker();
    for (const name of ['gwfwbound', 'gwfwold', 'gwfwcloned']) {
      state.groups.set(name, [{ pos: 0, type: 'in', action: 'ACCEPT', digest: 'd' }]);
      state.comments.set(name, marker);
    }
    state.groups.set('foreign', []);
    state.guests['/nodes/pve1/qemu/13204/firewall/rules'] = [{ pos: 0, type: 'group', action: 'gwfwbound' }];
    state.guests['/nodes/pve2/qemu/13999/firewall/rules'] = [{ pos: 0, type: 'group', action: 'gwfwcloned' }];

    const result = await state.adapter.pruneGroups(resource, 'owner');

    expect(result.deleted).toEqual(['gwfwold']);
    expect(result.kept).toEqual([{ group: 'gwfwcloned', reason: 'still used by VM 13999' }]);
    expect([...state.groups.keys()].sort()).toEqual(['foreign', 'gwfwbound', 'gwfwcloned']);
  });

  it('reports nothing when the VM has only its current group, even without access to other VMs', async () => {
    const state = setup({ vmAudit: false });
    state.groups.set('gwfwbound', []);
    state.comments.set('gwfwbound', await ownerMarker());
    state.guests['/nodes/pve1/qemu/13204/firewall/rules'] = [{ pos: 0, type: 'group', action: 'gwfwbound' }];

    expect(await state.adapter.pruneGroups(resource, 'owner')).toEqual({ deleted: [], kept: [] });
    expect(state.groups.has('gwfwbound')).toBe(true);
  });

  it('keeps every group when it cannot read all firewalls', async () => {
    for (const options of [{ vmAudit: false }, { unreadable: '/nodes/pve2/qemu/13999/firewall/rules' }]) {
      const state = setup(options);
      state.groups.set('gwfwold', []);
      state.comments.set('gwfwold', await ownerMarker());

      const result = await state.adapter.pruneGroups(resource, 'owner');

      expect(result.deleted).toEqual([]);
      expect(result.kept.map((kept) => kept.group)).toEqual(['gwfwold']);
      expect(state.deleted).toEqual([]);
    }
  });
});

/** The ownership comment Opfield writes on this VM's groups (owner key `owner`, VM 13204). */
async function ownerMarker(): Promise<string> {
  return `Opfield firewall ${createHash('sha256').update('owner:13204').digest('hex').slice(0, 12)}`;
}
