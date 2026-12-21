// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 Sythos (https://www.sythos.net)
// Author: Sythos (https://www.sythos.net)

import assert from 'node:assert/strict';
import { validateICalendar } from '../core/dav/caldav/caldav-contract.ts';
import { readFile } from 'node:fs/promises';
import { request, type IncomingHttpHeaders } from 'node:http';
import { resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import { createDiscoveryContract } from '../core/dav/discovery/index.ts';
import { imapClientError } from '../core/mail/imap-client.ts';
import type { ImapClient, ImapIdleEventHandler, ImapIdleSession, ImapMailboxStatus, ImapMessageSummary } from '../core/mail/imap-client.ts';
import type { DavStore } from '../platform/contract/platform-adapter.ts';
import { createLogger } from './logger.js';
import { startServer, stopServer } from './server.js';
import { createProductionRuntimeServer } from './wiring.ts';

// Exercises the entrypoint wiring (`createProductionRuntimeServer`, the same
// factory `src/runtime/index.ts` starts) over real HTTP, against fake IMAP and
// DAV backends keyed by tenant/user, so a leak between users or tenants would
// show up in a response body.

const PASSWORDS: Record<string, string> = {
  'alice@acme.example': 'alice-synthetic-password',
  'bob@acme.example': 'bob-synthetic-password',
  'eve@other.example': 'eve-synthetic-password',
};
const IDENTITIES: Record<string, { tenantId: string; domain: string; userId: string }> = {
  'alice@acme.example': { tenantId: 'acme', domain: 'acme.example', userId: 'alice' },
  'bob@acme.example': { tenantId: 'acme', domain: 'acme.example', userId: 'bob' },
  'eve@other.example': { tenantId: 'other', domain: 'other.example', userId: 'eve' },
};

function summary(uid: number, subject: string, flags: string[] = []): ImapMessageSummary {
  return { uid, sequence: uid, flags, internalDate: '2026-09-01T10:00:00.000Z', date: '2026-09-01T10:00:00.000Z', subject, from: 'sender@acme.example', to: 'rcpt@acme.example', messageId: null };
}

const MAILBOXES: Record<string, ImapMessageSummary[]> = {
  'alice@acme.example': [summary(1, 'alice-secret-subject', ['\\Flagged']), summary(2, 'alice newest', ['\\Seen'])],
  'bob@acme.example': [summary(1, 'bob-secret-subject')],
  'eve@other.example': [summary(1, 'eve-secret-subject')],
};

// Extra folders per user. A folder that is absent here does not exist on the fake server (SELECT is rejected).
const FOLDERS: Record<string, Record<string, ImapMessageSummary[]>> = {
  'alice@acme.example': { Sent: [summary(1, 'alice sent report'), summary(2, 'alice sent invoice')], Trash: [] },
};

class FakeImapClient implements ImapClient {
  static connectError: Error | null = null;
  static logins: string[] = [];
  static selected: string[] = [];
  static selectError: Error | null = null;
  static idleEvents: ImapIdleEventHandler[] = [];
  private mailbox: ImapMessageSummary[] = [];
  private user = '';
  async connect(): Promise<void> { if (FakeImapClient.connectError !== null) throw FakeImapClient.connectError; }
  async login(username: string, password: string): Promise<void> {
    FakeImapClient.logins.push(username);
    if (PASSWORDS[username] !== password) throw imapClientError('authentication failed', 'AUTHENTICATION_FAILED');
    this.user = username;
    this.mailbox = MAILBOXES[username] ?? [];
  }
  async select(name: string): Promise<ImapMailboxStatus> {
    FakeImapClient.selected.push(name);
    if (FakeImapClient.selectError !== null) throw FakeImapClient.selectError;
    if (name !== 'INBOX') {
      const folder = FOLDERS[this.user]?.[name];
      if (folder === undefined) throw imapClientError('command failed: NO [NONEXISTENT] Mailbox does not exist', 'COMMAND_REJECTED', 'NONEXISTENT');
      this.mailbox = folder;
    }
    return { exists: this.mailbox.length, uidNext: null };
  }
  async searchSummaries(text: string, limit: number): Promise<readonly ImapMessageSummary[]> {
    return this.mailbox.filter((message) => message.subject.toLowerCase().includes(text.toLowerCase())).sort((a, b) => b.sequence - a.sequence).slice(0, limit);
  }
  async fetchSummaries(first: number, last: number): Promise<readonly ImapMessageSummary[]> {
    return this.mailbox.filter((message) => message.sequence >= first && message.sequence <= last).sort((a, b) => b.sequence - a.sequence);
  }
  async fetchMessage(): Promise<null> { return null; }
  async moveMessage(): Promise<void> {}
  async idle(onEvent: ImapIdleEventHandler): Promise<ImapIdleSession> {
    FakeImapClient.idleEvents.push(onEvent);
    return { stop: async () => {} };
  }
  async logout(): Promise<void> {}
  close(): void {}
}

function ical(summaryText: string) {
  return validateICalendar(`BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Gulo Gulo//Test//EN\r\nBEGIN:VEVENT\r\nUID:uid-1\r\nDTSTAMP:20260901T000000Z\r\nDTSTART:20260901T100000Z\r\nDTEND:20260901T110000Z\r\nSUMMARY:${summaryText}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`);
}

function createFakeDavStore(options: { failing?: boolean } = {}): { store: DavStore; actors: Array<Record<string, unknown>> } {
  const actors: Array<Record<string, unknown>> = [];
  const calendars: Record<string, Array<{ calendarId: string; summary: string }>> = {
    'acme/alice': [{ calendarId: 'alice/main', summary: 'alice-secret-event' }],
    'acme/bob': [{ calendarId: 'bob/main', summary: 'bob-secret-event' }],
    'other/eve': [{ calendarId: 'eve/main', summary: 'eve-secret-event' }],
  };
  const contacts: Record<string, string[]> = {
    'acme/alice': ['alice-secret-contact'],
    'acme/bob': ['bob-secret-contact'],
    'other/eve': ['eve-secret-contact'],
  };
  const key = (actor: unknown) => {
    const scope = jsonObject(actor);
    assert.equal(typeof scope.tenantId, 'string');
    assert.equal(typeof scope.userId, 'string');
    return `${String(scope.tenantId)}/${String(scope.userId)}`;
  };
  const fail = () => { if (options.failing === true) throw new Error('database unavailable'); };
  const unavailable = async (): Promise<never> => { throw new Error('Unexpected DAV test operation'); };
  const store: DavStore = {
    caldav: {
      enabled: true,
      healthCheck: async () => ({ status: 'ok' }),
      close: async () => {},
      createCalendarCollection: unavailable,
      getCalendarCollection: unavailable,
      setCalendarAcl: unavailable,
      revokeCalendarAcl: unavailable,
      getCalendarEtag: unavailable,
      createCalendarObject: unavailable,
      getCalendarObject: unavailable,
      updateCalendarObject: unavailable,
      deleteCalendarObject: unavailable,
      deleteCalendarCollection: unavailable,
      listCalendarCollections: async (actor) => {
        actors.push(jsonObject(actor)); fail();
        return (calendars[key(actor)] ?? []).map((calendar) => ({
          calendarId: calendar.calendarId, collectionId: 'main', href: '/dav/calendars/main/',
          tenantId: String(jsonObject(actor).tenantId), ownerUserId: String(jsonObject(actor).userId),
          displayName: 'Main', description: '', timezone: 'UTC', color: null, permissions: ['read'], acl: [],
          syncToken: 'sync-token', createdAt: '2026-09-01T00:00:00Z', updatedAt: '2026-09-01T00:00:00Z',
        }));
      },
      listCalendarObjects: async (actor, { calendarId } = {}) => ({
        calendarId: String(calendarId), deletedObjectIds: [], syncToken: 'sync-token',
        objects: (calendars[key(actor)] ?? []).filter((calendar) => calendar.calendarId === calendarId).map((calendar) => ({
          objectId: 'event-1', href: `/dav/calendars/${String(jsonObject(actor).tenantId)}/${String(calendarId)}/event-1`, uid: 'uid-1', etag: '"etag-1"', metadata: ical(calendar.summary),
          calendarId: String(calendarId), tenantId: String(jsonObject(actor).tenantId), ownerUserId: String(jsonObject(actor).userId),
          createdAt: '2026-09-01T00:00:00Z', updatedAt: '2026-09-01T00:00:00Z', ical: ical(calendar.summary).canonicalText,
        })),
      }),
    },
    carddav: {
      enabled: true,
      healthCheck: async () => ({ status: 'ok' }),
      close: async () => {},
      createAddressBook: unavailable,
      getAddressBook: unavailable,
      deleteAddressBook: unavailable,
      createContact: unavailable,
      getContact: unavailable,
      getContactMetadata: unavailable,
      putContact: unavailable,
      updateContact: unavailable,
      upsertContact: unavailable,
      deleteContact: unavailable,
      syncCollection: unavailable,
      exportAddressBookMetadata: unavailable,
      listAddressBooks: async (scope) => {
        actors.push(jsonObject(scope)); fail();
        return (contacts[key(scope)] ?? []).length > 0 ? [{
          schemaVersion: 1, addressBookId: 'default', displayName: 'Contacts', syncToken: 'sync-token',
          href: '/dav/addressbooks/default/', description: '', color: null, etag: '"etag"', ctag: 'ctag',
          supportedAddressData: ['text/vcard'], createdAt: '2026-09-01T00:00:00Z', updatedAt: '2026-09-01T00:00:00Z',
        }] : [];
      },
      listContacts: async (scope) => (contacts[key(scope)] ?? []).map((name, index) => ({
        href: `c${index}.vcf`, uid: `uid-${index}`, etag: '"etag"', fullName: name, emailCount: 1, telCount: 0,
        mediaType: 'text/vcard', sizeBytes: 128, createdAt: '2026-09-01T00:00:00Z', updatedAt: '2026-09-01T00:00:00Z', propertyNames: ['FN'],
      })),
    },
  };
  return { store, actors };
}

function createTestRuntime(options: { davStore?: DavStore } = {}) {
  const output = new PassThrough();
  const errorOutput = new PassThrough();
  return createProductionRuntimeServer({
    config: { host: '127.0.0.1', port: 0, serviceName: 'gulogulo-test', environment: 'test', shutdownTimeoutMs: 1_000 },
    logger: createLogger({ output, errorOutput }),
    authenticateLogin: async ({ email, password }) => {
      const identity = IDENTITIES[email];
      return identity !== undefined && PASSWORDS[email] === password ? { ...identity, actorId: identity.userId, role: 'user' } : null;
    },
    davStore: options.davStore,
    createImapClient: () => new FakeImapClient(),
    discoveryContract: createDiscoveryContract({ tenantId: 'acme', domain: 'acme.example', origin: 'https://acme.example' }),
  });
}

type TestRuntime = ReturnType<typeof createTestRuntime>;
interface JsonResponse { statusCode: number | undefined; headers: IncomingHttpHeaders; body: Record<string, unknown>; raw: string }

function jsonObject(value: unknown): Record<string, unknown> {
  assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value), 'Expected a JSON object');
  return value as Record<string, unknown>;
}

function jsonArray(value: unknown): unknown[] {
  assert.ok(Array.isArray(value), 'Expected a JSON array');
  return value;
}

function requestJson(runtime: TestRuntime, path: string, { method = 'GET', headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: unknown } = {}): Promise<JsonResponse> {
  const address = runtime.server.address() as AddressInfo;
  return new Promise<JsonResponse>((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const handle = request({
      host: address.address, port: address.port, path, method,
      headers: { ...headers, ...(payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) }) },
    }, (response) => {
      let raw = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { raw += chunk; });
      response.on('end', () => resolve({ statusCode: response.statusCode, headers: response.headers, body: jsonObject(JSON.parse(raw || '{}')), raw }));
    });
    handle.on('error', reject);
    handle.end(payload);
  });
}

async function login(runtime: TestRuntime, email: string): Promise<string> {
  const response = await requestJson(runtime, '/api/session/login', { method: 'POST', body: { email, password: PASSWORDS[email], rememberMe: false } });
  assert.equal(response.statusCode, 200);
  const cookies = response.headers['set-cookie'];
  assert.ok(Array.isArray(cookies) && cookies.length > 0);
  return cookies[0].split(';', 1)[0];
}

async function withRuntime(options: { davStore?: DavStore }, run: (runtime: TestRuntime) => Promise<void>): Promise<void> {
  FakeImapClient.connectError = null;
  FakeImapClient.selectError = null;
  FakeImapClient.logins = [];
  FakeImapClient.selected = [];
  FakeImapClient.idleEvents = [];
  const runtime = createTestRuntime(options);
  await startServer(runtime);
  try {
    await run(runtime);
  } finally {
    await stopServer(runtime);
  }
}

test('production wiring returns the signed-in user\'s real mail, calendar and contacts, scoped to that user', async () => {
  const { store, actors } = createFakeDavStore();
  await withRuntime({ davStore: store }, async (runtime) => {
    const cookie = await login(runtime, 'alice@acme.example');

    const mail = await requestJson(runtime, '/api/mail/messages', { headers: { cookie } });
    assert.equal(mail.statusCode, 200);
    assert.deepEqual(mail.body.scope, { tenantId: 'acme', userId: 'alice' });
    assert.deepEqual(jsonArray(mail.body.messages).map((message) => jsonObject(message).subject), ['alice newest', 'alice-secret-subject']);
    assert.deepEqual(jsonArray(mail.body.messages).map((message) => jsonObject(message).unread), [false, true]);
    assert.deepEqual(FakeImapClient.logins, ['alice@acme.example']);

    const calendar = await requestJson(runtime, '/api/calendar/events', { headers: { cookie } });
    assert.equal(calendar.statusCode, 200);
    assert.equal(jsonArray(calendar.body.events).length, 1);
    assert.equal(jsonObject(jsonArray(calendar.body.events)[0]).summary, 'alice-secret-event');
    assert.equal(jsonObject(jsonArray(calendar.body.events)[0]).start, '2026-09-01T10:00:00Z');

    const contacts = await requestJson(runtime, '/api/contacts', { headers: { cookie } });
    assert.equal(contacts.statusCode, 200);
    assert.deepEqual(jsonArray(contacts.body.contacts).map((contact) => jsonObject(contact).displayName), ['alice-secret-contact']);

    const discovery = await requestJson(runtime, '/api/discovery', { headers: { cookie } });
    assert.equal(discovery.statusCode, 200);
    assert.ok(Array.isArray(discovery.body.services));

    for (const response of [mail, calendar, contacts]) {
      assert.equal(/bob-secret|eve-secret/u.test(response.raw), false);
      assert.equal(response.raw.includes(PASSWORDS['alice@acme.example']), false);
    }
    assert.ok(actors.length > 0);
    assert.ok(actors.every((actor) => actor.tenantId === 'acme' && actor.userId === 'alice' && actor.domain === 'acme.example'));
  });
});

test('mail list selects the requested folder and searches only inside it', async () => {
  await withRuntime({}, async (runtime) => {
    const cookie = await login(runtime, 'alice@acme.example');
    const subjects = (response: { body: Record<string, unknown> }) => jsonArray(response.body.messages).map((message) => jsonObject(message).subject);
    const headers = { cookie };

    // Sign-in default and an explicit inbox request return INBOX.
    FakeImapClient.selected = [];
    const inbox = await requestJson(runtime, '/api/mail/messages?folder=inbox', { headers });
    assert.equal(inbox.statusCode, 200);
    assert.equal(jsonObject(inbox.body.data).folder, 'inbox');
    assert.deepEqual(subjects(inbox), ['alice newest', 'alice-secret-subject']);
    assert.deepEqual(FakeImapClient.selected, ['INBOX']);

    // Another folder returns that folder, with ids the message detail route accepts.
    const sent = await requestJson(runtime, '/api/mail/messages?folder=sent', { headers });
    assert.equal(sent.statusCode, 200);
    assert.equal(jsonObject(sent.body.data).folder, 'sent');
    assert.deepEqual(subjects(sent), ['alice sent invoice', 'alice sent report']);
    assert.equal(jsonObject(jsonArray(sent.body.messages)[0]).id, 'sent:2');
    assert.equal(jsonObject(jsonArray(sent.body.messages)[0]).folder, 'sent');

    // An empty folder and a folder the server has not created yet are empty lists, not INBOX.
    for (const folder of ['trash', 'drafts']) {
      const empty = await requestJson(runtime, `/api/mail/messages?folder=${folder}`, { headers });
      assert.equal(empty.statusCode, 200, folder);
      assert.deepEqual(jsonArray(empty.body.messages), [], folder);
      assert.equal(jsonObject(empty.body.data).folder, folder);
    }

    // Search matches inside the selected folder only.
    const found = await requestJson(runtime, '/api/mail/messages?folder=sent&q=INVOICE', { headers });
    assert.deepEqual(subjects(found), ['alice sent invoice']);
    assert.equal(jsonObject(found.body.data).search, 'INVOICE');
    const inboxFound = await requestJson(runtime, '/api/mail/messages?q=secret', { headers });
    assert.deepEqual(subjects(inboxFound), ['alice-secret-subject']);
    const none = await requestJson(runtime, '/api/mail/messages?q=no-such-text', { headers });
    assert.equal(none.statusCode, 200);
    assert.deepEqual(jsonArray(none.body.messages), []);

    // Unknown folders and unsafe search text are rejected, never replaced by INBOX.
    for (const query of ['folder=spam', 'folder=starred', 'folder=..%2Fetc', `q=${'a'.repeat(201)}`, 'q=a%0D%0Ab']) {
      FakeImapClient.selected = [];
      const rejected = await requestJson(runtime, `/api/mail/messages?${query}`, { headers });
      assert.equal(rejected.statusCode, 400, query);
      assert.equal(Object.hasOwn(rejected.body, 'messages'), false, query);
      assert.deepEqual(FakeImapClient.selected, [], query);
    }
  });
});

test('mail folder and search stay inside the signed-in user and tenant', async () => {
  await withRuntime({}, async (runtime) => {
    const bob = await login(runtime, 'bob@acme.example');
    // Bob has no Sent folder: Alice's Sent messages never appear for him.
    const sent = await requestJson(runtime, '/api/mail/messages?folder=sent', { headers: { cookie: bob } });
    assert.equal(sent.statusCode, 200);
    assert.deepEqual(jsonArray(sent.body.messages), []);
    const search = await requestJson(runtime, '/api/mail/messages?q=alice', { headers: { cookie: bob } });
    assert.deepEqual(jsonArray(search.body.messages), []);
    const eve = await login(runtime, 'eve@other.example');
    const eveSearch = await requestJson(runtime, '/api/mail/messages?q=secret', { headers: { cookie: eve } });
    assert.deepEqual(jsonArray(eveSearch.body.messages).map((message) => jsonObject(message).subject), ['eve-secret-subject']);
    // A request without a session is rejected before any query is read.
    assert.equal((await requestJson(runtime, '/api/mail/messages?folder=sent&q=invoice')).statusCode, 401);
  });
});

test('mail folder and search report a backend error as 503', async () => {
  await withRuntime({}, async (runtime) => {
    const cookie = await login(runtime, 'alice@acme.example');
    FakeImapClient.connectError = imapClientError('connection timed out', 'TIMEOUT');
    for (const query of ['folder=sent', 'q=report']) {
      const response = await requestJson(runtime, `/api/mail/messages?${query}`, { headers: { cookie } });
      assert.equal(response.statusCode, 503, query);
      assert.equal(jsonObject(response.body.error).code, 'RESOURCE_UNAVAILABLE');
      assert.equal(Object.hasOwn(response.body, 'messages'), false);
    }
  });
});

test('a SELECT failure other than NONEXISTENT is a 503, never an empty folder', async () => {
  await withRuntime({}, async (runtime) => {
    const cookie = await login(runtime, 'alice@acme.example');
    const failures = [
      imapClientError('command failed: NO [SERVERBUG] Internal error occurred', 'COMMAND_REJECTED', 'SERVERBUG'),
      imapClientError('command failed: NO [NOPERM] Access denied', 'COMMAND_REJECTED', 'NOPERM'),
      imapClientError('command failed: NO Mailbox is unavailable', 'COMMAND_REJECTED'),
    ];
    for (const failure of failures) {
      FakeImapClient.selectError = failure;
      for (const query of ['folder=sent', 'folder=sent&q=report']) {
        const response = await requestJson(runtime, `/api/mail/messages?${query}`, { headers: { cookie } });
        assert.equal(response.statusCode, 503, `${failure.message} ${query}`);
        assert.equal(jsonObject(response.body.error).code, 'RESOURCE_UNAVAILABLE');
        assert.equal(Object.hasOwn(response.body, 'messages'), false);
        assert.equal(response.raw.includes('SERVERBUG'), false);
      }
    }
  });
});

test('another user in the same tenant and a user of another tenant only see their own data', async () => {
  const { store } = createFakeDavStore();
  await withRuntime({ davStore: store }, async (runtime) => {
    const bob = await login(runtime, 'bob@acme.example');
    const bobMail = await requestJson(runtime, '/api/mail/messages', { headers: { cookie: bob } });
    const bobCalendar = await requestJson(runtime, '/api/calendar/events', { headers: { cookie: bob } });
    const bobContacts = await requestJson(runtime, '/api/contacts', { headers: { cookie: bob } });
    assert.equal(jsonArray(bobMail.body.messages).length, 1);
    for (const response of [bobMail, bobCalendar, bobContacts]) {
      assert.equal(/alice-secret|eve-secret/u.test(response.raw), false);
      assert.deepEqual(response.body.scope, { tenantId: 'acme', userId: 'bob' });
    }
    assert.equal(jsonObject(jsonArray(bobCalendar.body.events)[0]).summary, 'bob-secret-event');

    const eve = await login(runtime, 'eve@other.example');
    const eveMail = await requestJson(runtime, '/api/mail/messages', { headers: { cookie: eve } });
    const eveContacts = await requestJson(runtime, '/api/contacts', { headers: { cookie: eve } });
    assert.equal(/alice-secret|bob-secret/u.test(eveMail.raw + eveContacts.raw), false);
    assert.deepEqual(jsonArray(eveContacts.body.contacts).map((contact) => jsonObject(contact).displayName), ['eve-secret-contact']);

    // The discovery contract belongs to tenant acme; another tenant must not receive it.
    const eveDiscovery = await requestJson(runtime, '/api/discovery', { headers: { cookie: eve } });
    assert.equal(eveDiscovery.statusCode, 503);
    assert.equal(eveDiscovery.raw.includes('acme.example'), false);
  });
});

test('backend failures are reported as 503, never as an empty list', async () => {
  const { store } = createFakeDavStore({ failing: true });
  await withRuntime({ davStore: store }, async (runtime) => {
    const cookie = await login(runtime, 'alice@acme.example');

    FakeImapClient.connectError = imapClientError('connection timed out', 'TIMEOUT');
    const mail = await requestJson(runtime, '/api/mail/messages', { headers: { cookie } });
    assert.equal(mail.statusCode, 503);
    assert.equal(jsonObject(mail.body.error).code, 'RESOURCE_UNAVAILABLE');
    assert.equal(Object.hasOwn(mail.body, 'messages'), false);

    for (const path of ['/api/calendar/events', '/api/contacts']) {
      const response = await requestJson(runtime, path, { headers: { cookie } });
      assert.equal(response.statusCode, 503, path);
      assert.equal(jsonObject(response.body.error).code, 'RESOURCE_UNAVAILABLE');
      assert.equal(response.raw.includes('database unavailable'), false);
    }
  });
});

test('an unconfigured DAV store makes calendar and contacts fail instead of returning empty lists', async () => {
  await withRuntime({}, async (runtime) => {
    const cookie = await login(runtime, 'alice@acme.example');
    for (const path of ['/api/calendar/events', '/api/contacts']) {
      const response = await requestJson(runtime, path, { headers: { cookie } });
      assert.equal(response.statusCode, 503, path);
    }
    const mail = await requestJson(runtime, '/api/mail/messages', { headers: { cookie } });
    assert.equal(mail.statusCode, 200);
  });
});

test('unauthenticated requests are still rejected before any backend is touched', async () => {
  const { store, actors } = createFakeDavStore();
  await withRuntime({ davStore: store }, async (runtime) => {
    for (const path of ['/api/mail/messages', '/api/calendar/events', '/api/contacts', '/api/discovery']) {
      assert.equal((await requestJson(runtime, path)).statusCode, 401, path);
    }
    assert.equal(actors.length, 0);
    assert.deepEqual(FakeImapClient.logins, []);
  });
});

// Request contract: the requests below are built by the real browser code
// (`web/dist/app.js`, configured from the attributes of `web/index.html`) and
// sent over real HTTP to the production wiring. A route renamed on one side only
// makes these tests fail.

interface BrowserApi { request: (path: string, options?: Record<string, unknown>) => Promise<Record<string, unknown>> }
interface BrowserApp {
  buildWebConfig: (documentRef: unknown) => Record<string, string>;
  createApiClient: (options: Record<string, unknown>) => BrowserApi;
  readDiscoveryService: (payload: unknown, service: 'caldav' | 'carddav') => string;
}

async function loadBrowserApp(): Promise<BrowserApp> {
  const url = pathToFileURL(resolve(process.cwd(), 'web/dist/app.js')).href;
  return await import(url) as BrowserApp;
}

async function browserConfig(app: BrowserApp): Promise<Record<string, string>> {
  const html = await readFile(resolve(process.cwd(), 'web/index.html'), 'utf8');
  const body = /<body([^>]*)>/u.exec(html)?.[1] ?? '';
  const dataset: Record<string, string> = {};
  for (const [, name, value] of body.matchAll(/data-([a-z-]+)="([^"]*)"/gu)) {
    dataset[name.replace(/-([a-z])/gu, (_match, letter: string) => letter.toUpperCase())] = value;
  }
  return app.buildWebConfig({ body: { dataset }, querySelector: () => null });
}

function browserApi(app: BrowserApp, config: Record<string, string>, runtime: TestRuntime, cookie: string): BrowserApi {
  const address = runtime.server.address() as AddressInfo;
  const fetchFn = (url: string, options: Record<string, unknown> = {}) => fetch(`http://${address.address}:${address.port}${url}`, {
    ...options,
    headers: { ...Object.fromEntries(new Headers(options.headers as Record<string, string> | undefined)), cookie },
  });
  return app.createApiClient({ fetchFn, documentRef: { querySelector: () => null }, config });
}

test('browser requests for the inbox, folders, search, calendar, contacts and discovery reach real routes', async () => {
  const app = await loadBrowserApp();
  const config = await browserConfig(app);
  const { store } = createFakeDavStore();
  await withRuntime({ davStore: store }, async (runtime) => {
    const api = browserApi(app, config, runtime, await login(runtime, 'alice@acme.example'));
    const subjects = (payload: Record<string, unknown>) => jsonArray(payload.messages).map((message) => jsonObject(message).subject);

    // The browser lists a folder and searches with `/mail/messages?folder=<folder>&q=<text>`.
    // The server also keeps the older `/mail/folders/<folder>` and `/mail/search?q=` routes.
    assert.deepEqual(subjects(await api.request('/mail/messages?folder=inbox')), ['alice newest', 'alice-secret-subject']);
    assert.deepEqual(subjects(await api.request('/mail/messages?folder=sent&q=invoice')), ['alice sent invoice']);
    assert.deepEqual(subjects(await api.request('/mail/folders/inbox')), ['alice newest', 'alice-secret-subject']);
    assert.deepEqual(subjects(await api.request('/mail/folders/sent')), ['alice sent invoice', 'alice sent report']);
    assert.ok(FakeImapClient.selected.includes('Sent'));
    // Starred is the inbox filtered by the \Flagged flag, not a separate mailbox.
    assert.deepEqual(subjects(await api.request('/mail/folders/starred')), ['alice-secret-subject']);
    assert.equal(FakeImapClient.selected.at(-1), 'INBOX');
    assert.deepEqual(subjects(await api.request(`/mail/search?q=${encodeURIComponent('SECRET')}`)), ['alice-secret-subject']);
    assert.deepEqual(subjects(await api.request(`/mail/search?q=${encodeURIComponent('no such text')}`)), []);

    const calendar = await api.request(config.calendarPath);
    assert.equal(jsonObject(jsonArray(calendar.events)[0]).summary, 'alice-secret-event');
    const contacts = await api.request(config.contactsPath);
    assert.deepEqual(jsonArray(contacts.contacts).map((contact) => jsonObject(contact).displayName), ['alice-secret-contact']);

    // The browser finds each DAV service in the `services` list of the discovery response.
    for (const [path, service] of [[config.caldavDiscoveryPath, 'caldav'], [config.carddavDiscoveryPath, 'carddav']] as const) {
      assert.equal(app.readDiscoveryService(await api.request(path), service), 'available', service);
    }
  });
});

test('browser folder, search and discovery routes keep the same session and tenant checks', async () => {
  const { store } = createFakeDavStore();
  await withRuntime({ davStore: store }, async (runtime) => {
    const paths = ['/api/mail/folders/inbox', '/api/mail/search?q=a', '/api/discovery/caldav', '/api/discovery/carddav'];
    for (const path of paths) assert.equal((await requestJson(runtime, path)).statusCode, 401, path);

    const cookie = await login(runtime, 'alice@acme.example');
    for (const path of ['/api/mail/folders/unknown', '/api/mail/search', '/api/mail/search?q=', '/api/discovery/other']) {
      assert.equal((await requestJson(runtime, path, { headers: { cookie } })).statusCode, 404, path);
    }
    const eve = await login(runtime, 'eve@other.example');
    const eveDiscovery = await requestJson(runtime, '/api/discovery/caldav', { headers: { cookie: eve } });
    assert.equal(eveDiscovery.statusCode, 503);
    assert.equal(eveDiscovery.raw.includes('acme.example'), false);
  });
});

test('browser realtime: the event stream route opens for the signed-in user and idle status uses the same mail client', async () => {
  const app = await loadBrowserApp();
  const config = await browserConfig(app);
  const { store } = createFakeDavStore();
  await withRuntime({ davStore: store }, async (runtime) => {
    // Without a session the browser gets a 401 and falls back to timed refresh.
    assert.equal((await requestJson(runtime, config.eventsPath, { headers: { accept: 'text/event-stream' } })).statusCode, 401);

    const cookie = await login(runtime, 'alice@acme.example');
    const address = runtime.server.address() as AddressInfo;
    const chunks = await new Promise<string>((resolveChunks, reject) => {
      const handle = request({ host: address.address, port: address.port, path: config.eventsPath, headers: { cookie, accept: 'text/event-stream' } }, (response) => {
        assert.equal(response.statusCode, 200);
        assert.ok(String(response.headers['content-type']).includes('text/event-stream'));
        let received = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          received += chunk;
          if (received.includes('event: mail.new')) { handle.destroy(); resolveChunks(received); }
        });
        // The stream is open: the fake mail server reports a new message.
        assert.equal(FakeImapClient.idleEvents.length, 1);
        FakeImapClient.idleEvents[0]({ kind: 'exists', sequence: 3 });
      });
      handle.on('error', (error) => { if ((error as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(error); });
      handle.end();
    });
    assert.ok(chunks.includes('"eventType":"mail.new"'));
    assert.equal(FakeImapClient.logins.at(-1), 'alice@acme.example');
    assert.equal(/alice-secret|bob-secret|eve-secret/u.test(chunks), false);

    // The capability probe that the polling fallback reads uses the same injected mail client.
    const api = browserApi(app, config, runtime, cookie);
    const idle = await api.request('/mail/idle-status');
    assert.equal(idle.imapIdleAvailable, true);
  });
});

test('browser realtime fallback: a mail server without live updates answers 503 and the browser keeps polling', async () => {
  const app = await loadBrowserApp();
  const config = await browserConfig(app);
  const { store } = createFakeDavStore();
  await withRuntime({ davStore: store }, async (runtime) => {
    const cookie = await login(runtime, 'alice@acme.example');
    FakeImapClient.connectError = new Error('mail server down');
    const stream = await requestJson(runtime, config.eventsPath, { headers: { cookie, accept: 'text/event-stream' } });
    assert.equal(stream.statusCode, 503);
    assert.equal(String(stream.headers['content-type'] ?? '').includes('text/event-stream'), false);
    assert.equal(jsonObject(stream.body.error).code, 'EVENTS_UNAVAILABLE');

    const api = browserApi(app, config, runtime, cookie);
    const idle = await api.request('/mail/idle-status');
    assert.equal(idle.imapIdleAvailable, false);
  });
});

test('a route that is renamed on one side only makes the request contract fail', async () => {
  const app = await loadBrowserApp();
  const config = await browserConfig(app);
  const { store } = createFakeDavStore();
  await withRuntime({ davStore: store }, async (runtime) => {
    const cookie = await login(runtime, 'alice@acme.example');
    // The same checks as the contract test above pass with the real paths ...
    const good = browserApi(app, config, runtime, cookie);
    assert.equal(jsonArray((await good.request(config.calendarPath)).events).length > 0, true);
    // ... and fail when the browser asks for a path that the server does not serve.
    for (const key of ['calendarPath', 'contactsPath', 'caldavDiscoveryPath', 'carddavDiscoveryPath'] as const) {
      await assert.rejects(good.request(`${config[key]}-renamed`), key);
    }
  });
});

test('web shell source builds the paths that this contract test sends', async () => {
  const source = await readFile(resolve(process.cwd(), 'web/src/app.ts'), 'utf8');
  for (const fragment of ['`/mail/messages?${params.toString()}`', "'/mail/idle-status'"]) {
    assert.ok(source.includes(fragment), fragment);
  }
});
