package lifecycle

import (
	"context"
	"log/slog"
	"net"
	"strings"
	"sync"
	"testing"
	"time"

	pb "github.com/opfield/opfield/daemon-shared/opfieldv1"
	"github.com/opfield/opfield/daemon-shared/state"
	"github.com/opfield/opfield/daemon-shared/stream"
	"github.com/opfield/opfield/daemon-shared/sysmetrics"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/test/bufconn"
)

// containerTestPlugin runs container commands; a command whose ID is held waits until the test releases it.
type containerTestPlugin struct {
	mu      sync.Mutex
	held    map[string]chan struct{}
	ran     []string
	entered chan string
}

func newContainerTestPlugin() *containerTestPlugin {
	return &containerTestPlugin{held: map[string]chan struct{}{}, entered: make(chan string, 64)}
}

func (p *containerTestPlugin) hold(commandID string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.held[commandID] = make(chan struct{})
}

func (p *containerTestPlugin) release(commandID string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	close(p.held[commandID])
}

func (p *containerTestPlugin) ranCommands() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]string(nil), p.ran...)
}

func (p *containerTestPlugin) Type() string                         { return "docker" }
func (p *containerTestPlugin) Init(*BaseConfig, *slog.Logger) error { return nil }
func (p *containerTestPlugin) BuildRegisterMessage(nodeID string) *pb.RegisterMessage {
	return &pb.RegisterMessage{NodeId: nodeID}
}
func (p *containerTestPlugin) HandleCommand(cmd *pb.OpfieldCommand) *pb.CommandResult {
	p.mu.Lock()
	p.ran = append(p.ran, cmd.CommandId)
	gate := p.held[cmd.CommandId]
	p.mu.Unlock()
	p.entered <- cmd.CommandId
	if gate != nil {
		<-gate
	}
	return &pb.CommandResult{CommandId: cmd.CommandId, Success: true}
}
func (p *containerTestPlugin) CollectHealth(base *pb.HealthReport) *pb.HealthReport { return base }
func (p *containerTestPlugin) CollectStats() *pb.StatsReport                        { return nil }
func (p *containerTestPlugin) OnSessionStart(context.Context, *stream.Writer) error { return nil }
func (p *containerTestPlugin) OnSessionEnd()                                        {}
func (p *containerTestPlugin) SetLogger(*slog.Logger)                               {}

type testControlServer struct {
	pb.UnimplementedNodeControlServer
	streams chan pb.NodeControl_CommandStreamServer
	// closeStream ends the server side of the stream, as an Opfield restart or a dropped connection does.
	closeStream chan struct{}
}

func (s *testControlServer) CommandStream(stream pb.NodeControl_CommandStreamServer) error {
	s.streams <- stream
	select {
	case <-stream.Context().Done():
	case <-s.closeStream:
	}
	return nil
}

// containerSession is one control session of a daemon against a test Opfield.
type containerSession struct {
	t        *testing.T
	daemon   *DaemonBase
	plugin   *containerTestPlugin
	server   *testControlServer
	stream   pb.NodeControl_CommandStreamServer
	messages chan *pb.DaemonMessage
	cancel   context.CancelFunc
	// ended closes once runSession returned.
	ended chan struct{}
}

func startContainerSession(t *testing.T) *containerSession {
	t.Helper()
	listener := bufconn.Listen(1 << 20)
	server := &testControlServer{streams: make(chan pb.NodeControl_CommandStreamServer, 1), closeStream: make(chan struct{})}
	grpcServer := grpc.NewServer()
	pb.RegisterNodeControlServer(grpcServer, server)
	go func() { _ = grpcServer.Serve(listener) }()
	t.Cleanup(grpcServer.Stop)

	conn, err := grpc.NewClient("passthrough:///opfield",
		grpc.WithContextDialer(func(ctx context.Context, _ string) (net.Conn, error) { return listener.DialContext(ctx) }),
		grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.Close() })

	plugin := newContainerTestPlugin()
	daemon := &DaemonBase{
		plugin:      plugin,
		cfg:         &BaseConfig{StateDir: t.TempDir()},
		state:       &state.State{NodeID: "node-1"},
		sysReporter: sysmetrics.NewSystemReporter(),
		logger:      discardLogger(),
		baseHandler: discardLogger().Handler(),
	}
	ctx, cancel := context.WithCancel(context.Background())
	session := &containerSession{
		t: t, daemon: daemon, plugin: plugin, server: server, cancel: cancel,
		messages: make(chan *pb.DaemonMessage, 256), ended: make(chan struct{}),
	}
	go func() {
		defer close(session.ended)
		_ = runSession(ctx, conn, daemon)
	}()
	t.Cleanup(func() {
		cancel()
		select {
		case <-session.ended:
		case <-time.After(5 * time.Second):
		}
	})

	select {
	case session.stream = <-server.streams:
	case <-time.After(5 * time.Second):
		t.Fatal("the daemon did not open its command stream")
	}
	go func() {
		for {
			message, err := session.stream.Recv()
			if err != nil {
				close(session.messages)
				return
			}
			session.messages <- message
		}
	}()
	if register := session.next(); register.GetRegister() == nil {
		t.Fatalf("first message is not a registration: %v", register)
	}
	return session
}

func (s *containerSession) send(cmd *pb.OpfieldCommand) {
	s.t.Helper()
	if err := s.stream.Send(cmd); err != nil {
		s.t.Fatal(err)
	}
}

// next returns the next result or health report, skipping the forwarded daemon logs.
func (s *containerSession) next() *pb.DaemonMessage {
	s.t.Helper()
	timeout := time.After(3 * time.Second)
	for {
		select {
		case message, ok := <-s.messages:
			if !ok {
				s.t.Fatal("the command stream ended")
			}
			if message.GetCommandResult() != nil || message.GetHealthReport() != nil || message.GetRegister() != nil {
				return message
			}
		case <-timeout:
			s.t.Fatal("no answer from the daemon within 3s")
		}
	}
}

func (s *containerSession) nextResult() *pb.CommandResult {
	s.t.Helper()
	message := s.next()
	if message.GetCommandResult() == nil {
		s.t.Fatalf("expected a command result, got %v", message)
	}
	return message.GetCommandResult()
}

func (s *containerSession) waitEntered(commandID string) {
	s.t.Helper()
	select {
	case got := <-s.plugin.entered:
		if got != commandID {
			s.t.Fatalf("command %s started, expected %s", got, commandID)
		}
	case <-time.After(3 * time.Second):
		s.t.Fatalf("command %s did not start", commandID)
	}
}

func (s *containerSession) assertNotEntered(within time.Duration) {
	s.t.Helper()
	select {
	case got := <-s.plugin.entered:
		s.t.Fatalf("command %s started while an earlier command to its container still ran", got)
	case <-time.After(within):
	}
}

func containerCommand(commandID, action, containerID string) *pb.OpfieldCommand {
	return &pb.OpfieldCommand{
		CommandId: commandID,
		Payload: &pb.OpfieldCommand_DockerContainer{DockerContainer: &pb.DockerContainerCommand{
			Action: action, ContainerId: containerID,
		}},
	}
}

func TestSlowContainerStartDelaysNeitherAnotherContainerNorHealth(t *testing.T) {
	session := startContainerSession(t)
	session.plugin.hold("start-a")
	session.send(containerCommand("start-a", "start", "container-a"))
	session.waitEntered("start-a")

	session.send(containerCommand("inspect-b", "inspect", "container-b"))
	if result := session.nextResult(); result.CommandId != "inspect-b" || !result.Success {
		t.Fatalf("expected the answer to the other container first, got %v", result)
	}
	session.send(&pb.OpfieldCommand{Payload: &pb.OpfieldCommand_RequestHealth{RequestHealth: &pb.RequestHealthCommand{}}})
	if message := session.next(); message.GetHealthReport() == nil {
		t.Fatalf("expected a health report while the start still runs, got %v", message)
	}

	session.plugin.release("start-a")
	if result := session.nextResult(); result.CommandId != "start-a" || !result.Success {
		t.Fatalf("expected the start result, got %v", result)
	}
}

func TestCommandsToOneContainerRunOneAtATimeInOrder(t *testing.T) {
	session := startContainerSession(t)
	session.plugin.hold("start-a")
	session.plugin.hold("stop-a")
	session.send(containerCommand("start-a", "start", "container-a"))
	session.waitEntered("start-a")
	session.send(containerCommand("stop-a", "stop", "container-a"))
	session.send(containerCommand("restart-a", "restart", "container-a"))
	session.assertNotEntered(200 * time.Millisecond)

	session.plugin.release("start-a")
	session.waitEntered("stop-a")
	session.assertNotEntered(200 * time.Millisecond)
	session.plugin.release("stop-a")
	session.waitEntered("restart-a")

	for _, want := range []string{"start-a", "stop-a", "restart-a"} {
		if result := session.nextResult(); result.CommandId != want {
			t.Fatalf("result of %s, expected %s", result.CommandId, want)
		}
	}
	if got := strings.Join(session.plugin.ranCommands(), ","); got != "start-a,stop-a,restart-a" {
		t.Fatalf("ran %s", got)
	}
}

func TestContainerCommandsWithoutAContainerKeepTheirOrderToo(t *testing.T) {
	session := startContainerSession(t)
	session.plugin.hold("create")
	session.send(containerCommand("create", "create", ""))
	session.waitEntered("create")
	session.send(containerCommand("list", "list", ""))
	session.assertNotEntered(200 * time.Millisecond)
	session.plugin.release("create")
	session.waitEntered("list")
	for _, want := range []string{"create", "list"} {
		if result := session.nextResult(); result.CommandId != want {
			t.Fatalf("result of %s, expected %s", result.CommandId, want)
		}
	}
}

func expiringContainerCommand(commandID, containerID string, sentAt time.Time, expiresIn time.Duration) *pb.OpfieldCommand {
	cmd := containerCommand(commandID, "stop", containerID)
	cmd.SentAtUnixMs = sentAt.UnixMilli()
	cmd.ExpiresAtUnixMs = sentAt.Add(expiresIn).UnixMilli()
	return cmd
}

func TestContainerCommandExpiryWorksAsBefore(t *testing.T) {
	session := startContainerSession(t)

	// Expired on arrival: dropped by the receive loop, as before.
	session.send(expiringContainerCommand("late", "container-a", time.Now(), -commandExpiryTolerance-time.Second))
	result := session.nextResult()
	if result.CommandId != "late" || result.Success || result.Error != "command expired before the daemon received it" {
		t.Fatalf("expected the arrival expiry, got %v", result)
	}

	// Expired while it waited behind a slow command to its container: dropped before it starts, as the loop
	// dropped a command that waited in the stream behind the one it ran.
	session.plugin.hold("start-a")
	session.send(containerCommand("start-a", "start", "container-a"))
	session.waitEntered("start-a")
	session.send(expiringContainerCommand("stop-a", "container-a", time.Now(), -commandExpiryTolerance+300*time.Millisecond))
	time.Sleep(600 * time.Millisecond)
	session.plugin.release("start-a")
	if result := session.nextResult(); result.CommandId != "start-a" || !result.Success {
		t.Fatalf("expected the start result, got %v", result)
	}
	result = session.nextResult()
	if result.CommandId != "stop-a" || result.Success || !strings.Contains(result.Error, "expired") {
		t.Fatalf("expected the queued command to expire, got %v", result)
	}
	if got := strings.Join(session.plugin.ranCommands(), ","); got != "start-a" {
		t.Fatalf("an expired command ran: %s", got)
	}
}

func TestSessionEndWaitsForTheRunningContainerCommandAndAnswersTheQueuedOnes(t *testing.T) {
	for _, end := range []string{"daemon stops", "stream drops"} {
		t.Run(end, func(t *testing.T) {
			session := startContainerSession(t)
			session.plugin.hold("start-a")
			session.send(containerCommand("start-a", "start", "container-a"))
			session.waitEntered("start-a")
			session.send(containerCommand("stop-a", "stop", "container-a"))
			session.assertNotEntered(100 * time.Millisecond)

			if end == "daemon stops" {
				session.cancel()
			} else {
				close(session.server.closeStream)
			}
			select {
			case <-session.ended:
				t.Fatal("the session ended while a container command still ran")
			case <-time.After(300 * time.Millisecond):
			}
			session.plugin.release("start-a")
			select {
			case <-session.ended:
			case <-time.After(3 * time.Second):
				t.Fatal("the session did not end once the running command finished")
			}
			if got := strings.Join(session.plugin.ranCommands(), ","); got != "start-a" {
				t.Fatalf("a queued command ran after the session ended: %s", got)
			}

			// Both results stay for the next session (command_results_resent_v1).
			kept := map[string]string{}
			session.daemon.results.mu.Lock()
			for _, entry := range session.daemon.results.kept {
				kept[entry.result.CommandId] = entry.result.Error
			}
			session.daemon.results.mu.Unlock()
			if _, ok := kept["start-a"]; !ok {
				t.Fatalf("the running command's result was not kept: %v", kept)
			}
			if !strings.Contains(kept["stop-a"], "ended before the command started") {
				t.Fatalf("the queued command was not answered as unstarted: %v", kept)
			}
		})
	}
}

func TestDaemonUpdateWaitsForTheContainerCommandsBeforeIt(t *testing.T) {
	session := startContainerSession(t)
	session.plugin.hold("start-a")
	session.send(containerCommand("start-a", "start", "container-a"))
	session.waitEntered("start-a")
	// Fails without launcher supervision, after the wait under test.
	session.send(&pb.OpfieldCommand{CommandId: "update", Payload: &pb.OpfieldCommand_UpdateDaemon{UpdateDaemon: &pb.UpdateDaemonCommand{TargetVersion: "v9.9.9"}}})
	quiet := time.After(300 * time.Millisecond)
	for waiting := true; waiting; {
		select {
		case message := <-session.messages:
			if result := message.GetCommandResult(); result != nil {
				t.Fatalf("answered %s while a container command received before the update still ran", result.CommandId)
			}
		case <-quiet:
			waiting = false
		}
	}
	session.plugin.release("start-a")
	for _, want := range []string{"start-a", "update"} {
		if result := session.nextResult(); result.CommandId != want {
			t.Fatalf("result of %s, expected %s", result.CommandId, want)
		}
	}
}

func shortSettleLimit(t *testing.T) {
	t.Helper()
	previous := containerCommandSettleLimit
	containerCommandSettleLimit = 300 * time.Millisecond
	t.Cleanup(func() { containerCommandSettleLimit = previous })
}

func keptResults(d *DaemonBase) map[string]string {
	kept := map[string]string{}
	d.results.mu.Lock()
	defer d.results.mu.Unlock()
	for _, entry := range d.results.kept {
		kept[entry.result.CommandId] = entry.result.Error
	}
	return kept
}

func TestSessionEndStopsWaitingForAContainerCommandDockerdHolds(t *testing.T) {
	shortSettleLimit(t)
	session := startContainerSession(t)
	session.plugin.hold("start-a")
	session.send(containerCommand("start-a", "start", "container-a"))
	session.waitEntered("start-a")
	session.send(containerCommand("stop-a", "stop", "container-a"))
	session.assertNotEntered(100 * time.Millisecond)

	session.cancel()
	select {
	case <-session.ended:
	case <-time.After(3 * time.Second):
		t.Fatal("the session waited for a held container command past the limit")
	}
	if kept := keptResults(session.daemon); !strings.Contains(kept["stop-a"], "ended before the command started") {
		t.Fatalf("the queued command was not answered as unstarted: %v", kept)
	}

	// The held command still delivers its result, through the outbox.
	session.plugin.release("start-a")
	eventually(t, 3*time.Second, "the held command's result was not kept", func() bool {
		_, ok := keptResults(session.daemon)["start-a"]
		return ok
	})
	if got := strings.Join(session.plugin.ranCommands(), ","); got != "start-a" {
		t.Fatalf("a queued command ran after the session ended: %s", got)
	}
}

func TestDaemonUpdateStopsWaitingForAContainerCommandDockerdHolds(t *testing.T) {
	shortSettleLimit(t)
	session := startContainerSession(t)
	session.plugin.hold("start-a")
	defer session.plugin.release("start-a")
	session.send(containerCommand("start-a", "start", "container-a"))
	session.waitEntered("start-a")
	session.send(containerCommand("stop-a", "stop", "container-a"))
	session.send(&pb.OpfieldCommand{CommandId: "update", Payload: &pb.OpfieldCommand_UpdateDaemon{UpdateDaemon: &pb.UpdateDaemonCommand{TargetVersion: "v9.9.9"}}})

	result := session.nextResult()
	if result.CommandId != "stop-a" || !strings.Contains(result.Error, "before the command started") {
		t.Fatalf("expected the queued command answered as unstarted first, got %v", result)
	}
	if result := session.nextResult(); result.CommandId != "update" {
		t.Fatalf("expected the update to go on past the limit, got %v", result)
	}
}

func TestKillDoesNotWaitBehindTheContainersOtherCommands(t *testing.T) {
	session := startContainerSession(t)
	session.plugin.hold("start-a")
	session.send(containerCommand("start-a", "start", "container-a"))
	session.waitEntered("start-a")
	session.send(containerCommand("kill-a", "kill", "container-a"))
	if result := session.nextResult(); result.CommandId != "kill-a" || !result.Success {
		t.Fatalf("expected the kill to run while the start is held, got %v", result)
	}
	session.plugin.release("start-a")
	if result := session.nextResult(); result.CommandId != "start-a" {
		t.Fatalf("expected the start result, got %v", result)
	}
}

func TestDaemonUpdateThatExpiredWhileContainerCommandsRanIsDropped(t *testing.T) {
	session := startContainerSession(t)
	session.plugin.hold("start-a")
	session.send(containerCommand("start-a", "start", "container-a"))
	session.waitEntered("start-a")
	now := time.Now()
	update := &pb.OpfieldCommand{
		CommandId:       "update",
		SentAtUnixMs:    now.UnixMilli(),
		ExpiresAtUnixMs: now.Add(-commandExpiryTolerance + 300*time.Millisecond).UnixMilli(),
		Payload:         &pb.OpfieldCommand_UpdateDaemon{UpdateDaemon: &pb.UpdateDaemonCommand{TargetVersion: "v9.9.9"}},
	}
	session.send(update)
	time.Sleep(600 * time.Millisecond)
	session.plugin.release("start-a")
	if result := session.nextResult(); result.CommandId != "start-a" {
		t.Fatalf("expected the start result, got %v", result)
	}
	result := session.nextResult()
	if result.CommandId != "update" || result.Error != "command expired before the daemon received it" {
		t.Fatalf("expected the update dropped as expired, got %v", result)
	}
}

func TestQueuedContainerCommandsThatExpiredAreAnsweredWhenAnotherArrives(t *testing.T) {
	session := startContainerSession(t)
	session.plugin.hold("start-a")
	session.send(containerCommand("start-a", "start", "container-a"))
	session.waitEntered("start-a")
	session.send(expiringContainerCommand("stop-a", "container-a", time.Now(), -commandExpiryTolerance+300*time.Millisecond))
	time.Sleep(600 * time.Millisecond)

	session.send(containerCommand("inspect-a", "inspect", "container-a"))
	result := session.nextResult()
	if result.CommandId != "stop-a" || result.Success || !strings.Contains(result.Error, "expired") {
		t.Fatalf("expected the expired queued command answered while the start is held, got %v", result)
	}
	session.plugin.release("start-a")
	for _, want := range []string{"start-a", "inspect-a"} {
		if result := session.nextResult(); result.CommandId != want {
			t.Fatalf("result of %s, expected %s", result.CommandId, want)
		}
	}
	if got := strings.Join(session.plugin.ranCommands(), ","); got != "start-a,inspect-a" {
		t.Fatalf("ran %s", got)
	}
}

func eventually(t *testing.T, within time.Duration, what string, done func() bool) {
	t.Helper()
	deadline := time.Now().Add(within)
	for !done() {
		if time.Now().After(deadline) {
			t.Fatalf("%s within %s", what, within)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestKillCancelsTheCommandsQueuedForItsContainer(t *testing.T) {
	session := startContainerSession(t)
	session.plugin.hold("start-a")
	session.send(containerCommand("start-a", "start", "container-a"))
	session.waitEntered("start-a")
	session.send(containerCommand("restart-a", "restart", "container-a"))
	session.plugin.hold("start-web")
	session.send(containerCommand("start-web", "start", "web"))
	session.waitEntered("start-web")
	session.send(containerCommand("update-web", "update", "web"))
	session.plugin.hold("create")
	session.send(containerCommand("create", "create", ""))
	session.waitEntered("create")
	session.send(containerCommand("list", "list", ""))

	kill := containerCommand("kill-a", "kill", "container-a")
	kill.GetDockerContainer().ConfigJson = `{"containerName":"web"}`
	session.send(kill)
	results := map[string]*pb.CommandResult{}
	for len(results) < 3 {
		result := session.nextResult()
		results[result.CommandId] = result
	}
	for _, cancelled := range []string{"restart-a", "update-web"} {
		if result := results[cancelled]; result == nil || result.Success || result.Error != "cancelled by an emergency kill of the container" {
			t.Fatalf("%s was not cancelled by the kill: %v", cancelled, results)
		}
	}
	if result := results["kill-a"]; result == nil || !result.Success {
		t.Fatalf("the kill did not run while the start is held: %v", results)
	}

	session.plugin.release("start-a")
	session.plugin.release("start-web")
	session.plugin.release("create")
	got := map[string]bool{}
	for len(got) < 4 {
		got[session.nextResult().CommandId] = true
	}
	if !got["start-a"] || !got["start-web"] || !got["create"] || !got["list"] {
		t.Fatalf("expected the held commands and the list of the shared queue to finish, got %v", got)
	}
	ran := map[string]bool{}
	for _, id := range session.plugin.ranCommands() {
		ran[id] = true
	}
	if ran["restart-a"] || ran["update-web"] {
		t.Fatalf("a command cancelled by the kill ran: %v", session.plugin.ranCommands())
	}
}

func TestSessionEndAfterADaemonUpdateDoesNotWaitAgain(t *testing.T) {
	previous := containerCommandSettleLimit
	containerCommandSettleLimit = time.Second
	t.Cleanup(func() { containerCommandSettleLimit = previous })
	session := startContainerSession(t)
	session.plugin.hold("start-a")
	defer session.plugin.release("start-a")
	session.send(containerCommand("start-a", "start", "container-a"))
	session.waitEntered("start-a")
	session.send(&pb.OpfieldCommand{CommandId: "update", Payload: &pb.OpfieldCommand_UpdateDaemon{UpdateDaemon: &pb.UpdateDaemonCommand{TargetVersion: "v9.9.9"}}})
	if result := session.nextResult(); result.CommandId != "update" {
		t.Fatalf("expected the update result, got %v", result)
	}

	stopping := time.Now()
	session.cancel()
	select {
	case <-session.ended:
	case <-time.After(3 * time.Second):
		t.Fatal("the session did not end")
	}
	if waited := time.Since(stopping); waited > 400*time.Millisecond {
		t.Fatalf("the session end waited %s more for a command the update already waited the whole limit for", waited)
	}
}
