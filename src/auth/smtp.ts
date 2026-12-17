import net from "node:net";
import tls from "node:tls";

export interface SmtpMessage {
  host: string;
  port: number;
  secure: boolean;
  user: string | null;
  pass: string | null;
  from: string;
  to: string;
  subject: string;
  text: string;
  /** Tests use a private certificate. Production keeps the default (reject unauthorized). */
  rejectUnauthorized?: boolean;
}

const SMTP_TIMEOUT_MS = 15_000;

/**
 * Minimal SMTP sender: implicit TLS, or STARTTLS when the server advertises it.
 * AUTH LOGIN is used when a username is set.
 */
export async function sendSmtpEmail(message: SmtpMessage): Promise<void> {
  assertHeader(message.from);
  assertHeader(message.to);
  assertHeader(message.subject);
  let socket: net.Socket = await openSocket(message);
  try {
    armTimeout(socket);
    let session = new SmtpSession(socket);
    const greeting = await session.readReply();
    if (greeting.code !== 220) throw new Error(`SMTP greeting rejected (${greeting.code})`);
    let features = await ehlo(session);
    if (!message.secure && features.has("STARTTLS")) {
      session.send("STARTTLS");
      const ready = await session.readReply();
      if (ready.code !== 220) throw new Error(`SMTP STARTTLS rejected (${ready.code})`);
      session.close();
      socket = await upgradeTls(socket, message);
      armTimeout(socket);
      session = new SmtpSession(socket);
      features = await ehlo(session);
    }
    if (message.user) {
      await authLogin(session, message.user, message.pass ?? "");
    }
    session.send(`MAIL FROM:<${message.from}>`);
    const mailed = await session.readReply();
    if (mailed.code !== 250) throw new Error(`SMTP MAIL rejected (${mailed.code})`);
    session.send(`RCPT TO:<${message.to}>`);
    const accepted = await session.readReply();
    if (accepted.code !== 250 && accepted.code !== 251) throw new Error(`SMTP RCPT rejected (${accepted.code})`);
    session.send("DATA");
    const dataReady = await session.readReply();
    if (dataReady.code !== 354) throw new Error(`SMTP DATA rejected (${dataReady.code})`);
    session.send(formatData(message));
    session.send(".");
    const queued = await session.readReply();
    if (queued.code !== 250) throw new Error(`SMTP message rejected (${queued.code})`);
    session.send("QUIT");
    await session.readReply().catch(() => undefined);
  } finally {
    socket.destroy();
  }
}

export function dotStuff(body: string): string {
  const normalized = body.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return normalized
    .split("\n")
    .map((line) => (line.startsWith(".") ? `.${line}` : line))
    .join("\r\n");
}

function formatData(message: SmtpMessage): string {
  const headers = [
    `From: ${message.from}`,
    `To: ${message.to}`,
    `Subject: ${message.subject}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: 8bit",
  ];
  return `${headers.join("\r\n")}\r\n\r\n${dotStuff(message.text)}`;
}

function assertHeader(value: string): void {
  if (/[\r\n]/.test(value)) throw new Error("Invalid email header");
}

function servernameFor(host: string): string | undefined {
  // SNI with an IP address is ignored by Node and warns. Hostnames still get SNI.
  return net.isIP(host) ? undefined : host;
}

function openSocket(message: SmtpMessage): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    if (message.secure) {
      const socket = tls.connect({
        host: message.host,
        port: message.port,
        servername: servernameFor(message.host),
        rejectUnauthorized: message.rejectUnauthorized !== false,
      });
      socket.once("secureConnect", () => {
        socket.off("error", onError);
        resolve(socket);
      });
      socket.once("error", onError);
      return;
    }
    const socket = net.connect({ host: message.host, port: message.port });
    socket.once("connect", () => {
      socket.off("error", onError);
      resolve(socket);
    });
    socket.once("error", onError);
  });
}

function upgradeTls(socket: net.Socket, message: SmtpMessage): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const secure = tls.connect({
      socket,
      servername: servernameFor(message.host),
      rejectUnauthorized: message.rejectUnauthorized !== false,
    });
    secure.once("secureConnect", () => {
      secure.off("error", onError);
      resolve(secure);
    });
    const onError = (err: Error) => reject(err);
    secure.once("error", onError);
  });
}

function armTimeout(socket: net.Socket): void {
  socket.setTimeout(SMTP_TIMEOUT_MS);
  socket.on("timeout", () => {
    socket.destroy(new Error("SMTP timeout"));
  });
}

async function ehlo(session: SmtpSession): Promise<Set<string>> {
  session.send("EHLO fizzbuzz");
  const reply = await session.readReply();
  if (reply.code !== 250) throw new Error(`SMTP EHLO rejected (${reply.code})`);
  const features = new Set<string>();
  for (const line of reply.text.split("\n")) {
    const feature = line.trim().split(/\s+/)[0]?.toUpperCase();
    if (feature) features.add(feature);
  }
  return features;
}

async function authLogin(session: SmtpSession, user: string, pass: string): Promise<void> {
  session.send("AUTH LOGIN");
  const userPrompt = await session.readReply();
  if (userPrompt.code !== 334) throw new Error(`SMTP AUTH rejected (${userPrompt.code})`);
  session.send(Buffer.from(user, "utf8").toString("base64"));
  const passPrompt = await session.readReply();
  if (passPrompt.code !== 334) throw new Error(`SMTP AUTH rejected (${passPrompt.code})`);
  session.send(Buffer.from(pass, "utf8").toString("base64"));
  const authed = await session.readReply();
  if (authed.code !== 235) throw new Error(`SMTP AUTH rejected (${authed.code})`);
}

class SmtpSession {
  private buffer = "";
  private waiters: Array<(line: string) => void> = [];
  private failed: Error | null = null;

  constructor(private readonly socket: net.Socket) {
    // Keep the socket in buffer mode. STARTTLS reuses it for a binary handshake,
    // which a utf8 string decoder would corrupt.
    socket.on("data", (chunk: Buffer | string) => {
      this.buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      this.drain();
    });
    const fail = (err: Error) => {
      this.failed = err;
      this.drain();
    };
    socket.on("error", fail);
    socket.on("close", () => fail(new Error("SMTP connection closed")));
  }

  send(line: string): void {
    this.socket.write(`${line}\r\n`);
  }

  close(): void {
    this.socket.removeAllListeners("data");
    this.socket.removeAllListeners("error");
    this.socket.removeAllListeners("close");
    this.socket.removeAllListeners("timeout");
  }

  async readReply(): Promise<{ code: number; text: string }> {
    const lines: string[] = [];
    for (let i = 0; i < 100; i += 1) {
      const line = await this.readLine();
      const match = /^(\d{3})([ -])(.*)$/.exec(line);
      if (!match) throw new Error("Bad SMTP reply");
      lines.push(match[3]);
      if (match[2] === " ") return { code: Number(match[1]), text: lines.join("\n") };
    }
    throw new Error("SMTP reply too long");
  }

  private readLine(): Promise<string> {
    if (this.failed && this.buffer.indexOf("\n") === -1) return Promise.reject(this.failed);
    const idx = this.buffer.indexOf("\n");
    if (idx !== -1) {
      const line = this.buffer.slice(0, idx).replace(/\r$/, "");
      this.buffer = this.buffer.slice(idx + 1);
      return Promise.resolve(line);
    }
    return new Promise((resolve, reject) => {
      this.waiters.push((line) => {
        if (line === "" && this.failed && this.buffer.length === 0) reject(this.failed);
        else resolve(line);
      });
      if (this.failed) this.drain();
    });
  }

  private drain(): void {
    while (this.waiters.length > 0) {
      const idx = this.buffer.indexOf("\n");
      if (idx === -1) {
        if (this.failed) {
          const waiter = this.waiters.shift();
          waiter?.("");
        }
        return;
      }
      const line = this.buffer.slice(0, idx).replace(/\r$/, "");
      this.buffer = this.buffer.slice(idx + 1);
      const waiter = this.waiters.shift();
      waiter?.(line);
    }
  }
}
