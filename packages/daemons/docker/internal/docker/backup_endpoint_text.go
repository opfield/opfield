package docker

import "errors"

var errBackupStorageControlCharacters = errors.New("storage settings must not contain control characters")

// singleLineStorageFields lists every storage setting the runner writes into a tool configuration or a protocol
// command. The CA bundle and the SSH private key are PEM text and keep their line breaks.
func (e backupEndpoint) singleLineStorageFields() []string {
	return []string{
		e.ConnectionID, e.Provider, e.Host, e.Database, e.Username, e.Password, e.ServerName, e.Endpoint,
		e.NativeEndpoint, e.Region, e.Bucket, e.Prefix, e.AccessKeyID, e.SecretAccessKey, e.SessionToken,
		e.Passphrase, e.HostKeyFingerprint, e.BasePath, e.RelayRouteID,
	}
}

func (e backupEndpoint) validateStorageText() error {
	for _, value := range e.singleLineStorageFields() {
		for _, character := range value {
			if character < 0x20 || character == 0x7f {
				return errBackupStorageControlCharacters
			}
		}
	}
	return nil
}
