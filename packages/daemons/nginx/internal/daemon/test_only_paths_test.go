package daemon

import (
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/opfield/opfield/daemon-shared/lifecycle"
	pb "github.com/opfield/opfield/daemon-shared/opfieldv1"
	sharedstate "github.com/opfield/opfield/daemon-shared/state"
	"github.com/opfield/opfield/nginx-daemon/internal/config"
	"github.com/opfield/opfield/nginx-daemon/internal/nginx"
)

func TestTestOnlyConfigGetsThrowAwayTempPathsInEveryServerBlock(t *testing.T) {
	content := "upstream app { server 10.0.0.5:8080; }\nserver {\n listen 80;\n}\nserver{ listen 443 ssl; }\n"
	tested, cleanup, err := withTestOnlyTempPaths(content)
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.Count(tested, "proxy_temp_path "); got != 2 {
		t.Fatalf("proxy temp paths in %d server blocks, want 2:\n%s", got, tested)
	}
	if strings.Count(tested, "client_body_temp_path ") != 2 || strings.Contains(tested, "fastcgi_temp_path") {
		t.Fatalf("unexpected temp paths:\n%s", tested)
	}
	if !strings.Contains(tested, "upstream app { server 10.0.0.5:8080; }") {
		t.Fatalf("the upstream block changed:\n%s", tested)
	}
	dir := strings.Fields(tested[strings.Index(tested, "proxy_temp_path ")+len("proxy_temp_path "):])[0]
	dir = filepath.Dir(strings.TrimSuffix(dir, ";"))
	if _, err := os.Stat(dir); err != nil {
		t.Fatalf("temp directory %s: %v", dir, err)
	}
	cleanup()
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("temp directory %s was kept: %v", dir, err)
	}

	withFastCGI, cleanupFastCGI, err := withTestOnlyTempPaths("server { location / { fastcgi_pass 10.0.0.5:9000; } }")
	if err != nil {
		t.Fatal(err)
	}
	defer cleanupFastCGI()
	if !strings.Contains(withFastCGI, "fastcgi_temp_path ") {
		t.Fatalf("a config using fastcgi has no fastcgi temp path:\n%s", withFastCGI)
	}
}

func testOnlyHandler(t *testing.T, script string, files *bool) (*Handler, string) {
	t.Helper()
	dir := t.TempDir()
	configDir := filepath.Join(dir, "conf.d")
	if err := os.MkdirAll(configDir, 0o755); err != nil {
		t.Fatal(err)
	}
	binary := filepath.Join(dir, "nginx")
	if err := os.WriteFile(binary, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	globalConfig := filepath.Join(dir, "nginx.conf")
	writeSyncTestFile(t, globalConfig, "events {}\nhttp { include "+configDir+"/*.conf; }\n")
	st, err := sharedstate.Load(filepath.Join(dir, "state"))
	if err != nil {
		t.Fatal(err)
	}
	cfg := &config.Config{Nginx: config.NginxConfig{
		Binary: binary, ConfigDir: configDir, CertsDir: filepath.Join(dir, "certs"), GlobalConfig: globalConfig,
	}}
	cfg.Files = lifecycle.FilesConfig{Enabled: files}
	return &Handler{
		cfg: cfg, mgr: nginx.NewManager(binary, configDir, cfg.Nginx.CertsDir, globalConfig), state: st,
		logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
	}, dir
}

func TestTestOnlyApplyTestsTheConfigWithThrowAwayTempPaths(t *testing.T) {
	// The test nginx records the candidate config it was asked to test.
	handler, dir := testOnlyHandler(t, "#!/bin/sh\ncat \"$(dirname \"$0\")\"/conf.d/*.conf >> \"$(dirname \"$0\")\"/tested 2>/dev/null\nexit 0\n", nil)
	result := &pb.CommandResult{Success: true}
	handler.handleApplyConfig(&pb.ApplyConfigCommand{
		HostId: "test-1", ConfigContent: "server { listen 80; }\n", TestOnly: true,
	}, result)
	if !result.Success {
		t.Fatalf("test-only apply failed: %s", result.Error)
	}
	tested, err := os.ReadFile(filepath.Join(dir, "tested"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(tested), "proxy_temp_path ") {
		t.Fatalf("the tested config has no throw-away temp paths:\n%s", tested)
	}
	entries, _ := os.ReadDir(filepath.Join(dir, "conf.d"))
	if len(entries) != 0 {
		t.Fatalf("the tested config was kept: %v", entries)
	}
}

func TestGlobalConfigIsNotWrittenWhileFileAccessIsDisabled(t *testing.T) {
	disabled := false
	handler, _ := testOnlyHandler(t, "#!/bin/sh\nexit 0\n", &disabled)
	before, _ := os.ReadFile(handler.cfg.Nginx.GlobalConfig)
	result := &pb.CommandResult{Success: true}
	handler.handleUpdateGlobalConfig(&pb.UpdateGlobalConfigCommand{Content: "events {}\nhttp {}\n"}, result)
	if result.Success || !strings.Contains(result.Error, "file access is disabled") {
		t.Fatalf("global config update with file access disabled: success=%v error=%q", result.Success, result.Error)
	}
	after, _ := os.ReadFile(handler.cfg.Nginx.GlobalConfig)
	if string(after) != string(before) {
		t.Fatalf("nginx.conf changed to %q", after)
	}
}

func TestConfigFilesAreNotReadableByOtherUsers(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "proxy-host-1.conf")
	if err := nginx.WriteAtomic(path, []byte("server {}\n")); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(path); err != nil || info.Mode().Perm()&0o007 != 0 {
		t.Fatalf("written config mode: %v %v", info.Mode(), err)
	}
	old := filepath.Join(dir, "proxy-host-2.conf")
	if err := os.WriteFile(old, []byte("server {}\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(old, 0o644); err != nil {
		t.Fatal(err)
	}
	flag := filepath.Join(dir, "maintenance-1")
	if err := nginx.WriteAtomic(flag, []byte("maintenance\n")); err != nil {
		t.Fatal(err)
	}
	nginx.RestrictConfigFiles(dir)
	if info, err := os.Stat(old); err != nil || info.Mode().Perm() != 0o640 {
		t.Fatalf("config written before: mode %v %v", info.Mode(), err)
	}
	if info, err := os.Stat(flag); err != nil || info.Mode().Perm() != 0o644 {
		t.Fatalf("a file the workers read: mode %v %v", info.Mode(), err)
	}
}
