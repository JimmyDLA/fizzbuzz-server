import type { Request } from "express";
import {
  OnlineAuthError,
  extractOnlineAccessToken,
  verifyOnlineJoinAuth,
  type OnlineAuthDeps,
  type OnlineJoinAuth,
} from "./onlineAuth";

export interface OnlineHttpAuthDeps extends OnlineAuthDeps {
  verify?: (authorization: string | undefined) => Promise<OnlineJoinAuth>;
}

export async function verifyOnlineHttpRequest(
  req: Request,
  deps: OnlineHttpAuthDeps = {},
): Promise<OnlineJoinAuth> {
  const authorization = typeof req.headers.authorization === "string"
    ? req.headers.authorization
    : undefined;
  if (deps.verify) return deps.verify(authorization);

  const token = extractOnlineAccessToken({
    headers: { authorization },
  });
  return verifyOnlineJoinAuth(
    {
      token,
      headers: { authorization },
    },
    deps,
  );
}

export function httpAuthFailure(error: unknown): { status: number; body: { error: string; message: string } } {
  if (error instanceof OnlineAuthError) {
    return {
      status: error.status,
      body: { error: error.code, message: error.message },
    };
  }
  return {
    status: 401,
    body: { error: "AUTH_REQUIRED", message: "Please sign in again" },
  };
}
