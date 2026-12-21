// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 Sythos (https://www.sythos.net)
// Author: Sythos (https://www.sythos.net)

// The production implementations behind `/api/mail/messages`,
// `/api/calendar/events`, `/api/contacts` and `/api/discovery`. Every
// resource is derived only from the authenticated session's tenant/user scope:
// mail is read over IMAP with the session's own mailbox login, CalDAV/CardDAV
// objects come from the tenant-scoped PostgreSQL stores, discovery from the
// tenant-bound contract. Nothing here catches a backend failure (except a mail
// folder that the server reports as NONEXISTENT, which is an empty folder) — a missing or
// failing backend must reach `server.ts` as an error (503), never as an empty
// list.

import type { ImapClient, ImapMessageSummary } from '../core/mail/imap-client.ts';
import { buildDiscoveryDocument } from '../core/dav/discovery/index.ts';
import type { DavStore, MailClientFactories } from '../platform/contract/platform-adapter.ts';
import { FOLDER_MAILBOXES } from './mail-routes.ts';

interface ApiScope { tenantId: string; userId: string; role: string }
interface ApiContext {
  readonly domain: string | undefined;
  readonly mailCredentials: { readonly mailAddress: string; readonly password: string } | null;
  /** Validated query of a mail list request: a folder key (`starred` or one from `FOLDER_MAILBOXES`) and an optional search text. */
  readonly mailQuery?: { readonly folder: string; readonly search: string | null };
  readonly discoveryService?: 'caldav' | 'carddav';
}
type ApiResource = (scope: ApiScope, context: ApiContext) => Promise<Record<string, unknown>>;
export interface ProductionApiResources {
  readonly mail: ApiResource;
  readonly calendar: ApiResource;
  readonly contacts: ApiResource;
  readonly discovery: ApiResource;
}

export interface ProductionApiResourceOptions {
  /** Persistent CalDAV/CardDAV stores; undefined makes calendar and contacts fail. */
  readonly davStore?: DavStore;
  /** IMAP client factory bound to the local mail server; undefined makes mail fail. */
  readonly createImapClient?: MailClientFactories['createImapClient'];
  /** Tenant-bound discovery contract; undefined makes discovery fail. */
  readonly discoveryContract?: unknown;
  /** Newest messages returned per request. */
  readonly mailPageSize?: number;
}

const DEFAULT_MAIL_PAGE_SIZE = 50;
const DEFAULT_MAIL_FOLDER = 'inbox';

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function resourceError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

function icalDate(input: unknown): { value: string | null; timeZone: string | null; allDay: boolean } {
  const value = record(input);
  const raw = typeof value?.value === 'string' ? value.value : null;
  if (raw === null) return { value: null, timeZone: null, allDay: false };
  const date = /^(\d{4})(\d{2})(\d{2})$/u.exec(raw);
  if (date !== null) return { value: `${date[1]}-${date[2]}-${date[3]}`, timeZone: null, allDay: true };
  const dateTime = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/u.exec(raw);
  if (dateTime === null) return { value: raw, timeZone: null, allDay: false };
  const iso = `${dateTime[1]}-${dateTime[2]}-${dateTime[3]}T${dateTime[4]}:${dateTime[5]}:${dateTime[6]}${dateTime[7]}`;
  return { value: iso, timeZone: typeof value?.timeZone === 'string' ? value.timeZone : null, allDay: false };
}

export function createProductionApiResources({
  davStore,
  createImapClient,
  discoveryContract,
  mailPageSize = DEFAULT_MAIL_PAGE_SIZE,
}: ProductionApiResourceOptions = {}): ProductionApiResources {
  const dav = (name: string): DavStore => {
    if (davStore === undefined) throw resourceError(`${name} storage is not configured`, 'DAV_STORE_UNAVAILABLE');
    return davStore;
  };
  const actorFor = (scope: ApiScope, context: ApiContext) => {
    if (context.domain === undefined) throw resourceError('session has no tenant domain', 'SCOPE_INCOMPLETE');
    return { tenantId: scope.tenantId, domain: context.domain, userId: scope.userId, role: scope.role };
  };

  const resources: ProductionApiResources = {
    async mail(_scope, context) {
      const folder = context.mailQuery?.folder ?? DEFAULT_MAIL_FOLDER;
      const search = context.mailQuery?.search ?? null;
      // `starred` is the INBOX filtered by the \Flagged flag, not a separate mailbox.
      const starred = folder === 'starred';
      const mailboxKey = starred ? DEFAULT_MAIL_FOLDER : folder;
      const mailbox = Object.hasOwn(FOLDER_MAILBOXES, mailboxKey) ? FOLDER_MAILBOXES[mailboxKey] : undefined;
      if (mailbox === undefined) throw resourceError('mail folder is not supported', 'MAIL_FOLDER_UNSUPPORTED');
      const idPrefix = mailboxKey === DEFAULT_MAIL_FOLDER ? '' : `${mailboxKey}:`;
      if (createImapClient === undefined) throw resourceError('mail backend is not configured', 'MAIL_BACKEND_UNAVAILABLE');
      const credentials = context.mailCredentials;
      if (credentials === null) throw resourceError('session has no mailbox credentials', 'MAIL_CREDENTIALS_UNAVAILABLE');
      // The mailbox is whatever the session logged in as; refuse one that is not in the session's tenant domain.
      const addressDomain = credentials.mailAddress.slice(credentials.mailAddress.lastIndexOf('@') + 1).toLowerCase();
      if (context.domain === undefined || addressDomain !== context.domain.toLowerCase()) {
        throw resourceError('mailbox is outside the session tenant domain', 'MAIL_SCOPE_MISMATCH');
      }
      const client: ImapClient = createImapClient();
      let connected = false;
      try {
        await client.connect();
        connected = true;
        await client.login(credentials.mailAddress, credentials.password);
        let status: { readonly exists: number };
        try {
          status = await client.select(mailbox);
        } catch (error) {
          // Only an explicit NONEXISTENT answer means the folder is not created yet (for example Sent before the first send).
          // Every other SELECT failure is a backend error and must reach server.ts as a 503.
          if (
            mailbox !== 'INBOX' && error !== null && typeof error === 'object'
            && 'code' in error && error.code === 'COMMAND_REJECTED'
            && 'responseCode' in error && error.responseCode === 'NONEXISTENT'
          ) {
            return { folder, total: 0, search, messages: [] };
          }
          throw error;
        }
        let found: readonly ImapMessageSummary[];
        if (status.exists === 0) found = [];
        else if (search !== null) found = await client.searchSummaries(search, mailPageSize);
        else found = await client.fetchSummaries(Math.max(1, status.exists - mailPageSize + 1), status.exists);
        const summaries = starred
          ? found.filter((summary) => summary.flags.some((flag) => flag.toLowerCase() === '\\flagged'))
          : found;
        return {
          folder,
          total: status.exists,
          search,
          messages: summaries.map((summary) => ({
            id: `${idPrefix}${summary.uid}`,
            uid: summary.uid,
            folder,
            from: summary.from,
            to: summary.to,
            subject: summary.subject,
            date: summary.date ?? summary.internalDate,
            unread: !summary.flags.some((flag) => flag.toLowerCase() === '\\seen'),
            preview: '',
          })),
        };
      } finally {
        if (connected) {
          try { await client.logout(); } catch { client.close(); }
        } else {
          client.close();
        }
      }
    },

    async calendar(scope, context) {
      const store = dav('CalDAV').caldav;
      if (!store.enabled) throw resourceError('CalDAV storage is not configured', 'DAV_STORE_UNAVAILABLE');
      const actor = actorFor(scope, context);
      const calendars = await store.listCalendarCollections(actor);
      const events: Record<string, unknown>[] = [];
      for (const calendar of calendars) {
        const listing = await store.listCalendarObjects(actor, { calendarId: calendar.calendarId });
        for (const object of listing.objects) {
          const metadata = record(object.metadata);
          const start = icalDate(metadata.dtStart);
          const end = icalDate(metadata.dtEnd);
          events.push({
            id: `${calendar.calendarId}/${object.objectId}`,
            calendarId: calendar.calendarId,
            objectId: object.objectId,
            href: object.href,
            uid: object.uid,
            etag: object.etag,
            summary: metadata.summary ?? '',
            description: metadata.description ?? '',
            start: start.value,
            end: end.value,
            timeZone: start.timeZone,
            allDay: start.allDay,
          });
        }
      }
      return {
        calendars: calendars.map((calendar) => ({ calendarId: calendar.calendarId, displayName: calendar.displayName, syncToken: calendar.syncToken })),
        events,
      };
    },

    async contacts(scope, context) {
      const store = dav('CardDAV').carddav;
      if (!store.enabled) throw resourceError('CardDAV storage is not configured', 'DAV_STORE_UNAVAILABLE');
      const actor = actorFor(scope, context);
      const addressBooks = await store.listAddressBooks(actor);
      const contacts: Record<string, unknown>[] = [];
      for (const addressBook of addressBooks) {
        const listing = await store.listContacts(actor, { addressBookId: addressBook.addressBookId });
        for (const contact of listing) {
          contacts.push({
            id: `${addressBook.addressBookId}/${contact.href}`,
            addressBookId: addressBook.addressBookId,
            href: contact.href,
            uid: contact.uid,
            etag: contact.etag,
            displayName: contact.fullName,
            emailCount: contact.emailCount,
            telCount: contact.telCount,
          });
        }
      }
      return {
        addressBooks: addressBooks.map((addressBook) => ({ addressBookId: addressBook.addressBookId, displayName: addressBook.displayName, syncToken: addressBook.syncToken })),
        contacts,
      };
    },

    async discovery(scope, context) {
      if (discoveryContract === undefined) throw resourceError('discovery contract is not configured', 'DISCOVERY_UNAVAILABLE');
      // Throws when the contract belongs to another tenant, so no cross-tenant document is ever returned.
      const document = buildDiscoveryDocument(discoveryContract, { tenantId: scope.tenantId });
      const services = Object.entries(record(document.services))
        .filter(([name]) => context.discoveryService === undefined || name === context.discoveryService)
        .map(([name, endpoint]) => ({ name, ...record(endpoint) }));
      return {
        domain: document.domain,
        services,
        // The per-service check answers "is this service published for the tenant".
        ...(context.discoveryService === undefined ? {} : { available: services.length > 0 }),
      };
    },
  };
  return Object.freeze(resources);
}
