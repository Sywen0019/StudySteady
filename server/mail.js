import http from "node:http";
import nodemailer from "nodemailer";

/** Development mail never leaves this process; its viewer listens on loopback only. */
export async function createMailer(options = {}) {
  const env = options.env || process.env;
  const production = env.NODE_ENV === "production";
  const mode = options.mode || env.MAIL_MODE || (production ? "smtp" : "local");
  const from = options.from || env.SMTP_FROM || (!production ? "StudySteady <local@localhost>" : "");

  if (mode === "smtp") {
    if (!from || !env.SMTP_HOST || !env.SMTP_PORT || !env.SMTP_USER || !env.SMTP_PASSWORD) {
      throw new Error("SMTP 模式需要配置 SMTP_HOST、SMTP_PORT、SMTP_USER、SMTP_PASSWORD 和 SMTP_FROM。");
    }
    const port = Number(env.SMTP_PORT);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("SMTP_PORT 无效。");
    const transport = options.transport || nodemailer.createTransport({
      host: env.SMTP_HOST,
      port,
      secure: port === 465,
      requireTLS: port !== 465,
      auth: { user: env.SMTP_USER, pass: env.SMTP_PASSWORD },
    });
    return {
      mailboxUrl: null,
      sendMail: (message) => transport.sendMail({ ...message, from }),
      close: async () => transport.close?.(),
    };
  }
  if (mode !== "local" || production) throw new Error("生产环境必须使用 SMTP 邮件服务。");

  const messages = [];
  const escape = (value) => String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
  const server = http.createServer((req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'");
    if (req.method !== "GET" || !["/", "/messages"].includes(req.url)) {
      res.writeHead(404).end();
      return;
    }
    if (req.url === "/messages") {
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify(messages));
      return;
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    const content = messages.slice().reverse().map((message) =>
      `<article><h2>${escape(message.subject)}</h2><p>收件人：${escape(message.to)}</p><pre>${escape(message.text)}</pre></article>`
    ).join("");
    res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>StudySteady 本地收件箱</title><style>body{font:16px system-ui;max-width:800px;margin:3rem auto;padding:0 1rem}article{border:1px solid #ddd;border-radius:10px;padding:1rem;margin:1rem 0}pre{white-space:pre-wrap;overflow-wrap:anywhere}</style><h1>StudySteady 本地收件箱</h1><p>仅供本机开发使用，重启后清空。</p>${content || "<p>暂无邮件。</p>"}</html>`);
  });
  const port = options.mailboxPort ?? Number(env.DEV_MAILBOX_PORT || 3002);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("DEV_MAILBOX_PORT 无效。");
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  const mailboxUrl = `http://127.0.0.1:${server.address().port}/`;
  return {
    mailboxUrl,
    async sendMail(message) {
      if (!message.to || !message.subject || !message.text) throw new Error("邮件缺少收件人、主题或正文。");
      messages.push({ to: String(message.to), subject: String(message.subject), text: String(message.text) });
      if (messages.length > 100) messages.shift();
      return { accepted: [message.to] };
    },
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}
