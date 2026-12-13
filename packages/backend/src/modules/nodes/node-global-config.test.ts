import { describe, expect, it, vi } from 'vitest';
import { globalConfigWriteErrors } from './node-global-config.js';

const CURRENT = 'user www-data;\nworker_processes auto;\nevents {}\nhttp {\n    include /etc/nginx/mime.types;\n}\n';

function dispatch(detail = CURRENT) {
  return { readGlobalConfig: vi.fn().mockResolvedValue({ success: true, detail }) };
}

describe('nginx.conf writes', () => {
  it('accepts any nginx.conf with proxy:unrestricted without reading the node', async () => {
    const node = dispatch();
    expect(await globalConfigWriteErrors(node, 'node-1', 'load_module /tmp/x.so;', ['proxy:unrestricted'])).toEqual([]);
    expect(node.readGlobalConfig).not.toHaveBeenCalled();
  });

  it("accepts settings and the statements the node's nginx.conf already has", async () => {
    const content = CURRENT.replace('worker_processes auto;', 'worker_processes 4;');
    expect(await globalConfigWriteErrors(dispatch(), 'node-1', content, ['nodes:config:edit'])).toEqual([]);
  });

  it.each([
    ['load_module', 'load_module /tmp/x.so;\nevents {}\nhttp {}\n'],
    ['user', 'user root;\nevents {}\nhttp {}\n'],
    ['proxy_temp_path', 'events {}\nhttp { proxy_temp_path /etc/cron.d; }\n'],
    ['resolver', 'events {}\nhttp { resolver 10.0.0.53; }\n'],
    ['include', 'events {}\nhttp { include /root/secret.conf; }\n'],
  ])('refuses %s without proxy:unrestricted', async (directive, content) => {
    const errors = await globalConfigWriteErrors(dispatch(), 'node-1', content, ['nodes:config:edit']);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(`"${directive}"`);
  });

  it('refuses the write when the current nginx.conf cannot be read', async () => {
    const node = { readGlobalConfig: vi.fn().mockResolvedValue({ success: false, error: 'node offline' }) };
    expect(await globalConfigWriteErrors(node, 'node-1', 'events {}\n', [])).toEqual(['node offline']);
  });
});
