package main

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/opfield/opfield/docker-daemon/internal/config"
)

// The daemon's unit bounds its memory, both as the daemon writes it and as the installer writes it.
func TestDockerDaemonUnitBoundsItsMemory(t *testing.T) {
	for _, unit := range []string{
		dockerDaemonSystemdUnitForDockerUnit(config.Instance(""), "docker.service"),
		dockerDaemonSystemdUnitForDockerUnit(config.Instance(""), ""),
	} {
		service := unit[strings.Index(unit, "[Service]"):strings.Index(unit, "[Install]")]
		if !strings.Contains(service, "\nMemoryMax=2G\n") || !strings.Contains(service, "\nOOMPolicy=kill\n") {
			t.Fatalf("generated unit has no memory bound in [Service]:\n%s", unit)
		}
	}

	script, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "..", "scripts", "setup-docker-node.sh"))
	if err != nil {
		t.Fatalf("read installer: %v", err)
	}
	installed := regexp.MustCompile(`(?s)cat > /etc/systemd/system/\$\{DAEMON_NAME\}\.service <<UNIT.*?\nUNIT\n`).Find(script)
	if installed == nil {
		t.Fatal("installer writes no docker-daemon unit")
	}
	if !strings.Contains(string(installed), "\nMemoryMax=2G\n") || !strings.Contains(string(installed), "\nOOMPolicy=kill\n") {
		t.Fatalf("installed unit has no memory bound:\n%s", installed)
	}
}
