package lease

import (
	"sort"

	relayv1 "github.com/opfield/opfield/daemon-shared/relayv1"
	"github.com/opfield/opfield/relay/internal/policy"
	"google.golang.org/protobuf/proto"
)

// Bounds of what one client may ask of the lease streams.
const (
	// maxWatchPolicies bounds the policy ids of one WatchLeaseGates request.
	maxWatchPolicies = 1024
	// maxWatchSlots bounds the slots of one policy a gate view lists.
	maxWatchSlots = 1024
	// maxFrameBlocks and maxFrameKeyRotations bound what the relay adopts
	// from one coordination frame; the rest is still routed. Its own policy
	// carries every block it needs.
	maxFrameBlocks       = 1024
	maxFrameKeyRotations = 256
)

// policyObservers lists, per client id, the lease policies the relay's policy
// binds to a route that client is the source of, or to an endpoint it serves:
// nginx and Docker daemons watch the gates of those policies (A18) without
// being manifest members.
func policyObservers(snapshot *policy.Snapshot) map[string]map[string]bool {
	observers := map[string]map[string]bool{}
	add := func(clientID, policyID string) {
		if clientID == "" || policyID == "" {
			return
		}
		if observers[clientID] == nil {
			observers[clientID] = map[string]bool{}
		}
		observers[clientID][policyID] = true
	}
	if snapshot == nil {
		return observers
	}
	for _, route := range snapshot.Routes {
		add(route.GetSourceId(), route.GetLeasePolicyId())
	}
	for _, route := range snapshot.RouteAssignments {
		add(route.GetSourceId(), route.GetLeasePolicyId())
	}
	for _, endpoint := range snapshot.Endpoints {
		add(endpoint.GetSubjectId(), endpoint.GetLeasePolicyId())
	}
	for _, endpoint := range snapshot.EndpointAssignments {
		add(endpoint.GetSubjectId(), endpoint.GetLeasePolicyId())
	}
	return observers
}

// watchablePolicies lists the policies whose gates clientID may watch: those
// whose manifest names it, and those it observes.
func (c *Coordinator) watchablePolicies(clientID string) map[string]bool {
	allowed := c.view.namingPolicies(clientID)
	c.mu.Lock()
	for policyID := range c.observers[clientID] {
		allowed[policyID] = true
	}
	c.mu.Unlock()
	return allowed
}

// watchedPolicies is what one WatchLeaseGates tick lists: the requested ids
// the client may watch, once each, or all it may watch when none is named.
func watchedPolicies(requested []string, allowed map[string]bool) []string {
	ids := make([]string, 0, len(allowed))
	if len(requested) == 0 {
		for id := range allowed {
			ids = append(ids, id)
		}
	} else {
		seen := make(map[string]bool, len(requested))
		for _, id := range requested {
			if allowed[id] && !seen[id] {
				seen[id] = true
				ids = append(ids, id)
			}
		}
	}
	sort.Strings(ids)
	return ids
}

// frameBatch decodes the blocks and rotation links a coordination frame
// carries, within maxFrameBlocks and maxFrameKeyRotations.
func frameBatch(frame *relayv1.CoordinationFrame) ([]*relayv1.LeasePolicyKeyRotation, []*relayv1.LeaseSignedBlock, bool) {
	batch := &relayv1.LeaseBatch{}
	if proto.Unmarshal(frame.GetPayload(), batch) != nil || (len(batch.GetBlocks()) == 0 && len(batch.GetKeyRotations()) == 0) {
		return nil, nil, false
	}
	links, blocks := batch.GetKeyRotations(), batch.GetBlocks()
	if len(links) > maxFrameKeyRotations {
		links = links[:maxFrameKeyRotations]
	}
	if len(blocks) > maxFrameBlocks {
		blocks = blocks[:maxFrameBlocks]
	}
	return links, blocks, true
}
