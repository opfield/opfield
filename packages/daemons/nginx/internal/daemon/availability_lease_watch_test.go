package daemon

import (
	"context"
	"log/slog"
	"net"
	"sync"
	"testing"
	"time"

	relayv1 "github.com/opfield/opfield/daemon-shared/relayv1"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/status"
	"google.golang.org/grpc/test/bufconn"
)

// gateWatchRelay refuses the gate watch until allowed, then sends one snapshot and keeps the stream open.
type gateWatchRelay struct {
	relayv1.UnimplementedTunnelBrokerServer
	mu      sync.Mutex
	allowed bool
	calls   []time.Time
	// onRefusal runs inside a refused call, before the refusal reaches the daemon.
	onRefusal func()
}

func (r *gateWatchRelay) WatchLeaseGates(_ *relayv1.LeaseGateWatchRequest, stream grpc.ServerStreamingServer[relayv1.LeaseGateSnapshot]) error {
	r.mu.Lock()
	r.calls = append(r.calls, time.Now())
	allowed, onRefusal := r.allowed, r.onRefusal
	r.onRefusal = nil
	r.mu.Unlock()
	if !allowed {
		if onRefusal != nil {
			onRefusal()
		}
		return status.Error(codes.PermissionDenied, "client is not an availability lease member or observer")
	}
	snapshot := &relayv1.LeaseGateSnapshot{RelayMemberId: "relay-1", Gates: []*relayv1.LeaseGateView{{PolicyId: "policy-watched"}}}
	if err := stream.Send(snapshot); err != nil {
		return err
	}
	<-stream.Context().Done()
	return nil
}

func (r *gateWatchRelay) allow() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.allowed = true
}

func (r *gateWatchRelay) callCount() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.calls)
}

func dialGateWatchRelay(t *testing.T, relay *gateWatchRelay) *grpc.ClientConn {
	t.Helper()
	listener := bufconn.Listen(1 << 20)
	server := grpc.NewServer()
	relayv1.RegisterTunnelBrokerServer(server, relay)
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(server.Stop)
	conn, err := grpc.NewClient("passthrough:///relay",
		grpc.WithContextDialer(func(ctx context.Context, _ string) (net.Conn, error) { return listener.DialContext(ctx) }),
		grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return conn
}

// warnCounter counts the Warn records a logger writes.
type warnCounter struct {
	mu    sync.Mutex
	warns int
}

func (w *warnCounter) Enabled(context.Context, slog.Level) bool { return true }
func (w *warnCounter) Handle(_ context.Context, record slog.Record) error {
	if record.Level >= slog.LevelWarn {
		w.mu.Lock()
		w.warns++
		w.mu.Unlock()
	}
	return nil
}
func (w *warnCounter) WithAttrs([]slog.Attr) slog.Handler { return w }
func (w *warnCounter) WithGroup(string) slog.Handler      { return w }
func (w *warnCounter) count() int {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.warns
}

func leaseWatchCoordinator(t *testing.T) (*availabilityLeaseCoordinator, *sourceLinkManager, *warnCounter) {
	t.Helper()
	sockets := &sourceLinkManager{bindings: map[string]*sourceLinkBinding{}}
	warns := &warnCounter{}
	return newAvailabilityLeaseCoordinator("", sockets, slog.New(warns)), sockets, warns
}

func addLeaseMember(sockets *sourceLinkManager) {
	sockets.mu.Lock()
	defer sockets.mu.Unlock()
	sockets.bindings["link-1"] = &sourceLinkBinding{leaseGated: true, availabilityPolicyID: "policy-1", availabilityCandidateID: "candidate-1"}
}

func eventually(t *testing.T, within time.Duration, what string, done func() bool) {
	t.Helper()
	deadline := time.Now().Add(within)
	for !done() {
		if time.Now().After(deadline) {
			t.Fatalf("%s within %s", what, within)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestNodeWithoutLeaseMembersDoesNotRepeatARefusedGateWatch(t *testing.T) {
	relay := &gateWatchRelay{}
	conn := dialGateWatchRelay(t, relay)
	coordinator, _, warns := leaseWatchCoordinator(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go coordinator.runForTarget(ctx, conn, "relay-1")

	eventually(t, 2*time.Second, "the watch was not asked for", func() bool { return relay.callCount() == 1 })
	time.Sleep(2500 * time.Millisecond)
	if calls := relay.callCount(); calls != 1 {
		t.Fatalf("a node with no lease member asked the relay %d times in 2.5s", calls)
	}
	if count := warns.count(); count != 0 {
		t.Fatalf("an expected refusal was warned about %d times", count)
	}
}

func TestLeaseMemberAddedLaterStartsTheGateWatchAtOnce(t *testing.T) {
	relay := &gateWatchRelay{}
	conn := dialGateWatchRelay(t, relay)
	coordinator, sockets, _ := leaseWatchCoordinator(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go coordinator.runForTarget(ctx, conn, "relay-1")
	eventually(t, 2*time.Second, "the watch was not asked for", func() bool { return relay.callCount() == 1 })

	// A sync with no member on the node does not wake the watch.
	coordinator.noteSecureLinksSynced()
	time.Sleep(300 * time.Millisecond)
	if calls := relay.callCount(); calls != 1 {
		t.Fatalf("a sync without lease members asked the relay again (%d calls)", calls)
	}

	// Opfield adds a member to this node: the relay now admits it as an observer, and the sync wakes the watch.
	relay.allow()
	addLeaseMember(sockets)
	coordinator.noteSecureLinksSynced()
	eventually(t, time.Second, "the watch did not start once a member was added", func() bool { return relay.callCount() == 2 })
	eventually(t, time.Second, "the relay's gate view was not taken", func() bool {
		return coordinator.gates.Reported("policy-watched", time.Now())
	})
}

func TestRefusedGateWatchWithLeaseMembersRetriesEverySecondAndWarnsOnce(t *testing.T) {
	coordinator, sockets, warns := leaseWatchCoordinator(t)
	addLeaseMember(sockets)
	refused := status.Error(codes.PermissionDenied, "client is not an availability lease member or observer")
	var denial leaseWatchDenial
	start := time.Now()
	for i := 0; i < 6; i++ {
		if delay := coordinator.noteWatchDenied(&denial, "relay-1", refused, start.Add(time.Duration(i)*time.Second)); delay != availabilityLeaseReconnectDelay {
			t.Fatalf("refusal %d: retry in %s, want %s as for any other failure", i+1, delay, availabilityLeaseReconnectDelay)
		}
	}
	if count := warns.count(); count != 1 {
		t.Fatalf("warned %d times for one run of refusals", count)
	}
	coordinator.noteWatchDenied(&denial, "relay-1", refused, start.Add(availabilityLeaseDeniedWarnEvery+time.Second))
	if count := warns.count(); count != 2 {
		t.Fatalf("a refusal that lasts was not warned about again (%d warnings)", count)
	}
}

func TestLeaseMembersGetTheGateViewWithinASecondOfTheRelayAdmittingThem(t *testing.T) {
	relay := &gateWatchRelay{}
	conn := dialGateWatchRelay(t, relay)
	coordinator, sockets, _ := leaseWatchCoordinator(t)
	addLeaseMember(sockets)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go coordinator.runForTarget(ctx, conn, "relay-1")

	// The relay refuses a few times (a relay that does not know the node as an observer yet), then admits it.
	time.Sleep(3500 * time.Millisecond)
	if calls := relay.callCount(); calls < 3 {
		t.Fatalf("a node with lease members asked the refusing relay %d times in 3.5s", calls)
	}
	relay.allow()
	admitted := time.Now()
	eventually(t, 1500*time.Millisecond, "the gate view did not arrive within ~1s of the relay admitting the node", func() bool {
		return coordinator.gates.Reported("policy-watched", time.Now())
	})
	t.Logf("gate view %s after the relay admitted the node", time.Since(admitted).Round(time.Millisecond))
}

func TestMembersAddedDuringARefusedWatchWakeTheRetry(t *testing.T) {
	relay := &gateWatchRelay{}
	conn := dialGateWatchRelay(t, relay)
	coordinator, sockets, _ := leaseWatchCoordinator(t)
	// The sync lands while the refused call is still on its way back, before the refusal is judged.
	relay.onRefusal = func() {
		addLeaseMember(sockets)
		coordinator.noteSecureLinksSynced()
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go coordinator.runForTarget(ctx, conn, "relay-1")
	eventually(t, 3*time.Second, "the watch was not asked for again", func() bool { return relay.callCount() >= 2 })
	relay.mu.Lock()
	gap := relay.calls[1].Sub(relay.calls[0])
	relay.mu.Unlock()
	if gap > 500*time.Millisecond {
		t.Fatalf("the members added during the refused call did not wake the retry: asked again after %s", gap)
	}
}

func TestWatchRetryTakesTheMembersSignalBeforeItJudgesARefusal(t *testing.T) {
	coordinator, sockets, _ := leaseWatchCoordinator(t)
	signal := coordinator.membersAddedSignal()
	// A sync between the refusal and the wait.
	addLeaseMember(sockets)
	coordinator.noteSecureLinksSynced()
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if woken, ok := coordinator.waitWatchRetry(ctx, availabilityLeaseNoMemberDelay, signal); !woken || !ok {
		t.Fatalf("the wait missed a sync that came before it (woken=%v ok=%v)", woken, ok)
	}
}
