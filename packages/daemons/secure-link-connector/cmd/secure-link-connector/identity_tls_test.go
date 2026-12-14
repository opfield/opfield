package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"net"
	"strings"
	"testing"
	"time"

	"github.com/opfield/opfield/daemon-shared/securelink"
)

type testAuthority struct {
	certificate *x509.Certificate
	key         *ecdsa.PrivateKey
	pem         string
}

func newTestAuthority(t *testing.T, name string) testAuthority {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: name},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(time.Hour),
		IsCA:                  true,
		BasicConstraintsValid: true,
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageDigitalSignature,
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	certificate, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	return testAuthority{certificate: certificate, key: key, pem: string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}))}
}

// leaf issues a server leaf the way the Database CA does: node addresses as SANs, the identity as common name.
func (a testAuthority) leaf(t *testing.T, commonName string) tls.Certificate {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{
		SerialNumber: big.NewInt(2),
		Subject:      pkix.Name{CommonName: commonName},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth, x509.ExtKeyUsageClientAuth},
		IPAddresses:  []net.IP{net.ParseIP("192.0.2.10")},
	}
	der, err := x509.CreateCertificate(rand.Reader, template, a.certificate, &key.PublicKey, a.key)
	if err != nil {
		t.Fatal(err)
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}
}

// handshake runs a TLS handshake of client against a server presenting certificate, over a pipe.
func handshake(t *testing.T, client *tls.Config, certificate tls.Certificate) error {
	t.Helper()
	clientSide, serverSide := net.Pipe()
	defer clientSide.Close()
	defer serverSide.Close()
	server := tls.Server(serverSide, &tls.Config{MinVersion: tls.VersionTLS12, Certificates: []tls.Certificate{certificate}})
	go func() { _ = server.Handshake() }()
	_ = clientSide.SetDeadline(time.Now().Add(5 * time.Second))
	return tls.Client(clientSide, client).Handshake()
}

func TestIdentityTLSAcceptsTheDatabaseLeafByItsCommonName(t *testing.T) {
	authority := newTestAuthority(t, "Opfield Database CA")
	config, err := identityTLSConfig(authority.pem, "managed-db-1")
	if err != nil {
		t.Fatal(err)
	}
	if err := handshake(t, config, authority.leaf(t, "managed-db-1")); err != nil {
		t.Fatalf("handshake with the database leaf: %v", err)
	}
}

func TestIdentityTLSRefusesAnotherDatabaseOrAnotherAuthority(t *testing.T) {
	authority := newTestAuthority(t, "Opfield Database CA")
	config, err := identityTLSConfig(authority.pem, "managed-db-1")
	if err != nil {
		t.Fatal(err)
	}
	if err := handshake(t, config, authority.leaf(t, "managed-db-2")); err == nil || !strings.Contains(err.Error(), "not issued for managed-db-1") {
		t.Fatalf("another database's leaf: %v", err)
	}
	other := newTestAuthority(t, "Other CA")
	if err := handshake(t, config, other.leaf(t, "managed-db-1")); err == nil || !strings.Contains(err.Error(), "not trusted") {
		t.Fatalf("a leaf of another authority: %v", err)
	}
}

func TestEgressTLSIdentityNeedsBothFieldsAndNoServerName(t *testing.T) {
	authority := newTestAuthority(t, "Opfield Database CA")
	base := securelink.EgressConfig{
		ID: "11111111-1111-4111-8111-111111111111", OwnerKind: "managed_database_binding", Generation: 1,
		ListenHost: "10.0.0.2", ListenPort: 6379, AllowedPrefix: "10.0.0.0/24",
	}
	withIdentity := base
	withIdentity.TLSIdentityCAPEM, withIdentity.TLSIdentity = authority.pem, "managed-db-1"
	if _, tlsConfig, err := validateEgressConfig(withIdentity); err != nil || tlsConfig == nil || tlsConfig.VerifyConnection == nil {
		t.Fatalf("identity egress: config %v, err %v", tlsConfig, err)
	}
	if _, tlsConfig, err := validateEgressConfig(base); err != nil || tlsConfig != nil {
		t.Fatalf("plain egress: config %v, err %v", tlsConfig, err)
	}
	half := base
	half.TLSIdentity = "managed-db-1"
	if _, _, err := validateEgressConfig(half); err == nil {
		t.Fatal("an identity without a CA was accepted")
	}
	both := withIdentity
	both.TLSCAPEM, both.TLSServerName = authority.pem, "storage.example"
	if _, _, err := validateEgressConfig(both); err == nil {
		t.Fatal("a server name with an identity was accepted")
	}
}
