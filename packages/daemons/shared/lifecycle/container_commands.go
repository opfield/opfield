package lifecycle

import (
	"encoding/json"
	"sync"
	"time"

	pb "github.com/opfield/opfield/daemon-shared/opfieldv1"
)

// containerCommandSettleLimit bounds how long a session waits, in all, for the container commands it received
// (before a daemon update, and when it ends). A command dockerd holds longer keeps running and delivers its result
// through the outbox; the commands queued behind it are answered as not started.
var containerCommandSettleLimit = 2 * time.Minute

// containerCommandQueue runs Docker container commands off the command receive loop. The commands to one
// container run one at a time in the order received, as they did when the loop ran them itself; the commands to
// different containers no longer wait for each other. A container command that dockerd holds for long (a start
// whose network setup stalls on a slow disk) then delays neither the commands to other containers nor the
// commands the loop answers itself (health and stats requests).
//
// The key is the command's container_id as sent. Commands without one (list, external changes, create) share one
// queue of their own. The order holds between container commands with the same key only: not between a command
// that names a container by its name and one that names it by its ID, and not against the commands of other kinds
// the loop still runs itself (network, runtime, availability, lease). Opfield waits for the result of each command
// of an operation before it sends the next, so one operation's steps keep their order either way.
type containerCommandQueue struct {
	// run handles one command and sends its result; ended reports that the queue gave the command up before it
	// started (the session ended, or the wait for the queue timed out).
	run func(cmd *pb.OpfieldCommand, ended bool)
	// expired reports a command Opfield stopped waiting for; dropExpired answers it without running it.
	expired     func(cmd *pb.OpfieldCommand) bool
	dropExpired func(cmd *pb.OpfieldCommand)

	mu sync.Mutex
	// pending holds the commands not started yet, per container. A key is present while a worker drains it.
	pending map[string][]*pb.OpfieldCommand
	ended   bool
	// waited is how long settle waited so far in this session, against containerCommandSettleLimit.
	waited time.Duration
	// workers counts the draining workers; idle closes when the last one exits.
	workers int
	idle    chan struct{}
}

func newContainerCommandQueue(
	run func(cmd *pb.OpfieldCommand, ended bool),
	expired func(cmd *pb.OpfieldCommand) bool,
	dropExpired func(cmd *pb.OpfieldCommand),
) *containerCommandQueue {
	return &containerCommandQueue{run: run, expired: expired, dropExpired: dropExpired, pending: map[string][]*pb.OpfieldCommand{}}
}

// submit queues cmd behind the earlier commands to the same container. The commands that expired while they
// waited there are answered at once instead of when their turn comes. Only the receive loop calls it.
func (q *containerCommandQueue) submit(cmd *pb.OpfieldCommand) {
	key := cmd.GetDockerContainer().GetContainerId()
	q.mu.Lock()
	queued, draining := q.pending[key]
	var dropped []*pb.OpfieldCommand
	if draining && len(queued) > 0 {
		kept := queued[:0]
		for _, waiting := range queued {
			if q.expired(waiting) {
				dropped = append(dropped, waiting)
			} else {
				kept = append(kept, waiting)
			}
		}
		clear(queued[len(kept):])
		queued = kept
	}
	q.pending[key] = append(queued, cmd)
	if !draining {
		if q.workers == 0 {
			q.idle = make(chan struct{})
		}
		q.workers++
	}
	q.mu.Unlock()
	for _, expired := range dropped {
		q.dropExpired(expired)
	}
	if !draining {
		go q.drain(key)
	}
}

func (q *containerCommandQueue) drain(key string) {
	for {
		q.mu.Lock()
		queued := q.pending[key]
		if len(queued) == 0 {
			delete(q.pending, key)
			q.workers--
			if q.workers == 0 {
				close(q.idle)
			}
			q.mu.Unlock()
			return
		}
		cmd, ended := queued[0], q.ended
		queued[0] = nil
		q.pending[key] = queued[1:]
		q.mu.Unlock()
		q.run(cmd, ended)
	}
}

// settle waits until every command submitted so far finished, at most what is left of limit in this session.
// The commands still queued then are taken off their queues and answered as not started; the running ones finish
// on their own.
func (q *containerCommandQueue) settle(limit time.Duration) {
	q.mu.Lock()
	if q.workers == 0 {
		q.mu.Unlock()
		return
	}
	idle := q.idle
	left := max(limit-q.waited, 0)
	q.mu.Unlock()
	started := time.Now()
	timer := time.NewTimer(left)
	defer timer.Stop()
	timedOut := false
	select {
	case <-idle:
	case <-timer.C:
		timedOut = true
	}
	var abandoned []*pb.OpfieldCommand
	q.mu.Lock()
	q.waited += time.Since(started)
	if timedOut {
		for key, queued := range q.pending {
			abandoned = append(abandoned, queued...)
			q.pending[key] = nil
		}
	}
	q.mu.Unlock()
	for _, cmd := range abandoned {
		q.run(cmd, true)
	}
}

// cancelQueued takes the commands not started yet off the queues of keys and returns them, oldest first per key.
func (q *containerCommandQueue) cancelQueued(keys ...string) []*pb.OpfieldCommand {
	q.mu.Lock()
	defer q.mu.Unlock()
	var cancelled []*pb.OpfieldCommand
	seen := map[string]bool{}
	for _, key := range keys {
		if seen[key] {
			continue
		}
		seen[key] = true
		if queued, draining := q.pending[key]; draining && len(queued) > 0 {
			cancelled = append(cancelled, queued...)
			q.pending[key] = nil
		}
	}
	return cancelled
}

// end answers the commands not started yet as unstarted and waits for the running ones, as the receive loop
// waited for the command it ran when the session ended, for what is left of containerCommandSettleLimit.
func (q *containerCommandQueue) end() {
	q.mu.Lock()
	q.ended = true
	q.mu.Unlock()
	q.settle(containerCommandSettleLimit)
}

// killQueueKeys names the queues an emergency kill clears: its container_id, and the container name it targets
// instead when it names one (the docker plugin's kill reads containerName from config_json). The shared queue of
// the commands without a container (list, create) is never one of them.
func killQueueKeys(cmd *pb.DockerContainerCommand) []string {
	var keys []string
	if cmd.GetContainerId() != "" {
		keys = append(keys, cmd.GetContainerId())
	}
	var params struct {
		ContainerName string `json:"containerName"`
	}
	if cmd.GetConfigJson() != "" && json.Unmarshal([]byte(cmd.GetConfigJson()), &params) == nil && params.ContainerName != "" {
		keys = append(keys, params.ContainerName)
	}
	return keys
}
