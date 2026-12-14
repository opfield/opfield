import { describe, expect, it } from 'vitest';
import { applyHostingImagePolicy, hostingImageRoles } from './hosting-image-policy.js';
import type { HostingCatalogOption } from './hosting-provider.types.js';

function image(distribution: 'ubuntu' | 'debian' | 'fedora', version: string): HostingCatalogOption {
  return {
    id: `${distribution}-${version}-x64`,
    name: `${distribution} ${version}`,
    architecture: 'x64',
    operatingSystem: { distribution, version },
  };
}

describe('the hosting image policy', () => {
  it.each([
    ['debian', '11'],
    ['ubuntu', '20.04'],
  ] as const)('offers no %s %s image, where the node installers cannot verify a signed release', (distribution, version) => {
    expect(hostingImageRoles(image(distribution, version), 'digitalocean')).toEqual([]);
  });

  it.each([
    ['debian', '12'],
    ['debian', '13'],
    ['ubuntu', '22.04'],
    ['ubuntu', '24.04'],
    ['fedora', '43'],
  ] as const)('offers %s %s for every role', (distribution, version) => {
    expect(hostingImageRoles(image(distribution, version), 'hetzner')).toContain('docker');
  });

  it('drops the images it does not admit from a provider catalog', () => {
    const catalog = applyHostingImagePolicy(
      { locations: [], sizes: [], images: [image('debian', '11'), image('debian', '12'), image('ubuntu', '20.04')] },
      'digitalocean'
    );

    expect(catalog.images.map((option) => option.id)).toEqual(['debian-12-x64']);
  });
});
