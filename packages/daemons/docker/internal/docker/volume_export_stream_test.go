package docker

import (
	"bytes"
	"compress/gzip"
	"crypto/rand"
	"io"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func readGzip(t *testing.T, data []byte) []byte {
	t.Helper()
	zr, err := gzip.NewReader(bytes.NewReader(data))
	if err != nil {
		t.Fatalf("gzip reader: %v", err)
	}
	out, err := io.ReadAll(zr)
	if err != nil {
		t.Fatalf("read gzip: %v", err)
	}
	return out
}

func TestVolumeExportStreamCompressesWhileRead(t *testing.T) {
	content := bytes.Repeat([]byte("volume contents "), 64*1024)
	var cleanups atomic.Int32
	stream := newVolumeExportStream(bytes.NewReader(content), func() { cleanups.Add(1) }, defaultVolumeExportMaxBytes)

	archive, err := io.ReadAll(stream)
	if err != nil {
		t.Fatalf("read export: %v", err)
	}
	if !stream.Started() {
		t.Fatal("stream should report that it was read")
	}
	if got := readGzip(t, archive); !bytes.Equal(got, content) {
		t.Fatalf("archive holds %d bytes, want %d", len(got), len(content))
	}
	if err := stream.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}
	if cleanups.Load() != 1 {
		t.Fatalf("cleanup ran %d times, want 1", cleanups.Load())
	}
}

func TestVolumeExportStreamEndsWithAnErrorPastTheSizeLimit(t *testing.T) {
	content := make([]byte, 256*1024)
	if _, err := rand.Read(content); err != nil {
		t.Fatal(err)
	}
	stream := newVolumeExportStream(bytes.NewReader(content), func() {}, 64*1024)
	defer stream.Close()

	archive, err := io.ReadAll(stream)
	if err == nil || !strings.Contains(err.Error(), "exceeds maximum size") {
		t.Fatalf("read error = %v, want the size limit error", err)
	}
	if len(archive) > 64*1024 {
		t.Fatalf("read %d bytes past the 64 KiB limit", len(archive))
	}
}

func TestVolumeExportStreamCloseStopsAnUnfinishedExportOnce(t *testing.T) {
	source, sourceWriter := io.Pipe()
	var cleanups atomic.Int32
	stream := newVolumeExportStream(source, func() {
		cleanups.Add(1)
		// Removing the helper ends the archive the export is still reading.
		_ = sourceWriter.CloseWithError(io.ErrClosedPipe)
	}, defaultVolumeExportMaxBytes)

	go func() { _, _ = sourceWriter.Write(bytes.Repeat([]byte("x"), 1024)) }()

	closed := make(chan struct{})
	go func() {
		_ = stream.Close()
		_ = stream.Close()
		close(closed)
	}()
	select {
	case <-closed:
	case <-time.After(5 * time.Second):
		t.Fatal("close did not stop the export")
	}
	if cleanups.Load() != 1 {
		t.Fatalf("cleanup ran %d times, want 1", cleanups.Load())
	}
	if _, err := stream.Read(make([]byte, 16)); err == nil {
		t.Fatal("a closed export should not be readable")
	}
}

func TestLegacyVolumeExportArchiveKeepsItsSizeLimit(t *testing.T) {
	content := make([]byte, 128*1024)
	if _, err := rand.Read(content); err != nil {
		t.Fatal(err)
	}
	if _, err := gzipTarArchive(bytes.NewReader(content), 16*1024); err == nil {
		t.Fatal("an archive past the limit should be refused")
	}
	small := []byte("small volume")
	archive, err := gzipTarArchive(bytes.NewReader(small), 16*1024)
	if err != nil {
		t.Fatalf("archive: %v", err)
	}
	if got := readGzip(t, archive); !bytes.Equal(got, small) {
		t.Fatalf("archive = %q, want %q", got, small)
	}
}

func TestVolumeExportLimitNeverExceedsTheDefault(t *testing.T) {
	for _, requested := range []int64{0, -1, defaultVolumeExportMaxBytes + 1} {
		if got := volumeExportLimit(requested); got != defaultVolumeExportMaxBytes {
			t.Fatalf("limit for %d = %d, want %d", requested, got, defaultVolumeExportMaxBytes)
		}
	}
	if got := volumeExportLimit(1024); got != 1024 {
		t.Fatalf("limit for 1024 = %d", got)
	}
}

func TestUnreadVolumeExportIsClosedAfterThePickupTimeout(t *testing.T) {
	previous := volumeExportPickupTimeout
	volumeExportPickupTimeout = 20 * time.Millisecond
	defer func() { volumeExportPickupTimeout = previous }()

	p := &DockerPlugin{archiveStreams: newArchiveLiveStore()}
	var unreadCleanups, readCleanups atomic.Int32
	unread := newVolumeExportStream(bytes.NewReader([]byte("unread")), func() { unreadCleanups.Add(1) }, defaultVolumeExportMaxBytes)
	read := newVolumeExportStream(bytes.NewReader([]byte("read")), func() { readCleanups.Add(1) }, defaultVolumeExportMaxBytes)
	if err := p.holdVolumeExportStream("export-unread", unread); err != nil {
		t.Fatal(err)
	}
	if err := p.holdVolumeExportStream("export-read", read); err != nil {
		t.Fatal(err)
	}
	if err := p.holdVolumeExportStream("export-read", newVolumeExportStream(bytes.NewReader(nil), func() {}, 1024)); err == nil {
		t.Fatal("a second export under the same id should be refused")
	}
	reader, ok := p.archiveStreams.reader("export-read", volumeExportArtifactID)
	if !ok {
		t.Fatal("held export should be readable from the archive stream")
	}
	if _, err := reader.Read(make([]byte, 1)); err != nil {
		t.Fatal(err)
	}

	deadline := time.Now().Add(5 * time.Second)
	for unreadCleanups.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if unreadCleanups.Load() != 1 {
		t.Fatal("an export nobody read should be closed after the pickup timeout")
	}
	if _, ok := p.archiveStreams.reader("export-unread", volumeExportArtifactID); ok {
		t.Fatal("a closed export should leave the archive stream")
	}
	if _, ok := p.archiveStreams.reader("export-read", volumeExportArtifactID); !ok || readCleanups.Load() != 0 {
		t.Fatal("an export being read should stay until its reader finishes")
	}
	p.archiveStreams.remove("export-read", volumeExportArtifactID)
	if readCleanups.Load() != 1 {
		t.Fatal("finishing an export should remove its helper")
	}
}
