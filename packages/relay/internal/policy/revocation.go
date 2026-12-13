package policy

import (
	"strings"

	relayv1 "github.com/opfield/opfield/daemon-shared/relayv1"
)

// maxRevokedSerials bounds the revoked serials one snapshot carries; Opfield
// sends at most this many, newest first.
const maxRevokedSerials = 100_000

// maxSerialHexDigits is the longest serial X.509 allows (20 bytes).
const maxSerialHexDigits = 40

// revokedSerials reads the revoked client certificate serials of a signed
// payload into a set, normalized as peer identities read them.
func revokedSerials(payload *relayv1.PolicyEnvelopePayload) map[string]struct{} {
	values := payload.GetRevokedCertificateSerials()
	if len(values) == 0 {
		return nil
	}
	if len(values) > maxRevokedSerials {
		values = values[:maxRevokedSerials]
	}
	serials := make(map[string]struct{}, len(values))
	for _, value := range values {
		if serial, ok := NormalizeSerial(value); ok {
			serials[serial] = struct{}{}
		}
	}
	return serials
}

// NormalizeSerial lowercases a hex serial and drops colons and leading zeros.
func NormalizeSerial(value string) (string, bool) {
	serial := strings.ToLower(strings.ReplaceAll(strings.TrimSpace(value), ":", ""))
	if serial == "" {
		return "", false
	}
	serial = strings.TrimLeft(serial, "0")
	if serial == "" {
		serial = "0"
	}
	if len(serial) > maxSerialHexDigits {
		return "", false
	}
	for _, digit := range serial {
		if (digit < '0' || digit > '9') && (digit < 'a' || digit > 'f') {
			return "", false
		}
	}
	return serial, true
}

// Revoked reports whether the snapshot lists the client certificate serial as
// revoked.
func (s *Snapshot) Revoked(serial string) bool {
	if s == nil || len(s.RevokedSerials) == 0 {
		return false
	}
	_, revoked := s.RevokedSerials[serial]
	return revoked
}
