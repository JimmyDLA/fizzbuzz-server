import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { AuthProvider, AuthSession, AuthUser, PasswordReset } from "./types";

interface AuthFileData {
  version: 1;
  users: AuthUser[];
  sessions: AuthSession[];
  resets: PasswordReset[];
}

export interface UpsertProviderInput {
  provider: Exclude<AuthProvider, "email">;
  subject: string;
  email: string | null;
  name: string | null;
  now: number;
  /**
   * `refresh` overwrites a stored email when the provider sends a new one (Google).
   * `preserve` only fills an empty email (Apple sends the address once).
   */
  emailPolicy: "refresh" | "preserve";
}

/**
 * Process-local auth store. `filePath` opts into a JSON file so a single server
 * process keeps accounts across restarts. Multiple processes writing one file
 * would overwrite each other; that needs a shared database.
 */
export interface AuthStore {
  findUserById(id: string): Promise<AuthUser | null>;
  findUserByEmail(email: string): Promise<AuthUser | null>;
  findUserByProvider(provider: string, subject: string): Promise<AuthUser | null>;
  insertEmailUser(user: AuthUser): Promise<{ ok: true; user: AuthUser } | { ok: false; reason: "email_exists" }>;
  upsertProviderUser(input: UpsertProviderInput): Promise<AuthUser>;
  createSession(session: AuthSession): Promise<void>;
  getSession(id: string): Promise<AuthSession | null>;
  deleteSession(id: string): Promise<void>;
  issuePasswordReset(input: { userId: string; tokenHash: string; expiresAt: number; createdAt: number }): Promise<void>;
  resetPasswordWithToken(input: { tokenHash: string; passwordHash: string; now: number }): Promise<"ok" | "invalid">;
}

export function createAuthStore(options?: { filePath?: string | null }): AuthStore {
  return new JsonAuthStore(options?.filePath ?? null);
}

class JsonAuthStore implements AuthStore {
  private readonly users = new Map<string, AuthUser>();
  private readonly byEmail = new Map<string, AuthUser>();
  private readonly byProvider = new Map<string, AuthUser>();
  private readonly sessions = new Map<string, AuthSession>();
  private readonly sessionsByUser = new Map<string, Set<string>>();
  private readonly resetsByHash = new Map<string, PasswordReset>();
  private readonly resetsByUser = new Map<string, Set<string>>();
  private tail: Promise<void> = Promise.resolve();

  constructor(private readonly filePath: string | null) {
    if (filePath) this.load(filePath);
  }

  findUserById(id: string): Promise<AuthUser | null> {
    return this.exclusive(() => clone(this.users.get(id) ?? null));
  }

  findUserByEmail(email: string): Promise<AuthUser | null> {
    return this.exclusive(() => clone(this.byEmail.get(email) ?? null));
  }

  findUserByProvider(provider: string, subject: string): Promise<AuthUser | null> {
    return this.exclusive(() => clone(this.byProvider.get(providerKey(provider, subject)) ?? null));
  }

  insertEmailUser(user: AuthUser): Promise<{ ok: true; user: AuthUser } | { ok: false; reason: "email_exists" }> {
    return this.exclusive(async () => {
      if (!user.email || this.byEmail.has(user.email)) return { ok: false as const, reason: "email_exists" as const };
      const stored = clone(user);
      this.remember(stored);
      await this.persist();
      return { ok: true as const, user: clone(stored) };
    });
  }

  upsertProviderUser(input: UpsertProviderInput): Promise<AuthUser> {
    return this.exclusive(async () => {
      const key = providerKey(input.provider, input.subject);
      const existing = this.byProvider.get(key);
      if (existing) {
        this.applyProviderEmail(existing, input);
        if (input.name && !existing.name) existing.name = input.name;
        await this.persist();
        return clone(existing);
      }
      const email = input.email && !this.byEmail.has(input.email) ? input.email : null;
      const user: AuthUser = {
        id: randomUUID(),
        email,
        provider: input.provider,
        providerSubject: input.subject,
        passwordHash: null,
        name: input.name,
        createdAt: input.now,
      };
      this.remember(user);
      await this.persist();
      return clone(user);
    });
  }

  createSession(session: AuthSession): Promise<void> {
    return this.exclusive(async () => {
      const stored = clone(session);
      this.sessions.set(stored.id, stored);
      const set = this.sessionsByUser.get(stored.userId) ?? new Set<string>();
      set.add(stored.id);
      this.sessionsByUser.set(stored.userId, set);
      await this.persist();
    });
  }

  getSession(id: string): Promise<AuthSession | null> {
    return this.exclusive(() => clone(this.sessions.get(id) ?? null));
  }

  deleteSession(id: string): Promise<void> {
    return this.exclusive(async () => {
      this.forgetSession(id);
      await this.persist();
    });
  }

  issuePasswordReset(input: { userId: string; tokenHash: string; expiresAt: number; createdAt: number }): Promise<void> {
    return this.exclusive(async () => {
      this.forgetResetsForUser(input.userId);
      const reset: PasswordReset = {
        id: randomUUID(),
        userId: input.userId,
        tokenHash: input.tokenHash,
        expiresAt: input.expiresAt,
        createdAt: input.createdAt,
      };
      this.resetsByHash.set(reset.tokenHash, reset);
      const set = this.resetsByUser.get(reset.userId) ?? new Set<string>();
      set.add(reset.tokenHash);
      this.resetsByUser.set(reset.userId, set);
      await this.persist();
    });
  }

  resetPasswordWithToken(input: { tokenHash: string; passwordHash: string; now: number }): Promise<"ok" | "invalid"> {
    return this.exclusive(async () => {
      const reset = this.resetsByHash.get(input.tokenHash);
      if (!reset || reset.expiresAt <= input.now) {
        if (reset) this.forgetReset(reset.tokenHash);
        await this.persist();
        return "invalid";
      }
      const user = this.users.get(reset.userId);
      if (!user || user.provider !== "email") {
        this.forgetReset(reset.tokenHash);
        await this.persist();
        return "invalid";
      }
      user.passwordHash = input.passwordHash;
      this.forgetReset(reset.tokenHash);
      this.forgetSessionsForUser(user.id);
      await this.persist();
      return "ok";
    });
  }

  private applyProviderEmail(user: AuthUser, input: UpsertProviderInput): void {
    if (!input.email || input.email === user.email) return;
    const taken = this.byEmail.get(input.email);
    if (taken && taken.id !== user.id) return;
    if (input.emailPolicy === "preserve" && user.email) return;
    if (user.email) this.byEmail.delete(user.email);
    user.email = input.email;
    this.byEmail.set(user.email, user);
  }

  private remember(user: AuthUser): void {
    this.users.set(user.id, user);
    if (user.email) this.byEmail.set(user.email, user);
    if (user.providerSubject) this.byProvider.set(providerKey(user.provider, user.providerSubject), user);
  }

  private forgetSession(id: string): void {
    const session = this.sessions.get(id);
    if (!session) return;
    this.sessions.delete(id);
    const set = this.sessionsByUser.get(session.userId);
    if (!set) return;
    set.delete(id);
    if (set.size === 0) this.sessionsByUser.delete(session.userId);
  }

  private forgetSessionsForUser(userId: string): void {
    const set = this.sessionsByUser.get(userId);
    if (!set) return;
    for (const id of set) this.sessions.delete(id);
    this.sessionsByUser.delete(userId);
  }

  private forgetReset(tokenHash: string): void {
    const reset = this.resetsByHash.get(tokenHash);
    if (!reset) return;
    this.resetsByHash.delete(tokenHash);
    const set = this.resetsByUser.get(reset.userId);
    if (!set) return;
    set.delete(tokenHash);
    if (set.size === 0) this.resetsByUser.delete(reset.userId);
  }

  private forgetResetsForUser(userId: string): void {
    const set = this.resetsByUser.get(userId);
    if (!set) return;
    for (const tokenHash of set) this.resetsByHash.delete(tokenHash);
    this.resetsByUser.delete(userId);
  }

  private exclusive<T>(fn: () => Promise<T> | T): Promise<T> {
    const run = this.tail.then(() => fn());
    this.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private load(filePath: string): void {
    let raw: string;
    try {
      raw = readFileSync(filePath, "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return;
      throw err;
    }
    const parsed = parseAuthFile(raw, filePath);
    for (const user of parsed.users) {
      if (this.users.has(user.id)) throw invalidFile(filePath);
      if (user.email && this.byEmail.has(user.email)) throw invalidFile(filePath);
      if (user.providerSubject && this.byProvider.has(providerKey(user.provider, user.providerSubject))) {
        throw invalidFile(filePath);
      }
      this.remember(user);
    }
    for (const session of parsed.sessions) {
      this.sessions.set(session.id, session);
      const set = this.sessionsByUser.get(session.userId) ?? new Set<string>();
      set.add(session.id);
      this.sessionsByUser.set(session.userId, set);
    }
    for (const reset of parsed.resets) {
      if (this.resetsByHash.has(reset.tokenHash)) throw invalidFile(filePath);
      this.resetsByHash.set(reset.tokenHash, reset);
      const set = this.resetsByUser.get(reset.userId) ?? new Set<string>();
      set.add(reset.tokenHash);
      this.resetsByUser.set(reset.userId, set);
    }
  }

  private async persist(): Promise<void> {
    if (!this.filePath) return;
    const data: AuthFileData = {
      version: 1,
      users: [...this.users.values()],
      sessions: [...this.sessions.values()],
      resets: [...this.resetsByHash.values()],
    };
    await atomicWrite(this.filePath, JSON.stringify(data));
  }
}

function providerKey(provider: string, subject: string): string {
  return `${provider}\0${subject}`;
}

function invalidFile(filePath: string): Error {
  return new Error(`Invalid auth data file: ${filePath}`);
}

function parseAuthFile(raw: string, filePath: string): AuthFileData {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw invalidFile(filePath);
  }
  if (!parsed || typeof parsed !== "object") throw invalidFile(filePath);
  const record = parsed as Partial<AuthFileData>;
  if (record.version !== undefined && record.version !== 1) throw invalidFile(filePath);
  if (!Array.isArray(record.users) || !Array.isArray(record.sessions) || !Array.isArray(record.resets)) {
    throw invalidFile(filePath);
  }
  const users = record.users.map((user) => {
    if (!isUser(user)) throw invalidFile(filePath);
    return { ...user, email: user.email ? user.email.trim().toLowerCase() : null };
  });
  const sessions = record.sessions.map((session) => {
    if (!isSession(session)) throw invalidFile(filePath);
    return session;
  });
  const resets = record.resets.map((reset) => {
    if (!isReset(reset)) throw invalidFile(filePath);
    return reset;
  });
  return { version: 1, users, sessions, resets };
}

function isUser(value: unknown): value is AuthUser {
  if (!value || typeof value !== "object") return false;
  const user = value as AuthUser;
  return typeof user.id === "string"
    && user.id.length > 0
    && (user.email === null || typeof user.email === "string")
    && (user.provider === "email" || user.provider === "google" || user.provider === "apple")
    && (user.providerSubject === null || typeof user.providerSubject === "string")
    && (user.passwordHash === null || typeof user.passwordHash === "string")
    && (user.name === null || typeof user.name === "string")
    && typeof user.createdAt === "number";
}

function isSession(value: unknown): value is AuthSession {
  if (!value || typeof value !== "object") return false;
  const session = value as AuthSession;
  return typeof session.id === "string"
    && session.id.length > 0
    && typeof session.userId === "string"
    && typeof session.expiresAt === "number"
    && typeof session.createdAt === "number";
}

function isReset(value: unknown): value is PasswordReset {
  if (!value || typeof value !== "object") return false;
  const reset = value as PasswordReset;
  return typeof reset.id === "string"
    && typeof reset.userId === "string"
    && typeof reset.tokenHash === "string"
    && reset.tokenHash.length > 0
    && typeof reset.expiresAt === "number"
    && typeof reset.createdAt === "number";
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

async function atomicWrite(filePath: string, data: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, data, { mode: 0o600 });
    await rename(tmp, filePath);
  } catch (err) {
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
}
