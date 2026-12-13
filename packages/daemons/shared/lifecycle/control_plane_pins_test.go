package lifecycle

import (
	"context"
	"crypto/x509"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/opfield/opfield/daemon-shared/auth"
	"github.com/opfield/opfield/daemon-shared/connector"
	pb "github.com/opfield/opfield/daemon-shared/opfieldv1"
	"github.com/opfield/opfield/daemon-shared/state"
)

var (
	testIdentity      = "sha256:" + strings.Repeat("a", 64)
	otherTestIdentity = "sha256:" + strings.Repeat("b", 64)
	thirdTestIdentity = "sha256:" + strings.Repeat("c", 64)
)

// pinnedTestConfig is a daemon config whose credentials live in a fresh
// directory, holding identities as its pins (none: unpinned).
func pinnedTestConfig(t *testing.T, identities ...string) *BaseConfig {
	t.Helper()
	dir := t.TempDir()
	cfg := &BaseConfig{TLS: TLSConfig{
		CACert: filepath.Join(dir, "ca.pem"), ClientCert: filepath.Join(dir, "client.pem"), ClientKey: filepath.Join(dir, "client.key"),
	}}
	if len(identities) > 0 {
		if err := auth.NewTLSManager(cfg.TLS.CACert, cfg.TLS.ClientCert, cfg.TLS.ClientKey).SaveControlPlanePins(identities); err != nil {
			t.Fatal(err)
		}
	}
	return cfg
}

func heldPins(t *testing.T, cfg *BaseConfig) []string {
	t.Helper()
	pins, err := auth.NewTLSManager(cfg.TLS.CACert, cfg.TLS.ClientCert, cfg.TLS.ClientKey).ControlPlanePins()
	if err != nil {
		t.Fatal(err)
	}
	return pins
}

func pinsCommand(identities ...string) *pb.OpfieldCommand {
	return &pb.OpfieldCommand{CommandId: "p1", Payload: &pb.OpfieldCommand_SetControlPlanePins{
		SetControlPlanePins: &pb.SetControlPlanePinsCommand{SpkiSha256: identities},
	}}
}

func certificateIdentity(t *testing.T, der []byte) string {
	t.Helper()
	leaf, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	return auth.SPKIFingerprint(leaf)
}

func TestNextAddressIsRefusedOverASessionTheNodeHasNotPinned(t *testing.T) {
	command := &pb.OpfieldCommand{CommandId: "c1", Payload: &pb.OpfieldCommand_SetOpfieldNextAddress{
		SetOpfieldNextAddress: &pb.SetOpfieldNextAddressCommand{Address: "new.example:9443"},
	}}
	for name, setup := range map[string]struct {
		cfg      *BaseConfig
		identity string
	}{
		"no pins":                  {pinnedTestConfig(t), testIdentity},
		"another identity":         {pinnedTestConfig(t, otherTestIdentity), testIdentity},
		"session without identity": {pinnedTestConfig(t, testIdentity), ""},
	} {
		path := writeNextAddressTestConfig(t, nextAddressTestConfig)
		d := &DaemonBase{logger: discardLogger(), move: newTestMove(t, path, "old.example:9443", "").opfieldMove, cfg: setup.cfg}
		if result := d.handleSetOpfieldNextAddress(command, setup.identity); result.Success {
			t.Fatalf("%s: the next address was taken: %+v", name, result)
		}
		if d.move.next != "" {
			t.Fatalf("%s: next address kept: %q", name, d.move.next)
		}
		if _, ok := readYAMLMap(t, path)["opfield"].(map[string]any)["next_address"]; ok {
			t.Fatalf("%s: next address written to the config file", name)
		}
	}
}

func TestControlPlanePinsAreTakenOnlyOverASessionTheyName(t *testing.T) {
	cfg := pinnedTestConfig(t)
	d := &DaemonBase{logger: discardLogger(), cfg: cfg}

	if result := d.handleSetControlPlanePins(pinsCommand(otherTestIdentity), testIdentity); result.Success {
		t.Fatal("a set without the session's identity was taken")
	}
	if result := d.handleSetControlPlanePins(pinsCommand(testIdentity), ""); result.Success {
		t.Fatal("a set was taken over a session without an identity")
	}
	if result := d.handleSetControlPlanePins(pinsCommand("sha256:xyz"), testIdentity); result.Success {
		t.Fatal("a malformed set was taken")
	}
	if pins := heldPins(t, cfg); len(pins) != 0 {
		t.Fatalf("refused sets were kept: %v", pins)
	}

	// First set over the verified session that presents one of its identities.
	if result := d.handleSetControlPlanePins(pinsCommand(strings.ToUpper(otherTestIdentity), testIdentity), testIdentity); !result.Success || result.CommandId != "p1" {
		t.Fatalf("first set: %+v", result)
	}
	if pins := heldPins(t, cfg); !slices.Equal(pins, []string{testIdentity, otherTestIdentity}) {
		t.Fatalf("held pins %v", pins)
	}

	// From now on only a pinned session replaces them.
	if result := d.handleSetControlPlanePins(pinsCommand(thirdTestIdentity), thirdTestIdentity); result.Success {
		t.Fatal("a session presenting an identity the node has not pinned replaced the pins")
	}
	if result := d.handleSetControlPlanePins(pinsCommand(thirdTestIdentity), otherTestIdentity); result.Success {
		t.Fatal("a set without the session's own identity replaced the pins")
	}
	if result := d.handleSetControlPlanePins(pinsCommand(otherTestIdentity), otherTestIdentity); !result.Success {
		t.Fatalf("rotation over a pinned session: %+v", result)
	}
	if pins := heldPins(t, cfg); !slices.Equal(pins, []string{otherTestIdentity}) {
		t.Fatalf("held pins after the rotation %v", pins)
	}
	if !d.sessionPinned(otherTestIdentity) || d.sessionPinned(testIdentity) {
		t.Fatal("sessionPinned does not follow the held pins")
	}
}

func TestEnrollmentKeepsTheControlPlanePins(t *testing.T) {
	cfg := pinnedTestConfig(t)
	d := &DaemonBase{logger: discardLogger(), cfg: cfg}
	d.saveEnrollmentControlPlanePins(&pb.EnrollResponse{})
	if pins := heldPins(t, cfg); len(pins) != 0 {
		t.Fatalf("an enrollment without identities left pins: %v", pins)
	}
	d.saveEnrollmentControlPlanePins(&pb.EnrollResponse{ControlPlaneSpkiSha256: []string{testIdentity}})
	if pins := heldPins(t, cfg); !slices.Equal(pins, []string{testIdentity}) {
		t.Fatalf("held pins %v", pins)
	}
}

func TestRegistrationAdvertisesControlPlanePins(t *testing.T) {
	d := &DaemonBase{plugin: &protectedTestPlugin{}, cfg: &BaseConfig{}, state: &state.State{NodeID: "node-1"}}
	if !slices.Contains(d.buildRegistration().Capabilities, ControlPlanePinsCapability) {
		t.Fatal("registration lacks " + ControlPlanePinsCapability)
	}
	if !protectedCommandAllowed(&protectedTestPlugin{}, pinsCommand(testIdentity)) {
		t.Fatal("a protected node refuses Opfield's identities")
	}
}

// A certificate of the node's System CA that names the dialed host is not
// enough once the node holds pins: the server must present a pinned key.
func TestPinnedDaemonRefusesAControlPlaneLeafOutsideItsPins(t *testing.T) {
	pki := newRelayTestPKI(t)
	opfield := newTestRelay(t, pki, "localhost")
	address := "localhost:" + portOf(opfield.path.listener.Addr().String())
	opfield.mu.Lock()
	served := certificateIdentity(t, opfield.certs[opfield.names[0]].Certificate[0])
	opfield.mu.Unlock()
	c := connector.NewConnector(address, pki.clients, discardLogger())
	ctx := context.Background()

	if err := c.Probe(ctx, address, 5*time.Second); err != nil {
		t.Fatalf("an unpinned node refused its Opfield: %v", err)
	}
	other := certificateIdentity(t, pki.serverCertificate(t, "localhost").Certificate[0])
	if err := pki.clients.SaveControlPlanePins([]string{other}); err != nil {
		t.Fatal(err)
	}
	if err := c.Probe(ctx, address, time.Second); err == nil {
		t.Fatal("a pinned node accepted a server whose key it has not pinned")
	}
	if err := pki.clients.SaveControlPlanePins([]string{other, served}); err != nil {
		t.Fatal(err)
	}
	if err := c.Probe(ctx, address, 5*time.Second); err != nil {
		t.Fatalf("a pinned node refused its pinned Opfield: %v", err)
	}

	// The control session tells which identity its server presented.
	conn, err := c.ConnectWithRetry(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	stream, err := connector.OpenCommandStream(ctx, conn)
	if err != nil {
		t.Fatal(err)
	}
	if identity := connector.ServerIdentity(stream.Context()); identity != served {
		t.Fatalf("session identity %q, want %q", identity, served)
	}
}
