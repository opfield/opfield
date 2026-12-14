package docker

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"net/netip"
	"testing"
	"time"

	pb "github.com/opfield/opfield/daemon-shared/opfieldv1"
	"github.com/opfield/opfield/daemon-shared/relayresume"
	relayv1 "github.com/opfield/opfield/daemon-shared/relayv1"
)

// authBundles describes how Opfield flags the test route: authenticate on the
// source's connect assignment, requireAuth on the endpoint's route entry,
// endpointRequires on the endpoint assignment (the enforced mode).
type authBundles struct {
	sourceResumable, targetResumable            bool
	authenticate, requireAuth, endpointRequires bool
}

// syncAuthBundles applies flags to both daemons under revision.
func (pair *streamPair) syncAuthBundles(revision uint64, flags authBundles) {
	pair.t.Helper()
	source, target := testBundlesFor(pair.kinds, revision, map[string]string{"relay-a": "active", "relay-b": "active"},
		flags.sourceResumable, flags.targetResumable)
	if resume := source.GetGrants()[0].GetStreamResume(); resume != nil {
		resume.Authenticate = flags.authenticate
	}
	endpoint := target.GetGrants()[0]
	for _, route := range endpoint.GetResumeRoutes() {
		route.RequireAuth = flags.requireAuth
	}
	endpoint.SourceAuthRequired = flags.endpointRequires
	if _, err := pair.target.SyncRelayGrants(target); err != nil {
		pair.t.Fatal(err)
	}
	if _, err := pair.source.SyncRelayGrants(source); err != nil {
		pair.t.Fatal(err)
	}
}

// expectTunnelRefused writes to app and expects the stream to end without
// an answer and without a backend dial.
func expectTunnelRefused(t *testing.T, pair *streamPair, app net.Conn) {
	t.Helper()
	_, _ = app.Write([]byte("hello"))
	_ = app.SetReadDeadline(time.Now().Add(15 * time.Second))
	if n, err := app.Read(make([]byte, 16)); err == nil {
		t.Fatalf("a refused tunnel answered %d bytes", n)
	} else if errors.Is(err, context.DeadlineExceeded) || isTimeout(err) {
		t.Fatal("a refused tunnel stayed open")
	}
	if pair.dials.Load() != 0 {
		t.Fatalf("backend dialed %d times for a refused tunnel", pair.dials.Load())
	}
}

func isTimeout(err error) bool {
	var timeout interface{ Timeout() bool }
	return errors.As(err, &timeout) && timeout.Timeout()
}

// Both daemons advertise authentication and Opfield flagged the route: the
// stream carries authenticated records and the backend is dialed once.
func TestAuthenticatedLinkStreamEchoes(t *testing.T) {
	pair := newStreamPair(t, true, true)
	pair.syncAuthBundles(2, authBundles{sourceResumable: true, targetResumable: true, authenticate: true, requireAuth: true})
	app, tunnel := pair.open()
	if tunnel.session == nil {
		t.Fatal("stream is not resumable")
	}
	echoThrough(t, app, 1<<20, nil)
	if !tunnel.session.Authenticated() {
		t.Fatal("the stream does not authenticate its records")
	}
	if pair.dials.Load() != 1 {
		t.Fatalf("backend dialed %d times", pair.dials.Load())
	}
}

// A route that requires authentication refuses a raw source: nothing is
// dialed and the tunnel ends.
func TestRouteRequiringAuthenticationRefusesRawSource(t *testing.T) {
	pair := newStreamPair(t, false, true)
	pair.syncAuthBundles(2, authBundles{targetResumable: true, requireAuth: true})
	app, tunnel := pair.open()
	if tunnel.session != nil {
		t.Fatal("unflagged route opened a resumable stream")
	}
	expectTunnelRefused(t, pair, app)
	if pair.target.relayStreams().targets.RefusedUnauthenticated() == 0 {
		t.Fatal("the refusal was not counted")
	}
}

// A resumable source that does not authenticate (an older source) is refused
// on a route that requires authentication.
func TestRouteRequiringAuthenticationRefusesUnauthenticatedHello(t *testing.T) {
	pair := newStreamPair(t, true, true)
	pair.syncAuthBundles(2, authBundles{sourceResumable: true, targetResumable: true, requireAuth: true})
	app, _ := pair.open()
	expectTunnelRefused(t, pair, app)
}

// In the enforced mode an endpoint never accepts a tunnel of a route Opfield
// does not list for it.
func TestEndpointRequiringAuthenticationRefusesUnlistedRoute(t *testing.T) {
	pair := newStreamPair(t, false, false)
	pair.syncAuthBundles(2, authBundles{endpointRequires: true})
	assignment := pair.source.relayGrants.lookup("connect", pair.kinds.connect, testLinkID)
	if tunnel, err := pair.source.openRelaySource(assignment); err == nil {
		local, app := localStreamPair(t)
		go tunnel.bridge(local)
		expectTunnelRefused(t, pair, app)
	}
	if pair.dials.Load() != 0 {
		t.Fatalf("backend dialed %d times", pair.dials.Load())
	}
	if pair.target.relayStreams().targets.RefusedUnauthenticated() == 0 {
		t.Fatal("the refusal was not counted")
	}
}

// Without the flags (an older Opfield, or a route Opfield has not flagged)
// a resumable stream stays as before: plain records, served.
func TestUnflaggedRouteKeepsPlainRecords(t *testing.T) {
	pair := newStreamPair(t, true, true)
	app, tunnel := pair.open()
	echoExact(t, app, 64*1024)
	if tunnel.session.Authenticated() {
		t.Fatal("an unflagged route authenticated its records")
	}
}

// A route flagged authenticated is never latched raw: a target that answers
// raw ends the stream instead.
func TestAuthenticatedRouteIsNeverLatchedRaw(t *testing.T) {
	pair := newStreamPair(t, true, false)
	pair.syncAuthBundles(2, authBundles{sourceResumable: true, authenticate: true})
	app, tunnel := pair.open()
	if tunnel.session == nil {
		t.Fatal("stream is not resumable")
	}
	_, _ = app.Write([]byte("hello"))
	waitFor(t, "the stream to end", func() bool {
		state := tunnel.session.State()
		return state == relayresume.StateReset || state == relayresume.StateFinished
	})
	if pair.source.relayStreams().sources.Legacy(testRouteID) {
		t.Fatal("an authenticated route was latched raw")
	}
}

// A relay client of a TLS-enabled Redis or ClickHouse that opens TLS reaches
// the engine's TLS port with its first bytes; any other client stays on the
// plain port.
func TestManagedDatabaseLinkChoosesTheEnginePortByTheFirstBytes(t *testing.T) {
	hello := []byte{tlsRecordHandshake, 0x03, 0x01, 0x00, 0x05, 1, 2, 3, 4, 5}
	for _, tc := range []struct {
		name    string
		opening []byte
		wantTLS bool
	}{
		{"tls client hello", hello, true},
		{"redis command", []byte("*1\r\n$4\r\nPING\r\n"), false},
		{"http request", []byte("POST / HTTP/1.1\r\n"), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			plainBridge, plainEngine := net.Pipe()
			tlsBridge, tlsEngine := net.Pipe()
			defer plainEngine.Close()
			defer tlsEngine.Close()
			dialedTLS := false
			stream := &scriptedFrames{frames: []*relayv1.TunnelFrame{dataFrame(tc.opening)}}
			// What each engine port received; the port not chosen is closed
			// (or never written), so only the chosen one gets the bytes.
			received := map[net.Conn]chan []byte{plainEngine: make(chan []byte, 1), tlsEngine: make(chan []byte, 1)}
			for engine, got := range received {
				go func(engine net.Conn, got chan<- []byte) {
					buffer := make([]byte, 64)
					n, _ := io.ReadAtLeast(engine, buffer, len(tc.opening))
					got <- buffer[:n]
				}(engine, got)
			}
			linked, err := chooseManagedDatabaseLinkPort(context.Background(), plainBridge, stream, func(context.Context) (net.Conn, error) {
				dialedTLS = true
				return tlsBridge, nil
			})
			if err != nil {
				t.Fatal(err)
			}
			defer linked.Close()
			if dialedTLS != tc.wantTLS {
				t.Fatalf("TLS port dialed: %v, want %v", dialedTLS, tc.wantTLS)
			}
			want, wantEngine, otherEngine := plainBridge, plainEngine, tlsEngine
			if tc.wantTLS {
				want, wantEngine, otherEngine = tlsBridge, tlsEngine, plainEngine
			}
			if linked != want {
				t.Fatal("the link uses the wrong engine port")
			}
			select {
			case got := <-received[wantEngine]:
				if !bytes.Equal(got, tc.opening) {
					t.Fatalf("the engine got %q, want %q", got, tc.opening)
				}
			case <-time.After(5 * time.Second):
				t.Fatal("the client's first bytes did not reach the engine")
			}
			select {
			case got := <-received[otherEngine]:
				if len(got) != 0 {
					t.Fatalf("the other engine port got %q", got)
				}
			default:
			}
		})
	}
}

// Only a TLS-enabled Redis or ClickHouse chooses its port by the client's
// first bytes; PostgreSQL keeps its own negotiation.
func TestOnlyTLSEnabledRedisAndClickHouseChooseTheirPort(t *testing.T) {
	for _, record := range []managedDatabaseRecord{{Type: "redis", TLSEnabled: true}, {Type: "clickhouse", TLSEnabled: true}} {
		if !managedDatabaseLinkChoosesTLSPort(record) {
			t.Fatalf("%s with TLS does not choose its port", record.Type)
		}
	}
	for _, record := range []managedDatabaseRecord{{Type: "redis"}, {Type: "clickhouse"}, {Type: "postgres", TLSEnabled: true}} {
		if managedDatabaseLinkChoosesTLSPort(record) {
			t.Fatalf("%+v chooses its port", record)
		}
	}
}

func TestDatabaseLinkEgressCarriesTheServerIdentityToTheConnector(t *testing.T) {
	assignment := func(egress *pb.SecureLinkEgress) *pb.RelayGrantAssignment {
		return &pb.RelayGrantAssignment{
			Role: "connect", OwnerKind: linkKindManagedDatabaseBinding, OwnerId: "11111111-1111-4111-8111-111111111111",
			Grant: &pb.RelaySignedGrant{}, SecureLinkEgress: egress,
		}
	}
	egress := func() *pb.SecureLinkEgress {
		return &pb.SecureLinkEgress{NetworkName: "opfield-db-0123456789abcdef", Alias: "orders-db", ListenPort: 6379, RouteGeneration: 2}
	}
	withIdentity := egress()
	withIdentity.TlsIdentityCaPem, withIdentity.TlsIdentity = "CA", "managed-db-1"
	desired, err := egressFromAssignment(assignment(withIdentity))
	if err != nil {
		t.Fatal(err)
	}
	config := egressConfigFor("binding", desired, netip.MustParseAddr("10.0.0.2"), netip.MustParsePrefix("10.0.0.0/24"))
	if config.TLSIdentityCAPEM != "CA" || config.TLSIdentity != "managed-db-1" || config.TLSCAPEM != "" || config.TLSServerName != "" {
		t.Fatalf("connector config: %+v", config)
	}
	plain, err := egressFromAssignment(assignment(egress()))
	if err != nil {
		t.Fatal(err)
	}
	if config := egressConfigFor("binding", plain, netip.MustParseAddr("10.0.0.2"), netip.MustParsePrefix("10.0.0.0/24")); config.TLSIdentity != "" || config.TLSIdentityCAPEM != "" {
		t.Fatalf("a plain link got TLS: %+v", config)
	}
	half := egress()
	half.TlsIdentity = "managed-db-1"
	if _, err := egressFromAssignment(assignment(half)); err == nil {
		t.Fatal("an identity without a CA was accepted")
	}
	both := egress()
	both.TlsIdentityCaPem, both.TlsIdentity, both.TlsCaPem, both.TlsServerName = "CA", "managed-db-1", "CA", "db.example"
	if _, err := egressFromAssignment(assignment(both)); err == nil {
		t.Fatal("a server name with an identity was accepted")
	}
}
