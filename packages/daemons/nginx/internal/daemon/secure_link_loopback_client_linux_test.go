//go:build linux

package daemon

import (
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// dialFrom connects to address from the given loopback source address and sends the first bytes of a request.
func dialFrom(t *testing.T, source, address string) net.Conn {
	t.Helper()
	dialer := net.Dialer{Timeout: time.Second, LocalAddr: &net.TCPAddr{IP: net.ParseIP(source)}}
	connection, err := dialer.Dial("tcp4", address)
	if err != nil {
		return nil
	}
	t.Cleanup(func() { _ = connection.Close() })
	_ = connection.SetDeadline(time.Now().Add(5 * time.Second))
	_, _ = connection.Write([]byte("GET"))
	return connection
}

func expectServed(t *testing.T, opened <-chan net.Conn, served bool, what string) {
	t.Helper()
	select {
	case <-opened:
		if !served {
			t.Fatalf("%s reached the relay opener", what)
		}
	case <-time.After(500 * time.Millisecond):
		if served {
			t.Fatalf("%s was not served", what)
		}
	}
}

func TestLoopbackEndpointServesOnlyTheRouteClientAddress(t *testing.T) {
	opened := make(chan net.Conn, 4)
	manager := testSourceLinkManager(t, func(_ string, connection net.Conn) {
		opened <- connection
		_ = connection.Close()
	})
	manager.authorizeUnixPeer = newNginxPeerAuthority("", nil).authorize
	address := freeLoopbackAddress(t, "127.64.0.1")
	command := loopbackCommand(address)
	command.Bindings[0].LoopbackClientAddress = "127.1.2.3"
	if _, err := manager.sync(command); err != nil {
		t.Fatal(err)
	}

	dialFrom(t, "127.0.0.1", address)
	expectServed(t, opened, false, "a connection without the route's client address")
	dialFrom(t, "127.1.2.4", address)
	expectServed(t, opened, false, "a connection from another route's address")
	dialFrom(t, "127.1.2.3", address)
	expectServed(t, opened, true, "a connection from the route's client address")
}

func TestLoopbackEndpointWithoutClientAddressServesTheNginxWorkerUID(t *testing.T) {
	opened := make(chan net.Conn, 4)
	manager := testSourceLinkManager(t, func(_ string, connection net.Conn) {
		opened <- connection
		_ = connection.Close()
	})
	manager.authorizeUnixPeer = newNginxPeerAuthority("", nil).authorize
	address := freeLoopbackAddress(t, "127.64.0.2")
	if _, err := manager.sync(loopbackCommand(address)); err != nil {
		t.Fatal(err)
	}
	dialFrom(t, "127.0.0.1", address)
	expectServed(t, opened, true, "a connection to an endpoint Opfield gave no client address")
}

func TestLoopbackClientAddressFollowsAChangedBinding(t *testing.T) {
	opened := make(chan net.Conn, 4)
	manager := testSourceLinkManager(t, func(_ string, connection net.Conn) {
		opened <- connection
		_ = connection.Close()
	})
	manager.authorizeUnixPeer = newNginxPeerAuthority("", nil).authorize
	address := freeLoopbackAddress(t, "127.64.0.3")
	if _, err := manager.sync(loopbackCommand(address)); err != nil {
		t.Fatal(err)
	}
	command := loopbackCommand(address)
	command.Bindings[0].Generation = 2
	command.Bindings[0].LoopbackClientAddress = "127.1.2.3"
	if _, err := manager.sync(command); err != nil {
		t.Fatal(err)
	}
	dialFrom(t, "127.0.0.1", address)
	expectServed(t, opened, false, "a connection without the route's client address")
}

func TestLoopbackClientAddressMustBeALoopbackAddress(t *testing.T) {
	for _, value := range []string{"10.0.0.1", "127.1.2", "::1", "127.001.2.3", "localhost"} {
		if _, err := parseSecureLinkLoopbackClientAddress(value); err == nil {
			t.Errorf("client address %q was accepted", value)
		}
	}
	for _, value := range []string{"", "127.1.2.3", "127.63.255.255"} {
		if _, err := parseSecureLinkLoopbackClientAddress(value); err != nil {
			t.Errorf("client address %q: %v", value, err)
		}
	}
	manager := testSourceLinkManager(t, func(string, net.Conn) {})
	command := loopbackCommand(freeLoopbackAddress(t, "127.64.0.4"))
	command.Bindings[0].LoopbackClientAddress = "192.0.2.1"
	if _, err := manager.sync(command); err == nil {
		t.Fatal("a binding with a non-loopback client address was applied")
	}
}

func writeConfig(t *testing.T, dir, name, content string, modified time.Time) {
	t.Helper()
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, modified, modified); err != nil {
		t.Fatal(err)
	}
}

func TestLoopbackClientAddressIsEnforcedOnceEveryConfigIsMarked(t *testing.T) {
	dir := t.TempDir()
	now := time.Now()
	configs := newLoopbackClientConfigs(dir)
	configs.now = func() time.Time { return now }
	const endpoint, client = "127.64.0.9:9443", "127.1.2.3"
	bound := "# opfield-loopback-client " + endpoint + " " + client + "\nupstream a { server " + endpoint + "; }\nserver { location / { proxy_pass http://a;\n proxy_bind " + client + "; } }\n"
	unbound := "upstream b { server " + endpoint + "; }\nserver { location / { proxy_pass http://b; } }\n"

	if !configs.enforced(endpoint, client) {
		t.Fatal("an endpoint no config names is not enforced")
	}

	writeConfig(t, dir, "proxy-host-a.conf", bound, now.Add(-time.Second))
	now = now.Add(loopbackClientScanTTL)
	if configs.enforced(endpoint, client) {
		t.Fatal("enforced while nginx may still run the config before the bind")
	}
	now = now.Add(loopbackClientArmAge)
	if !configs.enforced(endpoint, client) {
		t.Fatal("not enforced although the only config naming the endpoint is marked")
	}

	// A location of the same route Opfield could not bind (here: inside if) leaves the config unmarked.
	partlyBound := "upstream c { server " + endpoint + "; }\nserver { location / { proxy_pass http://c;\n proxy_bind " + client + "; }\n location /x/ { if ($arg_x) { proxy_pass http://c; } } }\n"
	writeConfig(t, dir, "proxy-host-a.conf", partlyBound, now.Add(-time.Hour))
	now = now.Add(loopbackClientScanTTL)
	if configs.enforced(endpoint, client) {
		t.Fatal("enforced although a config binds only some of its passes to the endpoint")
	}
	writeConfig(t, dir, "proxy-host-a.conf", bound, now.Add(-time.Hour))
	now = now.Add(loopbackClientScanTTL)
	if !configs.enforced(endpoint, client) {
		t.Fatal("not enforced after the config is marked again")
	}

	direct := "server { location / { proxy_pass http://" + endpoint + "/; } }\n"
	writeConfig(t, dir, "proxy-host-d.conf", direct, now.Add(-time.Hour))
	now = now.Add(loopbackClientScanTTL)
	if configs.enforced(endpoint, client) {
		t.Fatal("enforced although a config passes to the endpoint directly without the mark")
	}
	_ = os.Remove(filepath.Join(dir, "proxy-host-d.conf"))

	writeConfig(t, dir, "proxy-host-b.conf", unbound, now.Add(-time.Hour))
	now = now.Add(loopbackClientScanTTL)
	if configs.enforced(endpoint, client) {
		t.Fatal("enforced although a config names the endpoint without the mark")
	}
	if !configs.enforced("127.64.0.90:9443", client) || !configs.enforced("127.64.0.9:944", client) {
		t.Fatal("another endpoint follows the configs of this one")
	}
}
