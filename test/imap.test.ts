// imap.ts against a scripted in-memory IMAP server (no network).
import { test } from "node:test";
import assert from "node:assert/strict";
import { imapFetchNew, ImapError, type ImapConfig, type ImapConnector } from "../src/imap.ts";

interface Msg {
  uid: number;
  raw: string;
}

interface ServerOpts {
  uidValidity?: number;
  messages?: Msg[];
  authPlain?: boolean;
  rejectLogin?: boolean;
  expungeOnFetch?: number;
  splitWrites?: boolean;
}

// Line-oriented fake server: parses each client command and replies.
function fakeServer(opts: ServerOpts) {
  const log: string[] = [];
  const enc = new TextEncoder();
  const messages = opts.messages ?? [];
  const connector: ImapConnector = () => {
    let push!: (b: Uint8Array) => void;
    let end!: () => void;
    const readable = new ReadableStream<Uint8Array>({
      start(c) {
        push = (b) => {
          if (opts.splitWrites) for (const byte of b) c.enqueue(new Uint8Array([byte]));
          else c.enqueue(b);
        };
        end = () => c.close();
      },
    });
    const send = (s: string | Uint8Array) => push(typeof s === "string" ? enc.encode(s) : s);
    send("* OK fake IMAP ready\r\n");
    let pending = "";
    let awaitingAuth: string | null = null;
    const handle = (line: string) => {
      log.push(line);
      if (awaitingAuth) {
        const tag = awaitingAuth;
        awaitingAuth = null;
        send(opts.rejectLogin ? `${tag} NO [AUTHENTICATIONFAILED] bad\r\n` : `${tag} OK authenticated\r\n`);
        return;
      }
      const [tag, ...rest] = line.split(" ");
      const cmd = rest.join(" ");
      if (cmd === "CAPABILITY") {
        send(`* CAPABILITY IMAP4rev1${opts.authPlain ? " AUTH=PLAIN" : ""}\r\n${tag} OK done\r\n`);
      } else if (cmd === "AUTHENTICATE PLAIN") {
        awaitingAuth = tag;
        send("+ \r\n");
      } else if (cmd.startsWith("LOGIN ")) {
        send(opts.rejectLogin ? `${tag} NO bad credentials echo ${cmd}\r\n` : `${tag} OK logged in\r\n`);
      } else if (cmd.startsWith("EXAMINE ")) {
        send(`* ${messages.length} EXISTS\r\n* OK [UIDVALIDITY ${opts.uidValidity ?? 7}] ok\r\n${tag} OK [READ-ONLY] done\r\n`);
      } else if (/^UID FETCH \d+:\* \(UID RFC822\.SIZE\)$/.test(cmd)) {
        const from = Number(/FETCH (\d+):/.exec(cmd)![1]);
        let hits = messages.filter((m) => m.uid >= from);
        if (!hits.length && messages.length) hits = [messages[messages.length - 1]]; // n:* quirk
        hits.forEach((m, i) => send(`* ${i + 1} FETCH (UID ${m.uid} RFC822.SIZE ${enc.encode(m.raw).length})\r\n`));
        send(`${tag} OK done\r\n`);
      } else if (/^UID FETCH \d+ \(UID BODY\.PEEK\[\]\)$/.test(cmd)) {
        const uid = Number(/FETCH (\d+) /.exec(cmd)![1]);
        const m = messages.find((x) => x.uid === uid);
        if (m && uid !== opts.expungeOnFetch) {
          const bytes = enc.encode(m.raw);
          send(`* 1 FETCH (UID ${uid} BODY[] {${bytes.length}}\r\n`);
          send(bytes);
          send(`)\r\n`);
        }
        send(`${tag} OK done\r\n`);
      } else if (cmd === "LOGOUT") {
        send(`* BYE bye\r\n${tag} OK done\r\n`);
        end();
      } else {
        send(`${tag} BAD unknown\r\n`);
      }
    };
    const writable = new WritableStream<Uint8Array>({
      write(chunk) {
        pending += new TextDecoder().decode(chunk);
        let i;
        while ((i = pending.indexOf("\r\n")) !== -1) {
          const line = pending.slice(0, i);
          pending = pending.slice(i + 2);
          handle(line);
        }
      },
    });
    return { readable, writable, close: () => undefined };
  };
  return { connector, log };
}

const CONFIG: ImapConfig = { host: "imap.example.test", port: 993, security: "tls", username: "sales@acme.ph", password: 'p"ss\\word', timeoutMs: 2000 };
const msg = (uid: number, body: string): Msg => ({ uid, raw: `Subject: m${uid}\r\nMessage-ID: <${uid}@x>\r\n\r\n${body}\r\n` });
const text = (b: Uint8Array) => new TextDecoder().decode(b);

test("first sync fetches oldest first, byte-exact, read-only", async () => {
  const body = "line one\r\n{5}\r\nnot a literal\r\nünïcode";
  const { connector, log } = fakeServer({ messages: [msg(3, "c"), msg(1, body), msg(2, "b")].sort((a, b) => a.uid - b.uid), splitWrites: true });
  const r = await imapFetchNew(connector, CONFIG, { afterUid: 0, uidValidity: null, maxMessages: 10, maxMessageBytes: 1_000_000 });
  assert.equal(r.uidValidity, 7);
  assert.equal(r.uidValidityChanged, false);
  assert.deepEqual(r.messages.map((m) => m.uid), [1, 2, 3]);
  assert.equal(text(r.messages[0].raw), msg(1, body).raw);
  assert.equal(r.lastUid, 3);
  assert.equal(r.remaining, 0);
  assert.ok(log.some((l) => l.startsWith("A") && l.includes("EXAMINE")));
  assert.ok(!log.some((l) => /\b(SELECT|STORE|EXPUNGE|COPY|MOVE|APPEND)\b/.test(l) || / BODY\[\]/.test(l)));
  assert.ok(log.some((l) => l.includes('LOGIN "sales@acme.ph" "p\\"ss\\\\word"')));
});

test("cursor: only newer UIDs, n:* quirk filtered, maxMessages respected", async () => {
  const { connector } = fakeServer({ messages: [msg(1, "a"), msg(2, "b"), msg(3, "c"), msg(4, "d")] });
  const r = await imapFetchNew(connector, CONFIG, { afterUid: 1, uidValidity: 7, maxMessages: 2, maxMessageBytes: 1_000_000 });
  assert.deepEqual(r.messages.map((m) => m.uid), [2, 3]);
  assert.equal(r.lastUid, 3);
  assert.equal(r.remaining, 1);
  const none = await imapFetchNew(fakeServer({ messages: [msg(1, "a"), msg(2, "b")] }).connector, CONFIG, { afterUid: 2, uidValidity: 7, maxMessages: 5, maxMessageBytes: 1_000_000 });
  assert.equal(none.messages.length, 0);
  assert.equal(none.lastUid, 2);
});

test("UIDVALIDITY change restarts from zero", async () => {
  const { connector } = fakeServer({ uidValidity: 99, messages: [msg(1, "a"), msg(2, "b")] });
  const r = await imapFetchNew(connector, CONFIG, { afterUid: 50, uidValidity: 7, maxMessages: 10, maxMessageBytes: 1_000_000 });
  assert.equal(r.uidValidityChanged, true);
  assert.equal(r.uidValidity, 99);
  assert.deepEqual(r.messages.map((m) => m.uid), [1, 2]);
});

test("oversized messages are skipped and the cursor moves past them; expunged ones too", async () => {
  const big = msg(2, "x".repeat(500));
  const { connector } = fakeServer({ messages: [msg(1, "a"), big, msg(3, "c"), msg(4, "d")], expungeOnFetch: 3 });
  const r = await imapFetchNew(connector, CONFIG, { afterUid: 0, uidValidity: null, maxMessages: 10, maxMessageBytes: 200 });
  assert.deepEqual(r.messages.map((m) => m.uid), [1, 4]);
  assert.deepEqual(r.skipped.map((s) => s.uid), [2]);
  assert.equal(r.lastUid, 4);
});

test("empty mailbox", async () => {
  const r = await imapFetchNew(fakeServer({ messages: [] }).connector, CONFIG, { afterUid: 0, uidValidity: null, maxMessages: 10, maxMessageBytes: 1000 });
  assert.equal(r.messages.length, 0);
  assert.equal(r.lastUid, 0);
});

test("AUTH=PLAIN sends credentials only as continuation data", async () => {
  const { connector, log } = fakeServer({ authPlain: true, messages: [msg(1, "a")] });
  const r = await imapFetchNew(connector, { ...CONFIG, password: "pässword" }, { afterUid: 0, uidValidity: null, maxMessages: 10, maxMessageBytes: 1000 });
  assert.equal(r.messages.length, 1);
  const authIdx = log.findIndex((l) => l.endsWith("AUTHENTICATE PLAIN"));
  assert.ok(authIdx >= 0);
  const decoded = new TextDecoder().decode(Uint8Array.from(atob(log[authIdx + 1]), (c) => c.charCodeAt(0)));
  assert.equal(decoded, "\0sales@acme.ph\0pässword");
});

test("rejected login is auth_failed and never echoes the password", async () => {
  const { connector } = fakeServer({ rejectLogin: true });
  await assert.rejects(imapFetchNew(connector, CONFIG, { afterUid: 0, uidValidity: null, maxMessages: 1, maxMessageBytes: 1 }), (err: unknown) => {
    assert.ok(err instanceof ImapError);
    assert.equal(err.kind, "auth_failed");
    assert.ok(!err.message.includes("word"));
    return true;
  });
});

test("plaintext to a remote host is refused; non-ASCII LOGIN password refused without sending", async () => {
  await assert.rejects(imapFetchNew(fakeServer({}).connector, { ...CONFIG, security: "none" }, { afterUid: 0, uidValidity: null, maxMessages: 1, maxMessageBytes: 1 }), /unencrypted/);
  const { connector, log } = fakeServer({});
  await assert.rejects(imapFetchNew(connector, { ...CONFIG, password: "pässword" }, { afterUid: 0, uidValidity: null, maxMessages: 1, maxMessageBytes: 1 }), (e: unknown) => e instanceof ImapError && e.kind === "auth_failed");
  assert.ok(!log.some((l) => l.includes("LOGIN")));
});

test("a silent server times out", async () => {
  const connector: ImapConnector = () => ({ readable: new ReadableStream(), writable: new WritableStream(), close: () => undefined });
  await assert.rejects(imapFetchNew(connector, { ...CONFIG, timeoutMs: 50 }, { afterUid: 0, uidValidity: null, maxMessages: 1, maxMessageBytes: 1 }), (e: unknown) => e instanceof ImapError && e.kind === "timeout");
});
