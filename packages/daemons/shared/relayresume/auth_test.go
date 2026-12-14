package relayresume

import (
	"bytes"
	"errors"
	"testing"
	"time"

	relayv1 "github.com/opfield/opfield/daemon-shared/relayv1"
)

// newAuthCorePair joins a source that offers DataAuthentication (or not) to
// a target, directly. oldTarget answers as a target before the extension
// (its HELLO_ACK does not take it).
func newAuthCorePair(t *testing.T, offer, oldTarget bool) *corePair {
	t.Helper()
	key := bytes.Repeat([]byte{7}, KeyLen)
	pair := &corePair{t: t, now: time.Unix(1_700_000_000, 0), key: key, links: map[*Path]*Path{}}
	srcPath := NewPath(nil, "relay-a", MaxFrameBytes)
	pair.src = NewSource(Config{RouteID: "route-1", KeyID: "v1", Key: key, SessionID: [16]byte{1, 2, 3}, Authenticate: offer}, srcPath, pair.now)
	out := pair.src.TakeOutputs()
	hello, rest, err := ParseRecord(out[0].Frame)
	if err != nil || !VerifyHello(&hello, "route-1", "relay-a", key) {
		t.Fatalf("hello: %v", err)
	}
	if got := hello.Wnd&DataAuthentication != 0; got != offer {
		t.Fatalf("HELLO offers authentication: %v", got)
	}
	taken := hello
	if oldTarget {
		taken.Wnd &^= DataAuthentication
	}
	tgtPath := NewPath(nil, "relay-a", MaxFrameBytes)
	pair.tgt = NewTarget(Config{RouteID: "route-1", Keys: pair.keys, TargetNonce: [16]byte{9}, Authorize: func() error { return pair.authErr }},
		tgtPath, &taken, hello.KeyID, key, rest, pair.now)
	pair.links[srcPath], pair.links[tgtPath] = tgtPath, srcPath
	pair.deliverOutputs(pair.tgt, out[1:], pair.src)
	pair.flush()
	return pair
}

func TestAuthenticatedStreamCarriesOnlyAuthenticatedRecords(t *testing.T) {
	pair := newAuthCorePair(t, true, false)
	if !pair.src.Authenticated() || !pair.tgt.Authenticated() {
		t.Fatal("stream is not authenticated on both ends")
	}
	if !pair.tgt.AuthProved() {
		t.Fatal("the source did not prove itself after HELLO_ACK")
	}
	pair.src.Write([]byte("ping"), pair.now)
	pair.tgt.Write([]byte("pong"), pair.now)
	fromSource, fromTarget := pair.src.TakeOutputs(), pair.tgt.TakeOutputs()
	for _, out := range append(append([]Output(nil), fromSource...), fromTarget...) {
		if out.Close {
			continue
		}
		records, err := ParseFrame(out.Frame)
		if err != nil {
			t.Fatal(err)
		}
		for _, record := range records {
			if record.Type == TypeData || record.Type == TypeAck || record.Type == TypeFin {
				t.Fatalf("plain record 0x%02x in an authenticated stream", record.Type)
			}
		}
	}
	pair.deliverOutputs(pair.src, fromSource, pair.tgt)
	pair.deliverOutputs(pair.tgt, fromTarget, pair.src)
	pair.flush()
	pair.src.CloseWrite(pair.now)
	pair.tgt.CloseWrite(pair.now)
	pair.flush()
	pair.advance(DelayedAck)
	if string(pair.srcGot) != "pong" || string(pair.tgtGot) != "ping" || !pair.srcFin || !pair.tgtFin {
		t.Fatalf("got %q %q fin %v %v", pair.srcGot, pair.tgtGot, pair.srcFin, pair.tgtFin)
	}
}

func TestAuthenticatingSourceSendsNothingBeforeHelloAck(t *testing.T) {
	path := NewPath(nil, "relay-a", MaxFrameBytes)
	src := NewSource(Config{RouteID: "route-1", KeyID: "v1", Key: bytes.Repeat([]byte{7}, KeyLen), Authenticate: true}, path, time.Now())
	src.TakeOutputs()
	if _, err := src.Write([]byte("GET / HTTP/1.1\r\n"), time.Now()); err != nil {
		t.Fatal(err)
	}
	if outputs := src.TakeOutputs(); len(outputs) != 0 {
		t.Fatalf("%d frames before HELLO_ACK", len(outputs))
	}
}

func TestModifiedDataRecordFailsItsMAC(t *testing.T) {
	pair := newAuthCorePair(t, true, false)
	pair.src.Write([]byte("SET key value"), pair.now)
	var frame []byte
	for _, out := range pair.src.TakeOutputs() {
		if out.Frame != nil && out.Frame[0] == TypeAuthData {
			frame = append([]byte(nil), out.Frame...)
		}
	}
	if frame == nil {
		t.Fatal("no AUTH_DATA record")
	}
	frame[len(frame)-1] ^= 0x01
	tgtPath := pair.tgt.Current()
	pair.tgt.PathFrame(tgtPath, frame, pair.now)
	if _, _, ok := pair.tgt.Read(pair.now); ok {
		t.Fatal("a modified record reached the target's socket")
	}
	if !tgtPath.Closed() || pair.tgt.State() != StateSuspended {
		t.Fatalf("path closed %v, state %s: the path that carried it is not given up", tgtPath.Closed(), pair.tgt.State())
	}
}

func TestAuthenticatedStreamRefusesPlainRecords(t *testing.T) {
	for _, record := range []Record{
		{Type: TypeData, Payload: []byte("FLUSHALL\r\n")},
		{Type: TypeFin},
		{Type: TypeAck, Wnd: MinWindow},
	} {
		pair := newAuthCorePair(t, true, false)
		pair.tgt.PathFrame(pair.tgt.Current(), mustRecord(&record), pair.now)
		if _, _, ok := pair.tgt.Read(pair.now); ok {
			t.Fatalf("plain 0x%02x delivered", record.Type)
		}
		if pair.tgt.State() != StateReset || !errors.Is(pair.tgt.Err(), ErrProtocol) {
			t.Fatalf("plain 0x%02x: state %s err %v", record.Type, pair.tgt.State(), pair.tgt.Err())
		}
	}
}

func TestAuthenticatedRecordsOfAnotherStreamDoNotVerify(t *testing.T) {
	// The same HELLO answered twice (a replay): every stream gets its own
	// nonce, so the first stream's records do not verify on the second.
	first := newAuthCorePair(t, true, false)
	first.src.Write([]byte("GET /admin HTTP/1.1\r\n"), first.now)
	var captured []byte
	for _, out := range first.src.TakeOutputs() {
		if out.Frame != nil && out.Frame[0] == TypeAuthData {
			captured = append([]byte(nil), out.Frame...)
		}
	}
	key := first.key
	path := NewPath(nil, "relay-a", MaxFrameBytes)
	hello := Record{Type: TypeHello, KeyID: "v1", SessionID: [16]byte{1, 2, 3}, Wnd: InitialWindow | DataAuthentication}
	ctx := PathContext{RouteID: "route-1", RelayID: "relay-a", KeyID: "v1", Key: key, SessionID: hello.SessionID}
	hello.MAC = ComputeMAC(key, ctx.HelloTranscript(hello.Wnd))
	replayed := NewTarget(Config{RouteID: "route-1", TargetNonce: [16]byte{10}}, path, &hello, "v1", key, nil, time.Now())
	replayed.TakeOutputs()
	replayed.PathFrame(path, captured, time.Now())
	if replayed.AuthProved() {
		t.Fatal("a captured record proved a replayed stream")
	}
	if _, _, ok := replayed.Read(time.Now()); ok {
		t.Fatal("a captured record was delivered on another stream")
	}
}

func TestAuthenticatedStreamResumesOnAnotherRelay(t *testing.T) {
	pair := newAuthCorePair(t, true, false)
	pair.src.Write([]byte("before"), pair.now)
	pair.flush()
	srcPath, tgtPath, resume := pair.resumeFrame("relay-b")
	if verdict := pair.tgt.AcceptResume(tgtPath, &resume, pair.now); !verdict.Accepted {
		t.Fatalf("resume refused: %d", verdict.Reject)
	}
	pair.flush()
	if pair.src.Current() != srcPath || srcPath.auth == nil || tgtPath.auth == nil {
		t.Fatal("the resumed path has no data key")
	}
	pair.src.Write([]byte(" after"), pair.now)
	pair.tgt.Write([]byte("reply"), pair.now)
	pair.flush()
	if string(pair.tgtGot) != "before after" || string(pair.srcGot) != "reply" {
		t.Fatalf("got %q / %q (state %s %v)", pair.tgtGot, pair.srcGot, pair.tgt.State(), pair.tgt.Err())
	}
}

func TestAuthenticatingSourceWithAnOlderTargetKeepsPlainRecords(t *testing.T) {
	pair := newAuthCorePair(t, true, true)
	if pair.src.Authenticated() || pair.tgt.Authenticated() {
		t.Fatal("an older target's stream counts as authenticated")
	}
	pair.src.Write([]byte("ping"), pair.now)
	pair.tgt.Write([]byte("pong"), pair.now)
	pair.flush()
	if string(pair.srcGot) != "pong" || string(pair.tgtGot) != "ping" {
		t.Fatalf("got %q %q", pair.srcGot, pair.tgtGot)
	}
}

func TestOlderSourceKeepsPlainRecordsWithATarget(t *testing.T) {
	pair := newAuthCorePair(t, false, false)
	if pair.src.Authenticated() || pair.tgt.Authenticated() || pair.tgt.AuthProved() {
		t.Fatal("a stream that offered nothing counts as authenticated")
	}
	pair.src.Write([]byte("ping"), pair.now)
	pair.flush()
	if string(pair.tgtGot) != "ping" {
		t.Fatalf("got %q", pair.tgtGot)
	}
}

func TestStateCarriesAuthentication(t *testing.T) {
	pair := newAuthCorePair(t, true, false)
	st := pair.tgt.exportState()
	st.SourceKind, st.SourceID, st.MaxFrame = "daemon", "node-1", MaxFrameBytes
	parsed, err := ParseSessionState(AppendSessionState(nil, &st))
	if err != nil {
		t.Fatal(err)
	}
	if !parsed.Authenticated {
		t.Fatal("state lost the authentication")
	}
	restored, err := restoreCore(Config{}, parsed, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if !restored.Authenticated() || !restored.AuthProved() {
		t.Fatal("restored stream is not authenticated")
	}
}

// acceptFirst runs the target's first-record rule on a tunnel whose source
// sends first (nil: nothing).
func acceptFirst(t *testing.T, h *harness, first []byte, requireAuth bool) (*Accepted, *bool) {
	t.Helper()
	src, tgt, tunnel := h.relay("relay-a").open()
	if first != nil {
		_ = src.Send(&relayv1.TunnelFrame{Payload: &relayv1.TunnelFrame_Data{Data: &relayv1.TunnelData{Data: first}}})
	}
	cancelled := false
	accepted := h.table.Accept(OpenedPath{Stream: tgt, Cancel: func() { cancelled = true; tunnel.kill(errors.New("cancelled")) }, RelayID: "relay-a", MaxFrame: MaxFrameBytes},
		AcceptRequest{RouteID: "route-1", SourceKind: "daemon", SourceID: "node-1", RelayID: "relay-a", Keys: h.keys, RequireAuth: requireAuth})
	return accepted, &cancelled
}

func signedHello(key []byte, wnd uint64) []byte {
	hello := Record{Type: TypeHello, KeyID: "v1", SessionID: [16]byte{5}, Wnd: wnd}
	ctx := PathContext{RouteID: "route-1", RelayID: "relay-a", KeyID: "v1", Key: key, SessionID: hello.SessionID}
	hello.MAC = ComputeMAC(key, ctx.HelloTranscript(wnd))
	return mustRecord(&hello)
}

func TestTargetRefusesTunnelsWithoutSourceCredentialOnAuthenticatedRoute(t *testing.T) {
	h := newHarness(t, "relay-a")
	cases := []struct {
		name  string
		first []byte
	}{
		{"raw first frame", []byte("GET / HTTP/1.1\r\n")},
		{"HELLO with a MAC of another key", signedHello(bytes.Repeat([]byte{4}, KeyLen), InitialWindow|DataAuthentication)},
		{"HELLO without the key", mustRecord(&Record{Type: TypeHello, KeyID: "v1", Wnd: InitialWindow | DataAuthentication})},
		{"HELLO that does not offer authentication", signedHello(h.key, InitialWindow)},
		{"DATA record", mustRecord(&Record{Type: TypeData, Payload: []byte("PING\r\n")})},
		{"AUTH_DATA record", mustRecord(&Record{Type: TypeAuthData, Payload: []byte("PING\r\n")})},
		{"nothing at all", nil},
	}
	for i, item := range cases {
		accepted, cancelled := acceptFirst(t, h, item.first, true)
		if accepted.Kind != AcceptRefused || !errors.Is(accepted.Err, ErrAuthentication) || !*cancelled {
			t.Fatalf("%s: kind %v err %v cancelled %v", item.name, accepted.Kind, accepted.Err, *cancelled)
		}
		select {
		case <-accepted.PathDone:
		default:
			t.Fatalf("%s: path not done", item.name)
		}
		if got := h.table.RefusedUnauthenticated(); got != uint64(i+1) {
			t.Fatalf("%s: %d refusals counted", item.name, got)
		}
	}
	// A route without keys on this endpoint, while the endpoint requires
	// authentication: refused without waiting for anything.
	src, tgt, tunnel := h.relay("relay-a").open()
	_ = src
	accepted := h.table.Accept(OpenedPath{Stream: tgt, Cancel: func() { tunnel.kill(errors.New("cancelled")) }, RelayID: "relay-a", MaxFrame: MaxFrameBytes},
		AcceptRequest{RouteID: "route-1", SourceKind: "daemon", SourceID: "node-1", RelayID: "relay-a", RequireAuth: true})
	if accepted.Kind != AcceptRefused {
		t.Fatalf("keyless route: %v", accepted.Kind)
	}
}

func TestTargetAcceptsAuthenticatingHelloOnAuthenticatedRoute(t *testing.T) {
	h := newHarness(t, "relay-a")
	accepted, cancelled := acceptFirst(t, h, signedHello(h.key, InitialWindow|DataAuthentication), true)
	if accepted.Kind != AcceptHello || *cancelled {
		t.Fatalf("kind %v cancelled %v", accepted.Kind, *cancelled)
	}
}

func TestTargetServesRawStreamsOfRoutesThatDoNotRequireAuthentication(t *testing.T) {
	// Mixed versions: a route Opfield did not mark authenticated (an older
	// source or an older Opfield) is served as before.
	h := newHarness(t, "relay-a")
	accepted, cancelled := acceptFirst(t, h, []byte("GET / HTTP/1.1\r\n"), false)
	if accepted.Kind != AcceptLegacy || *cancelled {
		t.Fatalf("kind %v cancelled %v", accepted.Kind, *cancelled)
	}
	accepted, _ = acceptFirst(t, h, signedHello(h.key, InitialWindow), false)
	if accepted.Kind != AcceptHello {
		t.Fatalf("HELLO without authentication: %v", accepted.Kind)
	}
}

func TestAuthenticatedSessionEchoesAcrossARelayMove(t *testing.T) {
	h := newHarness(t, "relay-a", "relay-b")
	h.authenticate.Store(true)
	h.requireAuth.Store(true)
	app, session := h.stream()
	waitOpen(t, session)
	if !session.Authenticated() {
		t.Fatal("stream is not authenticated")
	}
	echo(t, app, 2<<20, func() {
		h.relay("relay-a").down.Store(true)
		h.mgr.DrainRelay("relay-a", time.Time{})
		waitMoved(t, session, "relay-a")
	})
	waitDone(t, session)
	if session.State() != StateFinished {
		t.Fatalf("state %s err %v", session.State(), session.Err())
	}
	if h.table.RefusedUnauthenticated() != 0 {
		t.Fatalf("%d tunnels of the stream refused", h.table.RefusedUnauthenticated())
	}
}

func TestAuthenticatedRouteNeverLatchesRaw(t *testing.T) {
	m := NewManager(nil)
	m.MarkLegacy("route-1")
	m.NoteRouteAuthenticated("route-1", true)
	if m.Legacy("route-1") {
		t.Fatal("an authenticated route is latched raw")
	}
	m.MarkLegacy("route-1")
	if m.Legacy("route-1") {
		t.Fatal("an authenticated route latched raw again")
	}
	m.NoteRouteAuthenticated("route-1", false)
	m.MarkLegacy("route-1")
	if !m.Legacy("route-1") {
		t.Fatal("a route no longer authenticated cannot latch")
	}
	m.ForgetRoutes(func(string) bool { return false })
}
