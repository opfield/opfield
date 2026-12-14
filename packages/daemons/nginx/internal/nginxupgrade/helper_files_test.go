package nginxupgrade

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

// helperHost is a scratch host for the helper's file steps: its nginx configuration and state directories live in a
// temporary directory, and a file outside the configuration stands for anything else on the host.
type helperHost struct {
	root    string
	conf    string
	outside string
}

func newHelperHost(t *testing.T) helperHost {
	t.Helper()
	root := t.TempDir()
	host := helperHost{root: root, conf: filepath.Join(root, "etc", "nginx"), outside: filepath.Join(root, "outside")}
	for _, dir := range []string{host.conf, host.outside, filepath.Join(root, "state")} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	return host
}

// run sources the helper as a library (as the installer does), points it at the scratch host and runs script.
func (h helperHost) run(t *testing.T, script string) (string, error) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "nginx-upgrade.sh")
	if err := os.WriteFile(path, Script, 0o644); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("/bin/sh", "-c",
		`ONU_LIBRARY=1; . "$0"; ONU_NGINX_DIR="$1/etc/nginx"; ONU_STATE_DIR="$1/state"; `+script, path, h.root)
	cmd.Env = []string{"PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"}
	output, err := cmd.CombinedOutput()
	return string(output), err
}

func (h helperHost) write(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func readText(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func TestHelperDoesNotNameThePidFileThroughALinkedNginxConf(t *testing.T) {
	host := newHelperHost(t)
	secret := filepath.Join(host.outside, "secret")
	host.write(t, secret, "secret\n")
	if err := os.Symlink(secret, filepath.Join(host.conf, "nginx.conf")); err != nil {
		t.Fatal(err)
	}

	output, err := host.run(t, `onu_name_pid_file /run/nginx/nginx.pid`)

	if err == nil {
		t.Fatalf("naming the pid file through a link succeeded: %s", output)
	}
	if got := readText(t, secret); got != "secret\n" {
		t.Fatalf("the file the link names changed: %q", got)
	}
}

func TestHelperNamesThePidFileInARegularNginxConf(t *testing.T) {
	host := newHelperHost(t)
	conf := filepath.Join(host.conf, "nginx.conf")
	host.write(t, conf, "events {}\n")

	if output, err := host.run(t, `onu_name_pid_file /run/nginx/nginx.pid`); err != nil {
		t.Fatalf("naming the pid file failed: %v: %s", err, output)
	}

	if got := readText(t, conf); !strings.Contains(got, "pid /run/nginx/nginx.pid;\n") || !strings.HasSuffix(got, "events {}\n") {
		t.Fatalf("nginx.conf after naming the pid file: %q", got)
	}
}

func TestHelperPutsBackAPackageChangeWithoutFollowingALink(t *testing.T) {
	host := newHelperHost(t)
	mime := filepath.Join(host.conf, "mime.types")
	target := filepath.Join(host.outside, "target")
	host.write(t, mime, "types {}\n")
	host.write(t, target, "target\n")
	work := filepath.Join(host.root, "state", "work")
	if err := os.MkdirAll(work, 0o700); err != nil {
		t.Fatal(err)
	}
	if output, err := host.run(t, `onu_snapshot "$1/state/work"`); err != nil {
		t.Fatalf("snapshot failed: %v: %s", err, output)
	}
	// What a package left there, then a link put in its place before the helper puts the file back.
	if err := os.Remove(mime); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, mime); err != nil {
		t.Fatal(err)
	}

	output, _ := host.run(t, `onu_put_back "$1/state/work" "$1/etc/nginx/mime.types"`)

	if got := readText(t, target); got != "target\n" {
		t.Fatalf("the file the link names changed: %q (%s)", got, output)
	}
}

// As root, on a configuration another user owns: every step on it runs as that user.
func TestHelperWorksOnAnotherUsersConfigurationAsThatUser(t *testing.T) {
	if os.Geteuid() != 0 {
		t.Skip("needs root to switch to the configuration's user")
	}
	if output, err := exec.Command("setpriv", "--help").CombinedOutput(); err != nil ||
		!strings.Contains(string(output), "--ambient-caps") {
		t.Skip("util-linux setpriv is not installed")
	}
	host := newHelperHost(t)
	const nobody = 65534
	conf := filepath.Join(host.conf, "nginx.conf")
	host.write(t, conf, "events {}\n")
	// Only root may read this one: a step root ran on the configuration could copy it.
	secret := filepath.Join(host.outside, "secret")
	host.write(t, secret, "secret\n")
	if err := os.Chmod(secret, 0o600); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{filepath.Dir(host.root), host.root, filepath.Join(host.root, "etc"), host.outside} {
		if err := os.Chmod(path, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(secret, filepath.Join(host.conf, "secret.conf")); err != nil {
		t.Fatal(err)
	}
	if err := filepath.Walk(host.conf, func(path string, _ os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		return os.Lchown(path, nobody, nobody)
	}); err != nil {
		t.Fatal(err)
	}

	output, err := host.run(t, `onu_tree_uid; onu_as_uid "$(onu_tree_uid)" id -u`)
	if err != nil || output != "65534\n65534\n" {
		t.Fatalf("the configuration's user: %v: %q", err, output)
	}
	if output, err := host.run(t, `onu_read_file "$1/etc/nginx/secret.conf"`); err == nil || strings.Contains(output, "secret\n") {
		t.Fatalf("a link in the configuration was read as root: %v: %q", err, output)
	}
	if output, err := host.run(t, `printf 'new\n' | onu_write_file "$1/etc/nginx/conf.d/added.conf"`); err != nil {
		t.Fatalf("writing as the configuration's user failed: %v: %s", err, output)
	}
	info, err := os.Stat(filepath.Join(host.conf, "conf.d", "added.conf"))
	if err != nil {
		t.Fatal(err)
	}
	if owner := info.Sys().(*syscall.Stat_t).Uid; owner != nobody {
		t.Fatalf("a file written in the configuration belongs to uid %d, not its user", owner)
	}
}
