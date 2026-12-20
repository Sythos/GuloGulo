// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 Sythos (https://www.sythos.net)
// Author: Sythos (https://www.sythos.net)

import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { createAuthenticatorData } from '../core/auth/index.ts';
import { createLogger } from './logger.js';
import { createDefaultMfaGate } from './mfa.ts';
import { startServer, stopServer } from './server.ts';
import { createProductionWebAuthnManager, resolveProductionWebAuthn, WebAuthnConfigurationError } from './webauthn.ts';
import { createProductionRuntimeServer } from './wiring.ts';

interface JsonResponse { statusCode: number | undefined; headers: IncomingHttpHeaders; body: Record<string, unknown> }

const ORIGIN = 'https://mail.acme.example';
const RP_ID = 'mail.acme.example';
const PASSWORD = 'test-only-password';
const EMAIL = 'alice@acme.example';
const IDENTITY = { tenantId: 'acme.example', domain: 'acme.example', userId: 'alice', actorId: 'alice', role: 'user' as const };

function object(value: unknown): Record<string, unknown> {
  assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value), 'Expected a JSON object');
  return value as Record<string, unknown>;
}

function text(value: unknown): string {
  assert.equal(typeof value, 'string');
  return value as string;
}

/** A software authenticator: it builds the same payloads as the browser sends. */
class SoftwareAuthenticator {
  readonly credentialId = randomBytes(32);
  readonly publicKey: KeyObject;
  private readonly privateKey: KeyObject;
  signCount = 0;
  constructor() {
    const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    this.publicKey = pair.publicKey;
    this.privateKey = pair.privateKey;
  }

  private clientData(type: string, challenge: string): Buffer {
    return Buffer.from(JSON.stringify({ type, challenge, origin: ORIGIN }));
  }

  register(challenge: string, flags = 0x41) {
    const length = Buffer.alloc(2);
    length.writeUInt16BE(this.credentialId.length);
    const attested = Buffer.concat([Buffer.alloc(16), length, this.credentialId, Buffer.alloc(16, 1)]);
    return {
      challenge,
      credentialId: this.credentialId.toString('base64url'),
      clientDataJSON: this.clientData('webauthn.create', challenge).toString('base64url'),
      authenticatorData: createAuthenticatorData({ rpId: RP_ID, flags, signCount: 0, attestedCredentialData: attested }),
      credentialPublicKey: this.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
      transports: ['internal'],
      label: 'test key',
    };
  }

  assert(challenge: string, { signWith = this.privateKey }: { signWith?: KeyObject } = {}) {
    this.signCount += 1;
    const clientDataJSON = this.clientData('webauthn.get', challenge);
    const authenticatorData = createAuthenticatorData({ rpId: RP_ID, flags: 0x01, signCount: this.signCount });
    const signed = Buffer.concat([Buffer.from(authenticatorData, 'base64url'), createHash('sha256').update(clientDataJSON).digest()]);
    return {
      challenge,
      credentialId: this.credentialId.toString('base64url'),
      clientDataJSON: clientDataJSON.toString('base64url'),
      authenticatorData,
      signature: sign('sha256', signed, signWith).toString('base64url'),
    };
  }
}

function environment(storePath: string): Record<string, string> {
  return { GULOGULO_WEBAUTHN_ORIGINS: ORIGIN, GULOGULO_WEBAUTHN_STORE_PATH: storePath };
}

function productionRuntime(storePath: string, webauthn: 'required' | 'optional' | 'disabled' = 'required', extra: Record<string, string> = {}, recoveryCodes = false) {
  return createProductionRuntimeServer({
    config: {
      host: '127.0.0.1', port: 0, serviceName: 'gulogulo-test', environment: 'test', shutdownTimeoutMs: 1_000,
      webAuth: { totp: 'disabled', webauthn, recoveryCodes },
    },
    environment: { ...environment(storePath), ...extra },
    logger: createLogger({ output: new PassThrough(), errorOutput: new PassThrough() }),
    rateLimiter: { consume: () => ({ allowed: true }) },
    authenticateLogin: async ({ email, password }) => (email === EMAIL && password === PASSWORD ? { ...IDENTITY } : null),
    createImapClient: () => { throw new Error('IMAP is not used in this test'); },
  });
}

type TestRuntime = ReturnType<typeof productionRuntime>;

function send(runtime: TestRuntime, method: string, path: string, body?: unknown): Promise<JsonResponse> {
  const address = runtime.server.address() as AddressInfo;
  return new Promise<JsonResponse>((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const handle = request({
      host: address.address, port: address.port, path, method,
      headers: payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
    }, (response) => {
      let raw = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { raw += chunk; });
      response.on('end', () => resolve({ statusCode: response.statusCode, headers: response.headers, body: object(JSON.parse(raw || '{}')) }));
    });
    handle.on('error', reject);
    handle.end(payload);
  });
}

const login = (runtime: TestRuntime) => send(runtime, 'POST', '/api/session/login', { email: EMAIL, password: PASSWORD, rememberMe: false });
const options = (runtime: TestRuntime, mfaToken: unknown) => send(runtime, 'POST', '/api/session/mfa/webauthn/options', { mfaToken });
const complete = (runtime: TestRuntime, mfaToken: unknown, payload: Record<string, unknown>) => send(runtime, 'POST', '/api/session/mfa/webauthn/complete', { mfaToken, ...payload });

function challengeOf(response: JsonResponse, ceremony: 'registration' | 'assertion'): string {
  const webauthn = object(response.body.webauthn);
  assert.equal(webauthn.ceremony, ceremony);
  return text(object(webauthn.options).challenge);
}

async function withRuntime(storePath: string, run: (runtime: TestRuntime) => Promise<void>, mode: 'required' | 'optional' | 'disabled' = 'required') {
  const runtime = productionRuntime(storePath, mode);
  await startServer(runtime);
  try {
    await run(runtime);
  } finally {
    await stopServer(runtime);
  }
}

function temporaryStore() {
  const directory = mkdtempSync(join(tmpdir(), 'gulogulo-webauthn-'));
  return { directory, path: join(directory, 'mfa', 'webauthn-credentials.json'), cleanup: () => rmSync(directory, { recursive: true, force: true }) };
}

async function register(runtime: TestRuntime, authenticator: SoftwareAuthenticator): Promise<JsonResponse> {
  const first = await login(runtime);
  assert.equal(first.statusCode, 200);
  assert.deepEqual(first.body.factors, [{ type: 'webauthn', required: true, enrolled: false, satisfied: false }]);
  const ceremony = await options(runtime, first.body.mfaToken);
  assert.equal(object(object(ceremony.body.webauthn).options).attestation, 'none');
  return complete(runtime, first.body.mfaToken, authenticator.register(challengeOf(ceremony, 'registration')));
}

test('registration and sign-in with a key work through the production wiring, and the key survives a restart', async () => {
  const store = temporaryStore();
  const authenticator = new SoftwareAuthenticator();
  try {
    await withRuntime(store.path, async (runtime) => {
      const registered = await register(runtime, authenticator);
      assert.equal(registered.statusCode, 200);
      assert.equal(registered.body.authenticated, true);
      assert.ok(registered.headers['set-cookie']);
    });
    assert.ok(existsSync(store.path));
    const persisted = readFileSync(store.path, 'utf8');
    assert.match(persisted, /"tenantId":"acme.example"/u);
    assert.match(persisted, /"userId":"alice"/u);
    assert.doesNotMatch(persisted, /PRIVATE KEY/u);

    // A new process reads the same credential records.
    await withRuntime(store.path, async (runtime) => {
      const first = await login(runtime);
      assert.deepEqual(first.body.factors, [{ type: 'webauthn', required: true, enrolled: true, satisfied: false }]);
      assert.equal(first.headers['set-cookie'], undefined);
      const ceremony = await options(runtime, first.body.mfaToken);
      const request = object(object(ceremony.body.webauthn).options);
      assert.deepEqual(request.allowCredentials, [{ id: authenticator.credentialId.toString('base64url'), type: 'public-key' }]);
      const done = await complete(runtime, first.body.mfaToken, authenticator.assert(challengeOf(ceremony, 'assertion')));
      assert.equal(done.statusCode, 200);
      assert.equal(done.body.authenticated, true);
      assert.ok(done.headers['set-cookie']);
    });
  } finally {
    store.cleanup();
  }
});

test('cancellation and invalid input never create a session', async () => {
  const store = temporaryStore();
  const authenticator = new SoftwareAuthenticator();
  try {
    await withRuntime(store.path, async (runtime) => {
      assert.equal((await register(runtime, authenticator)).statusCode, 200);
    });
    await withRuntime(store.path, async (runtime) => {
      // The user cancels the browser prompt: no completion request arrives and nothing is granted.
      const first = await login(runtime);
      await options(runtime, first.body.mfaToken);
      assert.equal(first.headers['set-cookie'], undefined);
      assert.equal(object((await send(runtime, 'GET', '/api/session')).body).authenticated, false);
      assert.equal((await send(runtime, 'GET', '/api/mail/messages')).statusCode, 401);

      // The user can start the ceremony again with the same token.
      const retry = await options(runtime, first.body.mfaToken);
      const challenge = challengeOf(retry, 'assertion');

      // Wrong key, malformed fields and a replayed challenge fail.
      const forged = await complete(runtime, first.body.mfaToken, authenticator.assert(challenge, { signWith: generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey }));
      assert.equal(forged.statusCode, 401);
      assert.equal(forged.headers['set-cookie'], undefined);

      const second = await options(runtime, first.body.mfaToken);
      const malformed = await complete(runtime, first.body.mfaToken, { ...authenticator.assert(challengeOf(second, 'assertion')), clientDataJSON: '***' });
      assert.equal(malformed.statusCode, 401);
      assert.equal(malformed.headers['set-cookie'], undefined);

      const third = await options(runtime, first.body.mfaToken);
      const wrongChallenge = await complete(runtime, first.body.mfaToken, { ...authenticator.assert(challengeOf(third, 'assertion')), challenge: randomBytes(32).toString('base64url') });
      assert.equal(wrongChallenge.statusCode, 401);

      const fourth = await options(runtime, first.body.mfaToken);
      const good = authenticator.assert(challengeOf(fourth, 'assertion'));
      const done = await complete(runtime, first.body.mfaToken, good);
      assert.equal(done.statusCode, 200);
      assert.equal(done.body.authenticated, true);

      // The same assertion cannot be used a second time.
      const again = await login(runtime);
      const replay = await complete(runtime, again.body.mfaToken, good);
      assert.equal(replay.statusCode, 401);
      assert.equal(replay.headers['set-cookie'], undefined);
    });
  } finally {
    store.cleanup();
  }
});

test('a revoked credential cannot sign in', async () => {
  const store = temporaryStore();
  const authenticator = new SoftwareAuthenticator();
  const manager = createProductionWebAuthnManager({ origins: [ORIGIN], rpId: RP_ID, storePath: store.path });
  const runtime = createProductionRuntimeServer({
    config: { host: '127.0.0.1', port: 0, serviceName: 'gulogulo-test', environment: 'test', shutdownTimeoutMs: 1_000, webAuth: { totp: 'disabled', webauthn: 'required', recoveryCodes: false } },
    webauthn: manager,
    logger: createLogger({ output: new PassThrough(), errorOutput: new PassThrough() }),
    rateLimiter: { consume: () => ({ allowed: true }) },
    authenticateLogin: async ({ email, password }) => (email === EMAIL && password === PASSWORD ? { ...IDENTITY } : null),
    createImapClient: () => { throw new Error('IMAP is not used in this test'); },
  });
  await startServer(runtime);
  try {
    assert.equal((await register(runtime, authenticator)).statusCode, 200);
    manager.revokeCredential({ tenantId: 'acme.example', userId: 'alice', credentialId: authenticator.credentialId.toString('base64url') });
    assert.match(readFileSync(store.path, 'utf8'), /"revokedAt":\d+/u);

    const first = await login(runtime);
    // With no active key left, the required policy asks for a new registration. The old key is refused.
    assert.deepEqual(first.body.factors, [{ type: 'webauthn', required: true, enrolled: false, satisfied: false }]);
    const ceremony = await options(runtime, first.body.mfaToken);
    const attempt = await complete(runtime, first.body.mfaToken, authenticator.register(challengeOf(ceremony, 'registration')));
    assert.equal(attempt.statusCode, 401);
    assert.equal(attempt.headers['set-cookie'], undefined);
  } finally {
    await stopServer(runtime);
    store.cleanup();
  }
});

test('required policy: an unavailable verifier never falls back to the password alone', async () => {
  const store = temporaryStore();
  try {
    // Start-up refuses a required policy that cannot operate, and says what to set.
    assert.throws(() => productionRuntime(store.path, 'required', { GULOGULO_WEBAUTHN_ORIGINS: '' }), (error: unknown) => error instanceof WebAuthnConfigurationError && /GULOGULO_WEBAUTHN_ORIGINS/u.test(error.message));
    assert.throws(() => productionRuntime(store.path, 'required', { GULOGULO_WEBAUTHN_ORIGINS: 'http://mail.acme.example' }), WebAuthnConfigurationError);
    assert.throws(() => productionRuntime(store.path, 'required', { GULOGULO_WEBAUTHN_ORIGINS: ORIGIN, GULOGULO_WEBAUTHN_RP_ID: 'other.example' }), WebAuthnConfigurationError);
    writeFileSync(join(store.directory, 'blocked'), 'not a directory');
    assert.throws(() => productionRuntime(join(store.directory, 'blocked', 'y.json'), 'required'), (error: unknown) => error instanceof WebAuthnConfigurationError && /GULOGULO_WEBAUTHN_STORE_PATH/u.test(error.message));

    // A gate built without a manager still refuses the login.
    const gate = createDefaultMfaGate({ config: { webAuth: { totp: 'disabled', webauthn: 'required' } } });
    const runtime = createProductionRuntimeServer({
      config: { host: '127.0.0.1', port: 0, serviceName: 'gulogulo-test', environment: 'test', shutdownTimeoutMs: 1_000 },
      mfaGate: gate,
      logger: createLogger({ output: new PassThrough(), errorOutput: new PassThrough() }),
      rateLimiter: { consume: () => ({ allowed: true }) },
      authenticateLogin: async () => ({ ...IDENTITY }),
      createImapClient: () => { throw new Error('IMAP is not used in this test'); },
    });
    await startServer(runtime);
    try {
      const response = await login(runtime);
      assert.equal(response.statusCode, 503);
      assert.equal(response.headers['set-cookie'], undefined);
    } finally {
      await stopServer(runtime);
    }
  } finally {
    store.cleanup();
  }
});

test('a key that cannot be stored does not satisfy the required factor', async () => {
  const store = temporaryStore();
  const authenticator = new SoftwareAuthenticator();
  try {
    await withRuntime(store.path, async (runtime) => {
      // Make the store path unusable after start-up: the registration cannot be made durable.
      rmSync(store.path);
      mkdirSync(store.path);
      const response = await register(runtime, authenticator);
      assert.equal(response.statusCode, 401);
      assert.equal(response.headers['set-cookie'], undefined);
    });
  } finally {
    store.cleanup();
  }
});

test('optional policy: password-only sign-in stays possible until a key exists, then the key is demanded', async () => {
  const store = temporaryStore();
  const authenticator = new SoftwareAuthenticator();
  try {
    // Configured, optional, no key yet: the password is enough.
    await withRuntime(store.path, async (runtime) => {
      const response = await login(runtime);
      assert.equal(response.statusCode, 200);
      assert.equal(response.body.authenticated, true);
    }, 'optional');

    // Optional and not configured: WebAuthn is off and the password is enough.
    const off = productionRuntime(store.path, 'optional', { GULOGULO_WEBAUTHN_ORIGINS: '' });
    await startServer(off);
    try {
      assert.equal((await login(off)).body.authenticated, true);
    } finally {
      await stopServer(off);
    }

    // Once a key exists, optional behaves like required for that user.
    const manager = createProductionWebAuthnManager({ origins: [ORIGIN], rpId: RP_ID, storePath: store.path });
    const begin = object(manager.beginRegistration({ tenantId: 'acme.example', userId: 'alice' }));
    assert.equal(manager.completeRegistration({ tenantId: 'acme.example', userId: 'alice', ...authenticator.register(text(begin.challenge)) }) !== undefined, true);
    await withRuntime(store.path, async (runtime) => {
      const response = await login(runtime);
      assert.equal(response.body.authenticated, false);
      assert.equal(response.body.mfaRequired, true);
      assert.equal(response.headers['set-cookie'], undefined);
    }, 'optional');

    // Disabled: never used.
    assert.equal(resolveProductionWebAuthn({ config: { webAuth: { webauthn: 'disabled' } }, environment: environment(store.path) }), undefined);
  } finally {
    store.cleanup();
  }
});

test('required user verification is sent in the registration options and enforced', async () => {
  const store = temporaryStore();
  const relaxedStore = temporaryStore();
  const authenticator = new SoftwareAuthenticator();
  try {
    const strict = productionRuntime(store.path, 'required', { GULOGULO_WEBAUTHN_REQUIRE_UV: 'true' });
    await startServer(strict);
    try {
      const first = await login(strict);
      const ceremony = await options(strict, first.body.mfaToken);
      assert.deepEqual(object(object(ceremony.body.webauthn).options).authenticatorSelection, { userVerification: 'required' });
      // A key that does not verify the user is refused.
      const refused = await complete(strict, first.body.mfaToken, authenticator.register(challengeOf(ceremony, 'registration'), 0x41));
      assert.equal(refused.statusCode, 401);
      assert.equal(refused.headers['set-cookie'], undefined);
      // The same login can try again with user verification (flags: presence, verification, attested data).
      const retry = await options(strict, first.body.mfaToken);
      const accepted = await complete(strict, first.body.mfaToken, authenticator.register(challengeOf(retry, 'registration'), 0x45));
      assert.equal(accepted.statusCode, 200);
      assert.equal(accepted.body.authenticated, true);
    } finally {
      await stopServer(strict);
    }

    const relaxed = productionRuntime(relaxedStore.path, 'required');
    await startServer(relaxed);
    try {
      const first = await login(relaxed);
      const ceremony = await options(relaxed, first.body.mfaToken);
      assert.deepEqual(object(object(ceremony.body.webauthn).options).authenticatorSelection, { userVerification: 'preferred' });
    } finally {
      await stopServer(relaxed);
    }
  } finally {
    store.cleanup();
    relaxedStore.cleanup();
  }
});

test('a recovery code replaces a lost key once, and only for a key that is already enrolled', async () => {
  const store = temporaryStore();
  const authenticator = new SoftwareAuthenticator();
  const runtime = productionRuntime(store.path, 'required', {}, true);
  await startServer(runtime);
  try {
    const registered = await register(runtime, authenticator);
    assert.equal(registered.statusCode, 200);
    assert.ok(Array.isArray(registered.body.recoveryCodes));
    const codes = (registered.body.recoveryCodes as unknown[]).map(text);
    assert.ok(codes.length > 0);

    const first = await login(runtime);
    assert.equal(first.body.recoveryAvailable, true);
    assert.deepEqual(first.body.factors, [{ type: 'webauthn', required: true, enrolled: true, satisfied: false }]);
    const wrong = await send(runtime, 'POST', '/api/session/mfa/verify', { mfaToken: first.body.mfaToken, method: 'recovery', code: 'not-a-recovery-code' });
    assert.equal(wrong.statusCode, 401);
    const done = await send(runtime, 'POST', '/api/session/mfa/verify', { mfaToken: first.body.mfaToken, method: 'recovery', code: codes[0] });
    assert.equal(done.statusCode, 200);
    assert.equal(done.body.authenticated, true);
    assert.ok(done.headers['set-cookie']);

    const second = await login(runtime);
    const reused = await send(runtime, 'POST', '/api/session/mfa/verify', { mfaToken: second.body.mfaToken, method: 'recovery', code: codes[0] });
    assert.equal(reused.statusCode, 401);
    assert.equal(reused.headers['set-cookie'], undefined);
  } finally {
    await stopServer(runtime);
    store.cleanup();
  }
});

test('recovery codes survive a restart of the production runtime and a used code stays used', async () => {
  const store = temporaryStore();
  const verify = (runtime: TestRuntime, mfaToken: unknown, code: string) => send(runtime, 'POST', '/api/session/mfa/verify', { mfaToken, method: 'recovery', code });
  try {
    let codes: string[] = [];
    const first = productionRuntime(store.path, 'required', {}, true);
    await startServer(first);
    try {
      const registered = await register(first, new SoftwareAuthenticator());
      assert.equal(registered.statusCode, 200);
      codes = (registered.body.recoveryCodes as unknown[]).map(text);
      const used = await verify(first, (await login(first)).body.mfaToken, codes[0]);
      assert.equal(used.statusCode, 200);
    } finally {
      await stopServer(first);
    }

    // The codes are next to the credentials, as digests only.
    const stored = readFileSync(join(dirname(store.path), 'recovery-factors.json'), 'utf8');
    for (const code of codes) assert.equal(stored.includes(code), false);

    const second = productionRuntime(store.path, 'required', {}, true);
    await startServer(second);
    try {
      const challenge = await login(second);
      assert.equal(challenge.body.recoveryAvailable, true);
      const reused = await verify(second, challenge.body.mfaToken, codes[0]);
      assert.equal(reused.statusCode, 401);
      assert.equal(reused.headers['set-cookie'], undefined);
      const unused = await verify(second, challenge.body.mfaToken, codes[1]);
      assert.equal(unused.statusCode, 200);
      assert.ok(unused.headers['set-cookie']);
    } finally {
      await stopServer(second);
    }
  } finally {
    store.cleanup();
  }
});
