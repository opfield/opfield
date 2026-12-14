package main

import (
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/opfield/opfield/daemon-shared/updateauth"
)

// repoRoot is the root of this source tree, seen from this package.
var repoRoot = filepath.Join("..", "..", "..", "..", "..")

// requireSourceTree skips a test when this package is built outside a full source tree.
func requireSourceTree(t *testing.T) {
	t.Helper()
	for _, rel := range []string{primaryPEMPath, daemonTrustPath, backendTrust, "scripts"} {
		if _, err := os.Stat(filepath.Join(repoRoot, rel)); err != nil {
			t.Skipf("no source tree around this package: %v", err)
		}
	}
}

// copyTrustTree copies the files that hold the update signing trust of this source tree into a temporary tree, so a
// test edits the real formats without touching the checkout.
func copyTrustTree(t *testing.T) string {
	t.Helper()
	requireSourceTree(t)
	installers, err := installerFiles(repoRoot)
	if err != nil {
		t.Fatal(err)
	}
	files := []string{primaryPEMPath, daemonTrustPath, backendTrust}
	for _, path := range installers {
		rel, err := filepath.Rel(repoRoot, path)
		if err != nil {
			t.Fatal(err)
		}
		files = append(files, rel)
	}
	dir := t.TempDir()
	for _, rel := range files {
		data, err := os.ReadFile(filepath.Join(repoRoot, rel))
		if err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Dir(filepath.Join(dir, rel)), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, rel), data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func publicPEMFile(t *testing.T, key ed25519.PublicKey) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "public.pem")
	if err := os.WriteFile(path, []byte("-----BEGIN PUBLIC KEY-----\n"+slotLine(key)+"\n-----END PUBLIC KEY-----\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	return path
}

func signedManifest(t *testing.T, keyFile string) string {
	t.Helper()
	privatePEM, err := os.ReadFile(keyFile)
	if err != nil {
		t.Fatal(err)
	}
	envelope, err := json.Marshal(updateauth.SignPayload(parsePrivateKey(privatePEM), []byte(`{"kind":"daemon-binary"}`)))
	if err != nil {
		t.Fatal(err)
	}
	return string(envelope)
}

func accepts(t *testing.T, trust treeTrust, manifest string) bool {
	t.Helper()
	keys, err := trust.keys()
	if err != nil {
		t.Fatal(err)
	}
	_, _, err = updateauth.OpenEnvelope(manifest, keys)
	return err == nil
}

// The trust this tree carries is one trust: every copy agrees and parses, and the release key is its primary.
func TestTheTreeCarriesOneTrust(t *testing.T) {
	requireSourceTree(t)
	trust, err := readTreeTrust(repoRoot)
	if err != nil {
		t.Fatal(err)
	}
	pemData, err := os.ReadFile(filepath.Join(repoRoot, primaryPEMPath))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(pemData), trust.Primary) {
		t.Fatalf("primary %s is not the key of %s", trust.Primary, primaryPEMPath)
	}
}

// The standby key added with the tool verifies; after `rotate` it is the primary key everywhere, an artifact of the
// old key is refused and one of the standby key accepted.
func TestTrustRotationEditsEveryCopy(t *testing.T) {
	repo := copyTrustTree(t)
	before, err := readTreeTrust(repo)
	if err != nil {
		t.Fatal(err)
	}
	standbyKeyFile, standby := newKeyFile(t)
	nextStandbyFile, nextStandby := newKeyFile(t)

	// The tree may carry a standby key already: the test key replaces it.
	withStandby, err := addStandby(before, readKeyLine(standbyKeyFile), true)
	if err != nil {
		t.Fatal(err)
	}
	if err := writeTreeTrust(repo, withStandby); err != nil {
		t.Fatal(err)
	}
	afterAdd, err := readTreeTrust(repo)
	if err != nil {
		t.Fatal(err)
	}
	if afterAdd.Primary != before.Primary || afterAdd.Secondary != slotLine(standby) {
		t.Fatalf("after add-standby: %+v", afterAdd)
	}
	if !accepts(t, afterAdd, signedManifest(t, standbyKeyFile)) {
		t.Fatal("an artifact of the standby key is refused once it is in its slot")
	}
	if _, err := addStandby(afterAdd, readKeyLine(nextStandbyFile), false); err == nil {
		t.Fatal("add-standby replaced a standby key without --replace")
	}

	rotated, err := rotateKeys(afterAdd, readKeyLine(publicPEMFile(t, nextStandby)))
	if err != nil {
		t.Fatal(err)
	}
	if err := writeTreeTrust(repo, rotated); err != nil {
		t.Fatal(err)
	}
	after, err := readTreeTrust(repo)
	if err != nil {
		t.Fatal(err)
	}
	oldID := keyIDOfLine(before.Primary)
	if after.Primary != slotLine(standby) || after.Secondary != slotLine(nextStandby) || !contains(after.Revoked, oldID) {
		t.Fatalf("after rotate: %+v", after)
	}
	if !accepts(t, after, signedManifest(t, standbyKeyFile)) {
		t.Fatal("an artifact of the standby key is refused after the rotation")
	}
	if !accepts(t, after, signedManifest(t, nextStandbyFile)) {
		t.Fatal("an artifact of the next standby key is refused")
	}

	// The copies a release builds from: the primary PEM, and the formats the installer test reads.
	pemData, err := os.ReadFile(filepath.Join(repo, primaryPEMPath))
	if err != nil {
		t.Fatal(err)
	}
	if key, err := updateauth.ParsePublicKey(string(pemData)); err != nil || !key.Equal(standby) {
		t.Fatalf("%s holds another key: %v", primaryPEMPath, err)
	}
	ts, err := os.ReadFile(filepath.Join(repo, backendTrust))
	if err != nil {
		t.Fatal(err)
	}
	if !tsRevoked.Match(ts) || !strings.Contains(string(tsRevoked.Find(ts)), "\n  '"+oldID+"',\n") {
		t.Fatalf("%s revocation list:\n%s", backendTrust, ts)
	}
	goSource, err := os.ReadFile(filepath.Join(repo, daemonTrustPath))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(goRevoked.Find(goSource)), `"`+oldID+`"`) {
		t.Fatalf("%s revocation list", daemonTrustPath)
	}
	installers, err := installerFiles(repo)
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range installers {
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		line := shRevoked.FindSubmatch(data)
		if line == nil || !contains(strings.Fields(string(line[1])), oldID) || string(line[2]) != " # key ids, separated by spaces" {
			t.Fatalf("%s revocation line", path)
		}
	}
}

// A release that revokes the primary key must be signed by another key, so revoking the primary key on its own is
// refused (rotate does it); revoking the standby key empties its slot.
func TestTrustRevocation(t *testing.T) {
	repo := copyTrustTree(t)
	current, err := readTreeTrust(repo)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := revokeKey(current, keyIDOfLine(current.Primary)); err == nil {
		t.Fatal("the primary key was revoked without a rotation")
	}
	if _, err := revokeKey(current, "not-an-id"); err == nil {
		t.Fatal("a malformed key id was revoked")
	}
	standbyKeyFile, _ := newKeyFile(t)
	withStandby, err := addStandby(current, readKeyLine(standbyKeyFile), true)
	if err != nil {
		t.Fatal(err)
	}
	revoked, err := revokeKey(withStandby, keyIDOfLine(withStandby.Secondary))
	if err != nil {
		t.Fatal(err)
	}
	if revoked.Secondary != "" {
		t.Fatal("a revoked standby key stays in its slot")
	}
	if err := writeTreeTrust(repo, revoked); err != nil {
		t.Fatal(err)
	}
	after, err := readTreeTrust(repo)
	if err != nil {
		t.Fatal(err)
	}
	if accepts(t, after, signedManifest(t, standbyKeyFile)) {
		t.Fatal("an artifact of the revoked standby key is accepted")
	}
	if _, err := addStandby(after, readKeyLine(standbyKeyFile), false); err == nil {
		t.Fatal("a revoked key went back into the standby slot")
	}
	if _, err := rotateKeys(after, ""); err == nil {
		t.Fatal("a rotation without a standby key was accepted")
	}
}

func TestTrustCopiesThatDisagreeAreNotEdited(t *testing.T) {
	repo := copyTrustTree(t)
	installers, err := installerFiles(repo)
	if err != nil {
		t.Fatal(err)
	}
	_, other := newKeyFile(t)
	data, err := os.ReadFile(installers[0])
	if err != nil {
		t.Fatal(err)
	}
	data = shSecondary.ReplaceAll(data, []byte("UPDATE_TRUST_SECONDARY='"+slotLine(other)+"'"))
	if err := os.WriteFile(installers[0], data, 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := readTreeTrust(repo); !errors.Is(err, errTrustDisagree) {
		t.Fatalf("copies that disagree: %v", err)
	}
}
