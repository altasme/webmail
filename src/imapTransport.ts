// The real TCP connector for imap.ts, using the Workers runtime's raw
// socket API (`cloudflare:sockets`). Kept separate from imap.ts so the
// protocol logic can be unit-tested under Node, where this module doesn't
// exist. Implicit TLS only (port 993); plaintext is refused by imap.ts
// unless the host is localhost.

import { connect } from "cloudflare:sockets";
import { imapFetchNew, type ImapConfig, type ImapConnector, type ImapFetchOptions, type ImapFetchResult } from "./imap";

export const cloudflareImapConnector: ImapConnector = ({ host, port, security }) => {
  const socket = connect({ hostname: host, port }, { secureTransport: security === "tls" ? "on" : "off", allowHalfOpen: false });
  return {
    readable: socket.readable as ReadableStream<Uint8Array>,
    writable: socket.writable as WritableStream<Uint8Array>,
    close: () => socket.close(),
  };
};

export function fetchNewImapMessages(config: ImapConfig, opts: ImapFetchOptions): Promise<ImapFetchResult> {
  return imapFetchNew(cloudflareImapConnector, config, opts);
}
