import { describe, expect, it } from 'vitest';
import { CreateObjectStorageConnectionSchema, UpdateObjectStorageConnectionSchema } from './object-storage.schemas.js';

const s3 = {
  name: 'backups',
  provider: 'minio',
  config: {
    endpoint: 'https://storage.example.test',
    region: 'us-east-1',
    accessKeyId: 'key',
    secretAccessKey: 'secret',
    sessionToken: 'token',
    caPem: '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n',
  },
};
const sftp = {
  name: 'files',
  provider: 'sftp',
  config: {
    host: 'files.example.test',
    port: 22,
    username: 'user',
    password: 'secret',
    privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----\n',
    hostKeyFingerprint: `SHA256:${'A'.repeat(43)}`,
  },
};
const message = 'Must not contain line breaks or other control characters';

describe('storage connection settings', () => {
  it('keeps multi-line PEM text in the CA bundle and the SSH key', () => {
    expect(CreateObjectStorageConnectionSchema.safeParse(s3).success).toBe(true);
    expect(CreateObjectStorageConnectionSchema.safeParse(sftp).success).toBe(true);
  });

  it.each([
    'endpoint',
    'region',
    'accessKeyId',
    'secretAccessKey',
    'sessionToken',
    'defaultBucket',
  ])('rejects a line break inside the S3 %s at create and at update', (field) => {
    for (const value of ['key\nnext = value', 'key\rnext', 'key\u0000', 'key\u007f']) {
      const config = { ...s3.config, [field]: value };
      for (const result of [
        CreateObjectStorageConnectionSchema.safeParse({ ...s3, config }),
        UpdateObjectStorageConnectionSchema.safeParse({ config }),
      ]) {
        expect(result.success).toBe(false);
        expect(result.error?.issues.map((issue) => issue.message)).toContain(message);
      }
    }
  });

  it.each([
    'host',
    'username',
    'password',
    'passphrase',
    'basePath',
  ])('rejects a line break inside the file protocol %s', (field) => {
    const result = CreateObjectStorageConnectionSchema.safeParse({
      ...sftp,
      config: { ...sftp.config, [field]: 'value\r\nnext' },
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.message)).toContain(message);
  });
});
