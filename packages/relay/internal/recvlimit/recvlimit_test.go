package recvlimit

import (
	"context"
	"net"
	"testing"

	"github.com/opfield/opfield/relay/internal/codec"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/status"
	"google.golang.org/grpc/test/bufconn"
)

// startServer serves streams that set their receive limit to limit, then
// answer every message with its size until a receive fails.
func startServer(t *testing.T, limit int) (*grpc.ClientConn, chan bool) {
	t.Helper()
	applied := make(chan bool, 1)
	listener := bufconn.Listen(1 << 20)
	server := grpc.NewServer(grpc.ForceServerCodecV2(codec.ServerCodec{}), grpc.UnknownServiceHandler(func(_ any, stream grpc.ServerStream) error {
		applied <- Set(stream, limit)
		for {
			var frame codec.Frame
			if err := stream.RecvMsg(&frame); err != nil {
				return err
			}
			reply := codec.Frame{byte(len(frame))}
			if err := stream.SendMsg(&reply); err != nil {
				return err
			}
		}
	}))
	go func() { _ = server.Serve(listener) }()
	conn, err := grpc.NewClient("passthrough:///test",
		grpc.WithContextDialer(func(context.Context, string) (net.Conn, error) { return listener.Dial() }),
		grpc.WithTransportCredentials(insecure.NewCredentials()), grpc.WithDefaultCallOptions(grpc.ForceCodec(codec.Codec{})))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close(); server.Stop(); _ = listener.Close() })
	return conn, applied
}

func TestSetBoundsTheMessagesOfOneServerStream(t *testing.T) {
	conn, applied := startServer(t, 100)
	stream, err := conn.NewStream(context.Background(), &grpc.StreamDesc{ServerStreams: true, ClientStreams: true}, "/test.Service/Stream")
	if err != nil {
		t.Fatal(err)
	}
	small := make(codec.Frame, 100)
	if err := stream.SendMsg(&small); err != nil {
		t.Fatal(err)
	}
	if !<-applied {
		t.Fatal("the limit of a grpc-go server stream could not be set")
	}
	var reply codec.Frame
	if err := stream.RecvMsg(&reply); err != nil || len(reply) != 1 || reply[0] != 100 {
		t.Fatalf("a message at the limit was not received: %v %v", reply, err)
	}
	large := make(codec.Frame, 101)
	if err := stream.SendMsg(&large); err != nil {
		t.Fatal(err)
	}
	if err := stream.RecvMsg(&reply); status.Code(err) != codes.ResourceExhausted {
		t.Fatalf("a message over the limit ended the stream with %v, want ResourceExhausted", err)
	}
}

type otherStream struct{ grpc.ServerStream }

func TestSetRefusesStreamsThatAreNotGrpcServerStreams(t *testing.T) {
	if Set(otherStream{}, 1) || Set(&otherStream{}, 1) || Set(nil, 1) {
		t.Fatal("Set changed a stream that is not grpc-go's server stream")
	}
	if _, ok := Get(&otherStream{}); ok {
		t.Fatal("Get read a stream that is not grpc-go's server stream")
	}
}
