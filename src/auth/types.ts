export type AuthProvider = "email" | "google" | "apple";

export interface AuthUser {
  id: string;
  email: string | null;
  provider: AuthProvider;
  /** OAuth `sub`. Null for email-password accounts. */
  providerSubject: string | null;
  passwordHash: string | null;
  name: string | null;
  createdAt: number;
}

export interface AuthSession {
  id: string;
  userId: string;
  expiresAt: number;
  createdAt: number;
}

export interface PasswordReset {
  id: string;
  userId: string;
  /** SHA-256 hex of the raw reset token. The raw token is never stored. */
  tokenHash: string;
  expiresAt: number;
  createdAt: number;
}

/** Shape returned by every authenticated auth endpoint. */
export interface PublicUser {
  id: string;
  email: string | null;
  provider: AuthProvider;
}

export function toPublicUser(user: AuthUser): PublicUser {
  return {
    id: user.id,
    email: user.email,
    provider: user.provider,
  };
}
