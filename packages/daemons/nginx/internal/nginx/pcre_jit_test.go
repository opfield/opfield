package nginx

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestEnsurePcreJitAddsItBeforeTheEventsBlockOnce(t *testing.T) {
	dir := t.TempDir()
	for name, tc := range map[string]struct {
		in      string
		changed bool
		want    string
	}{
		"missing":      {"load_module modules/x.so;\nworker_processes auto;\n\nevents {\n    worker_connections 8192;\n}\nhttp {\n}\n", true, "worker_processes auto;\n\n# Opfield: compiled regular expressions (auto-injected)\npcre_jit on;\n\nevents {"},
		"operator off": {"pcre_jit off;\nevents {}\nhttp {}\n", false, "pcre_jit off;"},
		"no events":    {"http {}\n", false, "http {}"},
	} {
		path := filepath.Join(dir, strings.ReplaceAll(name, " ", "-")+".conf")
		if err := os.WriteFile(path, []byte(tc.in), 0o644); err != nil {
			t.Fatal(err)
		}
		previous, changed, err := EnsurePcreJit(path)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		got, _ := os.ReadFile(path)
		if changed != tc.changed || string(previous) != tc.in || !strings.Contains(string(got), tc.want) {
			t.Fatalf("%s: changed %v, got %q", name, changed, got)
		}
		if strings.Count(string(got), "pcre_jit") > 1 {
			t.Fatalf("%s: pcre_jit set twice: %q", name, got)
		}
		// A second run changes nothing.
		if _, again, err := EnsurePcreJit(path); err != nil || again {
			t.Fatalf("%s: second run changed %v (%v)", name, again, err)
		}
	}
}
