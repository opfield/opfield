package updateauth

import (
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"strings"
)

// Update signing trust. A signed manifest verifies when a trusted key that is not revoked signed it. The keys sit in
// slots: primary is the release signing key (config/update-trust/update-signing-public-key.pem, embedded); secondary
// is the owner's standby key, kept offline and empty until it is added here, so that a lost or leaked primary can be
// retired by a release signed with the standby key, without reinstalling a node. Release signing is unchanged: the
// envelope's keyId names the update trust, not one key of it.
//
// The same slots and revocation list are in the backend (packages/backend/src/lib/update-signing-trust.ts) and in
// the installers (scripts/install.sh, scripts/setup-*.sh, UPDATE_TRUST_* lines). `update-trust trust` adds the standby
// key, rotates to it and revokes a key in every copy at once (config/update-trust/README.md).

// secondaryPublicKey is the standby key: the base64 body of its PEM PUBLIC KEY block (one line, e.g.
// `openssl pkey -pubin -in standby.pem -outform DER | base64 -w0`). Empty: no standby key yet.
const secondaryPublicKey = "MCowBQYDK2VwAyEASpEjRes04CdMD5p4zvIkbSC5HRZnqSZRG9DgJo/3oK4="

// revokedKeyIDs are keys that no longer verify anything, by key id (PublicKeyID): the SHA-256 of the key's
// SubjectPublicKeyInfo DER in hex (`openssl pkey -pubin -in key.pem -outform DER | sha256sum`).
var revokedKeyIDs = []string{}

// PublicKeyID is the id a revocation names a key by: the SHA-256 of its SubjectPublicKeyInfo DER, in hex. The
// envelope's keyId is not used for it: whoever holds a key writes any keyId into what it signs.
func PublicKeyID(key ed25519.PublicKey) (string, error) {
	der, err := x509.MarshalPKIXPublicKey(key)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(der)
	return hex.EncodeToString(sum[:]), nil
}

// Trust is a set of key slots (a PEM block or its base64 body; empty: an unused slot) and the ids of revoked keys, as
// a release compiles them in. The update-trust tool checks the trust of a source tree with it, and offline signatures
// against the trust of the tool's own release.
type Trust struct {
	Slots   []string
	Revoked []string
}

// CompiledTrust is the trust of this build: the primary key, the standby slot and the revocation list.
func CompiledTrust() Trust {
	return Trust{Slots: []string{publicKeyPEM, secondaryPublicKey}, Revoked: append([]string(nil), revokedKeyIDs...)}
}

// Keys returns the trusted keys of the slots without the revoked ones; it fails when a slot does not parse or no key
// is left.
func (trust Trust) Keys() ([]ed25519.PublicKey, error) {
	return trustedKeySet(trust.Slots, trust.Revoked)
}

// trustedKeys returns the keys a manifest may be signed by; tests of this package substitute test keys.
var trustedKeys = func() ([]ed25519.PublicKey, error) {
	return CompiledTrust().Keys()
}

// trustedKeySet parses the key slots (a PEM block or its base64 body; empty: an unused slot) and leaves out the
// revoked keys. A slot that does not parse fails the whole set: a broken trust anchor must not go unnoticed.
func trustedKeySet(slots []string, revoked []string) ([]ed25519.PublicKey, error) {
	revokedSet := make(map[string]bool, len(revoked))
	for _, id := range revoked {
		revokedSet[strings.ToLower(strings.TrimSpace(id))] = true
	}
	keys := make([]ed25519.PublicKey, 0, len(slots))
	for index, slot := range slots {
		if strings.TrimSpace(slot) == "" {
			continue
		}
		key, err := parseTrustedKey(slot)
		if err != nil {
			return nil, fmt.Errorf("trusted update public key %d: %w", index+1, err)
		}
		id, err := PublicKeyID(key)
		if err != nil {
			return nil, err
		}
		if !revokedSet[id] {
			keys = append(keys, key)
		}
	}
	if len(keys) == 0 {
		return nil, errors.New("no trusted update public key is left")
	}
	return keys, nil
}

// ParsePublicKey reads an Ed25519 public key from a PEM PUBLIC KEY block or its base64 body.
func ParsePublicKey(slot string) (ed25519.PublicKey, error) {
	return parseTrustedKey(slot)
}

func parseTrustedKey(slot string) (ed25519.PublicKey, error) {
	var der []byte
	if block, _ := pem.Decode([]byte(slot)); block != nil {
		der = block.Bytes
	} else {
		decoded, err := base64.StdEncoding.DecodeString(strings.TrimSpace(slot))
		if err != nil {
			return nil, errors.New("not a PEM public key or its base64 body")
		}
		der = decoded
	}
	parsed, err := x509.ParsePKIXPublicKey(der)
	if err != nil {
		return nil, fmt.Errorf("parse: %w", err)
	}
	key, ok := parsed.(ed25519.PublicKey)
	if !ok {
		return nil, errors.New("not an Ed25519 key")
	}
	return key, nil
}
