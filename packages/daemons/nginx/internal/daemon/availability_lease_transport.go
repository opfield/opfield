package daemon

import (
	"context"
	"time"

	relayv1 "github.com/opfield/opfield/daemon-shared/relayv1"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// runForTarget watches one relay's lease gate views for the life of ctx, over
// one of the daemon's existing relay transports (the nginx daemon already
// dials every relay target for Secure Link tunnel lanes, and reuses one of
// those connections here instead of opening a new one). nginx daemons are
// observers only (A18-A20): they never vote, so this is the only lease RPC
// they use. Only one lane per relay target actually watches it; extra lanes
// to the same relay no-op.
func (c *availabilityLeaseCoordinator) runForTarget(ctx context.Context, conn *grpc.ClientConn, relayID string) {
	if relayID == "" || !c.claimWatch(relayID) {
		return
	}
	defer c.releaseWatch(relayID)
	client := relayv1.NewTunnelBrokerClient(conn)
	var denial leaseWatchDenial
	for ctx.Err() == nil {
		// Taken before the attempt: a sync that adds members while it runs, or right after its refusal was judged,
		// still wakes the wait below.
		membersAdded := c.membersAddedSignal()
		var failure error
		stream, err := client.WatchLeaseGates(ctx, &relayv1.LeaseGateWatchRequest{})
		if err != nil {
			failure = err
		} else {
			for {
				snapshot, recvErr := stream.Recv()
				if recvErr != nil {
					failure = recvErr
					break
				}
				denial = leaseWatchDenial{}
				c.gates.Apply(relayID, snapshot, time.Now())
				c.reconcileSockets()
			}
		}
		if ctx.Err() != nil {
			return
		}
		delay := availabilityLeaseReconnectDelay
		if status.Code(failure) == codes.PermissionDenied {
			delay = c.noteWatchDenied(&denial, relayID, failure, time.Now())
		} else {
			c.logf("availability lease gate watch to relay %s failed: %v", relayID, failure)
		}
		woken, ok := c.waitWatchRetry(ctx, delay, membersAdded)
		if !ok {
			return
		}
		if woken {
			denial = leaseWatchDenial{}
		}
	}
}

// leaseWatchDenial counts the refusals of one relay's gate watch in a row.
type leaseWatchDenial struct {
	count  int
	warned time.Time
}

// noteWatchDenied logs a refused gate watch and returns how long to wait
// before asking again. A relay admits the watch of a lease observer only, and
// a node is one when a lease-gated Secure Link member is on it. Without one the
// refusal is expected: logged at Debug, asked again rarely. A refusal while
// members are on this node keeps every one of them closed until the relay
// allows the watch (B1): retried every availabilityLeaseReconnectDelay, so the
// members open as soon as the relay admits the node, and warned about once per
// availabilityLeaseDeniedWarnEvery rather than at every retry. Lease-bound
// bindings stay closed throughout: reconcileSockets never opens one without a
// fresh, admitting view.
func (c *availabilityLeaseCoordinator) noteWatchDenied(denial *leaseWatchDenial, relayID string, err error, now time.Time) time.Duration {
	denial.count++
	if !c.hasLeaseMembers() {
		c.logf("availability lease gate watch to relay %s refused; no lease-gated Secure Link member is on this node: %v", relayID, err)
		return availabilityLeaseNoMemberDelay
	}
	if c.logger != nil && (denial.warned.IsZero() || now.Sub(denial.warned) >= availabilityLeaseDeniedWarnEvery) {
		denial.warned = now
		c.logger.Warn("availability lease gate watch denied by relay; lease-bound Secure Link members on it stay closed",
			"relay_instance_id", relayID, "error", err, "refusals_in_a_row", denial.count)
	} else {
		c.logf("availability lease gate watch to relay %s refused again (%d in a row): %v", relayID, denial.count, err)
	}
	return availabilityLeaseReconnectDelay
}

func (c *availabilityLeaseCoordinator) hasLeaseMembers() bool {
	return c.sockets != nil && len(c.sockets.leaseGatedBindings()) > 0
}

// noteSecureLinksSynced wakes the gate watches that wait after a refusal once
// lease-gated members are on this node: a member added to a node that was no
// observer is watched for at once, not after the long wait.
func (c *availabilityLeaseCoordinator) noteSecureLinksSynced() {
	if !c.hasLeaseMembers() {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.membersAdded != nil {
		close(c.membersAdded)
	}
	c.membersAdded = make(chan struct{})
}

// membersAddedSignal returns the channel the next sync that leaves lease
// members on this node closes.
func (c *availabilityLeaseCoordinator) membersAddedSignal() <-chan struct{} {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.membersAdded
}

// waitWatchRetry waits delay, or less when membersAdded closes meanwhile
// (woken). ok is false once ctx ended.
func (c *availabilityLeaseCoordinator) waitWatchRetry(ctx context.Context, delay time.Duration, membersAdded <-chan struct{}) (woken, ok bool) {
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false, false
	case <-timer.C:
		return false, true
	case <-membersAdded:
		return true, true
	}
}

func (c *availabilityLeaseCoordinator) claimWatch(relayID string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.watched[relayID] {
		return false
	}
	c.watched[relayID] = true
	return true
}

func (c *availabilityLeaseCoordinator) releaseWatch(relayID string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.watched, relayID)
}
