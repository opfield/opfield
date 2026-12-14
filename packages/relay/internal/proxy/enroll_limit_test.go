package proxy

import (
	"context"
	"fmt"
	"net"
	"sync/atomic"
	"testing"
	"time"

	"github.com/opfield/opfield/relay/internal/codec"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	grpcpeer "google.golang.org/grpc/peer"
	"google.golang.org/grpc/status"
)

func TestEnrollmentLimiterAllowsABurstThenOnePerSecond(t *testing.T) {
	now := time.Unix(0, 0)
	limiter := newEnrollmentLimiter()
	limiter.now = func() time.Time { return now }
	for index := 0; index < EnrollmentBurst; index++ {
		if !limiter.take("198.51.100.7") {
			t.Fatalf("enrollment %d of the burst was refused", index+1)
		}
	}
	if limiter.take("198.51.100.7") {
		t.Fatal("an enrollment past the burst was let through")
	}
	if !limiter.take("198.51.100.8") {
		t.Fatal("another source was refused")
	}
	now = now.Add(time.Second)
	if !limiter.take("198.51.100.7") || limiter.take("198.51.100.7") {
		t.Fatal("the bucket did not refill by one enrollment a second")
	}
	now = now.Add(time.Hour)
	for index := 0; index < EnrollmentBurst; index++ {
		limiter.take("198.51.100.7")
	}
	if limiter.take("198.51.100.7") {
		t.Fatal("the bucket refilled past the burst")
	}
}

func TestEnrollmentLimiterTracksABoundedNumberOfSources(t *testing.T) {
	limiter := newEnrollmentLimiter()
	limiter.burst = 1
	limiter.max = 100
	limiter.take("first")
	for index := 0; index < 1000; index++ {
		limiter.take(fmt.Sprintf("source-%d", index))
		if len(limiter.buckets) > limiter.max {
			t.Fatalf("tracked %d sources, more than %d", len(limiter.buckets), limiter.max)
		}
	}
	// The first source was forgotten and starts with a full bucket again.
	if !limiter.take("first") {
		t.Fatal("the least recently seen source was not forgotten")
	}
}

func TestEnrollmentSourceNamesTheCallerAddress(t *testing.T) {
	cases := map[string]net.Addr{
		"198.51.100.7":      &net.TCPAddr{IP: net.ParseIP("198.51.100.7"), Port: 40000},
		"203.0.113.9":       &net.TCPAddr{IP: net.ParseIP("::ffff:203.0.113.9"), Port: 40000},
		"2001:db8:1:2::/64": &net.TCPAddr{IP: net.ParseIP("2001:db8:1:2:ffff::1"), Port: 40000},
	}
	for want, addr := range cases {
		ctx := grpcpeer.NewContext(context.Background(), &grpcpeer.Peer{Addr: addr})
		if got := enrollmentSource(ctx); got != want {
			t.Fatalf("source of %v = %q, want %q", addr, got, want)
		}
	}
	if got := enrollmentSource(context.Background()); got != "unknown" {
		t.Fatalf("source without a peer = %q", got)
	}
}

func TestProxyRefusesEnrollmentsPastTheSourceBudgetBeforeOpfield(t *testing.T) {
	var calls atomic.Int32
	conn, stop := startUpstream(t, func(_ any, stream grpc.ServerStream) error {
		calls.Add(1)
		var frame codec.Frame
		for {
			if err := stream.RecvMsg(&frame); err != nil {
				break
			}
		}
		return stream.SendMsg(&codec.Frame{1})
	})
	defer stop()
	handler := New(conn, func() (*grpc.ClientConn, error) { return conn, nil })
	enroll := func(ip string) error {
		stream := downstreamFor("/opfield.v1.NodeEnrollment/Enroll", []codec.Frame{{1}}, context.Background(), false)
		stream.ctx = grpcpeer.NewContext(stream.ctx, &grpcpeer.Peer{Addr: &net.TCPAddr{IP: net.ParseIP(ip), Port: 40000}})
		return handler.Handle(nil, stream)
	}
	for index := 0; index < EnrollmentBurst; index++ {
		if err := enroll("198.51.100.7"); err != nil {
			t.Fatalf("enrollment %d: %v", index+1, err)
		}
	}
	if code := status.Code(enroll("198.51.100.7")); code != codes.ResourceExhausted {
		t.Fatalf("enrollment past the burst status = %v, want ResourceExhausted", code)
	}
	if got := calls.Load(); got != EnrollmentBurst {
		t.Fatalf("Opfield received %d enrollments, want %d", got, EnrollmentBurst)
	}
	if err := enroll("198.51.100.8"); err != nil {
		t.Fatalf("another source was refused: %v", err)
	}
}
