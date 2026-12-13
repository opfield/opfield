package availabilitylease

import (
	"testing"
	"time"

	pb "github.com/opfield/opfield/daemon-shared/relayv1"
)

func newDetectorNode(t *testing.T) (*Node, *manualClock) {
	t.Helper()
	clock := &manualClock{now: 500 * time.Second}
	node, err := NewNode(Config{ID: "me", Clock: clock, Store: NewMemoryStore(), Signer: fakeSigner{id: "me"}, Verifier: fakeVerifier{}})
	if err != nil {
		t.Fatal(err)
	}
	return node, clock
}

// peerFrame feeds one batch from sender whose clock reads peer, received now.
// echoAt > 0 makes the sender echo this node's clock as it was at echoAt and
// held for age: a batch answering one of ours.
func peerFrame(n *Node, sender string, peer time.Duration, origin uint64, echoAt, age time.Duration) {
	batch := &pb.LeaseBatch{SenderId: sender, SenderClockMs: uint64(peer.Milliseconds()), SenderClockOrigin: origin}
	if echoAt > 0 {
		batch.EchoClockMs, batch.EchoClockOrigin, batch.EchoAgeMs = uint64(echoAt.Milliseconds()), n.clockOrigin, uint64(age.Milliseconds())
	}
	n.run(func(now time.Duration) { n.observePeerClock(sender, batch, now) })
}

// detectorRun advances the local clock and a peer clock by step for total,
// with the peer clock rate relative to ours and a per-frame delay. Every
// frame answers a frame of ours sent 20 ms before it was sealed.
type detectorRun struct {
	n     *Node
	local *manualClock
	peer  time.Duration
}

func (r *detectorRun) run(t *testing.T, total, step time.Duration, rate float64, delay func(i int) time.Duration) {
	t.Helper()
	for i, elapsed := 0, time.Duration(0); elapsed < total; i, elapsed = i+1, elapsed+step {
		r.local.now += step
		r.peer += time.Duration(float64(step) * rate)
		// A delayed frame was sealed earlier on the peer's clock and echoes
		// what it had of ours back then.
		late := delay(i)
		peerFrame(r.n, "relay", r.peer-late, 7, r.local.now-late-20*time.Millisecond, 0)
	}
}

func noDelay(int) time.Duration { return 0 }

func TestFreezeDetectorToleratesDelayJitterAndDrift(t *testing.T) {
	cases := map[string]struct {
		rate  float64
		delay func(int) time.Duration
	}{
		"steady with jitter": {1, func(i int) time.Duration { return time.Duration(i%7) * 40 * time.Millisecond }},
		"one frame delayed 5 s, then prompt ones": {1, func(i int) time.Duration {
			if i == 20 {
				return 5 * time.Second
			}
			return 0
		}},
		"every frame of the window late by 1.8 s, then prompt": {1, func(i int) time.Duration {
			if i < 40 {
				return 1800 * time.Millisecond
			}
			return 0
		}},
		"peer clock 0.5% fast": {1.005, noDelay},
		"peer clock 0.5% slow": {0.995, noDelay},
		"peer clock 0.9% fast": {1.009, noDelay},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			n, clock := newDetectorNode(t)
			r := &detectorRun{n: n, local: clock, peer: 10_000 * time.Second}
			r.run(t, 3*time.Minute, time.Second, tc.rate, tc.delay)
			if freezes := n.DrainFreezes(); len(freezes) != 0 {
				t.Fatalf("no freeze happened, detected %+v", freezes)
			}
		})
	}
}

func TestFreezeDetectorFindsALocalFreezeFromOnePeer(t *testing.T) {
	n, clock := newDetectorNode(t)
	r := &detectorRun{n: n, local: clock, peer: 10_000 * time.Second}
	r.run(t, 20*time.Second, time.Second, 1, noDelay)
	before := clock.now
	// This host is frozen for 100 s: its clock stands still, the peer's runs.
	r.peer += 100 * time.Second
	r.run(t, time.Second, time.Second, 1, noDelay)
	freezes := n.DrainFreezes()
	if len(freezes) != 1 {
		t.Fatalf("want one freeze, have %+v", freezes)
	}
	freeze := freezes[0]
	if freeze.Peer != "relay" || freeze.Since != before || freeze.Frozen < 99*time.Second || freeze.Frozen > 101*time.Second {
		t.Fatalf("freeze = %+v, want about 100 s since %s", freeze, before)
	}
	// Frames that follow are measured against the post-freeze clock.
	r.run(t, time.Minute, time.Second, 1, noDelay)
	if freezes := n.DrainFreezes(); len(freezes) != 0 {
		t.Fatalf("the same freeze was reported again: %+v", freezes)
	}
	// A second freeze is a new one.
	r.peer += 5 * time.Second
	r.run(t, time.Second, time.Second, 1, noDelay)
	if freezes := n.DrainFreezes(); len(freezes) != 1 || freezes[0].Frozen < 4*time.Second {
		t.Fatalf("second freeze not detected: %+v", freezes)
	}
}

func TestFreezeDetectorIgnoresPeerSideJumps(t *testing.T) {
	n, clock := newDetectorNode(t)
	r := &detectorRun{n: n, local: clock, peer: 10_000 * time.Second}
	r.run(t, 20*time.Second, time.Second, 1, noDelay)
	// The peer froze: its clock lags ours afterwards.
	r.peer -= 60 * time.Second
	r.run(t, 10*time.Second, time.Second, 1, noDelay)
	// The peer rebooted: a new clock origin that reads far ahead.
	for i := 0; i < 10; i++ {
		clock.now += time.Second
		peerFrame(n, "relay", 900_000*time.Second+time.Duration(i)*time.Second, 8, clock.now-20*time.Millisecond, 0)
	}
	// Frames without a clock (older senders) are ignored.
	n.run(func(now time.Duration) { n.observePeerClock("old", &pb.LeaseBatch{SenderId: "old"}, now) })
	if freezes := n.DrainFreezes(); len(freezes) != 0 {
		t.Fatalf("a peer-side jump was taken for a local freeze: %+v", freezes)
	}
}

// threePeers warms the detector up on three peers whose frames answer ours.
func threePeers(n *Node, clock *manualClock) map[string]time.Duration {
	peers := map[string]time.Duration{"relay": 10_000 * time.Second, "relay2": 40_000 * time.Second, "voter": 77_000 * time.Second}
	origins := map[string]uint64{"relay": 1, "relay2": 3, "voter": 2}
	for i := 0; i < 20; i++ {
		clock.now += time.Second
		for _, id := range sortedKeys(peers) {
			peers[id] += time.Second
			peerFrame(n, id, peers[id], origins[id], clock.now-20*time.Millisecond, 0)
		}
	}
	return peers
}

func TestFreezeConfirmedByTwoPeersIsExplainedForTheOthers(t *testing.T) {
	n, clock := newDetectorNode(t)
	peers := threePeers(n, clock)
	lastSent := clock.now - 20*time.Millisecond
	// Frozen for 90 s; the relays' beacons arrive first, the voter's frame
	// 12 s of local time later. All echo the last frame of ours they had.
	for id := range peers {
		peers[id] += 90 * time.Second
	}
	clock.now += 100 * time.Millisecond
	peers["relay"] += 100 * time.Millisecond
	peerFrame(n, "relay", peers["relay"], 1, lastSent, 90*time.Second)
	if freezes := n.DrainFreezes(); len(freezes) != 0 {
		t.Fatalf("one peer's clock alone was taken for a freeze: %+v", freezes)
	}
	clock.now += 300 * time.Millisecond
	peers["relay2"] += 400 * time.Millisecond
	peerFrame(n, "relay2", peers["relay2"], 3, lastSent, 90*time.Second)
	freezes := n.DrainFreezes()
	if len(freezes) != 1 || freezes[0].Peer != "relay" || freezes[0].Frozen < 89*time.Second {
		t.Fatalf("two relay frames did not reveal the freeze: %+v", freezes)
	}
	clock.now += 12 * time.Second
	peers["voter"] += 12*time.Second + 400*time.Millisecond
	peerFrame(n, "voter", peers["voter"], 2, lastSent, 102*time.Second)
	if freezes := n.DrainFreezes(); len(freezes) != 0 {
		t.Fatalf("the voter's first frame after the freeze was taken for a second freeze: %+v", freezes)
	}
}

// One peer that claims its clock jumped is contradicted by the others, whose
// frames answer frames of ours sent after the claim: nothing is fenced, also
// when it keeps claiming.
func TestFreezeShownByOnePeerAndContradictedByTheOthersIsNoFreeze(t *testing.T) {
	n, clock := newDetectorNode(t)
	peers := threePeers(n, clock)
	peers["relay"] += time.Hour
	for i := 0; i < 40; i++ {
		clock.now += time.Second
		for _, id := range sortedKeys(peers) {
			peers[id] += time.Second
		}
		peerFrame(n, "relay", peers["relay"]+time.Duration(i)*time.Minute, 1, clock.now-20*time.Millisecond, 0)
		peerFrame(n, "relay2", peers["relay2"], 3, clock.now-20*time.Millisecond, 0)
		peerFrame(n, "voter", peers["voter"], 2, clock.now-20*time.Millisecond, 0)
	}
	if freezes := n.DrainFreezes(); len(freezes) != 0 {
		t.Fatalf("one peer's claimed clock fenced: %+v", freezes)
	}
}

// A host that reaches only one of its peers after a freeze still detects it,
// once that peer's frames went uncontradicted for FreezeCollect.
func TestFreezeShownByTheOnlyReachablePeerIsConfirmedAfterCollecting(t *testing.T) {
	n, clock := newDetectorNode(t)
	peers := threePeers(n, clock)
	lastSent := clock.now - 20*time.Millisecond
	peers["relay"] += 90 * time.Second
	clock.now += 100 * time.Millisecond
	peers["relay"] += 100 * time.Millisecond
	peerFrame(n, "relay", peers["relay"], 1, lastSent, 90*time.Second)
	if freezes := n.DrainFreezes(); len(freezes) != 0 {
		t.Fatalf("detected before the others could answer: %+v", freezes)
	}
	clock.now += FreezeCollect
	n.Tick()
	if freezes := n.DrainFreezes(); len(freezes) != 1 || freezes[0].Peer != "relay" || freezes[0].Frozen < 89*time.Second {
		t.Fatalf("freeze shown by the only reachable peer not detected: %+v", freezes)
	}
}

// A stream that stalls and then delivers a burst of old frames, or a replay
// of genuine old frames, only raises offsets: frames that do not answer a
// recent frame of ours never form the reference.
func TestFreezeDetectorIgnoresStaleBurstsAndReplays(t *testing.T) {
	n, clock := newDetectorNode(t)
	peer := 10_000 * time.Second
	// Nothing heard for longer than the window, then 20 s worth of frames
	// queued during a stall arrive within half a second, echoing old frames
	// of ours, then fresh ones.
	clock.now += 2 * freezeWindow
	stallStart := peer
	for i := 0; i < 20; i++ {
		clock.now += 25 * time.Millisecond
		peerFrame(n, "relay", stallStart+time.Duration(i)*time.Second, 7, clock.now-40*time.Second+time.Duration(i)*time.Second, 0)
	}
	peer = stallStart + 40*time.Second
	for i := 0; i < 30; i++ {
		clock.now += time.Second
		peer += time.Second
		peerFrame(n, "relay", peer, 7, clock.now-20*time.Millisecond, 0)
	}
	// A replay of those old frames later on.
	for i := 0; i < 20; i++ {
		clock.now += 10 * time.Millisecond
		peerFrame(n, "relay", stallStart+time.Duration(i)*time.Second, 7, clock.now-80*time.Second, 0)
	}
	peer += time.Second
	clock.now += time.Second
	peerFrame(n, "relay", peer, 7, clock.now-20*time.Millisecond, 0)
	if freezes := n.DrainFreezes(); len(freezes) != 0 {
		t.Fatalf("stale or replayed frames were taken for a freeze: %+v", freezes)
	}
}

func TestSuspendWatchReportsOnlyBoottimeGrowth(t *testing.T) {
	gap, ok := time.Duration(0), true
	watch := NewSuspendWatchFrom(func() (time.Duration, bool) { return gap, ok })
	if got := watch.Check(); got != 0 {
		t.Fatalf("steady clocks reported %s", got)
	}
	gap += 40 * time.Second
	if got := watch.Check(); got != 40*time.Second {
		t.Fatalf("a 40 s suspend reported %s", got)
	}
	gap += 200 * time.Millisecond
	if got := watch.Check(); got != 0 {
		t.Fatalf("a sub-threshold gap reported %s", got)
	}
	ok = false
	if got := watch.Check(); got != 0 {
		t.Fatalf("unreadable clocks reported %s", got)
	}
}
