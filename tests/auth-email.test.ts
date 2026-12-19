import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createNetServer, type Server, type Socket } from "node:net";
import { TLSSocket, createServer as createTlsServer } from "node:tls";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import type { AuthConfig, AuthLogger } from "../src/auth/config";
import { buildResetEmail, deliverResetEmail } from "../src/auth/email";
import { dotStuff, sendSmtpEmail } from "../src/auth/smtp";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function logger(): AuthLogger & { messages: string[] } {
  const messages: string[] = [];
  return {
    messages,
    warn(message) { messages.push(message); },
    error(message) { messages.push(message); },
  };
}

function baseConfig(overrides: Partial<AuthConfig> = {}): AuthConfig {
  return {
    tokenSecret: "test-secret",
    dataFile: null,
    googleClientIds: [],
    appleClientIds: [],
    resetUrlBase: "fizzbuzz://reset-password",
    emailFrom: "noreply@fizzbuzz.test",
    webhookUrl: null,
    webhookSecret: null,
    smtp: null,
    ...overrides,
  };
}

interface CapturedSmtp {
  port: number;
  messages: string[];
  user: string | null;
  pass: string | null;
  close: () => Promise<void>;
}

function startFakeSmtp(): Promise<CapturedSmtp> {
  const messages: string[] = [];
  let user: string | null = null;
  let pass: string | null = null;
  const server = createNetServer((socket) => acceptSmtp(socket, messages, (nextUser, nextPass) => {
    user = nextUser;
    pass = nextPass;
  }, null));
  return listenSmtp(server, () => ({ messages, user, pass }));
}

function startStartTlsSmtp(key: Buffer, cert: Buffer): Promise<CapturedSmtp> {
  const messages: string[] = [];
  let user: string | null = null;
  let pass: string | null = null;
  const server = createNetServer((socket) => acceptSmtp(socket, messages, (nextUser, nextPass) => {
    user = nextUser;
    pass = nextPass;
  }, { key, cert }));
  return listenSmtp(server, () => ({ messages, user, pass }));
}

function listenSmtp(
  server: Server,
  snapshot: () => { messages: string[]; user: string | null; pass: string | null },
): Promise<CapturedSmtp> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Expected a TCP port"));
        return;
      }
      resolve({
        port: address.port,
        get messages() { return snapshot().messages; },
        get user() { return snapshot().user; },
        get pass() { return snapshot().pass; },
        close: () => new Promise((done, fail) => server.close((err) => (err ? fail(err) : done()))),
      });
    });
  });
}

function acceptSmtp(
  socket: Socket,
  messages: string[],
  onAuth: (user: string, pass: string) => void,
  tlsMaterial: { key: Buffer; cert: Buffer } | null,
): void {
  let buffer = "";
  let mode: "command" | "data" = "command";
  let auth: "none" | "user" | "pass" = "none";
  let authUser = "";
  let upgraded = false;
  let active: Socket = socket;

  const write = (line: string) => active.write(line);

  const onData = (chunk: Buffer | string) => {
    buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    processBuffer();
  };

  const processBuffer = () => {
    if (mode === "data") {
      const end = buffer.indexOf("\r\n.\r\n");
      if (end === -1) return;
      messages.push(buffer.slice(0, end));
      buffer = buffer.slice(end + 5);
      mode = "command";
      write("250 OK\r\n");
      processBuffer();
      return;
    }
    while (mode === "command") {
      const nl = buffer.indexOf("\r\n");
      if (nl === -1) return;
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 2);
      const upper = line.toUpperCase();
      if (auth === "user") {
        auth = "pass";
        authUser = Buffer.from(line, "base64").toString("utf8");
        write("334 UGFzc3dvcmQ6\r\n");
      } else if (auth === "pass") {
        auth = "none";
        onAuth(authUser, Buffer.from(line, "base64").toString("utf8"));
        write("235 OK\r\n");
      } else if (upper.startsWith("EHLO") || upper.startsWith("HELO")) {
        if (tlsMaterial && !upgraded) write("250-localhost\r\n250-STARTTLS\r\n250 AUTH LOGIN\r\n");
        else write("250-localhost\r\n250 AUTH LOGIN\r\n");
      } else if (upper === "STARTTLS" && tlsMaterial && !upgraded) {
        write("220 Ready\r\n");
        socket.removeListener("data", onData);
        upgraded = true;
        buffer = "";
        const secure = new TLSSocket(socket, {
          isServer: true,
          key: tlsMaterial.key,
          cert: tlsMaterial.cert,
        });
        active = secure;
        secure.on("data", onData);
        return;
      } else if (upper === "AUTH LOGIN") {
        auth = "user";
        write("334 VXNlcm5hbWU6\r\n");
      } else if (upper.startsWith("MAIL FROM") || upper.startsWith("RCPT TO")) {
        write("250 OK\r\n");
      } else if (upper === "DATA") {
        mode = "data";
        write("354 Go ahead\r\n");
      } else if (upper === "QUIT") {
        write("221 Bye\r\n");
        active.end();
      } else if (line.length > 0) {
        write("500 Unknown\r\n");
      }
    }
  };

  socket.on("data", onData);
  write("220 localhost ESMTP\r\n");
}

describe("reset email delivery", { timeout: 10_000 }, () => {
  it("dot-stuffs SMTP bodies", () => {
    assert.equal(dotStuff("hello\n.secret\n"), "hello\r\n..secret\r\n");
  });

  it("does nothing when no mail transport is configured", async () => {
    const log = logger();
    await deliverResetEmail(sampleEmail(), baseConfig(), log);
    assert.deepEqual(log.messages, []);
  });

  it("posts the reset link to the webhook and never throws when that webhook fails", async () => {
    const received: { authorization: string | null; body: unknown }[] = [];
    const server = await new Promise<ReturnType<typeof createHttpServer>>((resolve) => {
      const httpServer = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          received.push({
            authorization: req.headers.authorization ?? null,
            body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
          });
          res.writeHead(req.url === "/fail" ? 500 : 204);
          res.end();
        });
      });
      httpServer.listen(0, "127.0.0.1", () => resolve(httpServer));
    });
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a TCP port");
      const log = logger();
      const email = sampleEmail();
      await deliverResetEmail(email, baseConfig({
        webhookUrl: `http://127.0.0.1:${address.port}/hook`,
        webhookSecret: "hook-secret",
      }), log);
      assert.deepEqual(log.messages, []);
      assert.equal(received[0]?.authorization, "Bearer hook-secret");
      assert.deepEqual(received[0]?.body, {
        to: email.to,
        from: email.from,
        subject: email.subject,
        text: email.text,
        resetUrl: email.resetUrl,
        expiresAt: email.expiresAt,
        token: email.token,
      });

      const failed = logger();
      await deliverResetEmail(email, baseConfig({
        webhookUrl: `http://127.0.0.1:${address.port}/fail`,
      }), failed);
      assert.deepEqual(failed.messages, ["[auth] Password reset email could not be sent."]);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it("sends the reset message over SMTP when SMTP is configured", async () => {
    const smtp = await startFakeSmtp();
    try {
      const log = logger();
      const email = sampleEmail();
      await deliverResetEmail(email, baseConfig({
        smtp: {
          host: "127.0.0.1",
          port: smtp.port,
          secure: false,
          user: "smtp-user",
          pass: "smtp-pass",
          from: "noreply@fizzbuzz.test",
        },
      }), log);
      assert.deepEqual(log.messages, []);
      assert.equal(smtp.user, "smtp-user");
      assert.equal(smtp.pass, "smtp-pass");
      assert.equal(smtp.messages.length, 1);
      assert.match(smtp.messages[0], /Subject: Reset your FizzBuzz password/);
      assert.match(smtp.messages[0], /fizzbuzz:\/\/reset-password\?token=reset-token-value/);
    } finally {
      await smtp.close();
    }
  });

  it("upgrades to STARTTLS when the server offers it", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "fizzbuzz-smtp-"));
    tempDirs.push(dir);
    const keyPath = path.join(dir, "key.pem");
    const certPath = path.join(dir, "cert.pem");
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048",
      "-keyout", keyPath, "-out", certPath,
      "-days", "1", "-nodes", "-subj", "/CN=localhost",
    ], { stdio: "ignore" });
    const smtp = await startStartTlsSmtp(await readFile(keyPath), await readFile(certPath));
    try {
      await sendSmtpEmail({
        host: "127.0.0.1",
        port: smtp.port,
        secure: false,
        user: "smtp-user",
        pass: "smtp-pass",
        from: "noreply@fizzbuzz.test",
        to: "user@example.com",
        subject: "Reset your FizzBuzz password",
        text: "Reset your password: fizzbuzz://reset-password?token=tls-token\n",
        rejectUnauthorized: false,
      });
      assert.equal(smtp.messages.length, 1);
      assert.match(smtp.messages[0], /token=tls-token/);
    } finally {
      await smtp.close();
    }
  });

  it("logs a missing from address and refuses header injection", async () => {
    const log = logger();
    await deliverResetEmail({ ...sampleEmail(), from: null }, baseConfig({
      emailFrom: null,
      smtp: {
        host: "127.0.0.1",
        port: 2525,
        secure: false,
        user: null,
        pass: null,
        from: null,
      },
    }), log);
    assert.deepEqual(log.messages, ["[auth] SMTP_HOST is set but SMTP_FROM and AUTH_EMAIL_FROM are empty."]);

    await assert.rejects(() => sendSmtpEmail({
      host: "127.0.0.1",
      port: 1,
      secure: false,
      user: null,
      pass: null,
      from: "bad\r\nBcc: attacker@example.test",
      to: "user@example.com",
      subject: "Hi",
      text: "body",
    }), /Invalid email header/);
  });

  it("speaks implicit TLS when SMTP_SECURE is set", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "fizzbuzz-smtp-"));
    tempDirs.push(dir);
    const keyPath = path.join(dir, "key.pem");
    const certPath = path.join(dir, "cert.pem");
    execFileSync("openssl", [
      "req", "-x509", "-newkey", "rsa:2048",
      "-keyout", keyPath, "-out", certPath,
      "-days", "1", "-nodes", "-subj", "/CN=localhost",
    ], { stdio: "ignore" });
    const messages: string[] = [];
    const server = createTlsServer({
      key: await readFile(keyPath),
      cert: await readFile(certPath),
    }, (socket) => acceptSmtp(socket, messages, () => undefined, null));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a TCP port");
      await sendSmtpEmail({
        host: "127.0.0.1",
        port: address.port,
        secure: true,
        user: null,
        pass: null,
        from: "noreply@fizzbuzz.test",
        to: "user@example.com",
        subject: "Reset your FizzBuzz password",
        text: "implicit tls body\n",
        rejectUnauthorized: false,
      });
      assert.equal(messages.length, 1);
      assert.match(messages[0], /implicit tls body/);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });
});

function sampleEmail() {
  return buildResetEmail({
    to: "user@example.com",
    from: "noreply@fizzbuzz.test",
    token: "reset-token-value",
    expiresAt: 1_700_000_000_000,
    resetUrlBase: "fizzbuzz://reset-password",
  });
}
