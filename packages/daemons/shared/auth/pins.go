package auth

import (
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/opfield/opfield/daemon-shared/atomicfile"
)

// controlPlanePinsFile holds, next to the CA certificate, the identities of
// Opfield's gRPC listener this daemon accepts: the SHA-256 digests of their
// SubjectPublicKeyInfo. Without it the daemon accepts any server certificate
// of its System CA that names the dialed host, as before.
const controlPlanePinsFile = "control-plane-pins.json"

// maxControlPlanePins bounds a pin set: Opfield sends its current identity and
// at most a few it moves to.
const maxControlPlanePins = 8

type controlPlanePinsDocument struct {
	SPKISHA256 []string `json:"spki_sha256"`
}

// SPKIFingerprint is the pin of a certificate: "sha256:<hex>" of its
// SubjectPublicKeyInfo. It stays the same when the certificate is reissued
// for the same key.
func SPKIFingerprint(certificate *x509.Certificate) string {
	digest := sha256.Sum256(certificate.RawSubjectPublicKeyInfo)
	return "sha256:" + hex.EncodeToString(digest[:])
}

// NormalizeControlPlanePins checks a pin set from Opfield and returns it
// lower-cased, without repeats and sorted. An empty set is an error: a daemon
// never drops its pins.
func NormalizeControlPlanePins(values []string) ([]string, error) {
	pins := make([]string, 0, len(values))
	for _, value := range values {
		pin := strings.ToLower(strings.TrimSpace(value))
		digest, ok := strings.CutPrefix(pin, "sha256:")
		if !ok || len(digest) != sha256.Size*2 {
			return nil, fmt.Errorf("control-plane pin %q is not sha256:<64 hex digits>", value)
		}
		if _, err := hex.DecodeString(digest); err != nil {
			return nil, fmt.Errorf("control-plane pin %q is not sha256:<64 hex digits>", value)
		}
		if !slices.Contains(pins, pin) {
			pins = append(pins, pin)
		}
	}
	if len(pins) == 0 {
		return nil, errors.New("the control-plane pin set is empty")
	}
	if len(pins) > maxControlPlanePins {
		return nil, fmt.Errorf("the control-plane pin set has %d entries, at most %d are accepted", len(pins), maxControlPlanePins)
	}
	slices.Sort(pins)
	return pins, nil
}

// ControlPlanePinsPath is where the pins of this daemon are kept.
func (t *TLSManager) ControlPlanePinsPath() string {
	return filepath.Join(filepath.Dir(t.CACertPath), controlPlanePinsFile)
}

// ControlPlanePins returns the pins this daemon holds; none (and no error)
// when it holds none. A file that cannot be read or parsed is an error: the
// daemon then refuses control connections instead of accepting any.
func (t *TLSManager) ControlPlanePins() ([]string, error) {
	return loadControlPlanePins(t.ControlPlanePinsPath())
}

// SaveControlPlanePins replaces the pins this daemon holds.
func (t *TLSManager) SaveControlPlanePins(values []string) error {
	pins, err := NormalizeControlPlanePins(values)
	if err != nil {
		return err
	}
	data, err := json.Marshal(controlPlanePinsDocument{SPKISHA256: pins})
	if err != nil {
		return err
	}
	return atomicfile.WriteFile(t.ControlPlanePinsPath(), append(data, '\n'), 0o600)
}

func loadControlPlanePins(path string) ([]string, error) {
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("read control-plane pins: %w", err)
	}
	var document controlPlanePinsDocument
	if err := json.Unmarshal(data, &document); err != nil {
		return nil, fmt.Errorf("parse control-plane pins %s: %w", path, err)
	}
	pins, err := NormalizeControlPlanePins(document.SPKISHA256)
	if err != nil {
		return nil, fmt.Errorf("control-plane pins %s: %w", path, err)
	}
	return pins, nil
}

// VerifyControlPlanePin accepts the server leaf when its identity is one of
// pins, or when there are no pins.
func VerifyControlPlanePin(pins []string, peerCertificates []*x509.Certificate) error {
	if len(pins) == 0 {
		return nil
	}
	if len(peerCertificates) == 0 {
		return errors.New("Opfield did not present a certificate")
	}
	if !slices.Contains(pins, SPKIFingerprint(peerCertificates[0])) {
		return errors.New("Opfield presented a certificate whose key is not one this node pinned for Opfield")
	}
	return nil
}

// ControlPlaneTLSConfig is ClientTLSConfig for connections to Opfield's gRPC
// listener (the control session and lanes to the relay at the Opfield
// address): on top of the chain and name, the server leaf must carry a pinned
// identity once the daemon holds pins. The pins are read at every handshake,
// so a connection that reconnects follows a set Opfield replaced meanwhile.
func (t *TLSManager) ControlPlaneTLSConfig() (*tls.Config, error) {
	config, err := t.ClientTLSConfig()
	if err != nil {
		return nil, err
	}
	path := t.ControlPlanePinsPath()
	config.VerifyConnection = func(state tls.ConnectionState) error {
		pins, err := loadControlPlanePins(path)
		if err != nil {
			return err
		}
		return VerifyControlPlanePin(pins, state.PeerCertificates)
	}
	return config, nil
}
