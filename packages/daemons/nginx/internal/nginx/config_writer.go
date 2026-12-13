package nginx

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

func ownedByThisProcess(info os.FileInfo) bool {
	stat, ok := info.Sys().(*syscall.Stat_t)
	return ok && int(stat.Uid) == os.Geteuid()
}

// ConfigFileMode is the mode of nginx config files (*.conf): only the nginx
// master reads them, as root or as the daemon's own user, so other users of
// the node (the nginx workers' user included) cannot read the routes' configs.
const ConfigFileMode os.FileMode = 0o640

// fileMode is the mode WriteAtomic gives path: config files are not
// world-readable; other files (certificates, flags and credentials the
// workers read) keep the usual mode.
func fileMode(path string) os.FileMode {
	if strings.HasSuffix(path, ".conf") {
		return ConfigFileMode
	}
	return 0o644
}

// WriteAtomic writes content to path atomically: write to .tmp, fsync, rename.
func WriteAtomic(path string, content []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0755); err != nil {
		return fmt.Errorf("create dir %s: %w", dir, err)
	}

	tmpPath := path + ".tmp"
	mode := fileMode(path)
	f, err := os.OpenFile(tmpPath, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, mode)
	if err != nil {
		return fmt.Errorf("create temp file: %w", err)
	}
	if err := f.Chmod(mode); err != nil {
		f.Close()
		os.Remove(tmpPath)
		return fmt.Errorf("set temp file mode: %w", err)
	}

	if _, err := f.Write(content); err != nil {
		f.Close()
		os.Remove(tmpPath)
		return fmt.Errorf("write temp file: %w", err)
	}

	if err := f.Sync(); err != nil {
		f.Close()
		os.Remove(tmpPath)
		return fmt.Errorf("fsync temp file: %w", err)
	}

	if err := f.Close(); err != nil {
		os.Remove(tmpPath)
		return fmt.Errorf("close temp file: %w", err)
	}

	if err := os.Rename(tmpPath, path); err != nil {
		os.Remove(tmpPath)
		return fmt.Errorf("rename temp to final: %w", err)
	}

	return nil
}

// ReadFile reads a file, returning nil if it doesn't exist.
func ReadFile(path string) ([]byte, error) {
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return nil, nil
	}
	return data, err
}

// RemoveFile removes a file, ignoring "not exists" errors.
func RemoveFile(path string) error {
	err := os.Remove(path)
	if os.IsNotExist(err) {
		return nil
	}
	return err
}

// RemoveDir removes a directory recursively, ignoring "not exists" errors.
func RemoveDir(path string) error {
	err := os.RemoveAll(path)
	if os.IsNotExist(err) {
		return nil
	}
	return err
}

// CleanTmpFiles removes leftover .tmp files in a directory (crash recovery).
func CleanTmpFiles(dir string) error {
	entries, err := os.ReadDir(dir)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	for _, e := range entries {
		if filepath.Ext(e.Name()) == ".tmp" {
			os.Remove(filepath.Join(dir, e.Name()))
		}
	}
	return nil
}

// RestrictConfigFiles takes read access for other users off the config files
// (*.conf) in dir and off the given files that this process owns: configs
// written before ConfigFileMode. Files of other owners are left alone.
func RestrictConfigFiles(dir string, files ...string) {
	entries, _ := os.ReadDir(dir)
	for _, entry := range entries {
		if entry.Type().IsRegular() && strings.HasSuffix(entry.Name(), ".conf") {
			files = append(files, filepath.Join(dir, entry.Name()))
		}
	}
	for _, path := range files {
		info, err := os.Lstat(path)
		if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0o007 == 0 || !ownedByThisProcess(info) {
			continue
		}
		_ = os.Chmod(path, info.Mode().Perm()&^0o007)
	}
}

// ListConfigs returns all proxy host config filenames in the config directory.
func ListConfigs(configDir string) ([]string, error) {
	entries, err := os.ReadDir(configDir)
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var names []string
	for _, e := range entries {
		if !e.IsDir() && filepath.Ext(e.Name()) == ".conf" {
			names = append(names, e.Name())
		}
	}
	return names, nil
}
