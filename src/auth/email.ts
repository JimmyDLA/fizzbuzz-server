import type { AuthConfig, AuthLogger } from "./config";
import { sendSmtpEmail } from "./smtp";
import { buildResetUrl } from "./tokens";

export interface ResetEmail {
  to: string;
  from: string | null;
  subject: string;
  text: string;
  resetUrl: string;
  /** Epoch milliseconds. */
  expiresAt: number;
  /** Raw token. Delivered only to the configured mail transport, never in an HTTP response. */
  token: string;
}

export function buildResetEmail(input: {
  to: string;
  from: string | null;
  token: string;
  expiresAt: number;
  resetUrlBase: string;
}): ResetEmail {
  const resetUrl = buildResetUrl(input.resetUrlBase, input.token);
  const linkLine = resetUrl
    ? `Reset your password: ${resetUrl}`
    : `Enter this reset code in the app: ${input.token}`;
  return {
    to: input.to,
    from: input.from,
    subject: "Reset your FizzBuzz password",
    text: [
      "We received a request to reset your FizzBuzz password.",
      "",
      linkLine,
      "",
      "This link expires in 1 hour. If you did not ask for a reset, you can ignore this email.",
      "",
    ].join("\n"),
    resetUrl,
    expiresAt: input.expiresAt,
    token: input.token,
  };
}

/**
 * Sends the reset message when a webhook and/or SMTP settings are present.
 * With neither configured, this is a no-op. Failures are logged and swallowed
 * so the HTTP handler can still return the generic success body.
 */
export async function deliverResetEmail(email: ResetEmail, config: AuthConfig, logger: AuthLogger): Promise<void> {
  const jobs: Promise<void>[] = [];
  if (config.webhookUrl) jobs.push(postWebhook(email, config));
  if (config.smtp) jobs.push(sendViaSmtp(email, config, logger));
  if (jobs.length === 0) return;
  const results = await Promise.allSettled(jobs);
  if (results.some((result) => result.status === "rejected")) {
    logger.error("[auth] Password reset email could not be sent.");
  }
}

async function postWebhook(email: ResetEmail, config: AuthConfig): Promise<void> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (config.webhookSecret) headers.authorization = `Bearer ${config.webhookSecret}`;
  const response = await fetch(config.webhookUrl as string, {
    method: "POST",
    headers,
    body: JSON.stringify({
      to: email.to,
      from: email.from,
      subject: email.subject,
      text: email.text,
      resetUrl: email.resetUrl,
      expiresAt: email.expiresAt,
      token: email.token,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Reset webhook failed (${response.status})`);
}

async function sendViaSmtp(email: ResetEmail, config: AuthConfig, logger: AuthLogger): Promise<void> {
  const smtp = config.smtp;
  if (!smtp) return;
  const from = smtp.from ?? email.from;
  if (!from) {
    logger.error("[auth] SMTP_HOST is set but SMTP_FROM and AUTH_EMAIL_FROM are empty.");
    return;
  }
  await sendSmtpEmail({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    user: smtp.user,
    pass: smtp.pass,
    from,
    to: email.to,
    subject: email.subject,
    text: email.text,
  });
}
