// SPDX-License-Identifier: MIT
// SPDX-FileCopyrightText: 2026 Sythos (https://www.sythos.net)
// Author: Sythos (https://www.sythos.net)

// Server-Sent Events stream for `/api/events`. One stream opens one IMAP IDLE
// connection that uses the signed-in user's own mail login, so a stream can
// only ever see the mailbox of the session that opened it. The stream carries
// metadata only (event name, mailbox, sequence); it never carries message
// content. The caller owns authentication; this module owns the stream life.

import type { ServerResponse } from 'node:http';

import type { ImapClient } from '../core/mail/imap-client.ts';

/** The server ends a stream after this time. The browser reconnects and gets a fresh IMAP connection. */
export const MAIL_EVENT_STREAM_MAX_LIFETIME_MS = 10 * 60_000;
export const MAIL_EVENT_HEARTBEAT_MS = 25_000;
const MAILBOX = 'INBOX';

export interface MailEventStreamOptions {
  readonly response: ServerResponse;
  readonly createImapClient: () => ImapClient;
  readonly mailAddress: string;
  readonly password: string;
  readonly heartbeatMs?: number;
  readonly maxLifetimeMs?: number;
  readonly logger?: { readonly warn?: (event: string, details?: Record<string, unknown>) => void };
}

export interface MailEventStream {
  /** Stops the IMAP watch, ends the response and clears every timer. Safe to call more than once. */
  readonly close: () => void;
}

/**
 * Opens the IMAP IDLE watch first. Rejects when the watch cannot start, before
 * any byte is written, so the caller can answer with a normal error status.
 */
export async function openMailEventStream(options: MailEventStreamOptions): Promise<MailEventStream> {
  const { response, mailAddress, password } = options;
  const client = options.createImapClient();
  let idleSession: { readonly stop: () => Promise<void> } | undefined;
  let sequence = 0;
  let closed = false;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let lifetime: ReturnType<typeof setTimeout> | undefined;

  function write(chunk: string): void {
    if (closed || response.writableEnded || response.destroyed) return;
    response.write(chunk);
  }

  function close(): void {
    if (closed) return;
    closed = true;
    if (heartbeat !== undefined) clearInterval(heartbeat);
    if (lifetime !== undefined) clearTimeout(lifetime);
    const session = idleSession;
    void (async () => {
      try {
        await session?.stop();
        await client.logout();
      } catch {
        client.close();
      }
    })();
    if (!response.writableEnded) response.end();
  }

  try {
    await client.connect();
    await client.login(mailAddress, password);
    await client.select(MAILBOX);
    idleSession = await client.idle((event) => {
      if (event.kind !== 'exists') return;
      sequence += 1;
      const data = JSON.stringify({ eventType: 'mail.new', source: 'imap-idle', mailbox: MAILBOX, sequence, eventId: `mail-${sequence}` });
      write(`id: ${sequence}\nevent: mail.new\ndata: ${data}\n\n`);
    });
  } catch (error) {
    client.close();
    throw error;
  }

  response.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  write('retry: 5000\n\n');
  heartbeat = setInterval(() => write(': keep-alive\n\n'), options.heartbeatMs ?? MAIL_EVENT_HEARTBEAT_MS);
  heartbeat.unref?.();
  lifetime = setTimeout(close, options.maxLifetimeMs ?? MAIL_EVENT_STREAM_MAX_LIFETIME_MS);
  lifetime.unref?.();
  response.on('close', close);
  return Object.freeze({ close });
}

/** Tracks open streams per session so logout can close every one of them. */
export function createMailEventRegistry() {
  const streams = new Map<string, Set<MailEventStream>>();
  return Object.freeze({
    add(sessionId: string, stream: MailEventStream): void {
      const set = streams.get(sessionId) ?? new Set<MailEventStream>();
      set.add(stream);
      streams.set(sessionId, set);
    },
    remove(sessionId: string, stream: MailEventStream): void {
      const set = streams.get(sessionId);
      if (set === undefined) return;
      set.delete(stream);
      if (set.size === 0) streams.delete(sessionId);
    },
    closeSession(sessionId: string): void {
      const set = streams.get(sessionId);
      streams.delete(sessionId);
      if (set !== undefined) for (const stream of set) stream.close();
    },
    closeAll(): void {
      for (const sessionId of [...streams.keys()]) this.closeSession(sessionId);
    },
    size(): number {
      let total = 0;
      for (const set of streams.values()) total += set.size;
      return total;
    },
  });
}

export type MailEventRegistry = ReturnType<typeof createMailEventRegistry>;
