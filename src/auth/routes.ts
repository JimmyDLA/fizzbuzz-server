import { randomUUID } from "node:crypto";
import { Router, type NextFunction, type Request, type Response } from "express";
import { loadAuthConfig, type AuthConfig, type AuthLogger } from "./config";
import { buildResetEmail, deliverResetEmail, type ResetEmail } from "./email";
import { TokenVerificationError, type IdTokenVerifier } from "./jwtVerify";
import { dummyPasswordHash, hashPassword, verifyPassword } from "./password";
import { APPLE_ISSUERS, GOOGLE_ISSUERS, createAppleVerifier, createGoogleVerifier } from "./providers";
import { createAuthStore, type AuthStore } from "./store";
import { createResetToken, hashResetToken, readSessionToken, signSessionToken } from "./tokens";
import { toPublicUser, type AuthUser, type PublicUser } from "./types";
import { isValidEmail, normalizeEmail, passwordIssue, readPersonName } from "./validate";

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const RESET_TTL_MS = 60 * 60 * 1000;

const INVALID_EMAIL = { error: "INVALID_EMAIL", message: "Enter a valid email address." };
const PASSWORD_TOO_SHORT = { error: "PASSWORD_TOO_SHORT", message: "Use at least 8 characters." };
const PASSWORD_TOO_LONG = { error: "PASSWORD_TOO_LONG", message: "Use at most 1024 characters." };
const EMAIL_EXISTS = { error: "EMAIL_EXISTS", message: "That email already has an account." };
const INVALID_CREDENTIALS = { error: "INVALID_CREDENTIALS", message: "Email or password is incorrect." };
const INVALID_OR_EXPIRED_TOKEN = {
  error: "INVALID_OR_EXPIRED_TOKEN",
  message: "This reset link is invalid or has expired.",
};
const UNAUTHORIZED = { error: "UNAUTHORIZED", message: "Unauthorized." };
const FORGOT_OK = { message: "Check your email for a reset link." };
const RESET_OK = { message: "Password updated." };

export interface AuthRouterOptions {
  config?: AuthConfig;
  store?: AuthStore;
  now?: () => number;
  googleVerifier?: IdTokenVerifier;
  appleVerifier?: IdTokenVerifier;
  sendResetEmail?: (email: ResetEmail) => Promise<void>;
  sessionTtlMs?: number;
  resetTtlMs?: number;
  logger?: AuthLogger;
}

export function createAuthRouter(options: AuthRouterOptions = {}): Router {
  const logger = options.logger ?? console;
  const config = options.config ?? loadAuthConfig(process.env, (message) => logger.warn(message));
  const store = options.store ?? createAuthStore({ filePath: config.dataFile });
  const now = options.now ?? (() => Date.now());
  const googleVerifier = options.googleVerifier ?? createGoogleVerifier();
  const appleVerifier = options.appleVerifier ?? createAppleVerifier();
  const sendResetEmail = options.sendResetEmail ?? ((email: ResetEmail) => deliverResetEmail(email, config, logger));
  const sessionTtlMs = options.sessionTtlMs ?? SESSION_TTL_MS;
  const resetTtlMs = options.resetTtlMs ?? RESET_TTL_MS;

  const router = Router();
  router.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  async function openSession(user: AuthUser): Promise<{ token: string; user: PublicUser }> {
    const createdAt = now();
    const expiresAt = createdAt + sessionTtlMs;
    const session = { id: randomUUID(), userId: user.id, createdAt, expiresAt };
    await store.createSession(session);
    const token = signSessionToken({ sid: session.id, uid: user.id, exp: expiresAt }, config.tokenSecret);
    return { token, user: toPublicUser(user) };
  }

  async function userFromRequest(req: Request): Promise<AuthUser | null> {
    const token = readBearer(req);
    if (!token) return null;
    const claims = readSessionToken(token, config.tokenSecret);
    if (!claims) return null;
    const session = await store.getSession(claims.sid);
    if (!session || session.userId !== claims.uid) return null;
    if (claims.exp <= now() || session.expiresAt <= now()) {
      await store.deleteSession(session.id);
      return null;
    }
    const user = await store.findUserById(session.userId);
    return user;
  }

  router.post("/signup", wrap(logger, async (req, res) => {
    const body = readObject(req);
    const email = normalizeEmail(body.email);
    if (!email || !isValidEmail(email)) {
      send(res, 400, INVALID_EMAIL);
      return;
    }
    const issue = passwordIssue(body.password);
    if (issue === "short") {
      send(res, 400, PASSWORD_TOO_SHORT);
      return;
    }
    if (issue === "long") {
      send(res, 400, PASSWORD_TOO_LONG);
      return;
    }
    const passwordHash = await hashPassword(body.password as string);
    const inserted = await store.insertEmailUser({
      id: randomUUID(),
      email,
      provider: "email",
      providerSubject: null,
      passwordHash,
      name: null,
      createdAt: now(),
    });
    if (!inserted.ok) {
      send(res, 409, EMAIL_EXISTS);
      return;
    }
    send(res, 201, await openSession(inserted.user));
  }));

  router.post("/login", wrap(logger, async (req, res) => {
    const body = readObject(req);
    const email = normalizeEmail(body.email);
    const password = typeof body.password === "string" && passwordIssue(body.password) !== "long"
      ? body.password
      : "";
    const found = email && isValidEmail(email) ? await store.findUserByEmail(email) : null;
    const passwordUser = found && found.provider === "email" && found.passwordHash ? found : null;
    const hash = passwordUser?.passwordHash ?? await dummyPasswordHash();
    const matches = await verifyPassword(password, hash);
    if (!passwordUser || !matches) {
      send(res, 401, INVALID_CREDENTIALS);
      return;
    }
    send(res, 200, await openSession(passwordUser));
  }));

  router.post("/google", wrap(logger, async (req, res) => {
    await providerSignIn(req, res, {
      provider: "google",
      clientIds: config.googleClientIds,
      issuers: GOOGLE_ISSUERS,
      verifier: googleVerifier,
      missingMessage: "Google sign-in is not configured on the server.",
      invalidMessage: "Google sign-in could not be verified.",
      unavailableMessage: "Google sign-in is temporarily unavailable.",
      emailPolicy: "refresh",
      tokenField: "idToken",
    });
  }));

  router.post("/apple", wrap(logger, async (req, res) => {
    await providerSignIn(req, res, {
      provider: "apple",
      clientIds: config.appleClientIds,
      issuers: APPLE_ISSUERS,
      verifier: appleVerifier,
      missingMessage: "Apple sign-in is not configured on the server.",
      invalidMessage: "Apple sign-in could not be verified.",
      unavailableMessage: "Apple sign-in is temporarily unavailable.",
      emailPolicy: "preserve",
      tokenField: "identityToken",
    });
  }));

  async function providerSignIn(req: Request, res: Response, spec: {
    provider: "google" | "apple";
    clientIds: string[];
    issuers: readonly string[];
    verifier: IdTokenVerifier;
    missingMessage: string;
    invalidMessage: string;
    unavailableMessage: string;
    emailPolicy: "refresh" | "preserve";
    tokenField: "idToken" | "identityToken";
  }): Promise<void> {
    if (spec.clientIds.length === 0) {
      send(res, 503, { error: "PROVIDER_NOT_CONFIGURED", message: spec.missingMessage });
      return;
    }
    const body = readObject(req);
    const token = body[spec.tokenField];
    if (typeof token !== "string" || token.length === 0 || token.length > 8192) {
      send(res, 401, { error: "INVALID_TOKEN", message: spec.invalidMessage });
      return;
    }
    let identity;
    try {
      identity = await spec.verifier(token, { audiences: spec.clientIds, issuers: spec.issuers });
    } catch (err) {
      if (err instanceof TokenVerificationError && err.status === 503) {
        send(res, 503, { error: "PROVIDER_UNAVAILABLE", message: spec.unavailableMessage });
        return;
      }
      send(res, 401, { error: "INVALID_TOKEN", message: spec.invalidMessage });
      return;
    }
    if (typeof identity.sub !== "string" || identity.sub.length === 0 || identity.sub.length > 255) {
      send(res, 401, { error: "INVALID_TOKEN", message: spec.invalidMessage });
      return;
    }
    const emailFromToken = normalizeEmail(identity.email);
    const emailFromBody = spec.provider === "apple" ? normalizeEmail(body.email) : null;
    const email = validOrNull(emailFromToken) ?? validOrNull(emailFromBody);
    const name = spec.provider === "apple"
      ? readPersonName(body.fullName) ?? readPersonName(identity.name)
      : readPersonName(identity.name);
    const user = await store.upsertProviderUser({
      provider: spec.provider,
      subject: identity.sub,
      email,
      name,
      now: now(),
      emailPolicy: spec.emailPolicy,
    });
    send(res, 200, await openSession(user));
  }

  router.post("/forgot-password", wrap(logger, async (req, res) => {
    const body = readObject(req);
    const email = normalizeEmail(body.email);
    if (!email || !isValidEmail(email)) {
      send(res, 400, INVALID_EMAIL);
      return;
    }
    const token = createResetToken();
    const tokenHash = hashResetToken(token);
    const user = await store.findUserByEmail(email);
    if (user && user.provider === "email" && user.passwordHash && user.email) {
      const expiresAt = now() + resetTtlMs;
      await store.issuePasswordReset({
        userId: user.id,
        tokenHash,
        expiresAt,
        createdAt: now(),
      });
      try {
        await sendResetEmail(buildResetEmail({
          to: user.email,
          from: config.emailFrom,
          token,
          expiresAt,
          resetUrlBase: config.resetUrlBase,
        }));
      } catch {
        logger.error("[auth] Password reset email could not be sent.");
      }
    }
    send(res, 200, FORGOT_OK);
  }));

  router.post("/reset-password", wrap(logger, async (req, res) => {
    const body = readObject(req);
    const issue = passwordIssue(body.password);
    if (issue === "short") {
      send(res, 400, PASSWORD_TOO_SHORT);
      return;
    }
    if (issue === "long") {
      send(res, 400, PASSWORD_TOO_LONG);
      return;
    }
    const token = typeof body.token === "string" ? body.token : "";
    if (token.length < 20 || token.length > 512) {
      send(res, 400, INVALID_OR_EXPIRED_TOKEN);
      return;
    }
    const passwordHash = await hashPassword(body.password as string);
    const result = await store.resetPasswordWithToken({
      tokenHash: hashResetToken(token),
      passwordHash,
      now: now(),
    });
    if (result !== "ok") {
      send(res, 400, INVALID_OR_EXPIRED_TOKEN);
      return;
    }
    send(res, 200, RESET_OK);
  }));

  router.get("/me", wrap(logger, async (req, res) => {
    const user = await userFromRequest(req);
    if (!user) {
      send(res, 401, UNAUTHORIZED);
      return;
    }
    send(res, 200, { user: toPublicUser(user) });
  }));

  router.post("/logout", wrap(logger, async (req, res) => {
    const token = readBearer(req);
    if (token) {
      const claims = readSessionToken(token, config.tokenSecret);
      if (claims) await store.deleteSession(claims.sid);
    }
    res.status(204).end();
  }));

  return router;
}

function validOrNull(email: string | null): string | null {
  if (!email || !isValidEmail(email)) return null;
  return email;
}

function readObject(req: Request): Record<string, unknown> {
  if (req.body && typeof req.body === "object" && !Array.isArray(req.body)) {
    return req.body as Record<string, unknown>;
  }
  return {};
}

function readBearer(req: Request): string | null {
  const header = req.headers.authorization;
  if (typeof header !== "string") return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1] : null;
}

function send(res: Response, status: number, body: unknown): void {
  res.status(status).json(body);
}

function wrap(logger: AuthLogger, handler: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    handler(req, res).catch((err: unknown) => {
      if (res.headersSent) {
        next(err);
        return;
      }
      logger.error("[auth] Request failed.");
      res.status(500).json({ error: "INTERNAL", message: "Something went wrong." });
    });
  };
}
