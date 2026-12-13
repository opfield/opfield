package connector

import (
	"context"
	"net"
	"testing"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials"
	"google.golang.org/grpc/status"
)

// rawCodec sends and receives messages as plain bytes.
type rawCodec struct{}

func (rawCodec) Marshal(v any) ([]byte, error) { return *(v.(*[]byte)), nil }
func (rawCodec) Unmarshal(data []byte, v any) error {
	*(v.(*[]byte)) = append([]byte(nil), data...)
	return nil
}
func (rawCodec) Name() string { return "raw-lane-test" }

// A relay lane takes tunnel frames and lease messages, not the control
// session's 512 MiB: a message above LaneMaxReceiveBytes is refused, one
// below it arrives.
func TestLaneRefusesAMessageAboveTheLaneCap(t *testing.T) {
	serverTLS, clientTLS := laneTestTLS(t)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server := grpc.NewServer(
		grpc.Creds(credentials.NewTLS(serverTLS)),
		grpc.ForceServerCodec(rawCodec{}),
		grpc.MaxSendMsgSize(64<<20),
		grpc.UnknownServiceHandler(func(_ any, stream grpc.ServerStream) error {
			var size []byte
			if err := stream.RecvMsg(&size); err != nil {
				return err
			}
			message := make([]byte, int(size[0])<<20+1)
			return stream.SendMsg(&message)
		}),
	)
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(server.Stop)

	conn, err := grpc.NewClient(listener.Addr().String(), LaneDialOptions(clientTLS)...)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	receive := func(mebibytes byte) error {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		stream, err := conn.NewStream(ctx, &grpc.StreamDesc{ServerStreams: true, ClientStreams: true}, "/lane.Test/Send", grpc.ForceCodec(rawCodec{}))
		if err != nil {
			return err
		}
		request := []byte{mebibytes}
		if err := stream.SendMsg(&request); err != nil {
			return err
		}
		var message []byte
		return stream.RecvMsg(&message)
	}
	if err := receive(1); err != nil {
		t.Fatalf("a 1 MiB message was refused: %v", err)
	}
	err = receive(LaneMaxReceiveBytes >> 20)
	if status.Code(err) != codes.ResourceExhausted {
		t.Fatalf("a message above the lane cap: %v, want ResourceExhausted", err)
	}
}
