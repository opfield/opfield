package server

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"math/big"
	"net"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/opfield/opfield/relay/internal/codec"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/metadata"
	grpcpeer "google.golang.org/grpc/peer"
	"google.golang.org/grpc/status"
	"google.golang.org/grpc/test/bufconn"
)

var streamDesc = &grpc.StreamDesc{ServerStreams: true, ClientStreams: true}

// startLimited serves handler on a server with the relay port's shared and
// the given limits.
func startLimited(t *testing.T, limits []grpc.ServerOption, handler grpc.StreamHandler) *grpc.ClientConn {
	t.Helper()
	listener := bufconn.Listen(4 << 20)
	options := append([]grpc.ServerOption{grpc.ForceServerCodecV2(codec.ServerCodec{}), grpc.UnknownServiceHandler(handler)}, peerServerOptions()...)
	server := grpc.NewServer(append(options, limits...)...)
	go func() { _ = server.Serve(listener) }()
	conn, err := grpc.NewClient("passthrough:///relay",
		grpc.WithContextDialer(func(context.Context, string) (net.Conn, error) { return listener.Dial() }),
		grpc.WithTransportCredentials(insecure.NewCredentials()),
		grpc.WithDefaultCallOptions(grpc.ForceCodec(codec.Codec{}), grpc.MaxCallSendMsgSize(64<<20)))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close(); server.Stop(); _ = listener.Close() })
	return conn
}

func TestAuthenticatedServerServesAtMostItsStreamCapOnOneConnection(t *testing.T) {
	var open atomic.Int64
	release := make(chan struct{})
	conn := startLimited(t, authenticatedServerOptions(newIdentityStreams(maxStreamsPerIdentity)), func(_ any, stream grpc.ServerStream) error {
		open.Add(1)
		<-release
		return nil
	})
	defer close(release)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	for range authenticatedStreamsPerConnection {
		stream, err := conn.NewStream(ctx, streamDesc, "/test.Service/Stream")
		if err != nil {
			t.Fatal(err)
		}
		frame := codec.Frame{1}
		if err := stream.SendMsg(&frame); err != nil {
			t.Fatal(err)
		}
	}
	deadline := time.Now().Add(10 * time.Second)
	for open.Load() < authenticatedStreamsPerConnection && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if got := open.Load(); got != authenticatedStreamsPerConnection {
		t.Fatalf("open streams = %d, want %d", got, authenticatedStreamsPerConnection)
	}
	extraCtx, extraCancel := context.WithTimeout(ctx, 500*time.Millisecond)
	defer extraCancel()
	if stream, err := conn.NewStream(extraCtx, streamDesc, "/test.Service/Stream"); err == nil {
		frame := codec.Frame{1}
		_ = stream.SendMsg(&frame)
		var reply codec.Frame
		_ = stream.RecvMsg(&reply)
	}
	if got := open.Load(); got != authenticatedStreamsPerConnection {
		t.Fatalf("stream %d was served: open streams = %d", authenticatedStreamsPerConnection+1, got)
	}
}

func TestBothServersRefuseHeaderListsOver16KiB(t *testing.T) {
	for name, limits := range map[string][]grpc.ServerOption{
		"authenticated": authenticatedServerOptions(newIdentityStreams(maxStreamsPerIdentity)),
		"anonymous":     anonymousServerOptions(),
	} {
		conn := startLimited(t, limits, func(_ any, stream grpc.ServerStream) error {
			var frame codec.Frame
			if err := stream.RecvMsg(&frame); err != nil {
				return err
			}
			return stream.SendMsg(&frame)
		})
		call := func(headerBytes int) error {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			ctx = metadata.AppendToOutgoingContext(ctx, "x-filler", strings.Repeat("a", headerBytes))
			stream, err := conn.NewStream(ctx, streamDesc, "/test.Service/Stream")
			if err != nil {
				return err
			}
			frame := codec.Frame{1}
			if err := stream.SendMsg(&frame); err != nil {
				return err
			}
			var reply codec.Frame
			return stream.RecvMsg(&reply)
		}
		if err := call(4 * 1024); err != nil {
			t.Fatalf("%s: a 4 KiB header list was refused: %v", name, err)
		}
		if err := call(maxHeaderListBytes + 1024); err == nil {
			t.Fatalf("%s: a header list over %d bytes was accepted", name, maxHeaderListBytes)
		}
	}
}

func TestStreamsOfTheRelayServicesTakeAtMostTheStreamMessageLimit(t *testing.T) {
	conn := startLimited(t, authenticatedServerOptions(newIdentityStreams(maxStreamsPerIdentity)), func(_ any, stream grpc.ServerStream) error {
		for {
			var frame codec.Frame
			if err := stream.RecvMsg(&frame); err != nil {
				return err
			}
			reply := codec.Frame{1}
			if err := stream.SendMsg(&reply); err != nil {
				return err
			}
		}
	})
	stream, err := conn.NewStream(context.Background(), streamDesc, "/relay.v1.TunnelBroker/OpenTunnel")
	if err != nil {
		t.Fatal(err)
	}
	frame := make(codec.Frame, 1<<20+512)
	if err := stream.SendMsg(&frame); err != nil {
		t.Fatal(err)
	}
	var reply codec.Frame
	if err := stream.RecvMsg(&reply); err != nil {
		t.Fatalf("a tunnel frame of 1 MiB with its fields was refused: %v", err)
	}
	large := make(codec.Frame, streamMessageBytes+1)
	if err := stream.SendMsg(&large); err != nil {
		t.Fatal(err)
	}
	if err := stream.RecvMsg(&reply); status.Code(err) != codes.ResourceExhausted {
		t.Fatalf("a message over %d bytes ended the stream with %v, want ResourceExhausted", streamMessageBytes, err)
	}
}

type contextStream struct {
	grpc.ServerStream
	ctx context.Context
}

func (s contextStream) Context() context.Context { return s.ctx }

func verifiedState(commonName string, serial int64) tls.ConnectionState {
	certificate := &x509.Certificate{Subject: pkix.Name{CommonName: commonName}, SerialNumber: big.NewInt(serial), Raw: []byte(commonName)}
	return tls.ConnectionState{PeerCertificates: []*x509.Certificate{certificate}, VerifiedChains: [][]*x509.Certificate{{certificate}}}
}

func TestIdentityStreamsRefusesStreamsBeyondTheCapOfOneCertificate(t *testing.T) {
	identities := newIdentityStreams(2)
	ctx := grpcpeer.NewContext(context.Background(), &grpcpeer.Peer{AuthInfo: credentials.TLSInfo{State: verifiedState("node-1", 42)}})
	stream := contextStream{ctx: ctx}
	info := &grpc.StreamServerInfo{FullMethod: "/relay.v1.TunnelBroker/OpenTunnel"}
	release := make(chan struct{})
	entered := make(chan struct{}, 2)
	results := make(chan error, 2)
	for range 2 {
		go func() {
			results <- identities.intercept(nil, stream, info, func(any, grpc.ServerStream) error {
				entered <- struct{}{}
				<-release
				return nil
			})
		}()
	}
	<-entered
	<-entered
	if err := identities.intercept(nil, stream, info, func(any, grpc.ServerStream) error { return nil }); status.Code(err) != codes.ResourceExhausted {
		t.Fatalf("third stream of one certificate = %v, want ResourceExhausted", err)
	}
	other := contextStream{ctx: grpcpeer.NewContext(context.Background(), &grpcpeer.Peer{AuthInfo: credentials.TLSInfo{State: verifiedState("node-2", 43)}})}
	if err := identities.intercept(nil, other, info, func(any, grpc.ServerStream) error { return nil }); err != nil {
		t.Fatalf("another certificate was refused: %v", err)
	}
	close(release)
	<-results
	<-results
	if err := identities.intercept(nil, stream, info, func(any, grpc.ServerStream) error { return nil }); err != nil {
		t.Fatalf("a stream after the others ended was refused: %v", err)
	}
}

func newAdmissionListener(revoked func(string) bool) *splitListener {
	return &splitListener{
		authenticated: &connQueue{}, anonymous: &connQueue{},
		handshakesBySource:    newSourceCounter(maxHandshakesPerIP),
		anonymousBySource:     newSourceCounter(maxAnonymousConnectionsPerIP),
		connectionsByIdentity: newSourceCounter(maxConnectionsPerIdentity),
		revoked:               revoked,
	}
}

func TestListenerRefusesRevokedCertificatesAndBoundsConnectionsPerCertificate(t *testing.T) {
	listener := newAdmissionListener(func(serial string) bool { return serial == "2a" })
	if _, _, admitted := listener.admit(verifiedState("node-1", 42), "192.0.2.1"); admitted {
		t.Fatal("a revoked certificate was admitted")
	}
	var releases []func()
	for range maxConnectionsPerIdentity {
		queue, release, admitted := listener.admit(verifiedState("node-2", 43), "192.0.2.1")
		if !admitted || queue != listener.authenticated {
			t.Fatal("a connection of a valid certificate was not admitted to the authenticated server")
		}
		releases = append(releases, release)
	}
	if _, _, admitted := listener.admit(verifiedState("node-2", 43), "192.0.2.1"); admitted {
		t.Fatalf("connection %d of one certificate was admitted", maxConnectionsPerIdentity+1)
	}
	releases[0]()
	releases[0]()
	if _, _, admitted := listener.admit(verifiedState("node-2", 43), "192.0.2.1"); !admitted {
		t.Fatal("a connection after one closed was refused")
	}
	if _, _, admitted := listener.admit(verifiedState("node-2", 43), "192.0.2.1"); admitted {
		t.Fatal("releasing one connection twice freed two slots")
	}
}

func TestListenerBoundsAnonymousConnectionsPerSource(t *testing.T) {
	listener := newAdmissionListener(nil)
	for range maxAnonymousConnectionsPerIP {
		if queue, _, admitted := listener.admit(tls.ConnectionState{}, "192.0.2.1"); !admitted || queue != listener.anonymous {
			t.Fatal("an anonymous connection was not admitted to the anonymous server")
		}
	}
	if _, _, admitted := listener.admit(tls.ConnectionState{}, "192.0.2.1"); admitted {
		t.Fatalf("anonymous connection %d of one source was admitted", maxAnonymousConnectionsPerIP+1)
	}
	if _, _, admitted := listener.admit(tls.ConnectionState{}, "192.0.2.2"); !admitted {
		t.Fatal("another source was refused")
	}
	if got := listener.anonymousOpen.Load(); got != maxAnonymousConnectionsPerIP+1 {
		t.Fatalf("anonymous connections counted = %d, want %d", got, maxAnonymousConnectionsPerIP+1)
	}
}
