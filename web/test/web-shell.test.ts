// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 Sythos (https://www.sythos.net)
// Author: Sythos (https://www.sythos.net)

import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

type ElementLike = { hidden?: boolean; href?: string; textContent?: string; content?: string };
type DocumentLike = {
  body: { dataset: Record<string, string> };
  querySelector: (selector: string) => ElementLike | null;
};
type FetchResponse = {
  ok: boolean;
  status: number;
  headers: { get: (name: string) => string | null };
  json: () => Promise<unknown>;
};
type FetchLike = (url: string, options: Record<string, unknown>) => Promise<FetchResponse>;
type AppModule = {
  readonly normaliseTimeZone: (value: unknown) => string | undefined;
  readonly formatMessageTime: (message: unknown, userTimeZone: string, locale?: string) => string;
  readonly parseRealtimeMetadata: (value: unknown) => Record<string, string> | undefined;
  readonly readAuthenticatedSession: (payload: unknown) => { readonly user: { readonly email: string } } | undefined;
  readonly requestLogout: (api: { request: (path: string, options?: Record<string, unknown>) => Promise<unknown> }) => Promise<boolean>;
  readonly renderAuthenticationView: (documentRef: DocumentLike, authenticated: boolean) => string;
  readonly createApiClient: (options: Record<string, unknown>) => { request: (path: string, options?: Record<string, unknown>) => Promise<unknown> };
  readonly readDiscoveryService: (payload: unknown, service: 'caldav' | 'carddav') => 'available' | 'unavailable' | 'invalid';
  readonly readRecoveryOptions: (challenge: unknown) => { totpOutstanding: boolean; recoverable: boolean; recoveryOnly: boolean };
  readonly buildWebConfig: (documentRef: DocumentLike) => Record<string, string>;
  readonly createEventStream: (options: Record<string, unknown>) => { close: () => void };
  readonly createWebApplication: (documentRef: unknown, windowRef: unknown, injected: Record<string, unknown>) => {
    readonly state: { messages: unknown[] };
    readonly start: () => Promise<{ showLogin: (options?: Record<string, unknown>) => void }>;
  };
};

const webDirectory = dirname(dirname(fileURLToPath(import.meta.url)));

await import(`${pathToFileURL(resolve(webDirectory, 'build.ts')).href}?test=${Date.now()}`);
await access(resolve(webDirectory, 'dist/app.js'));

const app = await import(`${pathToFileURL(resolve(webDirectory, 'dist/app.js')).href}?test=${Date.now()}`) as unknown as AppModule;
const csrfToken = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
assert.equal(app.normaliseTimeZone('UTC'), 'UTC');
assert.equal(app.normaliseTimeZone('not/a-timezone'), undefined);
assert.match(app.formatMessageTime({ date: '2026-08-22T18:00:00Z', senderTimeZone: 'UTC' }, 'Europe/Rome'), /\(/);
assert.equal(app.formatMessageTime({ date: 'not-a-date' }, 'UTC'), 'Unknown date');
assert.deepEqual(
  app.parseRealtimeMetadata('{"eventType":"calendar.changed","resourceId":"event-1","body":"must-not-reach-browser"}'),
  { eventType: 'calendar.changed', resourceId: 'event-1' },
);
assert.equal(app.parseRealtimeMetadata('{"body":"not metadata"}'), undefined);
for (const payload of [null, 42, true, [], '[]', '{broken']) {
  assert.equal(app.parseRealtimeMetadata(payload), undefined);
}
assert.deepEqual(app.parseRealtimeMetadata({ sequence: 2, status: true, resource: { body: 'private' } }), {
  sequence: 2,
  status: true,
});
assert.equal(app.formatMessageTime(null, 'UTC'), 'Unknown date');
assert.equal(app.readAuthenticatedSession({ user: [], csrfToken }), undefined);
assert.equal(
  app.readAuthenticatedSession({ authenticated: false, user: { email: 'alice@gulogulo.test' }, csrfToken }),
  undefined,
);
assert.equal(
  app.readAuthenticatedSession({ user: { email: 'alice@gulogulo.test' }, csrfToken })?.user.email,
  'alice@gulogulo.test',
);
assert.equal(app.readAuthenticatedSession({ user: { email: 'alice@gulogulo.test' }, csrfToken: 'not-a-token' }), undefined);

const authenticationElements: Record<string, ElementLike> = {
  '#login-shell': { hidden: false },
  '#app-shell': { hidden: true },
  '#skip-link': { href: '#login-form', textContent: 'Skip to sign in' },
};
const authenticationDocument: DocumentLike = {
  body: { dataset: {} },
  querySelector: (selector) => authenticationElements[selector] ?? null,
};
assert.equal(app.renderAuthenticationView(authenticationDocument, true), 'signed-in');
assert.equal(authenticationElements['#login-shell'].hidden, true);
assert.equal(authenticationElements['#app-shell'].hidden, false);
assert.equal(authenticationElements['#skip-link'].href, '#main-content');
assert.equal(authenticationDocument.body.dataset.authState, 'signed-in');
assert.equal(app.renderAuthenticationView(authenticationDocument, false), 'signed-out');
assert.equal(authenticationElements['#login-shell'].hidden, false);
assert.equal(authenticationElements['#app-shell'].hidden, true);
assert.equal(authenticationElements['#skip-link'].href, '#login-form');

const calls: Array<{ url: string; options: Record<string, unknown> }> = [];
const fakeFetch: FetchLike = async (url, options) => {
  calls.push({ url, options });
  return {
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    json: async () => ({ ok: true }),
  };
};
const fakeDocument: DocumentLike = {
  body: { dataset: {} },
  querySelector: () => ({ content: 'csrf-test-token' }),
};
const api = app.createApiClient({ fetchFn: fakeFetch, documentRef: fakeDocument, config: { apiBase: '/api' } });
await api.request('/mail/send', { method: 'POST', body: { subject: 'hello' } });
assert.equal(calls[0].url, '/api/mail/send');
assert.equal((calls[0].options as { credentials: string }).credentials, 'include');
const requestHeaders = calls[0].options.headers as { get: (name: string) => string | null };
assert.equal(requestHeaders.get('x-csrf-token'), 'csrf-test-token');
assert.deepEqual(JSON.parse(calls[0].options.body as string), { subject: 'hello' });

const loginCalls: Array<{ url: string; options: Record<string, unknown> }> = [];
const csrfMeta: ElementLike = { content: '' };
const loginApi = app.createApiClient({
  fetchFn: (async (url, options) => {
    loginCalls.push({ url, options });
    return {
      ok: true,
      status: 200,
      headers: { get: (name) => name === 'content-type' ? 'application/json' : null },
      json: async () => ({ user: { email: 'alice@gulogulo.test' }, csrfToken }),
    };
  }) satisfies FetchLike,
  documentRef: { body: { dataset: {} }, querySelector: (selector: string) => selector === 'meta[name="csrf-token"]' ? csrfMeta : null },
  config: { apiBase: '/api' },
});
await loginApi.request('/session/login', {
  method: 'POST',
  body: { email: 'alice@gulogulo.test', password: 'synthetic-secret', rememberMe: false },
});
assert.equal(loginCalls[0].url, '/api/session/login');
assert.equal((loginCalls[0].options as { credentials: string }).credentials, 'include');
const loginHeaders = loginCalls[0].options.headers as { has: (name: string) => boolean };
assert.equal(loginHeaders.has('x-csrf-token'), false);
assert.deepEqual(JSON.parse(loginCalls[0].options.body as string), {
  email: 'alice@gulogulo.test',
  password: 'synthetic-secret',
  rememberMe: false,
});
assert.equal(csrfMeta.content, csrfToken);

const rejectedToken = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
await assert.rejects(
  () => app.createApiClient({
    fetchFn: (async () => ({
      ok: false,
      status: 401,
      headers: { get: (name: string) => name === 'content-type' ? 'application/json' : null },
      json: async () => ({ message: 'Unauthorized', csrfToken: rejectedToken }),
    })) satisfies FetchLike,
    documentRef: { body: { dataset: {} }, querySelector: () => csrfMeta },
    config: { apiBase: '/api' },
  }).request('/session/login', { method: 'POST', body: {} }),
  (error: unknown) => (error as { status?: number }).status === 401,
);
assert.equal(csrfMeta.content, csrfToken, 'failed responses must not replace the active CSRF token');

for (const malformedPayload of [null, [], 'not-an-object', 17]) {
  const malformedApi = app.createApiClient({
    fetchFn: (async () => ({
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      json: async () => malformedPayload,
    })) satisfies FetchLike,
    documentRef: fakeDocument,
    config: { apiBase: '/api' },
  });
  assert.deepEqual(await malformedApi.request('/session'), {});
}
await assert.rejects(
  () => app.createApiClient({
    fetchFn: (async () => ({
      ok: false,
      status: 503,
      headers: { get: () => 'application/json' },
      json: async () => ({ error: { message: { unsafe: true }, code: ['bad'] } }),
    })) satisfies FetchLike,
    documentRef: fakeDocument,
    config: { apiBase: '/api' },
  }).request('/session'),
  { message: 'Request failed with HTTP 503', status: 503, code: '' },
);

// Logout must be confirmed by the server. A fake server keeps the session state for the checks.
let serverSessionActive = true;
let logoutMode: 'network-error' | 'server-error' | 'ok' = 'network-error';
const logoutFetch: FetchLike = async (url) => {
  const respond = (status: number, body: unknown): FetchResponse => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => name === 'content-type' ? 'application/json' : null },
    json: async () => body,
  });
  if (url === '/api/session/logout') {
    if (logoutMode === 'network-error') throw new TypeError('network down');
    if (logoutMode === 'server-error') return respond(500, { error: { code: 'INTERNAL', message: 'failed' } });
    const wasActive = serverSessionActive;
    serverSessionActive = false;
    return wasActive ? respond(200, { authenticated: false }) : respond(401, { error: { code: 'UNAUTHORIZED', message: 'No session' } });
  }
  return serverSessionActive
    ? respond(200, { user: { email: 'alice@gulogulo.test' }, csrfToken })
    : respond(401, { error: { code: 'UNAUTHORIZED', message: 'No session' } });
};
const logoutApi = app.createApiClient({ fetchFn: logoutFetch, documentRef: fakeDocument, config: { apiBase: '/api' } });
assert.equal(await app.requestLogout(logoutApi), false, 'a network failure must not confirm the logout');
assert.equal(serverSessionActive, true);
assert.ok((await logoutApi.request('/session') as { user?: unknown }).user, 'reload after a failed logout restores the session');
logoutMode = 'server-error';
assert.equal(await app.requestLogout(logoutApi), false, 'a server error must not confirm the logout');
assert.equal(serverSessionActive, true);
logoutMode = 'ok';
assert.equal(await app.requestLogout(logoutApi), true, 'a successful retry confirms the logout');
assert.equal(serverSessionActive, false);
await assert.rejects(() => logoutApi.request('/session'), (error: unknown) => (error as { status?: number }).status === 401);
assert.equal(await app.requestLogout(logoutApi), true, 'HTTP 401 means that no session exists');

// An expired CSRF token must be refreshed through GET /session before one more logout request.
function createCsrfLogoutCase(options: { logoutAlwaysRejected?: boolean; sessionNetworkError?: boolean; logoutStatus?: number; logoutCode?: string } = {}) {
  const expiredToken = 'E'.repeat(43);
  const meta: ElementLike = { content: expiredToken };
  const urls: string[] = [];
  const state = { sessionActive: true };
  const respond = (status: number, body: unknown): FetchResponse => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => name === 'content-type' ? 'application/json' : null },
    json: async () => body,
  });
  const fetchFn: FetchLike = async (url, fetchOptions) => {
    urls.push(url);
    if (url === '/api/session/logout') {
      const sent = (fetchOptions.headers as { get: (name: string) => string | null }).get('x-csrf-token');
      if (options.logoutStatus !== undefined) return respond(options.logoutStatus, { error: { code: options.logoutCode ?? 'OTHER', message: 'rejected' } });
      if (options.logoutAlwaysRejected || sent !== csrfToken) return respond(403, { error: { code: 'CSRF_INVALID', message: 'The request could not be verified.' } });
      state.sessionActive = false;
      return respond(200, { authenticated: false });
    }
    if (options.sessionNetworkError) throw new TypeError('network down');
    return respond(200, { user: { email: 'alice@gulogulo.test' }, csrfToken });
  };
  const csrfApi = app.createApiClient({
    fetchFn,
    documentRef: { body: { dataset: {} }, querySelector: (selector: string) => selector === 'meta[name="csrf-token"]' ? meta : null },
    config: { apiBase: '/api' },
  });
  return { csrfApi, urls, state };
}

const expiredCase = createCsrfLogoutCase();
assert.equal(await app.requestLogout(expiredCase.csrfApi), true, 'an expired CSRF token is refreshed and the logout is sent again');
assert.equal(expiredCase.state.sessionActive, false);
assert.deepEqual(expiredCase.urls, ['/api/session/logout', '/api/session', '/api/session/logout']);

const rejectedCase = createCsrfLogoutCase({ logoutAlwaysRejected: true });
assert.equal(await app.requestLogout(rejectedCase.csrfApi), false, 'a repeated CSRF rejection does not confirm the logout');
assert.equal(rejectedCase.state.sessionActive, true);
assert.equal(rejectedCase.urls.filter((url) => url === '/api/session/logout').length, 2);

const refreshFailureCase = createCsrfLogoutCase({ sessionNetworkError: true });
assert.equal(await app.requestLogout(refreshFailureCase.csrfApi), false, 'a failed token refresh does not confirm the logout');
assert.equal(refreshFailureCase.state.sessionActive, true);

for (const variant of [{ logoutStatus: 500, logoutCode: 'INTERNAL' }, { logoutStatus: 403, logoutCode: 'FORBIDDEN' }]) {
  const otherCase = createCsrfLogoutCase(variant);
  assert.equal(await app.requestLogout(otherCase.csrfApi), false);
  assert.deepEqual(otherCase.urls, ['/api/session/logout'], 'other errors do not refresh the token');
}

const config = app.buildWebConfig({
  body: { dataset: {
    apiBase: '/api',
    eventsPath: '/api/events',
    calendarPath: '/calendar/events',
    contactsPath: '/contacts',
    caldavDiscoveryPath: '/discovery',
    carddavDiscoveryPath: '/discovery',
  } },
  querySelector: () => null,
});
assert.equal(config.calendarPath, '/calendar/events');
assert.equal(config.contactsPath, '/contacts');
assert.equal(config.caldavDiscoveryPath, '/discovery');
assert.equal(config.carddavDiscoveryPath, '/discovery');

const discoveryPayload = {
  domain: 'gulogulo.test',
  services: [
    { name: 'caldav', host: 'dav.gulogulo.test', port: 443 },
    { name: 'imap', host: 'mail.gulogulo.test', port: 993 },
  ],
};
assert.equal(app.readDiscoveryService(discoveryPayload, 'caldav'), 'available');
assert.equal(app.readDiscoveryService(discoveryPayload, 'carddav'), 'unavailable');
assert.equal(app.readDiscoveryService({ services: [] }, 'caldav'), 'unavailable');
for (const invalidPayload of [null, [], 'text', 7, {}, { services: 'caldav' }, { available: true }, { status: 'ready' }, { services: [null] }, { services: [{ name: 'caldav' }] }]) {
  assert.equal(app.readDiscoveryService(invalidPayload, 'caldav'), 'invalid');
}

const key = (enrolled: boolean, satisfied = false) => ({ type: 'webauthn', required: true, enrolled, satisfied });
const authenticator = (enrolled: boolean, satisfied = false) => ({ type: 'totp', required: true, enrolled, satisfied });
assert.deepEqual(app.readRecoveryOptions({ recoveryAvailable: true, factors: [key(true)] }), { totpOutstanding: false, recoverable: true, recoveryOnly: true });
assert.deepEqual(app.readRecoveryOptions({ recoveryAvailable: true, factors: [key(false)] }), { totpOutstanding: false, recoverable: false, recoveryOnly: false });
assert.deepEqual(app.readRecoveryOptions({ recoveryAvailable: true, factors: [authenticator(true)] }), { totpOutstanding: true, recoverable: true, recoveryOnly: false });
assert.deepEqual(app.readRecoveryOptions({ recoveryAvailable: true, factors: [authenticator(true), key(true)] }), { totpOutstanding: true, recoverable: true, recoveryOnly: false });
assert.deepEqual(app.readRecoveryOptions({ recoveryAvailable: true, factors: [authenticator(true, true), key(true)] }), { totpOutstanding: false, recoverable: true, recoveryOnly: true });
assert.deepEqual(app.readRecoveryOptions({ recoveryAvailable: false, factors: [key(true)] }), { totpOutstanding: false, recoverable: false, recoveryOnly: false });
assert.deepEqual(app.readRecoveryOptions(null), { totpOutstanding: false, recoverable: false, recoveryOnly: false });

const defaultHtml = await readFile(resolve(webDirectory, 'index.html'), 'utf8');
assert.match(defaultHtml, /data-caldav-discovery-path="\/discovery"/);
assert.match(defaultHtml, /data-carddav-discovery-path="\/discovery"/);

const discoveryCalls: string[] = [];
const discoveryApi = app.createApiClient({
  fetchFn: (async (url) => {
    discoveryCalls.push(url);
    return {
      ok: false,
      status: 503,
      headers: { get: () => 'application/json' },
      json: async () => ({ error: { code: 'RESOURCE_UNAVAILABLE', message: 'The requested resource is unavailable.' } }),
    };
  }) satisfies FetchLike,
  documentRef: fakeDocument,
  config: { apiBase: '/api' },
});
await assert.rejects(() => discoveryApi.request(config.caldavDiscoveryPath), { status: 503 });
assert.deepEqual(discoveryCalls, ['/api/discovery']);

// DOM test: click both discovery controls and check the states and the manual configuration help.
class FakeButton {
  disabled = false;
  dataset: Record<string, string> = {};
  textContent = '';
  readonly listeners = new Map<string, () => void>();
  addEventListener(name: string, listener: () => void): void { this.listeners.set(name, listener); }
  click(): void { this.listeners.get('click')?.(); }
}
(globalThis as Record<string, unknown>).HTMLButtonElement = FakeButton;

type DiscoveryScenario = { readonly label: string; readonly respond: (service: 'caldav' | 'carddav') => Promise<unknown>; readonly state: string; readonly text: RegExp };
const discoveryScenarios: readonly DiscoveryScenario[] = [
  { label: 'supported', respond: async (service) => ({ domain: 'gulogulo.test', services: [{ name: service, host: 'dav.gulogulo.test', port: 443 }] }), state: 'ready', text: /discovery is available\./ },
  { label: 'missing service', respond: async () => ({ services: [{ name: 'imap', host: 'mail.gulogulo.test', port: 993 }] }), state: 'error', text: /the server does not offer/ },
  { label: 'invalid response', respond: async () => ({ available: true }), state: 'error', text: /invalid response/ },
  { label: 'unavailable backend', respond: async () => { throw Object.assign(new Error('unavailable'), { status: 503 }); }, state: 'error', text: /unavailable right now/ },
];
for (const view of ['calendar', 'contacts'] as const) {
  const service = view === 'calendar' ? 'caldav' : 'carddav';
  for (const scenario of discoveryScenarios) {
    const label = `${view} ${scenario.label}`;
    const elements: Record<string, FakeButton> = {};
    for (const id of ['discovery-status', 'manual-status', 'discovery-button']) elements[`#${view}-${id}`] = new FakeButton();
    const manual = elements[`#${view}-manual-status`];
    manual.dataset.configState = 'not-connected';
    manual.textContent = 'Manual configuration fallback is not connected in this browser shell.';
    const requested: string[] = [];
    const domApplication = app.createWebApplication(
      { body: { dataset: {} }, querySelector: (selector: string) => elements[selector] ?? null, querySelectorAll: () => [] },
      { fetch: async () => { throw new TypeError('offline'); }, Intl },
      {
        api: {
          request: async (path: string) => {
            requested.push(path);
            if (path !== '/discovery') throw Object.assign(new Error('no session'), { status: 401 });
            return scenario.respond(service);
          },
        },
      },
    );
    await domApplication.start();
    const button = elements[`#${view}-discovery-button`];
    button.click();
    assert.equal(button.disabled, true, `${label}: the control is disabled during the check`);
    await new Promise((done) => setImmediate(done));
    assert.deepEqual(requested.filter((path) => path !== '/session'), ['/discovery'], `${label}: one request to the server discovery path`);
    assert.equal(button.disabled, false, `${label}: the control is enabled again`);
    const status = elements[`#${view}-discovery-status`];
    assert.equal(status.dataset.state, scenario.state, `${label}: status state`);
    assert.match(status.textContent, scenario.text, `${label}: status text`);
    assert.equal(manual.dataset.configState, 'manual-fallback', `${label}: manual configuration help is shown`);
    assert.match(manual.textContent, /Manual configuration remains/, `${label}: manual configuration help text`);
  }
}

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readonly path: string;
  readonly options: Record<string, unknown>;
  readonly listeners = new Map<string, (event: { data: string }) => void>();
  closed = false;

  constructor(path: string, options: Record<string, unknown>) {
    this.path = path;
    this.options = options;
    FakeEventSource.instances.push(this);
  }

  addEventListener(name: string, listener: (event: { data: string }) => void): void {
    this.listeners.set(name, listener);
  }

  close(): void {
    this.closed = true;
  }

  emit(name: string, data: string): void {
    this.listeners.get(name)?.({ data });
  }
}

let calendarMetadata: Record<string, string> | undefined;
const eventStream = app.createEventStream({
  windowRef: { EventSource: FakeEventSource },
  path: '/api/events',
  onCalendar: (metadata: Record<string, string>) => { calendarMetadata = metadata; },
});
FakeEventSource.instances[0].emit('calendar.changed', '{"eventType":"calendar.changed","resourceId":"cal-1","html":"not allowed"}');
assert.deepEqual(calendarMetadata, { eventType: 'calendar.changed', resourceId: 'cal-1' });
eventStream.close();
assert.equal(FakeEventSource.instances[0].closed, true);

// Mail refresh must continue until the browser event stream works, even when
// the IMAP probe reports IDLE support (the server probe alone proves nothing
// about the /api/events path).
{
  const folderRequests: string[] = [];
  let inboxMessages = [{ id: 'm1' }];
  const refreshApi = {
    setCsrfToken: () => undefined,
    request: async (path: string) => {
      if (path === '/session') return { authenticated: true, csrfToken, user: { email: 'alice@acme.example' } };
      if (path === '/mail/idle-status') return { imapIdleAvailable: true };
      if (path.startsWith('/mail/messages?')) { folderRequests.push(path); return { messages: inboxMessages }; }
      return {};
    },
  };
  let nextTimer = 1;
  const activeTimers = new Set<number>();
  const refreshWindow = {
    EventSource: FakeEventSource,
    localStorage: { getItem: () => null, setItem: () => undefined },
    setInterval: () => { const id = nextTimer++; activeTimers.add(id); return id; },
    clearInterval: (id: number) => { activeTimers.delete(id); },
  };
  const refreshDocument = { body: { dataset: {} as Record<string, string> }, querySelector: () => null, querySelectorAll: () => [] };
  const settle = () => new Promise((resolveSettle) => setTimeout(resolveSettle, 0));
  const currentStream = () => FakeEventSource.instances[FakeEventSource.instances.length - 1];

  const application = app.createWebApplication(refreshDocument, refreshWindow, { api: refreshApi });
  const controls = await application.start();
  await settle();

  // IDLE-capable backend, event endpoint missing: the stream never opens, so polling continues.
  assert.equal(activeTimers.size, 1);
  currentStream().emit('error', '');
  assert.equal(activeTimers.size, 1);

  // A working stream stops polling; a lost connection restores it; reconnect stops it again.
  currentStream().emit('open', '');
  assert.equal(activeTimers.size, 0);
  currentStream().emit('error', '');
  assert.equal(activeTimers.size, 1);
  currentStream().emit('error', '');
  assert.equal(activeTimers.size, 1);
  currentStream().emit('open', '');
  assert.equal(activeTimers.size, 0);

  // A new message reaches the list without a manual refresh.
  const requestsBefore = folderRequests.length;
  inboxMessages = [{ id: 'm1' }, { id: 'm2' }];
  currentStream().emit('mail.new', '{"eventType":"mail.new","mailbox":"INBOX","sequence":2}');
  await settle();
  assert.equal(folderRequests.length, requestsBefore + 1);
  assert.equal(folderRequests.at(-1), '/mail/messages?folder=inbox');
  assert.equal(application.state.messages.length, 2);

  // Logout closes the stream and the timer. A late event does not start a timer.
  const firstStream = currentStream();
  currentStream().emit('error', '');
  assert.equal(activeTimers.size, 1);
  controls.showLogin({ focus: false });
  assert.equal(firstStream.closed, true);
  assert.equal(activeTimers.size, 0);
  firstStream.emit('open', '');
  firstStream.emit('error', '');
  assert.equal(activeTimers.size, 0);

  // Repeated sign-in opens one new stream and keeps at most one timer.
  const streamsBefore = FakeEventSource.instances.length;
  await application.start();
  await settle();
  assert.equal(FakeEventSource.instances.length, streamsBefore + 1);
  assert.equal(activeTimers.size, 1);
  currentStream().emit('open', '');
  assert.equal(activeTimers.size, 0);
  controls.showLogin({ focus: false });
  assert.equal(activeTimers.size, 0);
}

const html = await readFile(resolve(webDirectory, 'index.html'), 'utf8');
const css = await readFile(resolve(webDirectory, 'styles.css'), 'utf8');
// The mail list, folder and search requests must use the one route the production server serves.
const appSource = await readFile(resolve(webDirectory, 'src/app.ts'), 'utf8');
assert.match(appSource, /api\.request\(`\/mail\/messages\?\$\{params\.toString\(\)\}`\)/);
assert.equal(appSource.includes('/mail/search'), false);
assert.equal(appSource.includes('/mail/folders/'), false);
assert.match(html, /data-folder="starred" disabled aria-disabled="true"/);
assert.match(html, /Content-Security-Policy/);
assert.match(html, /id="login-form"/);
assert.match(html, /name="email"/);
assert.match(html, /name="password"/);
assert.match(html, /name="rememberMe"/);
assert.match(html, /src="\.\.\/assets\/gulo-gulo-calendar-mail\.png"/);
assert.match(html, /width="128"[\s\S]*height="128"/);
assert.ok(html.indexOf('id="login-form"') < html.indexOf('class="login-art"'), 'the login form must remain first in DOM order');
assert.match(html, /id="app-shell" hidden/);
assert.match(html, /id="logout-pending"[\s\S]*?hidden>/);
assert.match(html, /id="logout-retry"/);
assert.match(html, /aria-live="polite"/);
assert.match(html, /type="module"/);
assert.match(html, /data-view="calendar"/);
assert.match(html, /data-view="contacts"/);
assert.match(html, /data-calendar-path="\/calendar\/events"/);
assert.match(html, /data-contacts-path="\/contacts"/);
assert.match(html, /Automatic CalDAV discovery has not been checked/);
assert.match(html, /Automatic CardDAV discovery has not been checked/);
assert.match(html, /data-config-state="not-connected"/);
assert.match(css, /prefers-reduced-motion/);
assert.match(css, /focus-visible/);
assert.match(css, /grid-template-areas: "art panel"/);
assert.match(css, /width: 128px/);
assert.match(css, /height: 128px/);
assert.match(css, /service-status-card/);
assert.match(css, /module-list-item/);

console.log('web-shell.test.ts: all assertions passed');
