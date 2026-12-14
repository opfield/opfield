package nginx

import (
	"os"
	"regexp"
)

var (
	pcreJitPattern = regexp.MustCompile(`(?m)^\s*pcre_jit\s+`)
	// The events block is in the main context of every nginx.conf, after any load_module line.
	eventsBlockPattern = regexp.MustCompile(`(?m)^[ \t]*events[ \t]*\{`)
)

// EnsurePcreJit compiles the regular expressions of route configs (rewrite sources, locations, maps) with PCRE JIT on
// nodes installed before the installer set it: an nginx.conf that does not set pcre_jit gets `pcre_jit on;` in its
// main context, before the events block. A value the operator set is kept. It returns the previous content so a
// caller whose test of the result fails can put it back, and whether the file changed.
func EnsurePcreJit(nginxConfPath string) ([]byte, bool, error) {
	data, err := os.ReadFile(nginxConfPath)
	if err != nil {
		return nil, false, err
	}
	content := string(data)
	if pcreJitPattern.MatchString(content) {
		return data, false, nil
	}
	location := eventsBlockPattern.FindStringIndex(content)
	if location == nil {
		return data, false, nil
	}
	next := content[:location[0]] + "# Opfield: compiled regular expressions (auto-injected)\npcre_jit on;\n\n" + content[location[0]:]
	return data, true, WriteAtomic(nginxConfPath, []byte(next))
}
