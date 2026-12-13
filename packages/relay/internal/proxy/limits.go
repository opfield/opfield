package proxy

import (
	"io"
	"log/slog"
	"sync/atomic"
	"time"

	"github.com/opfield/opfield/relay/internal/codec"
	"github.com/opfield/opfield/relay/internal/recvlimit"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

const (
	// LargeMessageBytes is the most a daemon's command stream may carry in
	// one message (command results with file reads), and only after Opfield
	// answered its registration.
	LargeMessageBytes = 512 * 1024 * 1024
	// FirstMessageBytes bounds the first message of every proxied stream:
	// a registration, an enrollment or a hello is a few KiB.
	FirstMessageBytes = 1024 * 1024
	// StreamMessageBytes bounds every later message of the other proxied
	// streams: migration chunks of 1 MiB with their fields, log entries.
	StreamMessageBytes = 2 * 1024 * 1024
	// FirstMessageTimeout bounds how long a client without a certificate may
	// take to send its first message before Opfield is dialed for it.
	FirstMessageTimeout = 10 * time.Second

	commandStreamMethod = "NodeControl/CommandStream"
)

// largeMessageMethod reports the command stream, the one proxied method whose
// messages may exceed StreamMessageBytes.
func largeMessageMethod(method string) bool {
	return method == opfieldPackagePrefix+commandStreamMethod || method == legacyPackagePrefix+commandStreamMethod
}

var unenforceableLimitLogged atomic.Bool

// firstMessageTimeout is FirstMessageTimeout; tests shorten it.
var firstMessageTimeout = FirstMessageTimeout

// setReceiveLimit sets what the next message on stream may declare.
func setReceiveLimit(stream grpc.ServerStream, limit int) {
	if !recvlimit.Set(stream, limit) && unenforceableLimitLogged.CompareAndSwap(false, true) {
		slog.Error("relay proxy cannot set the receive limit of a stream; it keeps the server limit")
	}
}

// lowerReceiveLimit lowers what the next message on stream may declare, and
// never raises it (a client without a certificate has a smaller server limit).
func lowerReceiveLimit(stream grpc.ServerStream, limit int) {
	if current, ok := recvlimit.Get(stream); ok && current <= limit {
		return
	}
	setReceiveLimit(stream, limit)
}

// receiveFirst reads the first message of a proxied stream within
// FirstMessageBytes. A client without a certificate has FirstMessageTimeout
// for it. A nil frame means the client closed its side without a message.
func receiveFirst(stream grpc.ServerStream, authenticated bool) (*codec.Frame, error) {
	lowerReceiveLimit(stream, FirstMessageBytes)
	type result struct {
		frame *codec.Frame
		err   error
	}
	received := make(chan result, 1)
	receive := func() {
		var frame codec.Frame
		if err := stream.RecvMsg(&frame); err != nil {
			if err == io.EOF {
				received <- result{}
				return
			}
			received <- result{err: err}
			return
		}
		received <- result{frame: &frame}
	}
	if authenticated {
		receive()
		outcome := <-received
		return outcome.frame, outcome.err
	}
	// Returning ends the stream, which ends the receive below as well.
	go receive()
	timer := time.NewTimer(firstMessageTimeout)
	defer timer.Stop()
	select {
	case outcome := <-received:
		return outcome.frame, outcome.err
	case <-timer.C:
		return nil, status.Error(codes.DeadlineExceeded, "first message not received in time")
	case <-stream.Context().Done():
		return nil, status.FromContextError(stream.Context().Err()).Err()
	}
}
