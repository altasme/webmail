// credentials.ts: encryption properties and the resolution order.
import { test } from "node:test";
import assert from "node:assert/strict";
import { accountCredentialStatement, accountSmtpStatus, decryptSecret, encryptSecret, generateCredentialsKey, resolveAccountSmtpConfig, type CredentialEnv } from "../src/credentials.ts";

const KEY = generateCredentialsKey();

test("round trip; random IV; bound to its context; wrong key or tampering fails", async () => {
  const a = await encryptSecret(KEY, "app-pass-123", "mail_account_credentials:acc1");
  const b = await encryptSecret(KEY, "app-pass-123", "mail_account_credentials:acc1");
  assert.notEqual(a, b);
  assert.ok(a.startsWith("v1:") && !a.includes("app-pass-123"));
  assert.equal(await decryptSecret(KEY, a, "mail_account_credentials:acc1"), "app-pass-123");
  await assert.rejects(decryptSecret(KEY, a, "mail_account_credentials:acc2"), /could not be decrypted/);
  await assert.rejects(decryptSecret(generateCredentialsKey(), a, "mail_account_credentials:acc1"), /could not be decrypted/);
  const [v, iv, ct] = a.split(":");
  const flipped = `${v}:${iv}:${ct.slice(0, -4)}${ct.slice(-4) === "AAAA" ? "BBBB" : "AAAA"}`;
  await assert.rejects(decryptSecret(KEY, flipped, "mail_account_credentials:acc1"));
});

test("key validation", async () => {
  await assert.rejects(encryptSecret(undefined, "x", "c"), /not set/);
  await assert.rejects(encryptSecret(btoa("short"), "x", "c"), /32 bytes/);
});

// Minimal D1 stand-in: one table, keyed by account_id.
function fakeDb() {
  const rows = new Map<string, Record<string, unknown>>();
  const db = {
    rows,
    prepare(sql: string) {
      let args: unknown[] = [];
      const stmt = {
        bind(...a: unknown[]) {
          args = a;
          return stmt;
        },
        async first() {
          if (sql.includes("FROM mail_account_credentials")) return rows.get(String(args[0])) ?? null;
          return null;
        },
        async run() {
          const [account_id, username, secret_ciphertext, smtp_host, smtp_port, smtp_security, imap_host, imap_port, issued_by, external_ref, created_at, updated_at] = args;
          rows.set(String(account_id), { account_id, username, secret_ciphertext, smtp_host, smtp_port, smtp_security, imap_host, imap_port, issued_by, external_ref, created_at, updated_at, hit: 1 });
          return {};
        },
      };
      return stmt;
    },
  };
  return db;
}

test("stored credential wins over the env profile; env profile still works without one", async () => {
  const db = fakeDb();
  const env = {
    DB: db as unknown as D1Database,
    MAIL_CREDENTIALS_KEY: KEY,
    MAIL_SMTP_PROFILES_JSON: JSON.stringify({ staff: { host: "smtp.old.example", port: 465, username: "sales@altasme.com", password: "envpw" } }),
  } as CredentialEnv;

  const staff = await resolveAccountSmtpConfig(env, { id: "acc-staff", email_address: "sales@altasme.com", smtp_profile: "staff" });
  assert.equal(staff?.host, "smtp.old.example");

  const stmt = await accountCredentialStatement(env, { accountId: "acc1", username: "Sales@Acme.ph", password: "app-pass-123", smtpHost: "smtp.purelymail.com", smtpPort: 465, smtpSecurity: "tls", imapHost: "imap.purelymail.com", imapPort: 993, issuedBy: "pm-1", externalRef: null });
  await stmt.run();
  assert.ok(!JSON.stringify([...db.rows.values()]).includes("app-pass-123"), "plaintext never stored");

  const cfg = await resolveAccountSmtpConfig(env, { id: "acc1", email_address: "sales@acme.ph", smtp_profile: "staff" });
  assert.deepEqual({ host: cfg?.host, port: cfg?.port, security: cfg?.security, username: cfg?.username, password: cfg?.password }, { host: "smtp.purelymail.com", port: 465, security: "tls", username: "sales@acme.ph", password: "app-pass-123" });
  assert.equal(await accountSmtpStatus(env, { id: "acc1", smtp_profile: null }), "configured");
  assert.equal(await accountSmtpStatus(env, { id: "acc-none", smtp_profile: null }), "not_configured");

  // Wrong key at read time: refused (null), never falls through to another login.
  const wrong = await resolveAccountSmtpConfig({ ...env, MAIL_CREDENTIALS_KEY: generateCredentialsKey() }, { id: "acc1", email_address: "sales@acme.ph", smtp_profile: "staff" });
  assert.equal(wrong, null);
});
