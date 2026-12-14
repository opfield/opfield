package docker

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"time"

	mobyclient "github.com/moby/moby/client"

	"github.com/opfield/opfield/docker-daemon/internal/swha"
)

// Mesh security of a SeaweedFS availability set: the members' volume servers
// accept writes only with a token their master signed (jwt.signing), and the
// master, volume servers, filers and S3 speak gRPC with each other over mutual
// TLS. Opfield sends the set's secret in the member payload (set.meshSecurity)
// only once every member's daemon advertises the capability below: first to
// stage the material, then to turn it on. Every member derives the same
// signing key and certificate authority from the secret, and its own
// certificate from the secret and its member id, so the secret is the only
// material Opfield keeps.
//
// Once turned on it stays on: a payload without meshSecurity (an Opfield that
// does not send it) keeps the member's security.toml as it is.

const managedAvailabilitySeaweedFSMeshSecurityCapability = "managed_availability_seaweedfs_mesh_security_v1"

const (
	seaweedfsMeshCAFile   = "grpc-ca.crt"
	seaweedfsMeshCertFile = "grpc.crt"
	seaweedfsMeshKeyFile  = "grpc.key"
)

// seaweedfsMeshComponents are the gRPC sections that get the member's
// certificate: the servers and the client side every component dials with.
var seaweedfsMeshComponents = []string{"master", "volume", "filer", "s3", "client"}

var seaweedfsMeshSecretPattern = regexp.MustCompile(`^[0-9a-f]{64}$`)

// managedStorageMeshSecurity is set.meshSecurity of a version 3 payload.
type managedStorageMeshSecurity struct {
	// Secret is the set's secret, 32 bytes as lowercase hex.
	Secret string `json:"secret"`
	// Enforce turns the signing and mutual TLS on; without it the material is
	// only staged next to the configuration.
	Enforce bool `json:"enforce,omitempty"`
}

func validateSeaweedFSMeshSecurity(mesh *managedStorageMeshSecurity) error {
	if mesh != nil && !seaweedfsMeshSecretPattern.MatchString(mesh.Secret) {
		return errors.New("the availability set's mesh secret must be 32 bytes as lowercase hex")
	}
	return nil
}

type seaweedfsMeshMaterial struct {
	signingKey string
	caPEM      []byte
	certPEM    []byte
	keyPEM     []byte
}

var (
	seaweedfsMeshNotBefore = time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC)
	seaweedfsMeshNotAfter  = time.Date(2125, 1, 1, 0, 0, 0, 0, time.UTC)
)

// deriveSeaweedFSMeshMaterial derives the member's material from the set's
// secret. Ed25519 keys and signatures are deterministic, so every member gets
// the same authority and restaging writes the same bytes again.
func deriveSeaweedFSMeshMaterial(secretHex, memberID string) (seaweedfsMeshMaterial, error) {
	if !seaweedfsMeshSecretPattern.MatchString(secretHex) {
		return seaweedfsMeshMaterial{}, errors.New("the availability set's mesh secret is invalid")
	}
	secret, err := hex.DecodeString(secretHex)
	if err != nil {
		return seaweedfsMeshMaterial{}, err
	}
	derive := func(label string) []byte {
		mac := hmac.New(sha256.New, secret)
		mac.Write([]byte("opfield-seaweedfs-mesh/" + label))
		return mac.Sum(nil)
	}
	serial := func(label string) *big.Int {
		return new(big.Int).Add(new(big.Int).SetBytes(derive(label)[:16]), big.NewInt(1))
	}
	caKey := ed25519.NewKeyFromSeed(derive("ca"))
	caTemplate := &x509.Certificate{
		SerialNumber: serial("ca-serial"),
		Subject:      pkix.Name{CommonName: "Opfield SeaweedFS availability set"},
		NotBefore:    seaweedfsMeshNotBefore, NotAfter: seaweedfsMeshNotAfter,
		IsCA: true, BasicConstraintsValid: true, MaxPathLenZero: true,
		KeyUsage: x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
	}
	caDER, err := x509.CreateCertificate(rand.Reader, caTemplate, caTemplate, caKey.Public(), caKey)
	if err != nil {
		return seaweedfsMeshMaterial{}, fmt.Errorf("create the set's certificate authority: %w", err)
	}
	ca, err := x509.ParseCertificate(caDER)
	if err != nil {
		return seaweedfsMeshMaterial{}, err
	}
	memberKey := ed25519.NewKeyFromSeed(derive("member/" + memberID))
	memberTemplate := &x509.Certificate{
		SerialNumber: serial("member-serial/" + memberID),
		Subject:      pkix.Name{CommonName: "Opfield SeaweedFS member " + memberID},
		NotBefore:    seaweedfsMeshNotBefore, NotAfter: seaweedfsMeshNotAfter,
		DNSNames:    []string{swha.MasterHost, swha.VolumeHost(memberID), swha.FilerHost(memberID), "localhost"},
		IPAddresses: []net.IP{net.IPv4(127, 0, 0, 1), net.IPv6loopback},
		KeyUsage:    x509.KeyUsageDigitalSignature,
		ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth, x509.ExtKeyUsageClientAuth},
	}
	memberDER, err := x509.CreateCertificate(rand.Reader, memberTemplate, ca, memberKey.Public(), caKey)
	if err != nil {
		return seaweedfsMeshMaterial{}, fmt.Errorf("create the member's certificate: %w", err)
	}
	keyDER, err := x509.MarshalPKCS8PrivateKey(memberKey)
	if err != nil {
		return seaweedfsMeshMaterial{}, err
	}
	return seaweedfsMeshMaterial{
		signingKey: hex.EncodeToString(derive("jwt-signing")),
		caPEM:      pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: caDER}),
		certPEM:    pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: memberDER}),
		keyPEM:     pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER}),
	}, nil
}

// seaweedfsMeshSecuritySections are the security.toml sections that turn the
// mesh security on. They follow the filer key section, which stays first: the
// filer key is the first key in the file for every reader of it.
func seaweedfsMeshSecuritySections(signingKey string) string {
	dir := seaweedfsContainerRoot + "/config/"
	sections := "\n[jwt.signing]\nkey = \"" + signingKey + "\"\n\n[grpc]\nca = \"" + dir + seaweedfsMeshCAFile + "\"\n"
	for _, component := range seaweedfsMeshComponents {
		sections += "\n[grpc." + component + "]\ncert = \"" + dir + seaweedfsMeshCertFile + "\"\nkey = \"" + dir + seaweedfsMeshKeyFile + "\"\n"
	}
	return sections
}

// seaweedfsMeshSecurityOn: the security.toml turns the mesh security on.
func seaweedfsMeshSecurityOn(security []byte) bool {
	return bytes.Contains(security, []byte("[jwt.signing]"))
}

// stageSeaweedFSMeshSecurity writes the member's mesh material into configDir
// (opened by the caller) and returns the security.toml to stage: the filer
// key section of current, with the mesh sections when Opfield turns them on or
// current already has them (never turned off here). changed reports whether a
// material file was rewritten.
func (m *managedStorageManager) stageSeaweedFSMeshSecurity(configDir string, current []byte, memberID string, mesh managedStorageMeshSecurity) ([]byte, bool, error) {
	match := seaweedfsFilerKeyPattern.FindSubmatch(current)
	if match == nil {
		return nil, false, errors.New("the member's filer signing key is missing")
	}
	material, err := deriveSeaweedFSMeshMaterial(mesh.Secret, memberID)
	if err != nil {
		return nil, false, err
	}
	changed := false
	for _, file := range []struct {
		name    string
		content []byte
	}{{seaweedfsMeshCAFile, material.caPEM}, {seaweedfsMeshCertFile, material.certPEM}, {seaweedfsMeshKeyFile, material.keyPEM}} {
		path := filepath.Join(configDir, file.name)
		if existing, err := os.ReadFile(path); err == nil && bytes.Equal(existing, file.content) {
			continue
		}
		if err := m.writeRuntimeFile(path, file.content); err != nil {
			return nil, false, err
		}
		changed = true
	}
	security := "[jwt.filer_signing]\nkey = \"" + string(match[1]) + "\"\n"
	if mesh.Enforce || seaweedfsMeshSecurityOn(current) {
		security += seaweedfsMeshSecuritySections(material.signingKey)
	}
	return []byte(security), changed, nil
}

// restageSeaweedFSMeshSecurity applies set.meshSecurity of an update to a
// running member. It reports whether the member's components must restart to
// read it: the mesh security is on and something it reads changed.
func (m *managedStorageManager) restageSeaweedFSMeshSecurity(record managedStorageRecord, mesh managedStorageMeshSecurity) (bool, error) {
	root := m.seaweedfsStagingDir(record)
	configDir := filepath.Join(root, "config")
	securityPath := filepath.Join(configDir, "security.toml")
	current, err := os.ReadFile(securityPath)
	if err != nil {
		return false, fmt.Errorf("read the member's security settings: %w", err)
	}
	if err := m.openStagingDirs(root, configDir); err != nil {
		return false, err
	}
	next, materialChanged, err := m.stageSeaweedFSMeshSecurity(configDir, current, record.Set.MemberID, mesh)
	if err != nil {
		_ = m.sealStagingDirs(root, configDir)
		return false, err
	}
	securityChanged := !bytes.Equal(current, next)
	if securityChanged {
		if err := m.writeRuntimeFile(securityPath, next); err != nil {
			_ = m.sealStagingDirs(root, configDir)
			return false, err
		}
	}
	if err := m.sealStagingDirs(root, configDir); err != nil {
		return false, err
	}
	return seaweedfsMeshSecurityOn(next) && (securityChanged || materialChanged), nil
}

// restartSetMemberForMeshSecurity restarts the member's volume server and
// filer and stops its master if it runs (only the primary's does): the member
// runtime promotes the primary again, which starts the master on the new
// settings.
func (m *managedStorageManager) restartSetMemberForMeshSecurity(ctx context.Context, record managedStorageRecord) error {
	index := record.Set.MemberIndex
	for _, role := range []swha.Role{swha.RoleVolume, swha.RoleFiler} {
		name := seaweedfsSetContainerName(record.namePrefix(), record.ID, index, role)
		if err := m.client.StopContainer(ctx, name, 20); err != nil && !isNotFoundErr(err) {
			return err
		}
		if err := m.startContainer(ctx, name); err != nil {
			return err
		}
	}
	master := seaweedfsSetContainerName(record.namePrefix(), record.ID, index, swha.RoleMaster)
	inspect, err := m.client.cli.ContainerInspect(ctx, master, mobyclient.ContainerInspectOptions{})
	if err != nil {
		if isNotFoundErr(err) {
			return nil
		}
		return fmt.Errorf("inspect %s: %w", master, err)
	}
	if inspect.Container.State == nil || !inspect.Container.State.Running {
		return nil
	}
	if err := m.client.StopContainer(ctx, master, 20); err != nil && !isNotFoundErr(err) {
		return err
	}
	return nil
}
