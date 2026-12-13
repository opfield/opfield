package docker

import (
	"testing"
	"time"
)

func validS3Destination() backupEndpoint {
	return backupEndpoint{
		ConnectionID: "storage", Provider: "s3", Endpoint: "https://storage.example.test", Region: "us-east-1",
		Bucket: "backups", Prefix: "database-backups", AccessKeyID: "key", SecretAccessKey: "secret",
		SessionToken: "token", CAPEM: "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n",
	}
}

func TestDestinationRejectsControlCharactersInStorageSettings(t *testing.T) {
	if err := validS3Destination().validateDestination(); err != nil {
		t.Fatalf("a destination with a multi-line CA bundle must stay valid: %v", err)
	}
	sftp := backupEndpoint{ConnectionID: "storage", Provider: "sftp", Host: "files.example.test", Port: 22, Username: "user",
		Bucket: "backups", Prefix: "database-backups", PrivateKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----\n", HostKeyFingerprint: "SHA256:abc"}
	if err := sftp.validateDestination(); err != nil {
		t.Fatalf("an SFTP destination with a multi-line private key must stay valid: %v", err)
	}
	fields := map[string]func(*backupEndpoint, string){
		"endpoint":        func(e *backupEndpoint, v string) { e.Endpoint = v },
		"region":          func(e *backupEndpoint, v string) { e.Region = v },
		"accessKeyId":     func(e *backupEndpoint, v string) { e.AccessKeyID = v },
		"secretAccessKey": func(e *backupEndpoint, v string) { e.SecretAccessKey = v },
		"sessionToken":    func(e *backupEndpoint, v string) { e.SessionToken = v },
		"nativeEndpoint":  func(e *backupEndpoint, v string) { e.NativeEndpoint = v },
		"username":        func(e *backupEndpoint, v string) { e.Username = v },
		"password":        func(e *backupEndpoint, v string) { e.Password = v },
		"passphrase":      func(e *backupEndpoint, v string) { e.Passphrase = v },
	}
	for name, set := range fields {
		for _, value := range []string{"value\nnext = 1", "value\rnext", "value\x00", "value\x1b", "value\x7f"} {
			destination := validS3Destination()
			set(&destination, value)
			if err := destination.validateDestination(); err == nil {
				t.Fatalf("%s %q: expected a refusal", name, value)
			}
		}
	}
}

func TestBackupPayloadRejectsControlCharactersInStaging(t *testing.T) {
	staging := validS3Destination()
	payload := backupPayload{
		RunID: "11111111-1111-4111-8111-111111111111", Version: 1, Direction: "backup", Engine: "clickhouse",
		Source:      backupEndpoint{ConnectionID: "source", Host: "db.example.test", Port: 8123},
		Destination: validS3Destination(), Staging: &staging,
		Limits:    backupLimits{WorkspaceBytes: backupMinWorkspace, TimeoutSeconds: int(time.Hour.Seconds()), CPUCores: 1, MemoryMB: 512},
		ToolImage: "registry.example.test/runner@sha256:" + "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
	}
	if err := payload.validate(); err != nil {
		t.Fatalf("valid payload: %v", err)
	}
	staging.SecretAccessKey = "secret\nnext = value"
	if err := payload.validate(); err == nil {
		t.Fatal("expected a refusal for control characters in the staging storage")
	}
}
