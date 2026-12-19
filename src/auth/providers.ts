import { createJwksVerifier, type IdTokenVerifier } from "./jwtVerify";

export const GOOGLE_ISSUERS = ["accounts.google.com", "https://accounts.google.com"] as const;
export const APPLE_ISSUERS = ["https://appleid.apple.com"] as const;

export const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
export const APPLE_JWKS_URL = "https://appleid.apple.com/auth/keys";

export function createGoogleVerifier(deps?: { fetchImpl?: typeof fetch; now?: () => number }): IdTokenVerifier {
  const verifier = createJwksVerifier({
    jwksUrl: GOOGLE_JWKS_URL,
    fetchImpl: deps?.fetchImpl,
    now: deps?.now,
  });
  return (token, options) => verifier.verify(token, options);
}

export function createAppleVerifier(deps?: { fetchImpl?: typeof fetch; now?: () => number }): IdTokenVerifier {
  const verifier = createJwksVerifier({
    jwksUrl: APPLE_JWKS_URL,
    fetchImpl: deps?.fetchImpl,
    now: deps?.now,
  });
  return (token, options) => verifier.verify(token, options);
}
