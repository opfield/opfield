/**
 * A node's provider firewall got its own scopes (`nodes:firewall:view`, `nodes:firewall:manage`). Migration 0288 gave
 * every stored grant that could read or change it the new scopes; this is the same rule for the startup repair after
 * a rollback (see startup-scope-sync.ts).
 *
 * `nodes:config:view` adds view and `nodes:manage` adds view and manage; the qualifier (node, folder) carries over
 * unchanged. Changing the firewall also used to need `integrations:hosting:manage`, often from another group, which is
 * no longer required.
 */
export const NODE_FIREWALL_SCOPE_SOURCES: readonly string[] = ['nodes:config:view', 'nodes:manage'];

function qualifierOf(scope: string, source: string): string | null {
  if (scope === source) return '';
  return scope.startsWith(`${source}:`) ? scope.slice(source.length) : null;
}

/** A stored scope list with the node firewall scopes it implies added; nothing is removed or reordered. */
export function withNodeFirewallScopes(scopes: readonly string[]): string[] {
  const added = scopes
    .map((scope) => scope.trim())
    .flatMap((scope) =>
      NODE_FIREWALL_SCOPE_SOURCES.flatMap((source) => {
        const qualifier = qualifierOf(scope, source);
        if (qualifier === null) return [];
        return source === 'nodes:manage'
          ? [`nodes:firewall:view${qualifier}`, `nodes:firewall:manage${qualifier}`]
          : [`nodes:firewall:view${qualifier}`];
      })
    );
  return [...new Set([...scopes, ...added])];
}
