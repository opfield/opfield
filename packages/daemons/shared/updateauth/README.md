# Update Trust Anchor

The canonical repo-wide update signing public key lives at `config/update-trust/update-signing-public-key.pem`.

`scripts/sync-update-trust-anchor.sh` copies that PEM into this package as `update-signing-public-key.pem` because daemon binaries embed it with `go:embed`, which requires package-local files. The generated package-local PEM is ignored by git.

`trust.go` holds the rest of the trust: the standby key slot and the revoked key ids. A manifest verifies when a trusted key that is not revoked signed it. Change them with `update-trust trust` (`config/update-trust/README.md`), which edits every copy of the trust at once.
