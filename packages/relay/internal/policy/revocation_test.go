package policy

import (
	"crypto/ed25519"
	"testing"
	"time"

	relayv1 "github.com/opfield/opfield/daemon-shared/relayv1"
	"google.golang.org/protobuf/proto"
)

// withRevokedSerials re-signs a signed snapshot with revoked serials added.
func withRevokedSerials(t *testing.T, request *relayv1.ApplySnapshotRequest, privateKey ed25519.PrivateKey, serials ...string) *relayv1.ApplySnapshotRequest {
	t.Helper()
	payload := &relayv1.PolicyEnvelopePayload{}
	if err := proto.Unmarshal(request.SignedEnvelope.Payload, payload); err != nil {
		t.Fatal(err)
	}
	payload.RevokedCertificateSerials = serials
	encoded, err := proto.MarshalOptions{Deterministic: true}.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	return &relayv1.ApplySnapshotRequest{SignedEnvelope: &relayv1.SignedPolicyEnvelope{
		SigningKeyId: request.SignedEnvelope.SigningKeyId, Payload: encoded, Signature: ed25519.Sign(privateKey, encoded),
	}}
}

func TestSignedPolicyCarriesRevokedCertificateSerials(t *testing.T) {
	policyPublic, policyPrivate, _ := ed25519.GenerateKey(nil)
	grantPublic, _, _ := ed25519.GenerateKey(nil)
	now := time.Unix(1_800_000_000, 0)
	dir := t.TempDir()
	store := remoteStore(t, dir, &now)
	if _, err := store.BootstrapPolicyTrust("policy-1", policyPublic, PublicKeyFingerprint(policyPublic)); err != nil {
		t.Fatal(err)
	}
	request := withRevokedSerials(t, signedSnapshot(t, policyPrivate, "policy-1", policyPublic, grantPublic, 1, now), policyPrivate,
		"00:2A", "BEEF", "not-hex", "")
	if _, _, err := store.Apply(request); err != nil {
		t.Fatal(err)
	}
	current := store.Current()
	if !current.Revoked("2a") || !current.Revoked("beef") {
		t.Fatalf("revoked serials = %v, want 2a and beef", current.RevokedSerials)
	}
	if current.Revoked("2b") || current.Revoked("not-hex") || len(current.RevokedSerials) != 2 {
		t.Fatalf("revoked serials = %v, want 2a and beef only", current.RevokedSerials)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}

	reopened := remoteStore(t, dir, &now)
	defer reopened.Close()
	if !reopened.Current().Revoked("2a") {
		t.Fatal("revoked serials did not survive a restart")
	}

	// A snapshot without the field (an Opfield that does not send it) revokes nothing.
	plain := signedSnapshot(t, policyPrivate, "policy-1", policyPublic, grantPublic, 2, now)
	if _, _, err := reopened.Apply(plain); err != nil {
		t.Fatal(err)
	}
	if reopened.Current().Revoked("2a") {
		t.Fatal("a snapshot without revoked serials kept the previous ones")
	}
}

func TestNormalizeSerialMatchesPeerIdentities(t *testing.T) {
	for value, want := range map[string]string{"00:2A": "2a", "2a": "2a", " 0beef ": "beef", "0": "0"} {
		if got, ok := NormalizeSerial(value); !ok || got != want {
			t.Fatalf("NormalizeSerial(%q) = %q %v, want %q", value, got, ok, want)
		}
	}
	for _, value := range []string{"", " ", "xyz", "12345678901234567890123456789012345678901"} {
		if _, ok := NormalizeSerial(value); ok {
			t.Fatalf("NormalizeSerial accepted %q", value)
		}
	}
}
