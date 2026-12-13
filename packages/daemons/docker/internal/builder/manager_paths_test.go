package builder

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	pb "github.com/opfield/opfield/daemon-shared/opfieldv1"
)

func checkoutFixture(t *testing.T) string {
	t.Helper()
	checkout := filepath.Join(t.TempDir(), "checkout")
	if err := os.MkdirAll(filepath.Join(checkout, "apps", "api"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(checkout, "apps", "api", "Dockerfile"), []byte("FROM scratch\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return checkout
}

func symlink(t *testing.T, target, link string) {
	t.Helper()
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
}

func TestContainedPathAcceptsRealPathsInsideTheCheckout(t *testing.T) {
	checkout := checkoutFixture(t)
	for _, relative := range []string{".", "apps", "apps/api", "apps/api/Dockerfile"} {
		resolved, err := containedPath(checkout, relative)
		if err != nil {
			t.Fatalf("%s: %v", relative, err)
		}
		if resolved != filepath.Join(checkout, relative) {
			t.Fatalf("%s resolved to %s", relative, resolved)
		}
	}
	// A path missing from the commit is left to the caller, which names it as absent.
	if _, err := containedPath(checkout, "missing/Dockerfile"); err != nil {
		t.Fatalf("missing path: %v", err)
	}
}

func TestContainedPathRefusesSymbolicLinks(t *testing.T) {
	checkout := checkoutFixture(t)
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "Dockerfile"), []byte("FROM scratch\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	symlink(t, "/etc", filepath.Join(checkout, "ctx"))
	symlink(t, outside, filepath.Join(checkout, "outside"))
	symlink(t, filepath.Join(outside, "Dockerfile"), filepath.Join(checkout, "Dockerfile"))
	symlink(t, "apps/api", filepath.Join(checkout, "inside"))
	symlink(t, "api/Dockerfile", filepath.Join(checkout, "apps", "Dockerfile"))
	for _, relative := range []string{"ctx", "ctx/ssl", "outside", "outside/Dockerfile", "Dockerfile", "inside", "inside/Dockerfile", "apps/Dockerfile"} {
		if _, err := containedPath(checkout, relative); err == nil || !strings.Contains(err.Error(), "symbolic link") {
			t.Fatalf("%s: expected a symbolic link refusal, got %v", relative, err)
		}
	}
	for _, relative := range []string{"..", "../other", "apps/../../other"} {
		if _, err := containedPath(checkout, relative); err == nil {
			t.Fatalf("%s: expected a refusal", relative)
		}
	}
}

func TestBuildRefusesASymlinkedContextOrDockerfileBeforeRunningBuildKit(t *testing.T) {
	checkout := checkoutFixture(t)
	symlink(t, "/etc", filepath.Join(checkout, "ctx"))
	symlink(t, "/etc/hostname", filepath.Join(checkout, "Dockerfile"))
	manager := &Manager{}
	for _, paths := range [][2]string{{"ctx", "apps/api/Dockerfile"}, {".", "Dockerfile"}, {"ctx", "ctx/hostname"}} {
		command := &pb.DockerBuildCommand{BuildId: "build", ContextPath: paths[0], DockerfilePath: paths[1], Platform: "linux/amd64"}
		err := manager.build(context.Background(), command, checkout, filepath.Join(t.TempDir(), "metadata.json"), "image")
		if err == nil || !strings.Contains(err.Error(), "symbolic link") {
			t.Fatalf("context %q, Dockerfile %q: expected a symbolic link refusal, got %v", paths[0], paths[1], err)
		}
	}
}
