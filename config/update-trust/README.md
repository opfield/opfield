# Update Trust Anchor

`update-signing-public-key.pem` is the canonical repo-wide update signing public key used by both the Opfield backend and the daemons.

The daemon Go package needs a package-local generated copy for `go:embed`. The package-local backend Dockerfile also needs a context-local copy for standalone package builds. Run `scripts/sync-update-trust-anchor.sh` after rotating this key; daemon build, test, lint, and CI paths run that sync automatically.

`opencodex-signing-public-key.pem` is the independent trust anchor for signed
image manifests of the managed inference core, opfield-inference (built from OpenCodex). Its private key exists only in the
protected OpenCodex release pipeline.

## The tool

`update-trust` (`packages/daemons/shared/cmd/update-trust`) signs manifests and edits the trust. Build it once from a
checkout of `main`, on a machine with Go:

```bash
scripts/sync-update-trust-anchor.sh
(cd packages/daemons && go build -o "$HOME/bin/update-trust" ./shared/cmd/update-trust)
```

| Command | What it does |
|---------|--------------|
| `update-trust keygen --out-dir <dir>` | New Ed25519 key: `private.pem`, `private.pem.b64` (the form of the CI secret), `public.pem`; prints the key id and the public key line |
| `update-trust key-id --key <pem>` | Key id and public key line of a public or private key |
| `update-trust trust show --repo .` | The trust of the tree: primary, standby, revoked ids |
| `update-trust trust add-standby --repo . --key <public.pem>` | Puts the standby key into every copy of the trust |
| `update-trust trust rotate --repo . [--new-standby <public.pem>]` | Makes the standby key primary, revokes the old primary, fills or empties the standby slot |
| `update-trust trust revoke --repo . --key-id <id>` (or `--key <pem>`) | Revokes a key; a revoked standby key leaves its slot. The primary key is revoked only by `rotate` |
| `update-trust sign --request ... --out <file>` | Writes the unsigned payload of a manifest: a signing request |
| `update-trust sign-requests --requests <dir> --out <dir> --key-file <private.pem>` | Signs every request under a directory offline; prints what it signs; refuses a key this release does not trust |
| `update-trust verify --manifest <file> [--request <file>]` | Checks a manifest against the trust of this build (and that it is the requested payload); prints the key that signed it |

## Trust, standby key and revocation

Every release trusts a primary key, a standby slot and a list of revoked key ids. A manifest verifies when a trusted
key that is not revoked signed it. The envelope's `keyId` stays `wiolett-update-v1`; it names the trust, not one key,
so releases before and after a change of the trust read the same manifests. A key id is the SHA-256 of the key's
SubjectPublicKeyInfo DER in hex.

The trust has one copy per verifier, and they must agree (`scripts/installers.test.mjs` and the tool check it):
this directory (primary), `packages/daemons/shared/updateauth/trust.go`, `packages/backend/src/lib/update-signing-trust.ts`
and the `UPDATE_TRUST_*` lines of `scripts/install.sh` and the node installers. Edit them only with `update-trust trust`,
which writes all of them and refuses copies that disagree. Then run `scripts/sync-update-trust-anchor.sh`.

### Adding the standby key (once, ahead of any need)

1. On an offline machine (or one with networking off), generate the key with `update-trust keygen --out-dir <offline
   medium>` and keep the directory there: an encrypted removable drive, with a second copy elsewhere. The private key
   never goes to CI, a repository or chat while it is the standby key.
2. Bring only `public.pem` (or the printed public key line in a file) back and run
   `update-trust trust add-standby --repo . --key public.pem`, then `scripts/sync-update-trust-anchor.sh`.
3. Commit and release. From that release on, installations, daemons, relays and installers accept manifests of either
   key. Releases are signed with the primary key as before, so installations of earlier releases keep updating.

### Retiring the primary key (lost or leaked)

1. Make sure the release that carries the standby key is installed everywhere that must keep updating by itself. An
   installation or node on an earlier release trusts only the old key and must be updated by hand.
2. `update-trust trust rotate --repo . [--new-standby <next public.pem>]`, `scripts/sync-update-trust-anchor.sh`,
   update the key id in `docs/verify-releases.md`, commit.
3. Sign that release with the standby key: offline (below), or set `UPDATE_SIGNING_PRIVATE_KEY_PEM_B64` of the
   environments `release` and `license-endpoints` to its `private.pem.b64`. Releases of the old key are refused from
   this release on, whatever `keyId` their envelope names.

To revoke a leaked standby key, `update-trust trust revoke --repo . --key <its public.pem>`, release, and add a new
standby key.

## Offline signing of the release manifests

The control-plane image manifest (`opfield-image.update.json`) and the relay manifests (`relay-image.update.json`,
`relay-supervisor-*`, `relay-worker-*`) let whoever signs them run code as root on every installation and relay. With
offline signing the key that signs them is not in CI: the release workflow computes what it would sign, the key holder
signs it on an offline machine, and the workflow publishes only manifests that verify. All manifests of a release are
signed this way, not only these: every kind verifies against the same trust, so a key left in CI could sign any of them.

Turn it on with the repository variable `UPDATE_SIGNING_OFFLINE=true`, create the branch `release-signatures` (any
content; it holds one directory per tag), and delete `UPDATE_SIGNING_PRIVATE_KEY_PEM_B64` from the environment
`release`. The license endpoints document is then attached to no release; `.github/workflows/license-endpoints.yml`
keeps re-signing it weekly in its own environment `license-endpoints` (main only), which still holds the key.

For each release tag:

1. Push the tag. The signing job (`Sign the Opfield release` or `Sign the component release`) fails and uploads the
   artifact `opfield-signing-requests` or `component-signing-requests`: one unsigned payload per manifest, under the
   names the release publishes. The job log lists them.
2. Download it to the offline machine (`gh run download <run id> -n opfield-signing-requests -D requests`), read the
   summary, and sign:
   ```bash
   update-trust sign-requests --requests requests --out signed --key-file <offline medium>/private.pem
   ```
   `sign-requests` prints one line per manifest (kind, tag, image digest or artifact checksum, commit): compare the
   digests with the build job's log before signing.
3. Put `signed/` under `<tag>/` on the branch `release-signatures` and push it:
   ```bash
   git switch release-signatures && mkdir -p <tag> && cp -R signed/. <tag>/ && git add <tag> && git commit -m "<tag>" && git push
   ```
4. Re-run the failed jobs of the release run (`gh run rerun <run id> --failed`). The signing job takes each manifest
   only when `update-trust verify` finds it signed by a trusted key that is not revoked and equal to its own request
   (apart from `createdAt`); otherwise it fails again and names the manifest.

A hardware key that signs raw Ed25519 can stand in for `sign-requests`: sign each request file's bytes without the
trailing newline and write the envelope `{"schemaVersion":1,"keyId":"wiolett-update-v1","payload":<payload,
base64url>,"signature":<signature, base64url>}` (base64url without padding). Check the result with `update-trust verify`.

The commercial core is signed by its own release workflow in its repository's environment `release`.
