package server

import (
	"log/slog"
	"sync"
	"sync/atomic"
	"time"

	"github.com/opfield/opfield/relay/internal/peer"
	"github.com/opfield/opfield/relay/internal/recvlimit"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/keepalive"
	"google.golang.org/grpc/status"
)

// Limits of the relay port. What one peer may make the relay hold is bounded
// by the size of a message it may declare, by how many streams it may keep
// open, and by how many connections it may keep.
const (
	// maxHeaderListBytes bounds the decoded headers of one stream on both
	// servers; gRPC's default is 16 MiB, which a few KiB of HPACK references
	// can stand for. Daemons and Opfield send a few hundred bytes.
	maxHeaderListBytes = 16 * 1024
	// serverMessageBytes is what every unary message to the relay's own
	// services may declare: Opfield sends policy snapshots of at most 16 MiB
	// (its relay client's send limit), and nothing else is near that.
	serverMessageBytes = 16 * 1024 * 1024
	// streamMessageBytes bounds a message on a stream of the relay's own
	// services (tunnel and lease frames of at most 1 MiB with their headers)
	// and the first message of every proxied stream (see proxy.Handle).
	streamMessageBytes = 2 * 1024 * 1024
	// authenticatedStreamsPerConnection bounds the streams of one connection
	// from a verified peer. Every tunnel is a stream, and one connection of
	// Opfield or one lane of a daemon carries the tunnels of many endpoints
	// (256 sessions each by default), so the cap stays above that peak.
	authenticatedStreamsPerConnection = 1024
	// maxStreamsPerIdentity bounds the streams one certificate may hold open
	// across all its connections.
	maxStreamsPerIdentity = 8192
	// maxConnectionsPerIdentity bounds the connections one certificate may
	// hold: a daemon keeps its control session and up to 16 lanes per relay.
	maxConnectionsPerIdentity = 64
	// anonymousConnectionTimeout bounds how long a client without a
	// certificate may take to send the HTTP/2 preface, and the first message
	// of its enrollment call (proxy.FirstMessageTimeout).
	anonymousConnectionTimeout = 10 * time.Second
	// anonymousConnectionIdle and anonymousConnectionAge bound how long a
	// client without a certificate keeps a connection: enrollment is one call.
	anonymousConnectionIdle      = 30 * time.Second
	anonymousConnectionAge       = 2 * time.Minute
	anonymousConnectionAgeGrace  = 10 * time.Second
	maxAnonymousConnectionsPerIP = 32
	// maxHandshakes and maxHandshakesPerIP bound the TLS handshakes in
	// progress. A handshake of a daemon takes milliseconds; one that is held
	// open until its timeout takes a slot for at most tlsHandshakeTimeout.
	maxHandshakes      = 1024
	maxHandshakesPerIP = 64
)

// peerServerOptions are the limits both servers of the relay port share.
func peerServerOptions() []grpc.ServerOption {
	return []grpc.ServerOption{grpc.MaxHeaderListSize(maxHeaderListBytes)}
}

// authenticatedServerOptions are the limits of the server for clients with a
// verified certificate.
func authenticatedServerOptions(identities *identityStreams) []grpc.ServerOption {
	return []grpc.ServerOption{
		grpc.MaxRecvMsgSize(serverMessageBytes),
		grpc.MaxConcurrentStreams(authenticatedStreamsPerConnection),
		grpc.ChainStreamInterceptor(identities.intercept, streamLimitInterceptor),
	}
}

// anonymousServerOptions are the limits of the server for clients without a
// certificate. They come after the shared options and replace their
// keepalive parameters.
func anonymousServerOptions() []grpc.ServerOption {
	return []grpc.ServerOption{
		grpc.MaxRecvMsgSize(anonymousMessageBytes),
		grpc.MaxConcurrentStreams(anonymousStreamsPerConnection),
		grpc.ConnectionTimeout(anonymousConnectionTimeout),
		grpc.KeepaliveParams(keepalive.ServerParameters{
			Time: peerPingInterval, Timeout: peerPingTimeout,
			MaxConnectionIdle: anonymousConnectionIdle, MaxConnectionAge: anonymousConnectionAge,
			MaxConnectionAgeGrace: anonymousConnectionAgeGrace,
		}),
	}
}

var unenforceableLimitLogged atomic.Bool

// streamLimitInterceptor narrows the receive limit of every stream on the
// authenticated server to streamMessageBytes before its first message; the
// proxy raises it for the streams that carry large messages.
func streamLimitInterceptor(srv any, stream grpc.ServerStream, info *grpc.StreamServerInfo, handler grpc.StreamHandler) error {
	if !recvlimit.Set(stream, streamMessageBytes) && unenforceableLimitLogged.CompareAndSwap(false, true) {
		slog.Error("relay stream receive limit cannot be applied; streams keep the server limit", "method", info.FullMethod)
	}
	return handler(srv, stream)
}

// identityStreams counts the open streams of each verified certificate.
type identityStreams struct {
	limit  int64
	mu     sync.Mutex
	counts map[string]int64
}

func newIdentityStreams(limit int64) *identityStreams {
	return &identityStreams{limit: limit, counts: map[string]int64{}}
}

func (s *identityStreams) intercept(srv any, stream grpc.ServerStream, info *grpc.StreamServerInfo, handler grpc.StreamHandler) error {
	identity, ok := peer.FromContext(stream.Context())
	if !ok {
		// Revoked: every handler refuses it itself (the proxy still serves
		// enrollment).
		return handler(srv, stream)
	}
	key := identityKey(identity)
	if !s.acquire(key) {
		return status.Error(codes.ResourceExhausted, "too many open streams for this certificate")
	}
	defer s.release(key)
	return handler(srv, stream)
}

func (s *identityStreams) acquire(key string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.counts[key] >= s.limit {
		return false
	}
	s.counts[key]++
	return true
}

func (s *identityStreams) release(key string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.counts[key]--; s.counts[key] <= 0 {
		delete(s.counts, key)
	}
}

func identityKey(identity peer.Identity) string {
	return identity.SubjectID + "/" + identity.CertificateSerial
}

// sourceCounter bounds a count per key (a remote address or a certificate).
type sourceCounter struct {
	limit  int
	mu     sync.Mutex
	counts map[string]int
}

func newSourceCounter(limit int) *sourceCounter {
	return &sourceCounter{limit: limit, counts: map[string]int{}}
}

func (c *sourceCounter) acquire(key string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.counts[key] >= c.limit {
		return false
	}
	c.counts[key]++
	return true
}

func (c *sourceCounter) release(key string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.counts[key]--; c.counts[key] <= 0 {
		delete(c.counts, key)
	}
}

// releaseOnce returns a function that releases key once.
func (c *sourceCounter) releaseOnce(key string) func() {
	var once sync.Once
	return func() { once.Do(func() { c.release(key) }) }
}
