package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"flag"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"

	"github.com/opfield/opfield/daemon-shared/legacycompat"
	"github.com/opfield/opfield/daemon-shared/updateauth"
)

// Offline signing (config/update-trust/README.md): the release workflow writes the payloads it would sign as signing
// requests (sign --request), the key holder signs them on an offline machine (sign-requests --key-file), and the
// workflow takes the signed manifests only when verify finds them signed by a trusted key and equal to its own
// requests.

// releaseTrust is the trust offline signatures are checked against: the one this tool is built with. Tests substitute
// it.
var releaseTrust = updateauth.CompiledTrust

// requestKinds are the manifest kinds sign-requests signs: what sign writes, nothing else (an opfield-image manifest
// carries the app image kind installed releases read).
var requestKinds = map[string]bool{
	legacycompat.AppImageManifestKind: true,
	"relay-image":                     true,
	"daemon-binary":                   true,
	updateauth.WitnessBinaryKind:      true,
	"node-installers":                 true,
}

// keyID prints the id and the slot line of a key: the id is what a revocation names, the slot line what the standby
// slot holds. It reads a public key PEM, or a private key PEM and prints its public half.
func keyID(args []string) {
	flags := flag.NewFlagSet("key-id", flag.ExitOnError)
	keyFile := flags.String("key", "", "public or private key PEM file")
	must(flags.Parse(args))
	if *keyFile == "" {
		die("--key is required")
	}
	data, err := os.ReadFile(*keyFile)
	must(err)
	key, err := publicKeyOf(data)
	must(err)
	printKey(key)
}

// publicKeyOf reads an Ed25519 public key from a PUBLIC KEY PEM (or its base64 body) or a PRIVATE KEY PEM.
func publicKeyOf(data []byte) (ed25519.PublicKey, error) {
	if block, _ := pem.Decode(data); block != nil && block.Type == "PRIVATE KEY" {
		parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
		if err != nil {
			return nil, err
		}
		private, ok := parsed.(ed25519.PrivateKey)
		if !ok {
			return nil, errors.New("private key is not Ed25519")
		}
		return private.Public().(ed25519.PublicKey), nil
	}
	return updateauth.ParsePublicKey(string(data))
}

func slotLine(key ed25519.PublicKey) string {
	der, err := x509.MarshalPKIXPublicKey(key)
	must(err)
	return base64.StdEncoding.EncodeToString(der)
}

func printKey(key ed25519.PublicKey) {
	id, err := updateauth.PublicKeyID(key)
	must(err)
	fmt.Printf("key id:    %s\npublic key: %s\n", id, slotLine(key))
}

// signRequests signs every signing request under --requests into a manifest under --out at the same relative path.
// It signs only payloads of the manifest kinds sign writes, prints what it signed, and refuses a key the trust of this
// tool does not hold, since installations would refuse its manifests.
func signRequests(args []string) {
	flags := flag.NewFlagSet("sign-requests", flag.ExitOnError)
	requests := flags.String("requests", "", "directory of signing requests (sign --request)")
	out := flags.String("out", "", "directory for the signed manifests")
	keyFile := flags.String("key-file", "", "private key PEM file; default: UPDATE_SIGNING_PRIVATE_KEY_PEM_B64")
	must(flags.Parse(args))
	if *requests == "" || *out == "" {
		die("--requests and --out are required")
	}
	privateKey := loadPrivateKey(*keyFile)
	must(checkTrusted(privateKey.Public().(ed25519.PublicKey)))

	files, err := requestFiles(*requests)
	must(err)
	if len(files) == 0 {
		die("no signing requests under %s", *requests)
	}
	for _, rel := range files {
		payload, err := os.ReadFile(filepath.Join(*requests, rel))
		must(err)
		payload = bytes.TrimRight(payload, "\n")
		summary, err := describeRequest(payload)
		if err != nil {
			die("%s: %v", rel, err)
		}
		target := filepath.Join(*out, rel)
		must(os.MkdirAll(filepath.Dir(target), 0o755))
		writeEnvelope(target, updateauth.SignPayload(privateKey, payload))
		fmt.Printf("signed %s: %s\n", rel, summary)
	}
}

// checkTrusted fails unless key is a trusted key of this build that is not revoked.
func checkTrusted(key ed25519.PublicKey) error {
	keys, err := releaseTrust().Keys()
	if err != nil {
		return err
	}
	for _, trusted := range keys {
		if trusted.Equal(key) {
			return nil
		}
	}
	id, _ := updateauth.PublicKeyID(key)
	return fmt.Errorf("key %s is not a trusted update signing key of this release (update-trust trust show)", id)
}

// requestFiles lists the regular *.json files under dir, relative to it, sorted.
func requestFiles(dir string) ([]string, error) {
	var files []string
	err := filepath.WalkDir(dir, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			return nil
		}
		if !entry.Type().IsRegular() {
			return fmt.Errorf("%s is not a regular file", path)
		}
		rel, err := filepath.Rel(dir, path)
		if err != nil {
			return err
		}
		files = append(files, rel)
		return nil
	})
	sort.Strings(files)
	return files, err
}

// describeRequest checks that payload is a manifest payload sign writes and returns one line naming what it covers.
func describeRequest(payload []byte) (string, error) {
	var fields map[string]any
	if err := json.Unmarshal(payload, &fields); err != nil {
		return "", fmt.Errorf("not a manifest payload: %w", err)
	}
	kind, _ := fields["kind"].(string)
	if !requestKinds[kind] {
		return "", fmt.Errorf("manifest kind %q is not one update-trust signs", kind)
	}
	parts := []string{kind}
	for _, field := range []string{"tag", "version", "daemonType", "component", "arch", "imageRef", "artifactName", "sha256", "gitCommitSha"} {
		if value, ok := fields[field]; ok && value != "" {
			parts = append(parts, fmt.Sprintf("%s=%v", field, value))
		}
	}
	return strings.Join(parts, " "), nil
}

// verify checks a signed manifest against the trust of this build and prints the key that signed it. With --request
// the payload must also be the request's, apart from createdAt, the time it was written.
func verify(args []string) {
	flags := flag.NewFlagSet("verify", flag.ExitOnError)
	manifest := flags.String("manifest", "", "signed manifest")
	request := flags.String("request", "", "signing request the manifest must match (sign --request)")
	must(flags.Parse(args))
	if *manifest == "" {
		die("--manifest is required")
	}
	signer, err := verifyManifest(*manifest, *request)
	if err != nil {
		die("%s: %v", *manifest, err)
	}
	fmt.Printf("%s: signed by %s\n", *manifest, signer)
}

func verifyManifest(manifestPath, requestPath string) (string, error) {
	signed, err := os.ReadFile(manifestPath)
	if err != nil {
		return "", err
	}
	keys, err := releaseTrust().Keys()
	if err != nil {
		return "", err
	}
	payload, signer, err := updateauth.OpenEnvelope(string(signed), keys)
	if err != nil {
		return "", err
	}
	if requestPath != "" {
		requested, err := os.ReadFile(requestPath)
		if err != nil {
			return "", err
		}
		if err := samePayload(payload, requested); err != nil {
			return "", err
		}
	}
	return updateauth.PublicKeyID(signer)
}

// samePayload compares two manifest payloads field by field, leaving out createdAt.
func samePayload(signed, requested []byte) error {
	var a, b map[string]any
	if err := json.Unmarshal(signed, &a); err != nil {
		return fmt.Errorf("signed payload: %w", err)
	}
	if err := json.Unmarshal(requested, &b); err != nil {
		return fmt.Errorf("signing request: %w", err)
	}
	delete(a, "createdAt")
	delete(b, "createdAt")
	if !reflect.DeepEqual(a, b) {
		return errors.New("the signed payload is not the payload this release asks to sign")
	}
	return nil
}
