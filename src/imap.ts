// Minimal, read-only IMAP client for pulling new mail out of a hosted
// mailbox (Purelymail first) into webmail's own D1/R2 store.
//
// Why this exists: some hosts (Purelymail) have an admin API but no API
// that reads message contents, so the only way to get a mailbox's mail is
// IMAP. Cloudflare Email Routing can't help either: the domain's MX points
// at the host, not at Cloudflare.
//
// What it does, and nothing more:
//   CAPABILITY -> AUTHENTICATE PLAIN (or LOGIN) -> EXAMINE <mailbox>
//   -> UID FETCH <after+1>:* (UID RFC822.SIZE)
//   -> UID FETCH <uid> (UID BODY.PEEK[]) for each wanted message
//   -> LOGOUT
//
// Read-only by construction:
//   - EXAMINE, never SELECT, so the mailbox is opened read-only;
//   - BODY.PEEK[], never BODY[], so \Seen is never set;
//   - no STORE, COPY, MOVE, EXPUNGE or APPEND exists in this file.
// The client's own mail app keeps seeing exactly what it saw before.
//
// The caller keeps a cursor: the mailbox's UIDVALIDITY and the highest UID
// it has stored. Each call returns messages with UID > that cursor, oldest
// first, up to maxMessages. If UIDVALIDITY changed, the server renumbered
// the mailbox: every UID is new, so the call starts again from UID 0 and
// says so (uidValidityChanged); the caller's own dedupe (webmail-kit's
// processInbound: Message-ID / content hash) absorbs the re-reads.
//
// Like smtp.ts, the protocol logic takes an injected connector so it can
// be unit-tested under Node against a scripted fake server; the real
// `cloudflare:sockets` binding is in imapTransport.ts.
//
// Errors never carry the password, the AUTHENTICATE payload or a session
// transcript. Server text is length-capped.

export type ImapSecurity = "tls" | "none";

export interface ImapConfig {
  host: string;
  port: number;
  security: ImapSecurity;
  username: string;
  password: string;
  timeoutMs?: number;
}

export interface ImapSocket {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  close(): Promise<void> | void;
}

export type ImapConnector = (opts: { host: string; port: number; security: ImapSecurity }) => ImapSocket | Promise<ImapSocket>;

export interface ImapFetchOptions {
  /** Mailbox to read. Default "INBOX". */
  mailbox?: string;
  /** Highest UID already stored for this mailbox (0 for none). */
  afterUid: number;
  /** The UIDVALIDITY afterUid belongs to, or null if there is no cursor yet. */
  uidValidity: number | null;
  /** Fetch at most this many message bodies in this call. */
  maxMessages: number;
  /** A message larger than this is reported in `skipped`, not downloaded. */
  maxMessageBytes: number;
}

export interface ImapFetchedMessage {
  uid: number;
  raw: Uint8Array;
}

export interface ImapSkippedMessage {
  uid: number;
  sizeBytes: number;
  reason: "too_large";
}

export interface ImapFetchResult {
  uidValidity: number;
  /** True when a cursor was given and the server's UIDVALIDITY differs. */
  uidValidityChanged: boolean;
  /** Oldest first. */
  messages: ImapFetchedMessage[];
  /** Messages passed over (also oldest first); the cursor may move past them. */
  skipped: ImapSkippedMessage[];
  /** New messages left on the server for a later call. */
  remaining: number;
  /**
   * The new cursor: the highest UID this call fully handled (fetched,
   * skipped, or found expunged), or the starting cursor if none. Every UID
   * at or below it is done; store it only after storing `messages`.
   */
  lastUid: number;
}

export type ImapErrorKind = "auth_failed" | "connection_failed" | "timeout" | "protocol";

export class ImapError extends Error {
  kind: ImapErrorKind;
  constructor(message: string, kind: ImapErrorKind) {
    super(message.slice(0, 400));
    this.name = "ImapError";
    this.kind = kind;
  }
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_LINE_BYTES = 64 * 1024;
const CRLF = new Uint8Array([13, 10]);

// ---------------------------------------------------------------------------
// Byte-accurate reader. IMAP literals ({n}\r\n followed by exactly n bytes)
// carry raw message bytes, so the buffer is bytes, never a decoded string.

class ByteReader {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private buf = new Uint8Array(0);
  constructor(stream: ReadableStream<Uint8Array>, private readonly timeoutMs: number) {
    this.reader = stream.getReader();
  }

  private async fill(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ImapError("Timed out waiting for the IMAP server", "timeout")), this.timeoutMs);
    });
    try {
      const { value, done } = await Promise.race([this.reader.read(), timeout]);
      if (done) throw new ImapError("Connection closed by the IMAP server", "connection_failed");
      const next = new Uint8Array(this.buf.length + value.length);
      next.set(this.buf);
      next.set(value, this.buf.length);
      this.buf = next;
    } finally {
      clearTimeout(timer!);
    }
  }

  /** One line without its CRLF, decoded as UTF-8 (lines are protocol text). */
  async readLine(): Promise<string> {
    while (true) {
      const idx = this.buf.indexOf(10);
      if (idx !== -1) {
        const end = idx > 0 && this.buf[idx - 1] === 13 ? idx - 1 : idx;
        const line = new TextDecoder().decode(this.buf.subarray(0, end));
        this.buf = this.buf.slice(idx + 1);
        return line;
      }
      if (this.buf.length > MAX_LINE_BYTES) throw new ImapError("IMAP response line too long", "protocol");
      await this.fill();
    }
  }

  async readBytes(n: number): Promise<Uint8Array> {
    while (this.buf.length < n) await this.fill();
    const out = this.buf.slice(0, n);
    this.buf = this.buf.slice(n);
    return out;
  }

  release() {
    try {
      this.reader.releaseLock();
    } catch {
      /* already released */
    }
  }
}

// An untagged response with its literals pulled out. In `text`, each
// literal is replaced by the marker \u0000<index>\u0000.
interface Untagged {
  text: string;
  literals: Uint8Array[];
}

interface Tagged {
  status: "OK" | "NO" | "BAD";
  text: string;
  untagged: Untagged[];
}

function isLocalHost(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

// IMAP quoted string. CR, LF and NUL can't appear in one at all, and 8-bit
// text isn't allowed in a quoted string by IMAP4rev1, so both are refused
// rather than sent in a form some server might misread.
function quote(value: string): string {
  if (/[\r\n\0]/.test(value)) throw new ImapError("Value contains a line break", "protocol");
  if (/[^\x20-\x7e]/.test(value)) throw new ImapError("Value is not plain ASCII", "protocol");
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function b64Utf8(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

const LITERAL_AT_END = /\{(\d+)\+?\}$/;

class ImapSession {
  private socket: ImapSocket | null = null;
  private reader: ByteReader | null = null;
  private writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
  private tagNo = 0;
  capabilities = new Set<string>();

  constructor(private readonly timeoutMs: number) {}

  async open(connector: ImapConnector, config: ImapConfig) {
    try {
      this.socket = await connector({ host: config.host, port: config.port, security: config.security });
    } catch (err) {
      throw new ImapError(`Could not connect to ${config.host}:${config.port}: ${err instanceof Error ? err.message : String(err)}`, "connection_failed");
    }
    this.reader = new ByteReader(this.socket.readable, this.timeoutMs);
    this.writer = this.socket.writable.getWriter();
    const greeting = await this.readResponseLine();
    if (greeting.text.startsWith("* BYE")) throw new ImapError(`IMAP server refused the connection: ${greeting.text.slice(0, 200)}`, "connection_failed");
    if (!greeting.text.startsWith("* OK") && !greeting.text.startsWith("* PREAUTH")) {
      throw new ImapError(`Unexpected IMAP greeting: ${greeting.text.slice(0, 200)}`, "protocol");
    }
  }

  private async write(text: string) {
    try {
      await this.writer!.write(new TextEncoder().encode(text));
      await this.writer!.write(CRLF);
    } catch (err) {
      throw new ImapError(`Write to the IMAP server failed: ${err instanceof Error ? err.message : String(err)}`, "connection_failed");
    }
  }

  // Reads one logical response line, following any literals it announces.
  private async readResponseLine(): Promise<Untagged> {
    let text = "";
    const literals: Uint8Array[] = [];
    let line = await this.reader!.readLine();
    while (true) {
      const m = LITERAL_AT_END.exec(line);
      if (!m) {
        text += line;
        return { text, literals };
      }
      const n = Number(m[1]);
      text += line.slice(0, m.index) + `\u0000${literals.length}\u0000`;
      literals.push(await this.reader!.readBytes(n));
      line = await this.reader!.readLine();
    }
  }

  // Sends a command and collects everything up to its tagged reply.
  // Server text is never echoed into errors by callers for login commands.
  async command(cmd: string, opts: { continuation?: string } = {}): Promise<Tagged> {
    const tag = `A${++this.tagNo}`;
    await this.write(`${tag} ${cmd}`);
    const untagged: Untagged[] = [];
    while (true) {
      const resp = await this.readResponseLine();
      if (resp.text.startsWith("+")) {
        if (opts.continuation === undefined) throw new ImapError("IMAP server asked for unexpected continuation data", "protocol");
        await this.write(opts.continuation);
        opts = { ...opts, continuation: undefined };
        continue;
      }
      if (resp.text.startsWith(`${tag} `)) {
        const rest = resp.text.slice(tag.length + 1);
        const status = rest.slice(0, 3).toUpperCase().startsWith("OK") ? "OK" : rest.slice(0, 2).toUpperCase() === "NO" ? "NO" : "BAD";
        return { status, text: rest.slice(0, 300), untagged };
      }
      if (resp.text.startsWith("* BYE")) {
        // A BYE before LOGOUT's own reply is the server hanging up on us.
        if (!cmd.startsWith("LOGOUT")) throw new ImapError(`IMAP server closed the session: ${resp.text.slice(0, 200)}`, "connection_failed");
        continue;
      }
      untagged.push(resp);
    }
  }

  async loadCapabilities() {
    const r = await this.command("CAPABILITY");
    if (r.status !== "OK") throw new ImapError(`CAPABILITY failed: ${r.text}`, "protocol");
    for (const u of r.untagged) {
      const m = /^\* CAPABILITY (.*)$/i.exec(u.text);
      if (m) for (const c of m[1].split(/\s+/)) this.capabilities.add(c.toUpperCase());
    }
  }

  async close() {
    this.reader?.release();
    try {
      this.writer?.releaseLock();
    } catch {
      /* ignore */
    }
    try {
      await this.socket?.close();
    } catch {
      /* ignore */
    }
  }
}

function assertSafeTransport(config: ImapConfig) {
  if (config.security === "none" && !isLocalHost(config.host)) {
    throw new ImapError("Refusing to send IMAP credentials over an unencrypted connection", "protocol");
  }
  if (!config.username || !config.password) throw new ImapError("IMAP username/password missing", "auth_failed");
}

async function authenticate(session: ImapSession, config: ImapConfig) {
  if (session.capabilities.has("LOGINDISABLED") && !session.capabilities.has("AUTH=PLAIN")) {
    throw new ImapError("IMAP server allows no login over this connection", "protocol");
  }
  let r: Tagged;
  if (session.capabilities.has("AUTH=PLAIN")) {
    // RFC 4616: authzid NUL authcid NUL passwd, base64 of UTF-8. Sent as
    // continuation data, never on the command line itself.
    if (/[\r\n\0]/.test(config.username) || /[\r\n\0]/.test(config.password)) throw new ImapError("Credentials contain a line break", "auth_failed");
    r = await session.command("AUTHENTICATE PLAIN", { continuation: b64Utf8(`\0${config.username}\0${config.password}`) });
  } else {
    let cmd: string;
    try {
      cmd = `LOGIN ${quote(config.username)} ${quote(config.password)}`;
    } catch {
      throw new ImapError("Credentials can't be sent with IMAP LOGIN (non-ASCII or line break)", "auth_failed");
    }
    r = await session.command(cmd);
  }
  // Only the status, never the server's text: some servers echo input.
  if (r.status !== "OK") throw new ImapError(`IMAP login rejected (${r.status})`, "auth_failed");
}

function parseUidValidity(untagged: Untagged[]): number | null {
  for (const u of untagged) {
    const m = /\[UIDVALIDITY (\d+)\]/i.exec(u.text);
    if (m) return Number(m[1]);
  }
  return null;
}

function parseExists(untagged: Untagged[]): number {
  for (const u of untagged) {
    const m = /^\* (\d+) EXISTS$/i.exec(u.text);
    if (m) return Number(m[1]);
  }
  return 0;
}

function fetchItem(text: string, name: string): string | null {
  const m = new RegExp(`[ (]${name} (\\d+)`, "i").exec(text);
  return m ? m[1] : null;
}

/**
 * Fetches messages newer than the caller's cursor. Opens one connection,
 * never modifies the mailbox, and always logs out (best effort).
 */
export async function imapFetchNew(connector: ImapConnector, config: ImapConfig, opts: ImapFetchOptions): Promise<ImapFetchResult> {
  assertSafeTransport(config);
  if (!Number.isInteger(opts.afterUid) || opts.afterUid < 0) throw new ImapError("afterUid must be a non-negative integer", "protocol");
  const session = new ImapSession(config.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    await session.open(connector, config);
    await session.loadCapabilities();
    await authenticate(session, config);

    const examined = await session.command(`EXAMINE ${quote(opts.mailbox ?? "INBOX")}`);
    if (examined.status !== "OK") throw new ImapError(`Could not open mailbox: ${examined.text}`, "protocol");
    const uidValidity = parseUidValidity(examined.untagged);
    if (uidValidity === null) throw new ImapError("IMAP server did not report UIDVALIDITY", "protocol");
    const uidValidityChanged = opts.uidValidity !== null && opts.uidValidity !== uidValidity;
    const afterUid = opts.uidValidity === uidValidity ? opts.afterUid : 0;

    const result: ImapFetchResult = { uidValidity, uidValidityChanged, messages: [], skipped: [], remaining: 0, lastUid: afterUid };
    if (parseExists(examined.untagged) === 0) {
      await session.command("LOGOUT").catch(() => undefined);
      return result;
    }

    // "n:*" always matches the highest UID even when it is below n, so the
    // list is filtered again here (RFC 3501 6.4.8).
    const listed = await session.command(`UID FETCH ${afterUid + 1}:* (UID RFC822.SIZE)`);
    if (listed.status !== "OK") throw new ImapError(`Could not list new messages: ${listed.text}`, "protocol");
    const fresh: { uid: number; size: number }[] = [];
    for (const u of listed.untagged) {
      if (!/^\* \d+ FETCH /i.test(u.text)) continue;
      const uid = Number(fetchItem(u.text, "UID"));
      const size = Number(fetchItem(u.text, "RFC822\\.SIZE") ?? 0);
      if (Number.isInteger(uid) && uid > afterUid) fresh.push({ uid, size });
    }
    fresh.sort((a, b) => a.uid - b.uid);

    let fetched = 0;
    let handled = 0;
    for (const m of fresh) {
      if (m.size > opts.maxMessageBytes) {
        result.skipped.push({ uid: m.uid, sizeBytes: m.size, reason: "too_large" });
        result.lastUid = m.uid;
        handled++;
        continue;
      }
      if (fetched >= opts.maxMessages) break;
      const body = await session.command(`UID FETCH ${m.uid} (UID BODY.PEEK[])`);
      if (body.status !== "OK") throw new ImapError(`Could not fetch message ${m.uid}: ${body.text}`, "protocol");
      const resp = body.untagged.find((u) => /^\* \d+ FETCH /i.test(u.text) && Number(fetchItem(u.text, "UID")) === m.uid && u.literals.length > 0);
      // Expunged between the list and the fetch: nothing to store, move on.
      if (resp) result.messages.push({ uid: m.uid, raw: resp.literals[0] });
      result.lastUid = m.uid;
      fetched++;
      handled++;
    }
    result.remaining = fresh.length - handled;

    await session.command("LOGOUT").catch(() => undefined);
    return result;
  } catch (err) {
    if (err instanceof ImapError) throw err;
    throw new ImapError(err instanceof Error ? err.message : String(err), "connection_failed");
  } finally {
    await session.close();
  }
}
