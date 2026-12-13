package daemon

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// nginx -t creates the temp directories a config names, as the user nginx
// runs as. A config Opfield only tests (ApplyConfigCommand.test_only) gets
// throw-away temp paths: every server block of it starts with temp path
// directives that point into a fresh directory, removed after the test. A
// temp path the tested config sets in the same server block is a duplicate
// nginx refuses, so the test fails instead of creating it.
var testOnlyServerBlock = regexp.MustCompile(`(^|[\s;{}])server\s*\{`)

// testOnlyTempModules are the temp paths of modules a config may use; the
// proxy module and the request body are always there, the others only when
// the config uses them (nginx may be built without them).
var testOnlyTempModules = []struct {
	directive string
	used      string
}{
	{"client_body_temp_path", ""},
	{"proxy_temp_path", ""},
	{"fastcgi_temp_path", "fastcgi_"},
	{"uwsgi_temp_path", "uwsgi_"},
	{"scgi_temp_path", "scgi_"},
}

// withTestOnlyTempPaths returns content with throw-away temp paths in every
// server block and the function that removes them; on error content is
// returned unchanged.
func withTestOnlyTempPaths(content string) (string, func(), error) {
	dir, err := os.MkdirTemp("", "opfield-nginx-test-")
	if err != nil {
		return content, func() {}, err
	}
	cleanup := func() { _ = os.RemoveAll(dir) }
	var directives strings.Builder
	for _, module := range testOnlyTempModules {
		if module.used != "" && !strings.Contains(content, module.used) {
			continue
		}
		directives.WriteString(" " + module.directive + " " + filepath.Join(dir, strings.TrimSuffix(module.directive, "_temp_path")) + ";")
	}
	inserted := testOnlyServerBlock.ReplaceAllStringFunc(content, func(match string) string {
		return match + directives.String()
	})
	return inserted, cleanup, nil
}
