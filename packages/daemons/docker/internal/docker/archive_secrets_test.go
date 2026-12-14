package docker

import (
	"reflect"
	"strings"
	"testing"
)

// An archive commit leaves the given secret keys out of the layer; the secrets
// the manifest carries are set on the imported container.
func TestOfcaArchiveSecretsTravelInTheManifestOnly(t *testing.T) {
	running := []string{
		"MODE=prod",
		"OWN_SECRET=own-value",
		"DATABASE_URL=postgres://link:link-password@db/app",
		"API_KEY=environment-api-key-123",
	}
	layer := archiveCommitEnvironment(true, false, running, nil, []string{"OWN_SECRET", "DATABASE_URL", "API_KEY"})
	if !reflect.DeepEqual(layer, []string{"MODE=prod"}) {
		t.Fatalf("committed layer env = %v", layer)
	}

	manifest := ofcaContainerManifest{
		SchemaVersion: 1,
		Name:          "web",
		Environment:   map[string]string{"MODE": "prod"},
		Secrets:       map[string]string{"OWN_SECRET": "own-value"},
	}
	request, err := ofcaManifestToMigration(manifest, "sha256:"+strings.Repeat("a", 64), "web:1", "web", "archive-1")
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(request.Env, []string{"MODE=prod", "OWN_SECRET=own-value"}) {
		t.Fatalf("imported env = %v", request.Env)
	}
}
