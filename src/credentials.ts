// Encrypted mailbox logins stored in D1 (mail_account_credentials).
//
// Why: an app that provisions mailboxes itself (ClientKeeper creates a
// Purelymail mailbox and an app password for it through Purelymail's API)
// needs somewhere to keep that login for sending and for the IMAP inbound
// sync, without a human pasting it into a Cloudflare secret per mailbox.
//
// How it is protected:
//   - AES-256-GCM via WebCrypto, with a random 96-bit IV per value.
//   - The key is the MAIL_CREDENTIALS_KEY secret (base64 of 32 random
//     bytes), set on every deployment that reads or writes credentials.
//     It never touches D1, so a database dump alone reveals nothing.
//   - Each ciphertext is bound (as GCM additional data) to its purpose and
//     row, e.g. "mail_account_credentials:<account id>", so a ciphertext
//     copied onto another row fails to decrypt instead of logging in as
//     someone else.
//   - Stored format: "v1:<base64 iv>:<base64 ciphertext+tag>".
// Nothing in this module returns or logs plaintext except decryptSecret()
// to its caller, and errors never include it.
//
// Resolution order for a mailbox's SMTP login (resolveAccountSmtpConfig):
//   1. its mail_account_credentials row, if any;
//   2. otherwise the MAIL_SMTP_PROFILES_JSON / MAIL_SMTP_* secrets, exactly
//      as before (resolveSmtpConfig). Existing setups keep working.

import { resolveSmtpConfig, type MailEnv } from "./config";
import type { ImapConfig } from "./imap";
import type { SmtpConfig, SmtpSecurity } from "./smtp";

const VERSION = "v1";

function b64encode(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function b64decode(text: string): Uint8Array {
  const bin = atob(text);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export class CredentialKeyError extends Error {}

async function importKey(keyB64: string | undefined): Promise<CryptoKey> {
  if (!keyB64) throw new CredentialKeyError("MAIL_CREDENTIALS_KEY is not set");
  let raw: Uint8Array;
  try {
    raw = b64decode(keyB64.trim());
  } catch {
    throw new CredentialKeyError("MAIL_CREDENTIALS_KEY is not valid base64");
  }
  if (raw.length !== 32) throw new CredentialKeyError("MAIL_CREDENTIALS_KEY must be 32 bytes (base64)");
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

/** Generates a fresh MAIL_CREDENTIALS_KEY value (base64 of 32 random bytes). */
export function generateCredentialsKey(): string {
  return b64encode(crypto.getRandomValues(new Uint8Array(32)));
}

/** Encrypts `plaintext`, bound to `context` (e.g. "table:rowId"). */
export async function encryptSecret(keyB64: string | undefined, plaintext: string, context: string): Promise<string> {
  const key = await importKey(keyB64);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(context) }, key, new TextEncoder().encode(plaintext)));
  return `${VERSION}:${b64encode(iv)}:${b64encode(ct)}`;
}

/** Decrypts a value from encryptSecret(); throws if the key or context is wrong. */
export async function decryptSecret(keyB64: string | undefined, stored: string, context: string): Promise<string> {
  const key = await importKey(keyB64);
  const parts = stored.split(":");
  if (parts.length !== 3 || parts[0] !== VERSION) throw new Error("Unrecognized secret format");
  try {
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64decode(parts[1]), additionalData: new TextEncoder().encode(context) }, key, b64decode(parts[2]));
    return new TextDecoder().decode(pt);
  } catch {
    throw new Error("Secret could not be decrypted (wrong key, or it belongs to another record)");
  }
}

export interface CredentialEnv extends MailEnv {
  MAIL_CREDENTIALS_KEY?: string;
}

export interface AccountCredentialInput {
  accountId: string;
  username: string;
  password: string;
  smtpHost: string;
  smtpPort: number;
  smtpSecurity: "tls" | "starttls";
  imapHost: string | null;
  imapPort: number | null;
  /** Opaque note from the storing app, e.g. which provider account issued it. */
  issuedBy: string | null;
  /** Opaque provider-side handle for this login (e.g. to revoke it later). Not secret. */
  externalRef: string | null;
}

const contextFor = (accountId: string) => `mail_account_credentials:${accountId}`;

/** An upsert statement for the account's login, encrypted. Run it in your own batch. */
export async function accountCredentialStatement(env: CredentialEnv, input: AccountCredentialInput, now = new Date().toISOString()): Promise<D1PreparedStatement> {
  if (!env.DB) throw new Error("DB binding missing");
  if (/[\r\n\0]/.test(input.username)) throw new Error("Invalid username");
  const ciphertext = await encryptSecret(env.MAIL_CREDENTIALS_KEY, input.password, contextFor(input.accountId));
  return env.DB.prepare(
    `INSERT INTO mail_account_credentials (account_id, username, secret_ciphertext, smtp_host, smtp_port, smtp_security, imap_host, imap_port, issued_by, external_ref, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(account_id) DO UPDATE SET username = excluded.username, secret_ciphertext = excluded.secret_ciphertext, smtp_host = excluded.smtp_host,
       smtp_port = excluded.smtp_port, smtp_security = excluded.smtp_security, imap_host = excluded.imap_host, imap_port = excluded.imap_port,
       issued_by = excluded.issued_by, external_ref = excluded.external_ref, updated_at = excluded.updated_at`
  ).bind(
    input.accountId,
    input.username.trim().toLowerCase(),
    ciphertext,
    input.smtpHost,
    input.smtpPort,
    input.smtpSecurity,
    input.imapHost,
    input.imapPort,
    input.issuedBy,
    input.externalRef,
    now,
    now
  );
}

interface CredentialRow {
  account_id: string;
  username: string;
  secret_ciphertext: string;
  smtp_host: string;
  smtp_port: number;
  smtp_security: string;
  imap_host: string | null;
  imap_port: number | null;
  issued_by: string | null;
  external_ref: string | null;
  updated_at: string;
}

/** Non-secret facts about an account's stored login, or null. Never decrypts. */
export async function describeAccountCredential(env: CredentialEnv, accountId: string): Promise<{ username: string; smtpHost: string; imapHost: string | null; issuedBy: string | null; externalRef: string | null; updatedAt: string } | null> {
  const row = await env.DB?.prepare(`SELECT username, smtp_host, imap_host, issued_by, external_ref, updated_at FROM mail_account_credentials WHERE account_id = ?`).bind(accountId).first<CredentialRow>();
  return row ? { username: row.username, smtpHost: row.smtp_host, imapHost: row.imap_host, issuedBy: row.issued_by, externalRef: row.external_ref, updatedAt: row.updated_at } : null;
}

export interface LoadedCredential {
  username: string;
  smtp: SmtpConfig;
  imap: ImapConfig | null;
}

/** Decrypts an account's stored login. Null if none is stored; throws if it can't be decrypted. */
export async function loadAccountCredential(env: CredentialEnv, accountId: string, fromEmail: string): Promise<LoadedCredential | null> {
  if (!env.DB) return null;
  const row = await env.DB.prepare(`SELECT * FROM mail_account_credentials WHERE account_id = ?`).bind(accountId).first<CredentialRow>();
  if (!row) return null;
  const password = await decryptSecret(env.MAIL_CREDENTIALS_KEY, row.secret_ciphertext, contextFor(accountId));
  const security: SmtpSecurity = row.smtp_security === "starttls" ? "starttls" : "tls";
  return {
    username: row.username,
    smtp: {
      host: row.smtp_host,
      port: row.smtp_port,
      security,
      username: row.username,
      password,
      clientName: env.MAIL_SMTP_EHLO_NAME || fromEmail.split("@")[1] || "localhost",
    },
    imap: row.imap_host ? { host: row.imap_host, port: row.imap_port ?? 993, security: "tls", username: row.username, password } : null,
  };
}

/**
 * The SMTP login for sending as this account: its stored credential first,
 * then the env-based profile (resolveSmtpConfig). Null if neither exists
 * or the stored one can't be decrypted (logged, without the secret).
 */
export async function resolveAccountSmtpConfig(env: CredentialEnv, account: { id: string; email_address: string; smtp_profile: string | null }): Promise<SmtpConfig | null> {
  try {
    const stored = await loadAccountCredential(env, account.id, account.email_address);
    if (stored) return stored.smtp;
  } catch (err) {
    console.error("stored mail credential unusable", account.id, err instanceof Error ? err.message : "error");
    return null;
  }
  return resolveSmtpConfig(env, account.smtp_profile, account.email_address);
}

/** "configured" if a stored credential row or an env profile exists. Never decrypts. */
export async function accountSmtpStatus(env: CredentialEnv, account: { id: string; smtp_profile: string | null }): Promise<"configured" | "not_configured"> {
  const row = await env.DB?.prepare(`SELECT 1 AS hit FROM mail_account_credentials WHERE account_id = ?`).bind(account.id).first<{ hit: number }>();
  if (row) return "configured";
  return resolveSmtpConfig(env, account.smtp_profile, "x@localhost") ? "configured" : "not_configured";
}
