package updateauth

import (
	"crypto/ed25519"
	"crypto/sha256"
	_ "embed"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/opfield/opfield/daemon-shared/legacycompat"
	"net/url"
	"runtime"
	"strings"
)

const KeyID = legacycompat.UpdateKeyID

// publicKeyPEM is generated from config/update-trust/update-signing-public-key.pem
// by scripts/sync-update-trust-anchor.sh so daemon binaries can embed it.
//
//go:embed update-signing-public-key.pem
var publicKeyPEM string

type Envelope struct {
	SchemaVersion int    `json:"schemaVersion"`
	KeyID         string `json:"keyId"`
	Payload       string `json:"payload"`
	Signature     string `json:"signature"`
}

type DaemonManifestPayload struct {
	Kind          string `json:"kind"`
	Version       string `json:"version"`
	Tag           string `json:"tag"`
	DaemonType    string `json:"daemonType"`
	Arch          string `json:"arch"`
	ArtifactName  string `json:"artifactName"`
	DownloadURL   string `json:"downloadUrl"`
	SHA256        string `json:"sha256"`
	CreatedAt     string `json:"createdAt"`
	GitCommitSHA  string `json:"gitCommitSha,omitempty"`
	GitPipelineID string `json:"gitPipelineId,omitempty"`
}

type DaemonExpectation struct {
	DaemonType   string
	Version      string
	Tag          string
	Arch         string
	ArtifactName string
	DownloadURL  string
	SHA256       string
}

func VerifyDaemonManifest(signedManifest string, expected DaemonExpectation) (*DaemonManifestPayload, error) {
	payload, err := VerifyEnvelope[DaemonManifestPayload](signedManifest)
	if err != nil {
		return nil, err
	}
	if payload.Kind != "daemon-binary" {
		return nil, errors.New("update manifest kind is not daemon-binary")
	}
	if payload.DaemonType != expected.DaemonType {
		return nil, errors.New("update daemon type mismatch")
	}
	if payload.Version != expected.Version {
		return nil, errors.New("update version mismatch")
	}
	if payload.Tag != expected.Tag {
		return nil, errors.New("update tag mismatch")
	}
	if payload.Arch != expected.Arch {
		return nil, errors.New("update architecture mismatch")
	}
	if payload.ArtifactName != expected.ArtifactName {
		return nil, errors.New("update artifact name mismatch")
	}
	if payload.DownloadURL != expected.DownloadURL {
		return nil, errors.New("update download URL mismatch")
	}
	if payload.SHA256 != expected.SHA256 {
		return nil, errors.New("update checksum mismatch")
	}
	if !isValidSHA256(payload.SHA256) {
		return nil, errors.New("update checksum is invalid")
	}
	if !isTrustedHTTPSURL(payload.DownloadURL) {
		return nil, errors.New("update download URL is not trusted")
	}
	return payload, nil
}

// WitnessBinaryKind is the manifest kind of a witness process artifact (a
// ClickHouse Keeper binary a relay supervisor runs for an availability set).
// It is data, not a daemon release: new versions need no relay release.
const WitnessBinaryKind = "witness-binary"

type WitnessManifestPayload struct {
	Kind         string `json:"kind"`
	Component    string `json:"component"`
	Version      string `json:"version"`
	Arch         string `json:"arch"`
	ArtifactName string `json:"artifactName"`
	DownloadURL  string `json:"downloadUrl"`
	SHA256       string `json:"sha256"`
	CreatedAt    string `json:"createdAt"`
	GitCommitSHA string `json:"gitCommitSha,omitempty"`
}

type WitnessExpectation struct {
	Component   string
	Version     string
	Arch        string
	DownloadURL string
	SHA256      string
}

// VerifyWitnessManifest checks a witness artifact manifest against the
// compiled update key and the expected artifact. Only the witness-binary kind
// is accepted, so a daemon manifest can never stand for a witness and the
// reverse.
func VerifyWitnessManifest(signedManifest string, expected WitnessExpectation) (*WitnessManifestPayload, error) {
	payload, err := VerifyEnvelope[WitnessManifestPayload](signedManifest)
	if err != nil {
		return nil, err
	}
	if payload.Kind != WitnessBinaryKind {
		return nil, errors.New("witness manifest kind is not witness-binary")
	}
	if payload.Component == "" || payload.Component != expected.Component {
		return nil, errors.New("witness component mismatch")
	}
	if payload.Version != expected.Version {
		return nil, errors.New("witness version mismatch")
	}
	if payload.Arch != expected.Arch {
		return nil, errors.New("witness architecture mismatch")
	}
	if payload.DownloadURL != expected.DownloadURL {
		return nil, errors.New("witness download URL mismatch")
	}
	if payload.SHA256 != expected.SHA256 || !isValidSHA256(payload.SHA256) {
		return nil, errors.New("witness checksum mismatch")
	}
	if !isTrustedHTTPSURL(payload.DownloadURL) {
		return nil, errors.New("witness download URL is not trusted")
	}
	return payload, nil
}

func VerifyEnvelope[T any](signedManifest string) (*T, error) {
	payloadBytes, signature, err := decodeEnvelope(signedManifest)
	if err != nil {
		return nil, err
	}
	publicKeys, err := trustedKeys()
	if err != nil {
		return nil, err
	}
	if signedBy(publicKeys, payloadBytes, signature) == nil {
		return nil, errors.New("update manifest signature is invalid")
	}

	var payload T
	if err := json.Unmarshal(payloadBytes, &payload); err != nil {
		return nil, fmt.Errorf("parse update manifest payload: %w", err)
	}
	return &payload, nil
}

// OpenEnvelope checks a signed manifest against keys, as VerifyEnvelope does against the compiled trust, and returns
// its payload and the key that signed it.
func OpenEnvelope(signedManifest string, keys []ed25519.PublicKey) ([]byte, ed25519.PublicKey, error) {
	payloadBytes, signature, err := decodeEnvelope(signedManifest)
	if err != nil {
		return nil, nil, err
	}
	signer := signedBy(keys, payloadBytes, signature)
	if signer == nil {
		return nil, nil, errors.New("update manifest signature is invalid")
	}
	return payloadBytes, signer, nil
}

// decodeEnvelope returns the payload and signature of a signed manifest of schema 1 under the update key id.
func decodeEnvelope(signedManifest string) (payload, signature []byte, err error) {
	var envelope Envelope
	if err := json.Unmarshal([]byte(signedManifest), &envelope); err != nil {
		return nil, nil, fmt.Errorf("parse update manifest envelope: %w", err)
	}
	if envelope.SchemaVersion != 1 {
		return nil, nil, errors.New("update manifest schema version is unsupported")
	}
	if envelope.KeyID != KeyID {
		return nil, nil, errors.New("update manifest key ID is unknown")
	}
	if envelope.Payload == "" {
		return nil, nil, errors.New("update manifest payload is missing")
	}
	if envelope.Signature == "" {
		return nil, nil, errors.New("update manifest signature is missing")
	}
	payload, err = base64.RawURLEncoding.DecodeString(envelope.Payload)
	if err != nil {
		return nil, nil, fmt.Errorf("decode update manifest payload: %w", err)
	}
	signature, err = base64.RawURLEncoding.DecodeString(envelope.Signature)
	if err != nil {
		return nil, nil, fmt.Errorf("decode update manifest signature: %w", err)
	}
	return payload, signature, nil
}

func NormalizeArch(arch string) string {
	switch strings.ToLower(strings.TrimSpace(arch)) {
	case "x86_64", "x64", "amd64":
		return "amd64"
	case "aarch64", "arm64":
		return "arm64"
	case "":
		return NormalizeArch(runtime.GOARCH)
	default:
		return strings.ToLower(strings.TrimSpace(arch))
	}
}

func SignPayload(privateKey ed25519.PrivateKey, payload []byte) Envelope {
	return Envelope{
		SchemaVersion: 1,
		KeyID:         KeyID,
		Payload:       base64.RawURLEncoding.EncodeToString(payload),
		Signature:     base64.RawURLEncoding.EncodeToString(ed25519.Sign(privateKey, payload)),
	}
}

func SHA256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// signedByAny reports whether one of keys signed payload (trust.go: every trusted key that is not revoked).
func signedByAny(keys []ed25519.PublicKey, payload, signature []byte) bool {
	return signedBy(keys, payload, signature) != nil
}

// signedBy returns the key of keys that signed payload, or nil.
func signedBy(keys []ed25519.PublicKey, payload, signature []byte) ed25519.PublicKey {
	for _, key := range keys {
		if len(key) == ed25519.PublicKeySize && ed25519.Verify(key, payload, signature) {
			return key
		}
	}
	return nil
}

func isValidSHA256(value string) bool {
	if len(value) != 64 {
		return false
	}
	_, err := hex.DecodeString(value)
	return err == nil
}

func isTrustedHTTPSURL(value string) bool {
	parsed, err := url.Parse(value)
	if err != nil {
		return false
	}
	return parsed.Scheme == "https" && parsed.Host != ""
}
