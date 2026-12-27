import type { Request, Response } from "express";
import {
  extractOnlineAccessToken,
  verifyOnlineJwtUserId,
  type OnlineAuthDeps,
} from "./onlineAuth";
import { httpAuthFailure, type OnlineHttpAuthDeps } from "./onlineHttpAuth";
import { kickOnlineUserForAccountDeletion, type AccountKickDeps } from "./accountKick";
import { revokeAppleRefreshToken, type AppleRevokeDeps } from "./appleRevoke";
import {
  AccountDeletionStoreError,
  resolveAccountDeletionStore,
  type AccountDeletionStoreDeps,
} from "./accountDeletionStore";

export interface AccountHttpDeps
  extends AccountDeletionStoreDeps, OnlineHttpAuthDeps, AccountKickDeps, AppleRevokeDeps {
  verifyUserId?: (authorization: string | undefined) => Promise<string>;
}

export async function handleDeleteAccount(
  req: Request,
  res: Response,
  deps: AccountHttpDeps = {},
): Promise<void> {
  const userId = await authenticateAccountDeletion(req, res, deps);
  if (!userId) return;

  const body = (req.body ?? {}) as {
    appleRefreshToken?: unknown;
    userId?: unknown;
  };
  const appleRefreshToken = typeof body.appleRefreshToken === "string"
    ? body.appleRefreshToken
    : undefined;

  try {
    await kickOnlineUserForAccountDeletion(userId, deps);
    const appleRevoked = await revokeAppleRefreshToken(appleRefreshToken, deps);
    const store = resolveAccountDeletionStore(deps);
    await store.anonymizeMatchHistory(userId);
    await store.deleteOwnedRows(userId);
    await store.deleteAuthUser(userId);
    res.status(200).json({ deleted: true, appleRevoked });
  } catch (error) {
    if (error instanceof AccountDeletionStoreError) {
      res.status(error.status).json({ error: error.code, message: error.message });
      return;
    }
    res.status(503).json({
      error: "ACCOUNT_DELETE_FAILED",
      message: "Could not delete that account",
    });
  }
}

async function authenticateAccountDeletion(
  req: Request,
  res: Response,
  deps: AccountHttpDeps,
): Promise<string | null> {
  try {
    const authorization = typeof req.headers.authorization === "string"
      ? req.headers.authorization
      : undefined;
    if (deps.verifyUserId) return await deps.verifyUserId(authorization);
    if (deps.verify) {
      const auth = await deps.verify(authorization);
      return auth.userId;
    }
    const token = extractOnlineAccessToken({
      headers: { authorization },
    });
    return await verifyOnlineJwtUserId(
      { token, headers: { authorization } },
      authDeps(deps),
    );
  } catch (error) {
    const failure = httpAuthFailure(error);
    res.status(failure.status === 403 ? 401 : failure.status).json(
      failure.status === 403
        ? { error: "AUTH_REQUIRED", message: "Please sign in again" }
        : failure.body,
    );
    return null;
  }
}

function authDeps(deps: AccountHttpDeps): OnlineAuthDeps {
  return {
    env: deps.env,
    jwks: deps.jwks,
    fetchImpl: deps.fetchImpl,
    now: deps.now,
  };
}
