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
}

func (r *gateWatchRelay) WatchLeaseGates(_ *relayv1.LeaseGateWatchRequest, stream grpc.ServerStreamingServer[relayv1.LeaseGateSnapshot]) error {
	r.mu.Lock()
	r.calls = append(r.calls, time.Now())
	allowed := r.allowed
	r.mu.Unlock()
	if !allowed {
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

func TestRefusedGateWatchWithLeaseMembersBacksOffAndWarnsOnce(t *testing.T) {
	coordinator, sockets, warns := leaseWatchCoordinator(t)
	addLeaseMember(sockets)
	refused := status.Error(codes.PermissionDenied, "client is not an availability lease member or observer")
	var denial leaseWatchDenial
	start := time.Now()
	var delays []time.Duration
	for i := 0; i < 6; i++ {
		delays = append(delays, coordinator.noteWatchDenied(&denial, "relay-1", refused, start.Add(time.Duration(i)*time.Second)))
	}
	want := []time.Duration{time.Second, 2 * time.Second, 4 * time.Second, 8 * time.Second, availabilityLeaseDeniedMaxDelay, availabilityLeaseDeniedMaxDelay}
	for i := range want {
		if delays[i] != want[i] {
			t.Fatalf("delays %v, want %v", delays, want)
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
