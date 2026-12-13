package proxy

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"io"
	"math/big"
	"net"
	"sync/atomic"
	"testing"
	"time"

	"github.com/opfield/opfield/relay/internal/codec"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials"
	"google.golang.org/grpc/status"
	"google.golang.org/grpc/test/bufconn"
)

const (
	commandStream     = "/opfield.v1.NodeControl/CommandStream"
	migrationTransfer = "/opfield.v1.MigrationTransfer/Transfer"
)

func issue(t *testing.T, template *x509.Certificate, parent *x509.Certificate, parentKey *ecdsa.PrivateKey) (*x509.Certificate, *ecdsa.PrivateKey) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	if parent == nil {
		parent, parentKey = template, key
	}
	raw, err := x509.CreateCertificate(rand.Reader, template, parent, &key.PublicKey, parentKey)
	if err != nil {
		t.Fatal(err)
	}
	certificate, err := x509.ParseCertificate(raw)
	if err != nil {
		t.Fatal(err)
	}
	return certificate, key
}

// relayFront serves the proxy the way the relay port does: TLS that verifies
// a client certificate if one is given, and the server message limit.
func relayFront(t *testing.T, handler *Handler) func(withCertificate bool) *grpc.ClientConn {
	t.Helper()
	notAfter := time.Now().Add(time.Hour)
	ca, caKey := issue(t, &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "test-ca"}, NotBefore: time.Now().Add(-time.Hour), NotAfter: notAfter,
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign}, nil, nil)
	serverCertificate, serverKey := issue(t, &x509.Certificate{SerialNumber: big.NewInt(2), Subject: pkix.Name{CommonName: "relay"}, DNSNames: []string{"relay"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: notAfter, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}, ca, caKey)
	clientCertificate, clientKey := issue(t, &x509.Certificate{SerialNumber: big.NewInt(42), Subject: pkix.Name{CommonName: "node-1"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: notAfter, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}}, ca, caKey)
	pool := x509.NewCertPool()
	pool.AddCert(ca)
	serverTLS := &tls.Config{
		Certificates: []tls.Certificate{{Certificate: [][]byte{serverCertificate.Raw}, PrivateKey: serverKey}},
		ClientAuth:   tls.VerifyClientCertIfGiven, ClientCAs: pool, MinVersion: tls.VersionTLS13,
	}
	listener := bufconn.Listen(4 << 20)
	server := grpc.NewServer(grpc.Creds(credentials.NewTLS(serverTLS)), grpc.ForceServerCodecV2(codec.ServerCodec{}),
		grpc.MaxRecvMsgSize(16<<20), grpc.UnknownServiceHandler(handler.Handle))
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { server.Stop(); _ = listener.Close() })
	return func(withCertificate bool) *grpc.ClientConn {
		clientTLS := &tls.Config{RootCAs: pool, ServerName: "relay", MinVersion: tls.VersionTLS13}
		if withCertificate {
			clientTLS.Certificates = []tls.Certificate{{Certificate: [][]byte{clientCertificate.Raw}, PrivateKey: clientKey}}
		}
		conn, err := grpc.NewClient("passthrough:///relay",
			grpc.WithContextDialer(func(context.Context, string) (net.Conn, error) { return listener.Dial() }),
			grpc.WithTransportCredentials(credentials.NewTLS(clientTLS)),
			grpc.WithDefaultCallOptions(grpc.ForceCodec(codec.Codec{}), grpc.MaxCallSendMsgSize(64<<20)))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = conn.Close() })
		return conn
	}
}

// countingUpstream counts the streams and messages Opfield receives. When
// answer is set it answers the first message, then every later one with the
// low byte of its size.
func countingUpstream(t *testing.T, answer bool) (*Handler, *atomic.Int64, *atomic.Int64) {
	t.Helper()
	var streams, messages atomic.Int64
	conn, stop := startUpstream(t, func(_ any, stream grpc.ServerStream) error {
		streams.Add(1)
		for {
			var frame codec.Frame
			if err := stream.RecvMsg(&frame); err != nil {
				if err == io.EOF {
					return nil
				}
				return err
			}
			messages.Add(1)
			if !answer {
				continue
			}
			reply := codec.Frame{byte(len(frame))}
			if err := stream.SendMsg(&reply); err != nil {
				return err
			}
		}
	})
	t.Cleanup(stop)
	return New(conn, func() (*grpc.ClientConn, error) { return conn, nil }), &streams, &messages
}

func openStream(t *testing.T, conn *grpc.ClientConn, method string) (grpc.ClientStream, context.CancelFunc) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	stream, err := conn.NewStream(ctx, &grpc.StreamDesc{ServerStreams: true, ClientStreams: true}, method)
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	return stream, cancel
}

func TestProxyDialsOpfieldOnlyForAFirstMessageWithinItsLimit(t *testing.T) {
	handler, streams, _ := countingUpstream(t, true)
	conn := relayFront(t, handler)(true)
	stream, cancel := openStream(t, conn, commandStream)
	defer cancel()
	oversized := make(codec.Frame, FirstMessageBytes+1)
	if err := stream.SendMsg(&oversized); err != nil {
		t.Fatal(err)
	}
	var reply codec.Frame
	if err := stream.RecvMsg(&reply); status.Code(err) != codes.ResourceExhausted {
		t.Fatalf("a first message over %d bytes ended the stream with %v, want ResourceExhausted", FirstMessageBytes, err)
	}
	if got := streams.Load(); got != 0 {
		t.Fatalf("Opfield got %d streams for a refused first message", got)
	}
}

func TestProxyTakesLargeMessagesOnlyOnTheCommandStreamAfterOpfieldAnswered(t *testing.T) {
	handler, _, _ := countingUpstream(t, true)
	conn := relayFront(t, handler)(true)
	large := make(codec.Frame, 3<<20)

	command, cancel := openStream(t, conn, commandStream)
	defer cancel()
	register := codec.Frame{1, 2, 3}
	if err := command.SendMsg(&register); err != nil {
		t.Fatal(err)
	}
	var reply codec.Frame
	if err := command.RecvMsg(&reply); err != nil {
		t.Fatalf("Opfield's answer to the first message did not arrive: %v", err)
	}
	if err := command.SendMsg(&large); err != nil {
		t.Fatal(err)
	}
	if err := command.RecvMsg(&reply); err != nil || len(reply) != 1 || reply[0] != byte(len(large)) {
		t.Fatalf("a 3 MiB message on the command stream after the answer = %v %v", reply, err)
	}

	transfer, cancelTransfer := openStream(t, conn, migrationTransfer)
	defer cancelTransfer()
	hello := codec.Frame{1}
	if err := transfer.SendMsg(&hello); err != nil {
		t.Fatal(err)
	}
	if err := transfer.RecvMsg(&reply); err != nil {
		t.Fatal(err)
	}
	chunk := make(codec.Frame, 1<<20+256)
	if err := transfer.SendMsg(&chunk); err != nil {
		t.Fatal(err)
	}
	if err := transfer.RecvMsg(&reply); err != nil {
		t.Fatalf("a migration chunk of 1 MiB with its fields was refused: %v", err)
	}
	if err := transfer.SendMsg(&large); err != nil {
		t.Fatal(err)
	}
	if err := transfer.RecvMsg(&reply); status.Code(err) != codes.ResourceExhausted {
		t.Fatalf("a 3 MiB message on another stream ended it with %v, want ResourceExhausted", err)
	}
}

func TestProxyReadsNothingAfterTheRegistrationUntilOpfieldAnswers(t *testing.T) {
	handler, _, messages := countingUpstream(t, false)
	conn := relayFront(t, handler)(true)
	command, cancel := openStream(t, conn, commandStream)
	defer cancel()
	register := codec.Frame{1}
	if err := command.SendMsg(&register); err != nil {
		t.Fatal(err)
	}
	next := make(codec.Frame, 3<<20)
	go func() { _ = command.SendMsg(&next) }()
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) && messages.Load() == 0 {
		time.Sleep(10 * time.Millisecond)
	}
	time.Sleep(300 * time.Millisecond)
	if got := messages.Load(); got != 1 {
		t.Fatalf("Opfield got %d messages before it answered, want only the registration", got)
	}
}

// blockingStream is a client without a certificate that never sends.
type blockingStream struct {
	*downstreamStream
	release chan struct{}
}

func (s *blockingStream) RecvMsg(any) error {
	select {
	case <-s.release:
		return io.EOF
	case <-s.ctx.Done():
		return s.ctx.Err()
	}
}

func TestProxyEndsAnEnrollmentWhoseFirstMessageDoesNotArriveInTime(t *testing.T) {
	previous := firstMessageTimeout
	firstMessageTimeout = 100 * time.Millisecond
	t.Cleanup(func() { firstMessageTimeout = previous })
	handler, streams, _ := countingUpstream(t, true)
	stream := &blockingStream{downstreamStream: downstreamFor("/opfield.v1.NodeEnrollment/Enroll", nil, context.Background(), false), release: make(chan struct{})}
	defer close(stream.release)
	started := time.Now()
	if err := handler.Handle(nil, stream); status.Code(err) != codes.DeadlineExceeded {
		t.Fatalf("a silent enrollment ended with %v, want DeadlineExceeded", err)
	}
	if elapsed := time.Since(started); elapsed > 5*time.Second {
		t.Fatalf("the silent enrollment was held %s", elapsed)
	}
	if got := streams.Load(); got != 0 {
		t.Fatalf("Opfield got %d streams for a client that sent nothing", got)
	}
}
