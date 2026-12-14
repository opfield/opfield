// scripts/release/sign-release.sh in its two modes: with the key in the environment it signs the manifests; with
// OFFLINE_SIGNATURES_DIR it writes signing requests and takes only manifests signed offline by a trusted key that match
// them. Needs Linux coreutils and Go (the script builds update-trust).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const linux = process.platform === 'linux';
const hasGo = spawnSync('sh', ['-c', 'command -v go']).status === 0;
const TAG = 'v2.14.0-nginx';
const ARTIFACTS = ['nginx-daemon-linux-amd64', 'nginx-daemon-linux-arm64'];

// A Linux ELF header of the architecture, enough for the script's checks.
function elf(machine) {
  const bytes = Buffer.alloc(64);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46]).copy(bytes);
  bytes.writeUInt16LE(machine, 18);
  return bytes;
}

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), 'sign-release-'));
  const build = path.join(dir, 'build');
  mkdirSync(build);
  writeFileSync(path.join(build, ARTIFACTS[0]), elf(62));
  writeFileSync(path.join(build, ARTIFACTS[1]), elf(183));
  const { privateKey } = generateKeyPairSync('ed25519');
  return { dir, build, out: path.join(dir, 'signed'), privateKey };
}

function run(build, out, env) {
  return spawnSync('bash', [path.join(root, 'scripts/release/sign-release.sh'), TAG, build, out], {
    cwd: root,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      GOCACHE: process.env.GOCACHE,
      GOPATH: process.env.GOPATH,
      GOMODCACHE: process.env.GOMODCACHE,
      GOTOOLCHAIN: process.env.GOTOOLCHAIN,
      GOFLAGS: process.env.GOFLAGS,
      GIT_COMMIT_SHA: 'a'.repeat(40),
      GIT_PIPELINE_ID: '42',
      ...env,
    },
  });
}

function payloadOf(file) {
  const envelope = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(envelope.schemaVersion, 1);
  assert.equal(envelope.keyId, 'wiolett-update-v1');
  return JSON.parse(Buffer.from(envelope.payload, 'base64url').toString('utf8'));
}

test('sign-release signs every manifest with the key of the environment', { skip: !linux || !hasGo }, () => {
  const { dir, build, out, privateKey } = setup();
  try {
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    const result = run(build, out, { UPDATE_SIGNING_PRIVATE_KEY_PEM_B64: Buffer.from(pem).toString('base64') });
    assert.equal(result.status, 0, result.stderr);
    for (const artifact of ARTIFACTS) {
      const payload = payloadOf(path.join(out, `${artifact}.update.json`));
      assert.equal(payload.kind, 'daemon-binary');
      assert.equal(payload.tag, TAG);
      assert.equal(payload.artifactName, artifact);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sign-release without the key and without offline signatures refuses to sign', { skip: !linux || !hasGo }, () => {
  const { dir, build, out } = setup();
  try {
    const result = run(build, out, {});
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /UPDATE_SIGNING_PRIVATE_KEY_PEM_B64 is required/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('offline, sign-release writes the signing requests and fails until the manifests are signed', { skip: !linux || !hasGo }, () => {
  const { dir, build, out, privateKey } = setup();
  const offline = path.join(dir, 'offline', TAG);
  const requests = path.join(dir, 'requests');
  try {
    // A key in the environment is not used: offline signing never falls back to it.
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    let result = run(build, out, {
      OFFLINE_SIGNATURES_DIR: offline,
      SIGNING_REQUEST_DIR: requests,
      UPDATE_SIGNING_PRIVATE_KEY_PEM_B64: Buffer.from(pem).toString('base64'),
    });
    assert.notEqual(result.status, 0, 'a release without offline signatures was signed');
    for (const artifact of ARTIFACTS) {
      assert.match(result.stderr, new RegExp(`${artifact}\\.update\\.json \\(not signed yet\\)`));
      assert.equal(existsSync(path.join(out, `${artifact}.update.json`)), false, `${artifact} was signed with the key`);
      const request = JSON.parse(readFileSync(path.join(requests, `${artifact}.update.json`), 'utf8'));
      assert.equal(request.kind, 'daemon-binary');
      assert.equal(request.artifactName, artifact);
      assert.equal(request.gitCommitSha, 'a'.repeat(40));
      assert.equal(request.signature, undefined);
    }

    // Manifests signed by a key the release does not trust are not taken.
    mkdirSync(offline, { recursive: true });
    for (const artifact of ARTIFACTS) {
      const payload = Buffer.from(readFileSync(path.join(requests, `${artifact}.update.json`), 'utf8').trimEnd());
      const envelope = {
        schemaVersion: 1,
        keyId: 'wiolett-update-v1',
        payload: payload.toString('base64url'),
        signature: sign(null, payload, privateKey).toString('base64url'),
      };
      writeFileSync(path.join(offline, `${artifact}.update.json`), `${JSON.stringify(envelope, null, 2)}\n`);
    }
    result = run(build, out, { OFFLINE_SIGNATURES_DIR: offline, SIGNING_REQUEST_DIR: requests });
    assert.notEqual(result.status, 0, 'manifests of an untrusted key were taken');
    for (const artifact of ARTIFACTS) {
      assert.match(result.stderr, new RegExp(`${artifact}\\.update\\.json \\(not signed by a trusted key, or not this request\\)`));
      assert.equal(existsSync(path.join(out, `${artifact}.update.json`)), false);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
