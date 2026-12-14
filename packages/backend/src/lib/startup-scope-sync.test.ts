import { describe, expect, it } from 'vitest';
import { withRetiredScopeReplacements } from './scopes.js';
import { withoutCoveredAdditions } from './startup-scope-sync.js';

const NODE = '9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f';
const FOLDER = 'folder/0b3d7f0e-1111-4c1a-9d2e-3f4a5b6c7d8e';
const convert = withoutCoveredAdditions(withRetiredScopeReplacements);

describe('startup conversion of names an older release wrote', () => {
  it('adds no replacement another scope in the list already covers', () => {
    // v2.13.11 writes nodes:firewall:view next to nodes:firewall:manage; nodes:manage covers nodes:details.
    expect(convert(['nodes:manage', 'nodes:firewall:manage', 'nodes:firewall:view'])).toEqual([
      'nodes:manage',
      'nodes:firewall:manage',
      'nodes:firewall:view',
    ]);
    expect(convert(['nodes:manage', `nodes:firewall:view:${NODE}`])).toEqual([
      'nodes:manage',
      `nodes:firewall:view:${NODE}`,
    ]);
    // Replacements are not judged by each other: what the first upgrade gave.
    expect(convert(['nodes:rename', 'nodes:firewall:view'])).toEqual(
      withRetiredScopeReplacements(['nodes:rename', 'nodes:firewall:view'])
    );
  });

  it('keeps every replacement a narrower grant does not cover', () => {
    expect(convert([`nodes:manage:${NODE}`, 'nodes:firewall:view'])).toEqual([
      `nodes:manage:${NODE}`,
      'nodes:firewall:view',
      'nodes:details',
    ]);
    expect(convert([`nodes:manage:${FOLDER}`, `nodes:firewall:view:${NODE}`])).toEqual([
      `nodes:manage:${FOLDER}`,
      `nodes:firewall:view:${NODE}`,
      `nodes:details:${NODE}`,
    ]);
    expect(convert([`nodes:manage:${NODE}`, `nodes:firewall:view:${NODE}`])).toEqual([
      `nodes:manage:${NODE}`,
      `nodes:firewall:view:${NODE}`,
    ]);
  });

  it('never removes a stored scope, even one another scope covers', () => {
    expect(convert(['nodes:manage', 'nodes:details', 'nodes:firewall:view'])).toEqual([
      'nodes:manage',
      'nodes:details',
      'nodes:firewall:view',
    ]);
  });
});
