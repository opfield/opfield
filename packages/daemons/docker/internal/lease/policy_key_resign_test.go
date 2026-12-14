package lease

import (
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"strings"
	"testing"

	"github.com/opfield/opfield/daemon-shared/availabilitylease"
	"github.com/opfield/opfield/daemon-shared/leasefence"
	pb "github.com/opfield/opfield/daemon-shared/relayv1"
)

// policyKeyHistory is a key chain k0 -> k1 -> k2 -> k3 as Opfield keeps it:
// the world's manifest is signed by k1, which has left verification since;
// k3 is the active key Opfield hands every daemon directly.
type policyKeyHistory struct {
	k0, k2, k3             ed25519.PrivateKey
	link01, link12, link23 *pb.LeasePolicyKeyRotation
}

func newPolicyKeyHistory(w *world) policyKeyHistory {
	_, k0, _ := ed25519.GenerateKey(rand.Reader)
	_, k2, _ := ed25519.GenerateKey(rand.Reader)
	_, k3, _ := ed25519.GenerateKey(rand.Reader)
	return policyKeyHistory{
		k0: k0, k2: k2, k3: k3,
		link01: availabilitylease.SignPolicyKeyRotation("k0", k0, "k1", w.policyPriv.Public().(ed25519.PublicKey)),
		link12: availabilitylease.SignPolicyKeyRotation("k1", w.policyPriv, "k2", k2.Public().(ed25519.PublicKey)),
		link23: availabilitylease.SignPolicyKeyRotation("k2", k2, "k3", k3.Public().(ed25519.PublicKey)),
	}
}

func (k policyKeyHistory) active() []PolicyKey {
	return []PolicyKey{{ID: "k3", PublicKey: k.k3.Public().(ed25519.PublicKey)}}
}

// resigned is the world's current manifest signed again by the active key:
// same payload and version.
func (k policyKeyHistory) resigned(w *world) *pb.LeaseSignedBlock {
	return availabilitylease.SignPolicyBlock("k3", k.k3, pb.LeaseBlockKind_LEASE_BLOCK_KIND_MANIFEST, w.manifest.GetPayload())
}

// addFreshDaemon starts a daemon that never received a lease distribution.
func (w *world) addFreshDaemon(id string) *daemonHost {
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	h := &daemonHost{id: id, key: key, store: availabilitylease.NewMemoryStore()}
	h.engine = &fakeEngine{w: w, host: h, containers: map[string]*Container{}}
	h.fence = &fakeFence{w: w, records: map[string]leasefence.Record{}, heartbeat: true}
	h.endpoints = &fakeEndpoints{w: w, host: id, serving: map[string]bool{}}
	w.daemons = append(w.daemons, h)
	w.byID[id] = h
	w.startDaemon(h)
	return h
}

func TestNewDaemonAcceptsAManifestSignedAgainByTheActiveKey(t *testing.T) {
	w := newWorld(t, worldSpec{relays: []string{"r1", "r2", "r3"}, daemons: []string{"d1"}, candidates: []string{"d1"}})
	keys := newPolicyKeyHistory(w)
	fresh := w.addFreshDaemon("d2")
	// Opfield sends a daemon only the links it can verify: here the one that
	// introduces the key it is handed directly.
	err := fresh.runtime.ApplyLeaseBlocks(BlockUpdate{
		Revision: 7, MemberID: "d2", PolicyKeys: keys.active(),
		KeyRotations: []*pb.LeasePolicyKeyRotation{keys.link23},
		Manifests:    []*pb.LeaseSignedBlock{keys.resigned(w)},
	})
	if err != nil {
		t.Fatalf("fresh daemon refused the distribution: %v", err)
	}
	if got := fresh.runtime.Node().ManifestVersion(testPolicy); got != w.manifestV {
		t.Fatalf("manifest version = %d, want %d", got, w.manifestV)
	}
	if !fresh.runtime.Node().LeaseMode(testPolicy) {
		t.Fatal("fresh daemon does not run the policy in lease mode")
	}
	if fresh.runtime.Node().TrustsPolicyKey("k1") {
		t.Fatal("fresh daemon trusts a key nobody handed it")
	}
}

func TestDaemonHoldingTheOldSignatureAdoptsTheManifestSignedAgain(t *testing.T) {
	w := newWorld(t, worldSpec{relays: []string{"r1", "r2", "r3"}, daemons: []string{"d1"}, candidates: []string{"d1"}})
	keys := newPolicyKeyHistory(w)
	d1 := w.daemon("d1")
	resigned := keys.resigned(w)
	err := d1.runtime.ApplyLeaseBlocks(BlockUpdate{
		Revision: 7, MemberID: "d1", PolicyKeys: keys.active(),
		KeyRotations: []*pb.LeasePolicyKeyRotation{keys.link12, keys.link23},
		Manifests:    []*pb.LeaseSignedBlock{resigned},
	})
	if err != nil {
		t.Fatalf("member refused the manifest signed again: %v", err)
	}
	if got := d1.runtime.Node().ManifestVersion(testPolicy); got != w.manifestV {
		t.Fatalf("manifest version = %d, want %d", got, w.manifestV)
	}
	// The stored block is the one the active key signed: offering it again changes nothing.
	if changed, err := d1.runtime.Node().AdoptManifest(resigned); err != nil || changed {
		t.Fatalf("manifest signed again was not kept: changed=%v err=%v", changed, err)
	}
	if !d1.runtime.Node().TrustsPolicyKey("k2") {
		t.Fatal("member did not follow the chain from the key it held")
	}
}

func TestManifestSignedByAKeyOutsideTheDaemonChainIsRejected(t *testing.T) {
	w := newWorld(t, worldSpec{relays: []string{"r1", "r2", "r3"}, daemons: []string{"d1"}, candidates: []string{"d1"}})
	keys := newPolicyKeyHistory(w)
	fresh := w.addFreshDaemon("d2")
	err := fresh.runtime.ApplyLeaseBlocks(BlockUpdate{
		Revision: 7, MemberID: "d2", PolicyKeys: keys.active(),
		KeyRotations: []*pb.LeasePolicyKeyRotation{keys.link01, keys.link12, keys.link23},
		Manifests:    []*pb.LeaseSignedBlock{w.manifest},
	})
	if err == nil || !strings.Contains(err.Error(), `lease block signed by untrusted key "k1"`) {
		t.Fatalf("manifest signed by a key outside the chain was not refused: %v", err)
	}
	if fresh.runtime.Node().ManifestVersion(testPolicy) != 0 || fresh.runtime.Node().TrustsPolicyKey("k1") {
		t.Fatal("refused manifest or key was adopted")
	}
}
