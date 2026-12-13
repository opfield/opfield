package main

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/opfield/opfield/docker-daemon/internal/config"
)

// Image scanners of build mode run inside the daemon's unit: neither the unit the daemon writes nor the one the
// installer writes may cap its memory, or scanning a large image would end the whole daemon.
func TestDockerDaemonUnitLeavesMemoryUncapped(t *testing.T) {
	capped := regexp.MustCompile(`(?m)^(MemoryMax|MemoryHigh|OOMPolicy)=`)
	for _, unit := range []string{
		dockerDaemonSystemdUnitForDockerUnit(config.Instance(""), "docker.service"),
		dockerDaemonSystemdUnitForDockerUnit(config.Instance(""), ""),
	} {
		if !strings.Contains(unit, "[Service]") {
			t.Fatalf("generated unit has no [Service] section:\n%s", unit)
		}
		if capped.MatchString(unit) {
			t.Fatalf("generated unit caps the daemon's memory:\n%s", unit)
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
	if capped.Match(installed) {
		t.Fatalf("installed unit caps the daemon's memory:\n%s", installed)
	}
}
