package peer

import (
	"context"
	"fmt"
	"strings"
	"sync/atomic"

	"github.com/opfield/opfield/relay/internal/identity"
	"google.golang.org/grpc/credentials"
	grpcpeer "google.golang.org/grpc/peer"
)

type Identity struct {
	SubjectID              string
	CertificateSerial      string
	CertificateFingerprint string
}

// revocation reports a client certificate serial (lowercase hex without
// leading zeros) the relay's policy lists as revoked.
var revocation atomic.Pointer[func(serial string) bool]

// SetRevocation sets the check of revoked serials; nil revokes nothing.
func SetRevocation(revoked func(serial string) bool) {
	if revoked == nil {
		revocation.Store(nil)
		return
	}
	revocation.Store(&revoked)
}

// Revoked reports whether the policy revoked the certificate with serial.
func Revoked(serial string) bool {
	check := revocation.Load()
	return check != nil && (*check)(serial)
}

// FromContext returns the verified client certificate of the caller. A
// certificate the policy revoked is no identity: its holder is treated as a
// client without a certificate.
func FromContext(ctx context.Context) (Identity, bool) {
	p, ok := grpcpeer.FromContext(ctx)
	if !ok {
		return Identity{}, false
	}
	tlsInfo, ok := p.AuthInfo.(credentials.TLSInfo)
	if !ok || len(tlsInfo.State.VerifiedChains) == 0 || len(tlsInfo.State.PeerCertificates) == 0 {
		return Identity{}, false
	}
	certificate := tlsInfo.State.PeerCertificates[0]
	if certificate.Subject.CommonName == "" {
		return Identity{}, false
	}
	serial := strings.ToLower(certificate.SerialNumber.Text(16))
	if Revoked(serial) {
		return Identity{}, false
	}
	return Identity{
		SubjectID:              certificate.Subject.CommonName,
		CertificateSerial:      serial,
		CertificateFingerprint: identity.Fingerprint(certificate.Raw),
	}, true
}

func Require(ctx context.Context) (Identity, error) {
	value, ok := FromContext(ctx)
	if !ok {
		return Identity{}, fmt.Errorf("verified client certificate required")
	}
	return value, nil
}
