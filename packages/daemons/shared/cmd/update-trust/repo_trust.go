package main

import (
	"crypto/ed25519"
	"errors"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"github.com/opfield/opfield/daemon-shared/updateauth"
)

// The update signing trust of a source tree, kept in several copies that must agree (scripts/installers.test.mjs
// checks it): the primary key in config/update-trust/update-signing-public-key.pem and the installers, the standby
// slot and the revocation list in the daemons, the backend and the installers. `update-trust trust` reads every copy,
// refuses to edit copies that disagree, and writes the same change into all of them.

const (
	primaryPEMPath  = "config/update-trust/update-signing-public-key.pem"
	daemonTrustPath = "packages/daemons/shared/updateauth/trust.go"
	backendTrust    = "packages/backend/src/lib/update-signing-trust.ts"
)

// primaryPEMCopies are the generated copies of the primary key (scripts/sync-update-trust-anchor.sh), written with it
// when they exist.
var primaryPEMCopies = []string{
	"packages/backend/config/update-trust/update-signing-public-key.pem",
	"packages/daemons/shared/updateauth/update-signing-public-key.pem",
}

var (
	goSecondary      = regexp.MustCompile(`(?m)^const secondaryPublicKey = "([^"]*)"$`)
	goRevoked        = regexp.MustCompile(`(?m)^var revokedKeyIDs = \[\]string\{([^}]*)\}$`)
	tsSecondary      = regexp.MustCompile(`(?m)^export const SECONDARY_UPDATE_SIGNING_PUBLIC_KEY = '([^']*)';$`)
	tsRevoked        = regexp.MustCompile(`(?m)^export const REVOKED_UPDATE_SIGNING_KEY_IDS: readonly string\[\] = \[([^\]]*)\];$`)
	shPrimary        = regexp.MustCompile(`(?m)^UPDATE_TRUST_PRIMARY='([^']*)'$`)
	shSecondary      = regexp.MustCompile(`(?m)^UPDATE_TRUST_SECONDARY='([^']*)'$`)
	shRevoked        = regexp.MustCompile(`(?m)^UPDATE_TRUST_REVOKED='([^']*)'(.*)$`)
	quoted           = regexp.MustCompile(`["']([^"']*)["']`)
	keyIDPattern     = regexp.MustCompile(`^[0-9a-f]{64}$`)
	errTrustDisagree = errors.New("the copies of the update signing trust disagree")
)

// treeTrust is the trust of a source tree: slot lines (base64 bodies) and revoked key ids.
type treeTrust struct {
	Primary   string
	Secondary string
	Revoked   []string
}

func (trust treeTrust) keys() ([]ed25519.PublicKey, error) {
	return updateauth.Trust{Slots: []string{trust.Primary, trust.Secondary}, Revoked: trust.Revoked}.Keys()
}

func (trust treeTrust) equal(other treeTrust) bool {
	return trust.Primary == other.Primary && trust.Secondary == other.Secondary &&
		strings.Join(sortedIDs(trust.Revoked), " ") == strings.Join(sortedIDs(other.Revoked), " ")
}

func sortedIDs(ids []string) []string {
	sorted := append([]string(nil), ids...)
	sort.Strings(sorted)
	return sorted
}

// trust runs `update-trust trust <show|add-standby|revoke|rotate> --repo <dir>`.
func trust(args []string) {
	if len(args) < 1 {
		die("usage: update-trust trust <show|add-standby|revoke|rotate> --repo <dir> [options]")
	}
	flags := flag.NewFlagSet("trust "+args[0], flag.ExitOnError)
	repo := flags.String("repo", ".", "root of the Opfield source tree")
	keyFile := flags.String("key", "", "public or private key PEM file (add-standby, revoke)")
	revokeID := flags.String("key-id", "", "id of the key to revoke (revoke)")
	newStandby := flags.String("new-standby", "", "public key PEM of the next standby key (rotate)")
	replace := flags.Bool("replace", false, "replace a standby key that is already set (add-standby)")
	must(flags.Parse(args[1:]))

	current, err := readTreeTrust(*repo)
	must(err)
	next := current
	switch args[0] {
	case "show":
		printTrust(current)
		return
	case "add-standby":
		next, err = addStandby(current, readKeyLine(*keyFile), *replace)
	case "revoke":
		id := strings.ToLower(strings.TrimSpace(*revokeID))
		if *keyFile != "" {
			id = keyIDOfLine(readKeyLine(*keyFile))
		}
		next, err = revokeKey(current, id)
	case "rotate":
		standby := ""
		if *newStandby != "" {
			standby = readKeyLine(*newStandby)
		}
		next, err = rotateKeys(current, standby)
	default:
		die("unknown trust command %q", args[0])
	}
	must(err)
	must(writeTreeTrust(*repo, next))
	printTrust(next)
	fmt.Println("Commit the change with the release that should carry it. docs/verify-releases.md names the primary key id.")
	if args[0] == "rotate" {
		fmt.Println("The release that carries this change must be signed with the new primary key: set UPDATE_SIGNING_PRIVATE_KEY_PEM_B64 of the environment `release` to it, or sign offline with it.")
	}
}

func readKeyLine(path string) string {
	if path == "" {
		die("--key is required")
	}
	data, err := os.ReadFile(path)
	must(err)
	key, err := publicKeyOf(data)
	must(err)
	return slotLine(key)
}

func keyIDOfLine(line string) string {
	key, err := updateauth.ParsePublicKey(line)
	must(err)
	id, err := updateauth.PublicKeyID(key)
	must(err)
	return id
}

// addStandby puts a key into the standby slot.
func addStandby(trust treeTrust, line string, replace bool) (treeTrust, error) {
	id := keyIDOfLine(line)
	switch {
	case line == trust.Primary:
		return trust, errors.New("the key is the primary key")
	case contains(trust.Revoked, id):
		return trust, errors.New("the key is revoked")
	case trust.Secondary == line:
		return trust, errors.New("the key is the standby key already")
	case trust.Secondary != "" && !replace:
		return trust, errors.New("a standby key is set already; pass --replace to replace it")
	}
	trust.Secondary = line
	return trust, nil
}

// revokeKey adds a key id to the revocation list; a revoked standby key also leaves its slot. The primary key is not
// revoked on its own: the release that revokes it must be signed by another key, which `rotate` makes primary.
func revokeKey(trust treeTrust, id string) (treeTrust, error) {
	if !keyIDPattern.MatchString(id) {
		return trust, fmt.Errorf("key id %q is not a SHA-256 in hex", id)
	}
	if contains(trust.Revoked, id) {
		return trust, errors.New("the key is revoked already")
	}
	if id == keyIDOfLine(trust.Primary) {
		return trust, errors.New("the key is the primary key: rotate to the standby key instead (update-trust trust rotate)")
	}
	if trust.Secondary != "" && id == keyIDOfLine(trust.Secondary) {
		trust.Secondary = ""
	}
	trust.Revoked = append(append([]string(nil), trust.Revoked...), id)
	return trust, nil
}

// rotateKeys makes the standby key the primary, revokes the old primary and puts newStandby (or nothing) into the
// standby slot.
func rotateKeys(trust treeTrust, newStandby string) (treeTrust, error) {
	if trust.Secondary == "" {
		return trust, errors.New("there is no standby key to rotate to (update-trust trust add-standby)")
	}
	oldID := keyIDOfLine(trust.Primary)
	next := treeTrust{Primary: trust.Secondary, Revoked: append(append([]string(nil), trust.Revoked...), oldID)}
	if newStandby != "" {
		standbyID := keyIDOfLine(newStandby)
		if newStandby == next.Primary || standbyID == oldID || contains(next.Revoked, standbyID) {
			return trust, errors.New("the next standby key must be a new key")
		}
		next.Secondary = newStandby
	}
	return next, nil
}

func contains(values []string, value string) bool {
	for _, candidate := range values {
		if candidate == value {
			return true
		}
	}
	return false
}

func printTrust(trust treeTrust) {
	describe := func(line string) string {
		if line == "" {
			return "(empty)"
		}
		return keyIDOfLine(line) + " " + line
	}
	fmt.Printf("primary:   %s\nstandby:   %s\n", describe(trust.Primary), describe(trust.Secondary))
	if len(trust.Revoked) == 0 {
		fmt.Println("revoked:   (none)")
	}
	for _, id := range trust.Revoked {
		fmt.Printf("revoked:   %s\n", id)
	}
}

// installerFiles lists the scripts that carry an UPDATE_TRUST_PRIMARY line.
func installerFiles(repo string) ([]string, error) {
	paths, err := filepath.Glob(filepath.Join(repo, "scripts", "*.sh"))
	if err != nil {
		return nil, err
	}
	var installers []string
	for _, path := range paths {
		data, err := os.ReadFile(path)
		if err != nil {
			return nil, err
		}
		if shPrimary.Match(data) {
			installers = append(installers, path)
		}
	}
	if len(installers) == 0 {
		return nil, errors.New("no installer carries UPDATE_TRUST_PRIMARY")
	}
	return installers, nil
}

func one(pattern *regexp.Regexp, text []byte, where string) (string, error) {
	matches := pattern.FindAllSubmatch(text, -1)
	if len(matches) != 1 {
		return "", fmt.Errorf("%s: expected one match of %s, found %d", where, pattern, len(matches))
	}
	return string(matches[0][1]), nil
}

func quotedIDs(list string) []string {
	var ids []string
	for _, match := range quoted.FindAllStringSubmatch(list, -1) {
		ids = append(ids, strings.ToLower(strings.TrimSpace(match[1])))
	}
	return ids
}

// readTreeTrust reads every copy of the trust and returns it when they all agree and parse.
func readTreeTrust(repo string) (treeTrust, error) {
	pemData, err := os.ReadFile(filepath.Join(repo, primaryPEMPath))
	if err != nil {
		return treeTrust{}, err
	}
	primaryKey, err := updateauth.ParsePublicKey(string(pemData))
	if err != nil {
		return treeTrust{}, fmt.Errorf("%s: %w", primaryPEMPath, err)
	}
	primary := slotLine(primaryKey)

	type copyOf struct {
		where string
		trust treeTrust
	}
	var copies []copyOf

	goData, err := os.ReadFile(filepath.Join(repo, daemonTrustPath))
	if err != nil {
		return treeTrust{}, err
	}
	goTrust := treeTrust{Primary: primary}
	if goTrust.Secondary, err = one(goSecondary, goData, daemonTrustPath); err != nil {
		return treeTrust{}, err
	}
	revoked, err := one(goRevoked, goData, daemonTrustPath)
	if err != nil {
		return treeTrust{}, err
	}
	goTrust.Revoked = quotedIDs(revoked)
	copies = append(copies, copyOf{daemonTrustPath, goTrust})

	tsData, err := os.ReadFile(filepath.Join(repo, backendTrust))
	if err != nil {
		return treeTrust{}, err
	}
	tsTrust := treeTrust{Primary: primary}
	if tsTrust.Secondary, err = one(tsSecondary, tsData, backendTrust); err != nil {
		return treeTrust{}, err
	}
	if revoked, err = one(tsRevoked, tsData, backendTrust); err != nil {
		return treeTrust{}, err
	}
	tsTrust.Revoked = quotedIDs(revoked)
	copies = append(copies, copyOf{backendTrust, tsTrust})

	installers, err := installerFiles(repo)
	if err != nil {
		return treeTrust{}, err
	}
	for _, path := range installers {
		data, err := os.ReadFile(path)
		if err != nil {
			return treeTrust{}, err
		}
		var shTrust treeTrust
		if shTrust.Primary, err = one(shPrimary, data, path); err != nil {
			return treeTrust{}, err
		}
		if shTrust.Secondary, err = one(shSecondary, data, path); err != nil {
			return treeTrust{}, err
		}
		if revoked, err = one(shRevoked, data, path); err != nil {
			return treeTrust{}, err
		}
		shTrust.Revoked = strings.Fields(strings.ToLower(revoked))
		copies = append(copies, copyOf{path, shTrust})
	}

	reference := copies[0].trust
	for _, other := range copies[1:] {
		if !other.trust.equal(reference) {
			return treeTrust{}, fmt.Errorf("%w: %s differs from %s", errTrustDisagree, other.where, daemonTrustPath)
		}
	}
	for _, id := range reference.Revoked {
		if !keyIDPattern.MatchString(id) {
			return treeTrust{}, fmt.Errorf("revoked key id %q is not a SHA-256 in hex", id)
		}
	}
	if _, err := reference.keys(); err != nil {
		return treeTrust{}, err
	}
	return reference, nil
}

// writeTreeTrust writes trust into every copy. It checks the result first: a trust with no key left is not written.
func writeTreeTrust(repo string, trust treeTrust) error {
	if _, err := trust.keys(); err != nil {
		return err
	}
	edits := map[string][]func([]byte) []byte{}
	edits[daemonTrustPath] = []func([]byte) []byte{
		replaceLine(goSecondary, fmt.Sprintf("const secondaryPublicKey = %q", trust.Secondary)),
		replaceLine(goRevoked, "var revokedKeyIDs = []string{"+joinQuoted(trust.Revoked, `"`, ", ")+"}"),
	}
	tsList := "[]"
	if len(trust.Revoked) > 0 {
		// One id per line, as Biome lays out a list longer than the line width.
		tsList = "[\n  " + joinQuoted(trust.Revoked, "'", ",\n  ") + ",\n]"
	}
	edits[backendTrust] = []func([]byte) []byte{
		replaceLine(tsSecondary, fmt.Sprintf("export const SECONDARY_UPDATE_SIGNING_PUBLIC_KEY = '%s';", trust.Secondary)),
		replaceLine(tsRevoked, "export const REVOKED_UPDATE_SIGNING_KEY_IDS: readonly string[] = "+tsList+";"),
	}
	installers, err := installerFiles(repo)
	if err != nil {
		return err
	}
	for _, path := range installers {
		rel, err := filepath.Rel(repo, path)
		if err != nil {
			return err
		}
		edits[rel] = []func([]byte) []byte{
			replaceLine(shPrimary, fmt.Sprintf("UPDATE_TRUST_PRIMARY='%s'", trust.Primary)),
			replaceLine(shSecondary, fmt.Sprintf("UPDATE_TRUST_SECONDARY='%s'", trust.Secondary)),
			func(data []byte) []byte {
				return shRevoked.ReplaceAllFunc(data, func(line []byte) []byte {
					rest := shRevoked.FindSubmatch(line)[2]
					return append([]byte(fmt.Sprintf("UPDATE_TRUST_REVOKED='%s'", strings.Join(trust.Revoked, " "))), rest...)
				})
			},
		}
	}

	primaryPEM := []byte("-----BEGIN PUBLIC KEY-----\n" + trust.Primary + "\n-----END PUBLIC KEY-----\n")
	writes := map[string][]byte{primaryPEMPath: primaryPEM}
	for _, copyPath := range primaryPEMCopies {
		if _, err := os.Stat(filepath.Join(repo, copyPath)); err == nil {
			writes[copyPath] = primaryPEM
		}
	}
	for rel, steps := range edits {
		data, err := os.ReadFile(filepath.Join(repo, rel))
		if err != nil {
			return err
		}
		for _, step := range steps {
			data = step(data)
		}
		writes[rel] = data
	}
	for rel, data := range writes {
		path := filepath.Join(repo, rel)
		info, err := os.Stat(path)
		if err != nil {
			return err
		}
		if err := os.WriteFile(path, data, info.Mode().Perm()); err != nil {
			return err
		}
	}
	written, err := readTreeTrust(repo)
	if err != nil {
		return fmt.Errorf("after writing: %w", err)
	}
	if !written.equal(trust) {
		return errors.New("after writing: the trust read back differs from the trust written")
	}
	return nil
}

func replaceLine(pattern *regexp.Regexp, line string) func([]byte) []byte {
	return func(data []byte) []byte {
		return pattern.ReplaceAllLiteral(data, []byte(line))
	}
}

func joinQuoted(values []string, quote, separator string) string {
	quotedValues := make([]string, len(values))
	for index, value := range values {
		quotedValues[index] = quote + value + quote
	}
	return strings.Join(quotedValues, separator)
}
