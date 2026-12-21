// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 Sythos (https://www.sythos.net)
// Author: Sythos (https://www.sythos.net)

import assert from 'node:assert/strict';
import { request } from 'node:http';
import { PassThrough } from 'node:stream';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import type { EnabledLdapIdentityClient } from '../integrations/types.ts';
import type { PlatformAdapter } from '../platform/contract/platform-adapter.ts';
import { loadConfig } from './config.js';
import { resolveDiscoveryFromConfig } from './discovery-config.ts';
import { createLogger } from './logger.js';
import { createProvisionedLoginAuthenticator } from './login.js';
import { startServer, stopServer } from './server.js';
import { createProductionRuntimeServer } from './wiring.ts';

// The standard configuration fixture: only environment variables, no direct
// `discoveryContract` injection anywhere in this file.
const STANDARD_ENVIRONMENT = {
  GULOGULO_TENANT_ID: 'acme.example',
  GULOGULO_TENANT_DOMAIN: 'acme.example',
  GULOGULO_TENANT_MAIL_HOST: 'mail.acme.example',
  GULOGULO_MAIL_IMAPS_PORT: '1993',
  GULOGULO_MAIL_SMTP_SUBMISSION_PORT: '465',
  GULOGULO_MAIL_SMTP_SUBMISSION_TLS: 'implicit',
};

function configFor(environment: Record<string, string>) {
  return loadConfig(environment, { readFile: () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); } });
}

// Only the identity source is synthetic: the real authenticator derives the session tenant.
function identityAdapter(): PlatformAdapter {
  const client: EnabledLdapIdentityClient = {
    enabled: true,
    lookupUser: async () => null,
    authenticate: async ({ password } = {}) => password === 'synthetic-password',
    healthCheck: async () => ({ status: 'ok' }),
    close: async () => {},
  };
  return {
    platformKind: 'standalone',
    loadConfig: async () => ({}),
    createIdentityClient: async () => client,
    createDataStore: async () => { throw new Error('not exercised by this test'); },
    createDavStore: async () => { throw new Error('not exercised by this test'); },
    createSessionStore: async () => new Map(),
  };
}

function startRuntime(environment: Record<string, string>) {
  const loaded = configFor(environment);
  // Keep the loaded `tenant` and `mail` sections; only the listen port is replaced so the test can bind port 0.
  const config = Object.defineProperties(
    { host: '127.0.0.1', port: 0, serviceName: 'gulogulo-test', environment: 'test', shutdownTimeoutMs: 1_000 },
    { tenant: { value: loaded.tenant }, mail: { value: loaded.mail } },
  );
  const logger = createLogger({ output: new PassThrough(), errorOutput: new PassThrough() });
  const runtime = createProductionRuntimeServer({
    config,
    logger,
    authenticateLogin: createProvisionedLoginAuthenticator({ adapter: identityAdapter(), logger }),
  });
  return runtime;
}

function get(runtime: ReturnType<typeof startRuntime>, path: string, { method = 'GET', headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  const address = runtime.server.address() as AddressInfo;
  return new Promise<{ statusCode: number | undefined; headers: Record<string, unknown>; raw: string }>((resolve, reject) => {
    const handle = request({
      host: address.address, port: address.port, path, method,
      headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) }) },
    }, (response) => {
      let raw = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { raw += chunk; });
      response.on('end', () => resolve({ statusCode: response.statusCode, headers: response.headers, raw }));
    });
    handle.on('error', reject);
    handle.end(body);
  });
}

async function loginCookie(runtime: ReturnType<typeof startRuntime>, email: string): Promise<string> {
  const response = await get(runtime, '/api/session/login', { method: 'POST', body: JSON.stringify({ email, password: 'synthetic-password', rememberMe: false }) });
  assert.equal(response.statusCode, 200);
  const cookies = response.headers['set-cookie'];
  assert.ok(Array.isArray(cookies) && cookies.length > 0);
  return String(cookies[0]).split(';', 1)[0];
}

test('standard configuration serves /api/discovery and the well-known paths without an injected contract', async () => {
  const runtime = startRuntime(STANDARD_ENVIRONMENT);
  await startServer(runtime);
  try {
    const cookie = await loginCookie(runtime, 'alice@acme.example');
    const api = await get(runtime, '/api/discovery', { headers: { cookie } });
    assert.equal(api.statusCode, 200);
    const document = (JSON.parse(api.raw) as { data: { domain: string; services: { name: string; host: string; port: number; tlsMode: string }[] } }).data;
    assert.equal(document.domain, 'acme.example');
    const byName = Object.fromEntries(document.services.map((service) => [service.name, service]));
    assert.deepEqual([byName.imap.host, byName.imap.port, byName.imap.tlsMode], ['mail.acme.example', 1993, 'implicit']);
    assert.deepEqual([byName.smtp.host, byName.smtp.port, byName.smtp.tlsMode], ['mail.acme.example', 465, 'implicit']);
    assert.deepEqual([byName.caldav.host, byName.caldav.port], ['acme.example', 443]);
    assert.equal(byName.pop3s, undefined);

    for (const path of ['/.well-known/gulogulo/discovery.json', '/.well-known/autoconfig/mail/config-v1.1.xml']) {
      const response = await get(runtime, path);
      assert.equal(response.statusCode, 200, path);
      assert.ok(response.raw.includes('acme.example'), path);
    }
    const caldav = await get(runtime, '/.well-known/caldav');
    assert.ok([301, 302, 307, 308].includes(caldav.statusCode ?? 0));
    assert.equal(String(caldav.headers.location), 'https://acme.example/dav/');
  } finally {
    await stopServer(runtime);
  }
});

test('a signed-in user of another tenant never receives the configured tenant discovery document', async () => {
  const runtime = startRuntime(STANDARD_ENVIRONMENT);
  await startServer(runtime);
  try {
    const cookie = await loginCookie(runtime, 'eve@other.example');
    const response = await get(runtime, '/api/discovery', { headers: { cookie } });
    assert.notEqual(response.statusCode, 200);
    assert.equal(response.raw.includes('acme.example'), false);
  } finally {
    await stopServer(runtime);
  }
});

test('missing tenant configuration keeps discovery disabled with the existing unavailable responses', async () => {
  const runtime = startRuntime({});
  await startServer(runtime);
  try {
    const cookie = await loginCookie(runtime, 'alice@acme.example');
    const api = await get(runtime, '/api/discovery', { headers: { cookie } });
    assert.equal(api.statusCode, 503);
    const wellKnown = await get(runtime, '/.well-known/gulogulo/discovery.json');
    assert.equal(wellKnown.statusCode, 404);
  } finally {
    await stopServer(runtime);
  }
});

test('a partial or invalid tenant section fails with a clear configuration error', () => {
  assert.throws(() => resolveDiscoveryFromConfig(configFor({ GULOGULO_TENANT_ID: 'acme' })), /tenant\.id and tenant\.domain are both required/u);
  assert.throws(() => resolveDiscoveryFromConfig(configFor({ GULOGULO_TENANT_DOMAIN: 'acme.example' })), /tenant\.id and tenant\.domain are both required/u);
  assert.throws(() => configFor({ ...STANDARD_ENVIRONMENT, GULOGULO_TENANT_ID: 'Bad Tenant' }), /tenant\.id|GULOGULO_TENANT_ID/u);
  assert.throws(() => configFor({ ...STANDARD_ENVIRONMENT, GULOGULO_TENANT_PUBLIC_ORIGIN: 'http://acme.example' }), /https/u);
});

test('the tenant id must match the tenant identifier that sign-in derives from the email domain', () => {
  assert.throws(
    () => resolveDiscoveryFromConfig(configFor({ ...STANDARD_ENVIRONMENT, GULOGULO_TENANT_ID: 'acme' })),
    /Invalid configuration: tenant\.id must be the tenant domain/u,
  );
  const resolved = resolveDiscoveryFromConfig(configFor({ ...STANDARD_ENVIRONMENT, GULOGULO_TENANT_DOMAIN: 'Acme.Example' }));
  assert.equal(resolved?.discoveryTenantId, 'acme.example');
});

test('invalid endpoints are rejected when the contract is derived', () => {
  const base = { GULOGULO_TENANT_ID: 'acme.example', GULOGULO_TENANT_DOMAIN: 'acme.example' };
  // Origin host must match the tenant domain.
  assert.throws(() => resolveDiscoveryFromConfig(configFor({ ...base, GULOGULO_TENANT_PUBLIC_ORIGIN: 'https://other.example' })), /Invalid configuration: tenant discovery contract is invalid.*tenant domain/u);
  // Private or reserved mail hosts are never published.
  assert.throws(() => resolveDiscoveryFromConfig(configFor({ ...base, GULOGULO_TENANT_MAIL_HOST: 'mail.localhost' })), /private or reserved/u);
  assert.throws(() => resolveDiscoveryFromConfig(configFor({ ...base, GULOGULO_TENANT_ID: 'acme.localhost', GULOGULO_TENANT_DOMAIN: 'acme.localhost' })), /private or reserved|invalid/u);
});

test('the derived contract keeps pop3s off by default and follows the mail settings', () => {
  const resolved = resolveDiscoveryFromConfig(configFor({ GULOGULO_TENANT_ID: 'acme.example', GULOGULO_TENANT_DOMAIN: 'acme.example', GULOGULO_MAIL_POP3S_ENABLED: 'true' }));
  assert.ok(resolved !== undefined);
  assert.equal(resolved.discoveryTenantId, 'acme.example');
  assert.equal(resolved.discoveryContract.services.pop3s.enabled, true);
  assert.equal(resolved.discoveryContract.services.imap.host, 'acme.example');
  assert.equal(resolved.discoveryContract.services.smtp.tlsMode, 'starttls');
});

test('the derived contract selects the SMTP port that matches the TLS mode', () => {
  const base = { GULOGULO_TENANT_ID: 'acme.example', GULOGULO_TENANT_DOMAIN: 'acme.example', GULOGULO_MAIL_SMTP_SUBMISSION_PORT: '2587', GULOGULO_MAIL_SMTP_IMPLICIT_TLS_PORT: '2465' };
  const implicit = resolveDiscoveryFromConfig(configFor({ ...base, GULOGULO_MAIL_SMTP_SUBMISSION_TLS: 'implicit' }));
  assert.ok(implicit !== undefined);
  assert.deepEqual([implicit.discoveryContract.services.smtp.port, implicit.discoveryContract.services.smtp.tlsMode], [2465, 'implicit']);
  const starttls = resolveDiscoveryFromConfig(configFor({ ...base, GULOGULO_MAIL_SMTP_SUBMISSION_TLS: 'starttls' }));
  assert.ok(starttls !== undefined);
  assert.deepEqual([starttls.discoveryContract.services.smtp.port, starttls.discoveryContract.services.smtp.tlsMode], [2587, 'starttls']);
});
