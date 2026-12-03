package swha

import (
	"context"
	"time"

	"github.com/opfield/opfield/docker-daemon/internal/memberha"
)

// Worker timings (variables for tests; an engine reads them when it opens).
var (
	workerTick     = time.Second
	peerProbeEvery = 2 * time.Second
	// peerLostAfter: a volume server that did not answer for this long is
	// lost (decision 13: 10 s).
	peerLostAfter = 10 * time.Second
	// workerGrace: no member counts as lost in the first seconds of a
	// holding period (the members are still reconnecting).
	workerGrace = 10 * time.Second
	repairAfter = 10 * time.Second
	repairRetry = time.Minute
	// degradeRetryMin/Max space the retries of a switch to one copy that
	// failed (doubling): never every tick.
	degradeRetryMin = 5 * time.Second
	degradeRetryMax = time.Minute
)

const (
	workerOpTimeout = 5 * time.Minute
	// repairTimeout bounds a repair, which copies every volume that has one
	// copy (a converted single node copies all of its data).
	repairTimeout = 12 * time.Hour
)

// startWorker runs the primary's background work while its master is
// writable; a closed engine (its member forgotten) starts none.
func (e *Engine) startWorker() {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.workerStop != nil || e.closed {
		return
	}
	stop := make(chan struct{})
	e.workerStop, e.workerSince = stop, time.Now()
	e.peersOK = map[string]time.Time{}
	e.heartbeats = nil
	e.background.Add(1)
	go func() {
		defer e.background.Done()
		e.work(stop)
	}()
}

func (e *Engine) stopWorker() {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.workerStop != nil {
		close(e.workerStop)
		e.workerStop = nil
	}
}

// workerEnded is a worker that ends by itself: it clears its own stop
// channel, never a newer worker's.
func (e *Engine) workerEnded(stop chan struct{}) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.workerStop == stop {
		close(stop)
		e.workerStop = nil
	}
}

// Close ends the engine's background work for good (memberha.Closer): the
// member runtime forgot the member (lift, removal, set deleted), and the
// member's containers are gone or going.
func (e *Engine) Close() {
	e.mu.Lock()
	e.closed = true
	e.mu.Unlock()
	e.stopWorker()
}

// retryBackoff doubles from low up to high with each failure.
func retryBackoff(failures int, low, high time.Duration) time.Duration {
	wait := low
	for i := 1; i < failures && wait < high; i++ {
		wait *= 2
	}
	return min(wait, high)
}

func (e *Engine) work(stop chan struct{}) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		<-stop
		cancel()
	}()
	ticker := time.NewTicker(e.timings.tick)
	defer ticker.Stop()
	var lastProbe, nextRepair, nextDegrade time.Time
	degradeFailures := 0
	// The first compaction pass comes one interval into the holding period,
	// the first housekeeping housekeepFirstAfter into it (then daily).
	lastReclaim := time.Now()
	lastHousekeep := lastReclaim.Add(e.timings.housekeepFirst - e.timings.housekeep)
	allBackSince := time.Time{}
	repairing, maintaining := false, false
	repairDone := make(chan error, 1)
	// maintenanceDone reports whether a due housekeeping did not run; it is
	// tried again one compaction interval later.
	maintenanceDone := make(chan bool, 1)
	for {
		select {
		case <-ctx.Done():
			return
		case err := <-repairDone:
			repairing = false
			if err != nil {
				nextRepair = time.Now().Add(e.timings.repairRetry)
				if ctx.Err() == nil {
					e.log.Warn("SeaweedFS replication repair failed; retrying", "error", err)
				}
			}
			continue
		case housekeepFailed := <-maintenanceDone:
			maintaining = false
			if housekeepFailed {
				lastHousekeep = time.Now().Add(e.timings.reclaim - e.timings.housekeep)
			}
			continue
		case <-ticker.C:
		}
		cfg, self := e.self()
		fh, _ := FilerPorts(self.MemberIndex)
		if _, err := e.writeHeartbeat(ctx, e.local(RoleFiler, fh)); err != nil && ctx.Err() == nil {
			e.log.Debug("SeaweedFS metadata heartbeat not written", "error", err)
		}
		var topology *Topology
		if raw, err := getOK(ctx, e.local(RoleMaster, MasterHTTPPort), "/dir/status"); err == nil {
			if parsed, perr := ParseTopology(raw); perr == nil {
				topology = &parsed
				e.mu.Lock()
				e.topologyMax = max(e.topologyMax, parsed.MaxVolumeID)
				e.mu.Unlock()
			}
		}
		if topology == nil {
			// The work is the running primary's: a master that no longer runs
			// (stopped, or removed with its member: a lift, the set deleted)
			// ends it. The next status that finds this member writable starts
			// it again.
			if master, err := e.host.Container(ctx, RoleMaster); err == nil && !master.Running {
				e.log.Info("SeaweedFS primary work ended: the member's master no longer runs", "master_exists", master.Exists)
				e.workerEnded(stop)
				return
			}
		}
		now := time.Now()
		if now.Sub(lastProbe) >= e.timings.probe {
			lastProbe = now
			for _, peer := range cfg.Others() {
				if peer.Removing {
					continue
				}
				if _, err := getOK(ctx, e.mesh("member-"+peer.MemberID+"-"+PortVolume), "/status"); err == nil {
					e.mu.Lock()
					e.peersOK[peer.MemberID] = time.Now()
					e.mu.Unlock()
				}
			}
		}
		lost, alive := e.lostPeers(cfg.Others(), now)
		e.mu.Lock()
		degraded := e.st.DegradedSince != 0
		started := e.workerSince
		e.mu.Unlock()
		if len(lost) > 0 {
			allBackSince = time.Time{}
			if !degraded && now.Sub(started) >= e.timings.grace && !now.Before(nextDegrade) {
				if err := e.degrade(ctx, lost, alive); err != nil {
					if ctx.Err() != nil {
						// The work was stopped: nothing to retry.
						return
					}
					degradeFailures++
					wait := retryBackoff(degradeFailures, e.timings.degradeRetryMin, e.timings.degradeRetryMax)
					nextDegrade = now.Add(wait)
					e.log.Warn("SeaweedFS could not switch new objects to one copy; retrying", "lost", lost,
						"retry_in", wait.String(), "error", err)
				} else {
					degradeFailures, nextDegrade = 0, time.Time{}
				}
			}
			continue
		}
		if !degraded {
			// Space reclaim and housekeeping (maintenance.go) run in the
			// background, so heartbeats and probes go on meanwhile.
			reclaimDue := now.Sub(lastReclaim) >= e.timings.reclaim
			housekeepDue := now.Sub(lastHousekeep) >= e.timings.housekeep
			if !maintaining && (reclaimDue || housekeepDue) && e.setWhole(topology, now) {
				maintaining = true
				if reclaimDue {
					lastReclaim = now
				}
				if housekeepDue {
					lastHousekeep = now
				}
				e.background.Add(1)
				go func() {
					defer e.background.Done()
					housekeepFailed := false
					defer func() { maintenanceDone <- housekeepFailed }()
					if reclaimDue {
						if err := e.reclaim(ctx); err != nil && ctx.Err() == nil {
							e.log.Debug("SeaweedFS set space of deleted objects not reclaimed in this pass", "error", err)
						}
					}
					if housekeepDue {
						if err := e.housekeep(ctx); err != nil && ctx.Err() == nil {
							housekeepFailed = true
							e.log.Debug("SeaweedFS set housekeeping skipped", "error", err)
						}
					}
				}()
			}
			continue
		}
		registered := topology != nil
		if registered {
			for _, peer := range cfg.Others() {
				if !peer.Removing && !topology.Registered(VolumeURL(peer.MemberID, peer.MemberIndex)) {
					registered = false
				}
			}
		}
		if !registered {
			allBackSince = time.Time{}
			continue
		}
		if allBackSince.IsZero() {
			allBackSince = now
		}
		if now.Sub(allBackSince) >= e.timings.repairAfter && now.After(nextRepair) && !repairing {
			repairing = true
			e.background.Add(1)
			go func() {
				defer e.background.Done()
				err := e.repair(ctx)
				repairDone <- err
			}()
		}
	}
}

// lostPeers are the members whose volume server did not answer for
// peerLostAfter; alive counts the volume servers that do, this one included.
func (e *Engine) lostPeers(peers []memberha.Peer, now time.Time) ([]string, int) {
	e.mu.Lock()
	defer e.mu.Unlock()
	var lost []string
	alive := 1
	for _, peer := range peers {
		if peer.Removing {
			continue
		}
		at, ok := e.peersOK[peer.MemberID]
		if !ok {
			at = e.workerSince
		}
		if now.Sub(at) > e.timings.lost {
			lost = append(lost, peer.MemberID)
		} else if ok {
			alive++
		}
	}
	return lost, alive
}

// degrade keeps writes going without the lost volume servers: with fewer than
// two volume servers left new bucket objects get one copy, and the master
// restarts (through a new promotion) so it drops the silent servers, which it
// would keep registered for as long as their stream hangs (P0-T01 step 4).
func (e *Engine) degrade(ctx context.Context, lost []string, alive int) error {
	opCtx, cancel := context.WithTimeout(ctx, workerOpTimeout)
	defer cancel()
	if alive < 2 {
		if _, err := e.shell(opCtx, singleCopyScript()); err != nil {
			return err
		}
	}
	// The master restarts only to drop a lost volume server it still keeps
	// registered. One that never registered with this master (the old
	// primary's, cut off before this member was promoted) needs no restart:
	// a restart would take S3 down a second time right after a failover
	// (stand rc.9: the failover took 58.7 s instead of about 35 s).
	restart := e.lostStillRegistered(opCtx, lost)
	e.mu.Lock()
	e.st.DegradedSince = time.Now().UnixMilli()
	e.restartWanted = restart
	if err := e.saveLocked(); err != nil {
		e.log.Warn("could not persist the SeaweedFS member state", "error", err)
	}
	e.mu.Unlock()
	e.log.Warn("SeaweedFS volume servers lost: new objects are written without them until they return",
		"lost", lost, "single_copy", alive < 2)
	return nil
}

// lostStillRegistered reports whether the master keeps any of the lost
// members' volume servers registered (true when it cannot tell).
func (e *Engine) lostStillRegistered(ctx context.Context, lost []string) bool {
	raw, err := getOK(ctx, e.local(RoleMaster, MasterHTTPPort), "/dir/status")
	if err != nil {
		return true
	}
	topology, err := ParseTopology(raw)
	if err != nil {
		return true
	}
	cfg, _ := e.self()
	for _, id := range lost {
		peer, ok := cfg.Peer(id)
		if !ok || topology.Registered(VolumeURL(id, peer.MemberIndex)) {
			return true
		}
	}
	return false
}

// repair gives the objects written with one copy their second copy and new
// objects their replication back.
func (e *Engine) repair(ctx context.Context) error {
	opCtx, cancel := context.WithTimeout(ctx, repairTimeout)
	defer cancel()
	raw, err := getOK(opCtx, e.local(RoleMaster, MasterHTTPPort), "/vol/status")
	if err != nil {
		return err
	}
	single, err := singleCopyVolumes(raw)
	if err != nil {
		return err
	}
	if _, err := e.shell(opCtx, repairScript(single)); err != nil {
		return err
	}
	e.mu.Lock()
	e.st.DegradedSince = 0
	err = e.saveLocked()
	e.mu.Unlock()
	e.log.Info("SeaweedFS replication repaired", "single_copy_volumes", len(single))
	return err
}

type workerTimings struct {
	tick, probe, lost, grace, repairAfter, repairRetry, reclaim, housekeep, housekeepFirst time.Duration
	degradeRetryMin, degradeRetryMax                                                       time.Duration
}

func currentWorkerTimings() workerTimings {
	return workerTimings{tick: workerTick, probe: peerProbeEvery, lost: peerLostAfter, grace: workerGrace,
		repairAfter: repairAfter, repairRetry: repairRetry, reclaim: reclaimEvery, housekeep: housekeepEvery,
		housekeepFirst: housekeepFirstAfter, degradeRetryMin: degradeRetryMin, degradeRetryMax: degradeRetryMax}
}
