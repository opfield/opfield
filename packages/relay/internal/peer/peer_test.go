package peer

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"math/big"
	"testing"

	"google.golang.org/grpc/credentials"
	grpcpeer "google.golang.org/grpc/peer"
)

func verifiedContext(commonName string, serial int64) context.Context {
	certificate := &x509.Certificate{Subject: pkix.Name{CommonName: commonName}, SerialNumber: big.NewInt(serial), Raw: []byte(commonName)}
	state := tls.ConnectionState{PeerCertificates: []*x509.Certificate{certificate}, VerifiedChains: [][]*x509.Certificate{{certificate}}}
	return grpcpeer.NewContext(context.Background(), &grpcpeer.Peer{AuthInfo: credentials.TLSInfo{State: state}})
}

func TestFromContextRefusesACertificateThePolicyRevoked(t *testing.T) {
	t.Cleanup(func() { SetRevocation(nil) })
	revoked := map[string]bool{"2a": true}
	SetRevocation(func(serial string) bool { return revoked[serial] })

	if _, ok := FromContext(verifiedContext("node-1", 42)); ok {
		t.Fatal("a certificate whose serial the policy revoked is an identity")
	}
	if _, err := Require(verifiedContext("node-1", 42)); err == nil {
		t.Fatal("Require accepted a revoked certificate")
	}
	identity, ok := FromContext(verifiedContext("node-2", 43))
	if !ok || identity.SubjectID != "node-2" || identity.CertificateSerial != "2b" {
		t.Fatalf("a certificate the policy did not revoke = %+v %v", identity, ok)
	}

	SetRevocation(nil)
	if _, ok := FromContext(verifiedContext("node-1", 42)); !ok {
		t.Fatal("without a revocation list a verified certificate is no identity")
	}
}
