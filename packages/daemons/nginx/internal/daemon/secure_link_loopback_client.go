package daemon

import (
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// A link's loopback endpoint carries no process credentials: the uid check
// (authorizeLoopback) lets in any process of the nginx workers' user. Opfield
// therefore gives each link a client address, unique to the route the link
// belongs to (ProxySecureLinkBinding.loopback_client_address), and renders
// `proxy_bind <client address>` next to every proxy_pass that reaches the
// link. The endpoint then accepts loopback connections from that address only.
//
// Enforcement waits for the configs: the client address is enforced while
// every config file that names the endpoint binds it, and the newest of them
// is older than loopbackClientArmAge (a reload in progress still runs the
// previous config). A config that names the endpoint without the bind (one
// rendered by an older Opfield, or a raw config) keeps the uid check alone,
// and so does a backend that sends no client address.
const (
	loopbackClientArmAge = 15 * time.Second
	// loopbackClientScanTTL bounds how often the configs are read again; they
	// are read only for a connection from another address.
	loopbackClientScanTTL  = 2 * time.Second
	loopbackClientMaxBytes = 4 << 20
)

// parseSecureLinkLoopbackClientAddress validates a client address: an IPv4
// loopback address in canonical form ("" when none was given).
func parseSecureLinkLoopbackClientAddress(value string) (string, error) {
	if value == "" {
		return "", nil
	}
	ip := net.ParseIP(value).To4()
	if ip == nil || !ip.IsLoopback() || ip.String() != value {
		return "", fmt.Errorf("invalid proxy secure-link loopback client address %q", value)
	}
	return value, nil
}

type loopbackConfigFile struct {
	content  string
	modified time.Time
}

// loopbackClientConfigs reads the node's nginx configs to tell whether a
// link's client address is enforced.
type loopbackClientConfigs struct {
	dir string
	now func() time.Time

	mu      sync.Mutex
	scanned time.Time
	files   []loopbackConfigFile
}

func newLoopbackClientConfigs(dir string) *loopbackClientConfigs {
	return &loopbackClientConfigs{dir: dir, now: time.Now}
}

func (c *loopbackClientConfigs) snapshot() []loopbackConfigFile {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := c.now()
	if c.files != nil && now.Sub(c.scanned) < loopbackClientScanTTL {
		return c.files
	}
	files := make([]loopbackConfigFile, 0)
	entries, _ := os.ReadDir(c.dir)
	for _, entry := range entries {
		if !entry.Type().IsRegular() || !strings.HasSuffix(entry.Name(), ".conf") {
			continue
		}
		file, err := os.Open(filepath.Join(c.dir, entry.Name()))
		if err != nil {
			continue
		}
		info, statErr := file.Stat()
		content, readErr := io.ReadAll(io.LimitReader(file, loopbackClientMaxBytes))
		_ = file.Close()
		if statErr != nil || readErr != nil {
			continue
		}
		files = append(files, loopbackConfigFile{content: string(content), modified: info.ModTime()})
	}
	c.files, c.scanned = files, now
	return files
}

func namesLoopbackEndpoint(config, address string) bool {
	if !strings.Contains(config, address) {
		return false
	}
	for _, match := range secureLinkLoopbackReference.FindAllStringSubmatch(config, -1) {
		if match[1] == address {
			return true
		}
	}
	return false
}

func bindsLoopbackClient(config, client string) bool {
	return strings.Contains(config, "proxy_bind "+client+";") || strings.Contains(config, "grpc_bind "+client+";")
}

// enforced reports whether the endpoint address accepts loopback connections
// from client only.
func (c *loopbackClientConfigs) enforced(address, client string) bool {
	if c == nil || c.dir == "" {
		return true
	}
	var newest time.Time
	for _, file := range c.snapshot() {
		if !namesLoopbackEndpoint(file.content, address) {
			continue
		}
		if !bindsLoopbackClient(file.content, client) {
			return false
		}
		if file.modified.After(newest) {
			newest = file.modified
		}
	}
	return newest.IsZero() || c.now().Sub(newest) >= loopbackClientArmAge
}

// loopbackClientAllowed reports whether a connection accepted on a binding's
// loopback endpoint comes from an address the endpoint serves.
func (m *sourceLinkManager) loopbackClientAllowed(binding *sourceLinkBinding, connection net.Conn) bool {
	binding.leaseMu.Lock()
	address, client := binding.loopAddr, binding.clientAddr
	binding.leaseMu.Unlock()
	if client == "" {
		return true
	}
	if remote, ok := connection.RemoteAddr().(*net.TCPAddr); ok && remote.IP.String() == client {
		return true
	}
	return !m.loopbackClients.enforced(address, client)
}
