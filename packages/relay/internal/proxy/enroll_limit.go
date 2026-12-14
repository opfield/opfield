package proxy

import (
	"context"
	"net"
	"net/netip"
	"slices"
	"sync"
	"time"

	grpcpeer "google.golang.org/grpc/peer"
)

// An enrollment is anonymous until Opfield checks its token, and every one the
// relay forwards costs Opfield a token check. Each source address (an IPv6
// one by its /64) gets a token bucket, as Opfield keeps for direct
// enrollments: a burst for a batch of nodes installed at once, then a steady
// rate. A refused enrollment never reaches Opfield.
const (
	EnrollmentBurst           = 60
	EnrollmentRefillPerSecond = 1
	// EnrollmentSourcesMax bounds the sources tracked at once; the least
	// recently seen is forgotten first.
	EnrollmentSourcesMax = 10_000
)

type enrollmentBucket struct {
	tokens    float64
	updatedAt time.Time
	// seen orders the buckets for forgetting the least recently seen.
	seen uint64
}

type enrollmentLimiter struct {
	mu      sync.Mutex
	buckets map[string]*enrollmentBucket
	burst   float64
	refill  float64
	max     int
	clock   uint64
	now     func() time.Time
}

func newEnrollmentLimiter() *enrollmentLimiter {
	return &enrollmentLimiter{
		buckets: map[string]*enrollmentBucket{},
		burst:   EnrollmentBurst,
		refill:  EnrollmentRefillPerSecond,
		max:     EnrollmentSourcesMax,
		now:     time.Now,
	}
}

// take takes one enrollment of source; false when its bucket is empty.
func (l *enrollmentLimiter) take(source string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	l.clock++
	bucket, ok := l.buckets[source]
	if !ok {
		if len(l.buckets) >= l.max {
			l.forgetOldest()
		}
		bucket = &enrollmentBucket{tokens: l.burst, updatedAt: now}
		l.buckets[source] = bucket
	} else {
		elapsed := now.Sub(bucket.updatedAt).Seconds()
		if elapsed > 0 {
			bucket.tokens = min(l.burst, bucket.tokens+elapsed*l.refill)
		}
		bucket.updatedAt = now
	}
	bucket.seen = l.clock
	if bucket.tokens < 1 {
		return false
	}
	bucket.tokens--
	return true
}

// forgetOldest drops the least recently seen tenth of the buckets at once, so
// a full map is sorted once per tenth of new sources, not scanned for each.
func (l *enrollmentLimiter) forgetOldest() {
	seen := make([]uint64, 0, len(l.buckets))
	for _, bucket := range l.buckets {
		seen = append(seen, bucket.seen)
	}
	slices.Sort(seen)
	cut := seen[min(len(seen), max(1, l.max/10))-1]
	for source, bucket := range l.buckets {
		if bucket.seen <= cut {
			delete(l.buckets, source)
		}
	}
}

// enrollmentSource names the caller's address for the limiter: an IPv4 address
// as it is, an IPv6 address by its /64, "unknown" without an address.
func enrollmentSource(ctx context.Context) string {
	caller, ok := grpcpeer.FromContext(ctx)
	if !ok || caller.Addr == nil {
		return "unknown"
	}
	host := caller.Addr.String()
	if split, _, err := net.SplitHostPort(host); err == nil {
		host = split
	}
	address, err := netip.ParseAddr(host)
	if err != nil {
		return host
	}
	address = address.Unmap().WithZone("")
	if address.Is4() {
		return address.String()
	}
	prefix, err := address.Prefix(64)
	if err != nil {
		return address.String()
	}
	return prefix.String()
}
