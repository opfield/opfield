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
// `proxy_bind <client address>` next to the passes that reach the link.
//
// A config binds every pass to an endpoint only where Opfield could place the
// bind; it then starts with the line
// `# opfield-loopback-client <endpoint> <client address>`. The client address
// is enforced while every config file that names the endpoint carries that
// line, and the newest of them is older than loopbackClientArmAge (a reload in
// progress still runs the previous config). A config that names the endpoint
// without it (a pass Opfield could not bind, one rendered by an older Opfield,
// a raw config) keeps the uid check alone, and so does a backend that sends no
// client address.
const (
	loopbackClientMarker = "# opfield-loopback-client"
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

// namesLoopbackEndpoint reports whether config mentions the endpoint address
// anywhere (an upstream server, a pass target), not as part of a longer one.
func namesLoopbackEndpoint(config, address string) bool {
	for offset := 0; ; {
		index := strings.Index(config[offset:], address)
		if index < 0 {
			return false
		}
		start, end := offset+index, offset+index+len(address)
		before := start == 0 || !isAddressByte(config[start-1])
		after := end == len(config) || config[end] < '0' || config[end] > '9'
		if before && after {
			return true
		}
		offset = start + 1
	}
}

func isAddressByte(b byte) bool {
	return b == '.' || (b >= '0' && b <= '9')
}

// marksLoopbackClient reports whether config binds every pass to the endpoint
// to client (the line Opfield renders for it).
func marksLoopbackClient(config, address, client string) bool {
	marker := loopbackClientMarker + " " + address + " " + client
	for _, line := range strings.Split(config, "\n") {
		if strings.TrimRight(line, " \t\r") == marker {
			return true
		}
	}
	return false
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
		if !marksLoopbackClient(file.content, address, client) {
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
