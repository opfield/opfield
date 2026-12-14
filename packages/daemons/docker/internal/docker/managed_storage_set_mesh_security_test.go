package docker

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"github.com/opfield/opfield/daemon-shared/legacycompat"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/opfield/opfield/docker-daemon/internal/swha"
)

// The mesh security of a SeaweedFS set on a member: staged without a restart,
// turned on with one, and kept on for payloads that do not carry it.

const (
	meshSecret      = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	meshOtherSecret = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"
	meshFilerKey    = "00112233445566778899aabbccddeeff"
)

// unsealOnCleanup makes the sealed staging directories writable again so the
// test's temporary directory can be removed by an unprivileged user.
func unsealOnCleanup(t *testing.T, root string) {
	t.Helper()
	t.Cleanup(func() {
		_ = filepath.WalkDir(root, func(path string, entry os.DirEntry, err error) error {
			if err == nil && entry.IsDir() {
				_ = os.Chmod(path, 0o700)
			}
			return nil
		})
	})
}

func newMeshFixture(t *testing.T, masterRunning bool) *swMoveFixture {
	t.Helper()
	f := newSWMoveFixture(t, seaweedfsImage, true)
	f.m.chown = func(string, int, int) error { return nil }
	unsealOnCleanup(t, f.m.root)
	f.docker.running[seaweedfsSetContainerName(legacyManagedStorageNamePrefix, swStorage, 0, swha.RoleMaster)] = masterRunning
	configDir := filepath.Join(f.m.seaweedfsStagingDir(f.record), "config")
	if err := os.MkdirAll(configDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(configDir, "security.toml"), []byte("[jwt.filer_signing]\nkey = \""+meshFilerKey+"\"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return f
}

func (f *swMoveFixture) update(t *testing.T, mesh *managedStorageMeshSecurity) []string {
	t.Helper()
	before := len(f.docker.log())
	// No member list: the set's mesh network is not touched by these updates.
	input := managedStorageCommand{OperationID: "op-update", Set: &managedStorageSetCommand{SetID: muSet, MemberID: muMember, MemberIndex: 0,
		MeshSecurity: mesh}}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	record := f.record
	if err := f.m.updateSetMember(ctx, &record, input); err != nil {
		t.Fatalf("member update: %v", err)
	}
	return f.docker.log()[before:]
}

func (f *swMoveFixture) security(t *testing.T) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(f.m.seaweedfsStagingDir(f.record), "config", "security.toml"))
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

func meshCalls(log []string, verb string) []string {
	var out []string
	for _, call := range log {
		if strings.HasPrefix(call, verb+" ") {
			out = append(out, strings.TrimPrefix(call, verb+" "))
		}
	}
	return out
}

func swRoleName(role swha.Role) string {
	return seaweedfsSetContainerName(legacyManagedStorageNamePrefix, swStorage, 0, role)
}

func TestASeaweedFSMemberWithoutTheSetSecretRunsWithoutSigningAndMutualTLS(t *testing.T) {
	f := newMeshFixture(t, true)
	log := f.update(t, nil)
	if security := f.security(t); security != "[jwt.filer_signing]\nkey = \""+meshFilerKey+"\"\n" {
		t.Fatalf("security.toml changed without the set's secret: %q", security)
	}
	if _, err := os.Stat(filepath.Join(f.m.seaweedfsStagingDir(f.record), "config", seaweedfsMeshCertFile)); !os.IsNotExist(err) {
		t.Fatalf("no mesh material is staged without the set's secret: %v", err)
	}
	if stops := meshCalls(log, "stop"); len(stops) != 0 {
		t.Fatalf("nothing restarts: %v", log)
	}
}

func TestASeaweedFSMemberStagesTheMeshMaterialBeforeItIsTurnedOn(t *testing.T) {
	f := newMeshFixture(t, true)
	log := f.update(t, &managedStorageMeshSecurity{Secret: meshSecret})
	if security := f.security(t); strings.Contains(security, "[jwt.signing]") || strings.Contains(security, "[grpc") {
		t.Fatalf("staged material is not turned on yet: %q", security)
	}
	for _, name := range []string{seaweedfsMeshCAFile, seaweedfsMeshCertFile, seaweedfsMeshKeyFile} {
		if _, err := os.Stat(filepath.Join(f.m.seaweedfsStagingDir(f.record), "config", name)); err != nil {
			t.Fatalf("%s is staged: %v", name, err)
		}
	}
	if stops := meshCalls(log, "stop"); len(stops) != 0 {
		t.Fatalf("staging restarts nothing: %v", log)
	}
}

func TestASeaweedFSPrimaryTurnsTheMeshSecurityOnAndItsMasterStartsAgain(t *testing.T) {
	f := newMeshFixture(t, true)
	f.update(t, &managedStorageMeshSecurity{Secret: meshSecret})
	log := f.update(t, &managedStorageMeshSecurity{Secret: meshSecret, Enforce: true})
	security := f.security(t)
	if !strings.HasPrefix(security, "[jwt.filer_signing]\nkey = \""+meshFilerKey+"\"\n") {
		t.Fatalf("the filer key stays first and the same: %q", security)
	}
	material, err := deriveSeaweedFSMeshMaterial(meshSecret, muMember)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"[jwt.signing]\nkey = \"" + material.signingKey + "\"", "[grpc]\nca = \"" + seaweedfsContainerRoot + "/config/" + seaweedfsMeshCAFile + "\"",
		"[grpc.master]", "[grpc.volume]", "[grpc.filer]", "[grpc.s3]", "[grpc.client]"} {
		if !strings.Contains(security, want) {
			t.Fatalf("security.toml lacks %q: %q", want, security)
		}
	}
	if match := seaweedfsFilerKeyPattern.FindStringSubmatch(security); match == nil || match[1] != meshFilerKey {
		t.Fatalf("readers of the first key still get the filer key: %v", match)
	}
	stops := meshCalls(log, "stop")
	for _, role := range []swha.Role{swha.RoleVolume, swha.RoleFiler, swha.RoleMaster} {
		if !containsString(stops, swRoleName(role)) {
			t.Fatalf("%s is stopped to read the new settings: %v", role, log)
		}
	}
	starts := meshCalls(log, "start")
	if !containsString(starts, swRoleName(swha.RoleVolume)) || !containsString(starts, swRoleName(swha.RoleFiler)) {
		t.Fatalf("the volume server and filer start again: %v", log)
	}
	if containsString(starts, swRoleName(swha.RoleMaster)) {
		t.Fatalf("the master is started by the member runtime's promotion, not by the update: %v", log)
	}
}

func TestASeaweedFSCopyTurnsTheMeshSecurityOnWithoutAMaster(t *testing.T) {
	f := newMeshFixture(t, false)
	log := f.update(t, &managedStorageMeshSecurity{Secret: meshSecret, Enforce: true})
	if !strings.Contains(f.security(t), "[jwt.signing]") {
		t.Fatalf("turned on: %q", f.security(t))
	}
	stops := meshCalls(log, "stop")
	if containsString(stops, swRoleName(swha.RoleMaster)) || !containsString(stops, swRoleName(swha.RoleVolume)) {
		t.Fatalf("a copy restarts its volume server and filer, its master does not run: %v", log)
	}
}

// After the mesh security is on, a member's daemon restarting, an Opfield that
// does not send the secret, or a payload that would not turn it on keep it on.
func TestTheMeshSecurityStaysOnAfterItWasTurnedOn(t *testing.T) {
	f := newMeshFixture(t, true)
	f.update(t, &managedStorageMeshSecurity{Secret: meshSecret, Enforce: true})
	on := f.security(t)
	for _, mesh := range []*managedStorageMeshSecurity{nil, {Secret: meshSecret}, {Secret: meshSecret, Enforce: true}} {
		log := f.update(t, mesh)
		if got := f.security(t); got != on {
			t.Fatalf("security.toml changed for %+v: %q", mesh, got)
		}
		if stops := meshCalls(log, "stop"); len(stops) != 0 {
			t.Fatalf("nothing restarts again for %+v: %v", mesh, log)
		}
	}
	// The containers are recreated from a payload without the secret (an
	// image move, a larger disk): the staged settings are kept.
	record := f.record
	if _, err := f.m.stageSeaweedFSSet(record, managedStorageCommand{RootCredentials: managedStorageRootCreds{AccessKey: legacycompat.SeaweedFSRootIdentity, SecretKey: "secret-key-1"},
		Set: &managedStorageSetCommand{SetID: muSet, MemberID: muMember}}); err != nil {
		t.Fatal(err)
	}
	if got := f.security(t); got != on {
		t.Fatalf("restaging keeps the mesh security: %q", got)
	}
}

func TestANewMemberStartsWithTheMeshSecurityOn(t *testing.T) {
	f := newSWMoveFixture(t, seaweedfsImage, false)
	f.m.chown = func(string, int, int) error { return nil }
	unsealOnCleanup(t, f.m.root)
	if _, err := f.m.stageSeaweedFSSet(f.record, managedStorageCommand{RootCredentials: managedStorageRootCreds{AccessKey: legacycompat.SeaweedFSRootIdentity, SecretKey: "secret-key-1"},
		Set: &managedStorageSetCommand{SetID: muSet, MemberID: muMember, MeshSecurity: &managedStorageMeshSecurity{Secret: meshSecret, Enforce: true}}}); err != nil {
		t.Fatal(err)
	}
	security := f.security(t)
	if !strings.HasPrefix(security, "[jwt.filer_signing]") || !strings.Contains(security, "[jwt.signing]") || !strings.Contains(security, "[grpc.client]") {
		t.Fatalf("a member created on a set with the mesh security on starts with it: %q", security)
	}
}

func TestTheSetSecretMustBeHex(t *testing.T) {
	for _, secret := range []string{"", "short", strings.Repeat("A", 64), strings.Repeat("0", 63) + "g"} {
		if err := validateSeaweedFSMeshSecurity(&managedStorageMeshSecurity{Secret: secret}); err == nil {
			t.Fatalf("secret %q is refused", secret)
		}
	}
	if err := validateSeaweedFSMeshSecurity(nil); err != nil {
		t.Fatal(err)
	}
}

func TestEveryMemberDerivesTheSetAuthorityAndItsOwnCertificate(t *testing.T) {
	a, err := deriveSeaweedFSMeshMaterial(meshSecret, muMember)
	if err != nil {
		t.Fatal(err)
	}
	again, _ := deriveSeaweedFSMeshMaterial(meshSecret, muMember)
	b, _ := deriveSeaweedFSMeshMaterial(meshSecret, muPeer)
	other, _ := deriveSeaweedFSMeshMaterial(meshOtherSecret, muPeer)
	if !bytes.Equal(a.certPEM, again.certPEM) || !bytes.Equal(a.keyPEM, again.keyPEM) || !bytes.Equal(a.caPEM, again.caPEM) {
		t.Fatal("the material is the same every time it is derived")
	}
	if !bytes.Equal(a.caPEM, b.caPEM) || a.signingKey != b.signingKey || bytes.Equal(a.certPEM, b.certPEM) {
		t.Fatal("members share the authority and signing key and have their own certificates")
	}
	if a.signingKey == other.signingKey || bytes.Equal(a.caPEM, other.caPEM) {
		t.Fatal("another set has another authority and signing key")
	}
	if !mutualTLS(t, a, b) {
		t.Fatal("two members of the set connect over mutual TLS")
	}
	if mutualTLS(t, a, other) {
		t.Fatal("a member of another set is refused")
	}
}

// mutualTLS runs a handshake with server as a SeaweedFS gRPC server (client
// certificates required, checked against its authority) and client dialing it.
func mutualTLS(t *testing.T, server, client seaweedfsMeshMaterial) bool {
	t.Helper()
	pair := func(m seaweedfsMeshMaterial) (tls.Certificate, *x509.CertPool) {
		cert, err := tls.X509KeyPair(m.certPEM, m.keyPEM)
		if err != nil {
			t.Fatal(err)
		}
		pool := x509.NewCertPool()
		if !pool.AppendCertsFromPEM(m.caPEM) {
			t.Fatal("authority PEM")
		}
		return cert, pool
	}
	serverCert, serverPool := pair(server)
	clientCert, clientPool := pair(client)
	serverConn, clientConn := net.Pipe()
	defer serverConn.Close()
	defer clientConn.Close()
	_ = serverConn.SetDeadline(time.Now().Add(10 * time.Second))
	_ = clientConn.SetDeadline(time.Now().Add(10 * time.Second))
	done := make(chan error, 1)
	go func() {
		s := tls.Server(serverConn, &tls.Config{Certificates: []tls.Certificate{serverCert}, ClientCAs: serverPool, ClientAuth: tls.RequireAndVerifyClientCert})
		err := s.Handshake()
		if err != nil {
			_ = serverConn.Close()
		}
		done <- err
	}()
	c := tls.Client(clientConn, &tls.Config{Certificates: []tls.Certificate{clientCert}, RootCAs: clientPool, ServerName: swha.MasterHost})
	clientErr := c.Handshake()
	if clientErr != nil {
		_ = clientConn.Close()
	}
	serverErr := <-done
	return clientErr == nil && serverErr == nil
}
