package lifecycle

import (
	"sync"

	pb "github.com/opfield/opfield/daemon-shared/opfieldv1"
)

// containerCommandQueue runs Docker container commands off the command receive loop. The commands to one
// container run one at a time in the order received, as they did when the loop ran them itself; the commands to
// different containers no longer wait for each other. A container command that dockerd holds for long (a start
// whose network setup stalls on a slow disk) then delays neither the commands to other containers nor the
// commands the loop answers itself (health and stats requests).
//
// Commands without a container ID (list, external changes, create) share one queue of their own.
type containerCommandQueue struct {
	// run handles one command and sends its result; ended reports that the session closed the queue before the
	// command started.
	run func(cmd *pb.OpfieldCommand, ended bool)

	mu sync.Mutex
	// pending holds the commands not started yet, per container. A key is present while a worker drains it.
	pending map[string][]*pb.OpfieldCommand
	ended   bool
	workers sync.WaitGroup
}

func newContainerCommandQueue(run func(cmd *pb.OpfieldCommand, ended bool)) *containerCommandQueue {
	return &containerCommandQueue{run: run, pending: map[string][]*pb.OpfieldCommand{}}
}

// submit queues cmd behind the earlier commands to the same container. Only the receive loop calls it.
func (q *containerCommandQueue) submit(cmd *pb.OpfieldCommand) {
	key := cmd.GetDockerContainer().GetContainerId()
	q.mu.Lock()
	queued, draining := q.pending[key]
	q.pending[key] = append(queued, cmd)
	if !draining {
		q.workers.Add(1)
	}
	q.mu.Unlock()
	if !draining {
		go q.drain(key)
	}
}

func (q *containerCommandQueue) drain(key string) {
	defer q.workers.Done()
	for {
		q.mu.Lock()
		queued := q.pending[key]
		if len(queued) == 0 {
			delete(q.pending, key)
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

// wait returns once every command submitted so far has finished.
func (q *containerCommandQueue) wait() {
	q.workers.Wait()
}

// end answers the commands not started yet as unstarted and waits for the running ones, as the receive loop
// waited for the command it ran when the session ended.
func (q *containerCommandQueue) end() {
	q.mu.Lock()
	q.ended = true
	q.mu.Unlock()
	q.wait()
}
