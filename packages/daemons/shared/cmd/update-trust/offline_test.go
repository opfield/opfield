package main

import (
	"crypto/ed25519"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/opfield/opfield/daemon-shared/legacycompat"
	"github.com/opfield/opfield/daemon-shared/updateauth"
)

// newKeyFile writes a fresh key the way keygen does and returns its private PEM path and public key.
func newKeyFile(t *testing.T) (string, ed25519.PublicKey) {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "key")
	keygen([]string{"--out-dir", dir})
	data, err := os.ReadFile(filepath.Join(dir, "public.pem"))
	if err != nil {
		t.Fatal(err)
	}
	key, err := updateauth.ParsePublicKey(string(data))
	if err != nil {
		t.Fatal(err)
	}
	return filepath.Join(dir, "private.pem"), key
}

// useReleaseTrust makes the tool check offline signatures against keys instead of its compiled trust.
func useReleaseTrust(t *testing.T, keys ...ed25519.PublicKey) {
	t.Helper()
	slots := make([]string, len(keys))
	for index, key := range keys {
		der, err := x509.MarshalPKIXPublicKey(key)
		if err != nil {
			t.Fatal(err)
		}
		slots[index] = string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der}))
	}
	previous := releaseTrust
	releaseTrust = func() updateauth.Trust { return updateauth.Trust{Slots: slots} }
	t.Cleanup(func() { releaseTrust = previous })
}

func relayImageArgs(digest string) []string {
	return []string{
		"--kind", "relay-image",
		"--version", "v2.14.0",
		"--tag", "v2.14.0-relay",
		"--image", "ghcr.io/opfield/opfield/relay",
		"--digest", digest,
		"--relay-protocol-major", "1",
		"--min-opfield-version", "v2.14.0",
		"--secure-link-connector-image", "ghcr.io/opfield/opfield/secure-link-connector@" + digest,
		"--git-commit-sha", strings.Repeat("a", 40),
		"--git-pipeline-id", "42",
	}
}

const digestA = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
const digestB = "sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"

// The offline round trip of a release: the workflow writes signing requests, the key holder signs them offline, and
// the workflow takes a signed manifest only when it is signed by a trusted key and is the payload it asked for.
func TestOfflineSigningOfTheControlPlaneAndRelayManifests(t *testing.T) {
	keyFile, public := newKeyFile(t)
	useReleaseTrust(t, public)
	requests := t.TempDir()
	signed := t.TempDir()
	sign(append([]string{"--request", "--out", filepath.Join(requests, "relay-image.update.json")}, relayImageArgs(digestA)...))
	sign([]string{"--request", "--kind", "opfield-image", "--version", "v2.14.0", "--tag", "v2.14.0", "--image", "ghcr.io/opfield/opfield",
		"--digest", digestA, "--out", filepath.Join(requests, "opfield-image.update.json")})
	if err := os.MkdirAll(filepath.Join(requests, "witness-artifacts"), 0o755); err != nil {
		t.Fatal(err)
	}
	sign([]string{"--request", "--kind", "witness-binary", "--component", "witness-clickhouse-keeper", "--version", "25.8.28.1",
		"--arch", "amd64", "--artifact-name", "witness-clickhouse-keeper-25.8.28.1-linux-amd64",
		"--download-url", "https://get.opfield.dev/opfield/witness-clickhouse-keeper/v2.14.0/witness-clickhouse-keeper-25.8.28.1-linux-amd64",
		"--sha256", strings.Repeat("0", 64), "--out", filepath.Join(requests, "witness-artifacts", "witness.update.json")})

	request, err := os.ReadFile(filepath.Join(requests, "relay-image.update.json"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(request), "signature") {
		t.Fatalf("a signing request carries a signature: %s", request)
	}

	signRequests([]string{"--requests", requests, "--out", signed, "--key-file", keyFile})
	wantID, err := updateauth.PublicKeyID(public)
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"relay-image.update.json", "opfield-image.update.json", filepath.Join("witness-artifacts", "witness.update.json")} {
		signer, err := verifyManifest(filepath.Join(signed, name), filepath.Join(requests, name))
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if signer != wantID {
			t.Fatalf("%s signed by %s, want %s", name, signer, wantID)
		}
	}

	// The workflow's own request of a later run differs in createdAt only; another digest is another payload.
	sameAgain := filepath.Join(t.TempDir(), "relay-image.update.json")
	sign(append([]string{"--request", "--out", sameAgain}, relayImageArgs(digestA)...))
	if _, err := verifyManifest(filepath.Join(signed, "relay-image.update.json"), sameAgain); err != nil {
		t.Fatalf("a request that differs in createdAt only: %v", err)
	}
	otherDigest := filepath.Join(t.TempDir(), "relay-image.update.json")
	sign(append([]string{"--request", "--out", otherDigest}, relayImageArgs(digestB)...))
	if _, err := verifyManifest(filepath.Join(signed, "relay-image.update.json"), otherDigest); err == nil {
		t.Fatal("a manifest of another image digest is taken for this release")
	}
}

func TestOfflineSigningRefusesAnUntrustedKey(t *testing.T) {
	keyFile, public := newKeyFile(t)
	_, trusted := newKeyFile(t)
	useReleaseTrust(t, trusted)
	if err := checkTrusted(public); err == nil {
		t.Fatal("sign-requests would sign with a key the release does not trust")
	}

	// A manifest the untrusted key signed does not pass verify.
	request := filepath.Join(t.TempDir(), "relay-image.update.json")
	sign(append([]string{"--request", "--out", request}, relayImageArgs(digestA)...))
	payload, err := os.ReadFile(request)
	if err != nil {
		t.Fatal(err)
	}
	privatePEM, err := os.ReadFile(keyFile)
	if err != nil {
		t.Fatal(err)
	}
	manifest := filepath.Join(t.TempDir(), "relay-image.update.json")
	writeEnvelope(manifest, updateauth.SignPayload(parsePrivateKey(privatePEM), []byte(strings.TrimSpace(string(payload)))))
	if _, err := verifyManifest(manifest, request); err == nil {
		t.Fatal("a manifest of an untrusted key is taken")
	}
}

func TestSignRequestsSignsOnlyManifestPayloads(t *testing.T) {
	for _, payload := range []string{`{"kind":"license-endpoints"}`, `{"kind":""}`, `not json`, `[]`} {
		if _, err := describeRequest([]byte(payload)); err == nil {
			t.Errorf("payload %s would be signed", payload)
		}
	}
	if summary, err := describeRequest([]byte(`{"kind":"` + legacycompat.AppImageManifestKind + `","tag":"v2.14.0","imageRef":"ghcr.io/opfield/opfield@sha256:00"}`)); err != nil ||
		!strings.Contains(summary, "imageRef=ghcr.io/opfield/opfield@sha256:00") {
		t.Fatalf("summary %q, %v", summary, err)
	}
}

// What a node or relay of the previous release checks (its updateauth.VerifyEnvelope): schema 1, the key id
// wiolett-update-v1 and an Ed25519 signature of a key it trusts. Manifests of this tool, signed in the workflow or
// offline, keep passing it.
func TestManifestsKeepTheEnvelopeEarlierReleasesVerify(t *testing.T) {
	keyFile, public := newKeyFile(t)
	useReleaseTrust(t, public)
	privatePEM, err := os.ReadFile(keyFile)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("UPDATE_SIGNING_PRIVATE_KEY_PEM_B64", base64.StdEncoding.EncodeToString(privatePEM))
	workflow := filepath.Join(t.TempDir(), "relay-image.update.json")
	sign(append([]string{"--out", workflow}, relayImageArgs(digestA)...))

	requests, signed := t.TempDir(), t.TempDir()
	sign(append([]string{"--request", "--out", filepath.Join(requests, "relay-image.update.json")}, relayImageArgs(digestA)...))
	signRequests([]string{"--requests", requests, "--out", signed, "--key-file", keyFile})

	for name, path := range map[string]string{"workflow": workflow, "offline": filepath.Join(signed, "relay-image.update.json")} {
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		var envelope updateauth.Envelope
		if err := json.Unmarshal(data, &envelope); err != nil {
			t.Fatal(err)
		}
		if envelope.SchemaVersion != 1 || envelope.KeyID != legacycompat.UpdateKeyID {
			t.Fatalf("%s: envelope schema %d key id %q", name, envelope.SchemaVersion, envelope.KeyID)
		}
		payload, err := base64.RawURLEncoding.DecodeString(envelope.Payload)
		if err != nil {
			t.Fatal(err)
		}
		signature, err := base64.RawURLEncoding.DecodeString(envelope.Signature)
		if err != nil {
			t.Fatal(err)
		}
		if !ed25519.Verify(public, payload, signature) {
			t.Fatalf("%s: the signature does not verify with the release key alone", name)
		}
		var fields map[string]any
		if err := json.Unmarshal(payload, &fields); err != nil || fields["kind"] != "relay-image" || fields["digest"] != digestA {
			t.Fatalf("%s: payload %s", name, payload)
		}
	}
}
