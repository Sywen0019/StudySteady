import test from "node:test";
import assert from "node:assert/strict";
import { createMailer } from "../server/mail.js";

test("local mailbox captures messages on loopback and escapes displayed content", async () => {
  const mailer = await createMailer({ env: { NODE_ENV: "test" }, mailboxPort: 0 });
  try {
    await mailer.sendMail({ to: "student@example.test", subject: "<script>x</script>", text: "reset-token" });
    const messages = await (await fetch(`${mailer.mailboxUrl}messages`)).json();
    assert.equal(messages[0].to, "student@example.test");
    assert.equal(messages[0].text, "reset-token");
    const page = await (await fetch(mailer.mailboxUrl)).text();
    assert.ok(page.includes("&lt;script&gt;x&lt;/script&gt;"));
    assert.ok(!page.includes("<script>x</script>"));
    assert.equal(new URL(mailer.mailboxUrl).hostname, "127.0.0.1");
  } finally {
    await mailer.close();
  }
});

test("production rejects local mailbox or incomplete SMTP settings", async () => {
  await assert.rejects(createMailer({ env: { NODE_ENV: "production" }, mode: "local" }), /生产环境/);
  await assert.rejects(createMailer({ env: { NODE_ENV: "production" } }), /SMTP/);
});

test("SMTP delivery uses configured sender without exposing local mailbox", async () => {
  const sent = [];
  const mailer = await createMailer({
    env: { NODE_ENV: "production", SMTP_HOST: "smtp.example.test", SMTP_PORT: "587", SMTP_USER: "user", SMTP_PASSWORD: "secret", SMTP_FROM: "noreply@example.test" },
    transport: { sendMail: async (message) => { sent.push(message); return { accepted: [message.to] }; }, close() {} },
  });
  await mailer.sendMail({ to: "student@example.test", subject: "绑定邮箱", text: "verify" });
  assert.equal(sent[0].from, "noreply@example.test");
  assert.equal(mailer.mailboxUrl, null);
  await mailer.close();
});
