package config

import (
	"os"
	"path/filepath"
	"testing"
)

func TestInstancePaths(t *testing.T) {
	first, err := ParseInstance("")
	if err != nil {
		t.Fatal(err)
	}
	if first.ConfigPath() != "/etc/docker-daemon/config.yaml" || first.StateDir() != "/var/lib/docker-daemon" ||
		first.ServiceName() != "docker-daemon.service" || first.BinaryPath() != "/usr/local/bin/docker-daemon" {
		t.Fatalf("the first instance must keep the paths docker-daemon always had: %+v", first)
	}
	storage, err := ParseInstance(" storage ")
	if err != nil {
		t.Fatal(err)
	}
	if storage.ConfigPath() != "/etc/docker-daemon-storage/config.yaml" || storage.StateDir() != "/var/lib/docker-daemon-storage" ||
		storage.ServiceName() != "docker-daemon-storage.service" || storage.BinaryPath() != "/usr/local/bin/docker-daemon-storage" {
		t.Fatalf("unexpected paths of a named instance: %+v", storage)
	}
	for _, name := range []string{"databases", "../etc", "docker daemon"} {
		if _, err := ParseInstance(name); err == nil {
			t.Fatalf("instance %q must be refused", name)
		}
	}
}

func TestLoadUsesTheInstanceStateDir(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.yaml")
	if err := os.WriteFile(path, []byte("opfield:\n  address: opfield.example.com:9443\ndocker:\n  mode: builder\n  builder:\n    registry_proxy_port: 5444\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv(InstanceEnv, "builder")
	cfg, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.StateDir != "/var/lib/docker-daemon-builder" || cfg.Docker.Builder.RegistryProxyPort != 5444 {
		t.Fatalf("state dir %q, registry proxy port %d", cfg.StateDir, cfg.Docker.Builder.RegistryProxyPort)
	}
	t.Setenv(InstanceEnv, "nginx")
	if _, err := Load(path); err == nil {
		t.Fatal("an unknown instance must be refused")
	}
}

func TestSharesEngineWithDockerProfile(t *testing.T) {
	root := t.TempDir()
	previous := configRoot
	configRoot = root
	t.Cleanup(func() { configRoot = previous })
	write := func(instance Instance, body string) {
		t.Helper()
		if err := os.MkdirAll(root+instance.ConfigDir(), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(root+instance.ConfigPath(), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	write("", "docker:\n  mode: storage\n")
	if SharesEngineWithDockerProfile("") {
		t.Fatal("a storage node alone on its host shares its engine with nobody")
	}
	write("builder", "docker:\n  mode: builder\n")
	if SharesEngineWithDockerProfile("") {
		t.Fatal("a Build Worker has no Docker Engine")
	}
	write("docker", "opfield:\n  address: opfield.example.com:9443\n")
	if !SharesEngineWithDockerProfile("") {
		t.Fatal("a docker-profile instance on the host shares the engine")
	}
	if SharesEngineWithDockerProfile("docker") {
		t.Fatal("an instance does not count itself")
	}
}
