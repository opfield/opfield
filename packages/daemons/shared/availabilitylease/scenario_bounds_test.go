package availabilitylease

import (
	"crypto/ecdsa"
	"testing"
	"time"

	pb "github.com/opfield/opfield/daemon-shared/relayv1"
)

// r1 votes p1 and keeps telling the holder d1 that p1's key is promised far
// above every round d1 knows, in a status and in a NACK of d1's own round.
// d1 adopts no such round: it keeps renewing with ordinary rounds and keeps
// the lease.
func TestMemberCannotPushTheHoldersRoundsOutOfRange(t *testing.T) {
	w, _ := foreignWorld(t, "x", "d1")
	since := w.now
	far := Ballot{Round: 1 << 62, Incarnation: 1, Proposer: "r1"}
	for end := w.now + 2*time.Minute; w.now < end; {
		d1 := w.nodes["d1"].node
		manifest := d1.manifests["p1"]
		w.injectFrom("r1", "d1",
			&pb.LeaseItem{Body: &pb.LeaseItem_Status{Status: &pb.LeaseStatus{
				Key: keyP1.proto(), State: pb.LeaseKeyState_LEASE_KEY_STATE_HELD, HolderId: "d1", Promised: far.proto(),
				Epoch: manifest.Epoch, ManifestVersion: manifest.Version,
			}}},
			&pb.LeaseItem{Body: &pb.LeaseItem_Nack{Nack: &pb.LeaseNack{
				Key: keyP1.proto(), Ballot: d1.proposers[keyP1].lastIssued.proto(),
				Reason: pb.LeaseNackReason_LEASE_NACK_REASON_BALLOT_TOO_LOW, Promised: far.proto(),
				Epoch: manifest.Epoch, ManifestVersion: manifest.Version,
			}}},
		)
		w.runUntil(w.now + RenewInterval)
	}
	w.requireClean(t)
	if holder, fences := w.holder(keyP1), w.fencesSince("d1", keyP1, since); holder != "d1" || fences != 0 {
		t.Fatalf("p1 holder %q, fences on d1 %d: the out-of-range round disturbed the holder", holder, fences)
	}
	pk := w.nodes["d1"].node.proposers[keyP1]
	if pk.maxRound >= maxBallotJump || pk.lastIssued.Round >= maxBallotJump {
		t.Fatalf("d1 took round %d (issued %d) of p1 from a member's report", pk.maxRound, pk.lastIssued.Round)
	}
	if renewals := pk.commitBallot.Round; renewals < 10 {
		t.Fatalf("d1 committed only up to round %d in two minutes", renewals)
	}
}

// An acceptor answers a prepare far above what it knows with a NACK instead
// of silence, and does not record a release of such a ballot; a release in
// range is still recorded.
func TestOutOfRangePrepareIsRefusedAndItsReleaseNotRecorded(t *testing.T) {
	w, keyP2 := foreignWorld(t, "x", "d1")
	r1 := w.nodes["r1"].node
	r1.mu.Lock()
	defer r1.mu.Unlock()
	now := r1.clock.Now()
	p2 := r1.manifests["p2"]
	far := Ballot{Round: 1 << 62, Incarnation: w.nodes["x"].node.incarnation, Proposer: "x"}
	r1.outbox = map[string][]*pb.LeaseItem{}
	r1.onPrepare("x", &pb.LeasePrepare{Key: keyP2.proto(), Ballot: far.proto(), Epoch: p2.Epoch, ManifestVersion: p2.Version}, now)
	var nack *pb.LeaseNack
	for _, item := range r1.outbox["x"] {
		if candidate := item.GetNack(); candidate != nil && ballotFromProto(candidate.GetBallot()) == far {
			nack = candidate
		}
	}
	if nack == nil {
		t.Fatalf("no NACK for an out-of-range prepare, queued %v", r1.outbox["x"])
	}
	if nack.GetPromised().GetRound() >= maxBallotJump {
		t.Fatalf("the NACK names round %d", nack.GetPromised().GetRound())
	}
	ak := r1.acceptors[keyP2]
	if ak.promised().Round >= maxBallotJump {
		t.Fatalf("the acceptor promised round %d", ak.promised().Round)
	}
	final := func(ballot Ballot) *pb.LeaseRelease {
		return &pb.LeaseRelease{Key: keyP2.proto(), Ballot: ballot.proto(), Phase: pb.LeaseReleasePhase_LEASE_RELEASE_PHASE_FINAL}
	}
	r1.onRelease("x", final(far), now)
	if released, ok := ak.rec.Released["x"]; ok {
		t.Fatalf("an out-of-range release was recorded: %s", released)
	}
	near := Ballot{Round: ak.promised().Round + 1, Incarnation: far.Incarnation, Proposer: "x"}
	r1.onRelease("x", final(near), now)
	if released := ak.rec.Released["x"]; released != near {
		t.Fatalf("an in-range release was not recorded: %s", released)
	}
}

// A release stored before this bound existed and far above the key's rounds
// is forgotten when the store is loaded; others are kept.
func TestRestoredReleaseFarAboveTheKeyIsForgotten(t *testing.T) {
	ak := restoreAcceptorKey(keyRecord{
		Promised: Ballot{Round: 40, Incarnation: 1, Proposer: "d2"},
		Released: map[string]Ballot{
			"d1": {Round: 1 << 62, Incarnation: 1, Proposer: "d1"},
			"d2": {Round: 39, Incarnation: 1, Proposer: "d2"},
		},
	})
	if _, ok := ak.rec.Released["d1"]; ok {
		t.Fatal("an out-of-range release survived the restore")
	}
	if _, ok := ak.rec.Released["d2"]; !ok {
		t.Fatal("an ordinary release was dropped on restore")
	}
}

// Duplicate suppression is per authenticated sender: a member that sends a
// batch under the id another peer uses next is dropped, and that peer's own
// batch with the id is processed.
func TestAnotherSendersMessageIDDoesNotSuppressItsBatch(t *testing.T) {
	relayKey, relayDER := newIdentity(t)
	r2Key, r2DER := newIdentity(t)
	r3Key, r3DER := newIdentity(t)
	node, transport, _ := wireNode(t, "r1", relayKey, map[string][]byte{"r1": relayDER, "r2": r2DER, "r3": r3DER})
	keys := map[string]*ecdsa.PrivateKey{"r2": r2Key, "r3": r3Key}
	// send delivers a query from sender and reports whether it was answered.
	send := func(sender, messageID string) bool {
		t.Helper()
		before := len(transport.frames)
		batch := &pb.LeaseBatch{
			MessageId: messageID, SenderId: sender, SenderIncarnation: 1, DestinationId: "r1",
			Items: []*pb.LeaseItem{{Body: &pb.LeaseItem_Query{Query: &pb.LeaseQuery{Keys: []*pb.LeaseKey{keyP1.proto()}}}}},
		}
		frame, err := SealFrame(batch, ECDSASigner{Key: keys[sender]})
		if err != nil {
			t.Fatal(err)
		}
		if err := node.ReceiveFrame(frame); err != nil {
			t.Fatalf("frame from %s: %v", sender, err)
		}
		return len(transport.frames) > before
	}
	if send("r2", "r3/1/1") {
		t.Fatal("a batch carrying another sender's message id was processed")
	}
	if send("r2", "r2/7/1") {
		t.Fatal("a batch whose id names another incarnation of its sender was processed")
	}
	if !send("r3", "r3/1/1") {
		t.Fatal("the genuine batch was dropped as a duplicate of another sender's")
	}
	if !send("r2", "shared") || !send("r3", "shared") {
		t.Fatal("the same id from two senders must be two batches")
	}
	if send("r3", "shared") || send("r3", "r3/1/1") {
		t.Fatal("a repeated batch of one sender was processed again")
	}
}
