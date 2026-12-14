/**
 * The Relay Pool update brings relays behind the pool to the release it already runs (a relay node installed with an
 * older release, or one skipped while offline), not to a new release.
 */
export function isRelayPoolCatchUp(relay: {
  currentVersion: string;
  latestVersion: string | null;
}): boolean {
  const version = (value: string) => value.replace(/^v/, "");
  return (
    relay.latestVersion !== null && version(relay.latestVersion) === version(relay.currentVersion)
  );
}

/** How every screen names that update. */
export function relayPoolCatchUpSummary(version: string | null): string {
  return `Relays behind the Relay Pool can be updated to ${version}`;
}
