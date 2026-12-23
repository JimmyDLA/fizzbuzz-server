export const DEFAULT_SUPPORT_EMAIL = "support@fizzbuzz.app";

export function resolveSupportEmail(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.SUPPORT_EMAIL?.trim();
  return configured || DEFAULT_SUPPORT_EMAIL;
}

export function renderPrivacyPolicyHtml(env: NodeJS.ProcessEnv = process.env): string {
  const supportEmail = escapeHtml(resolveSupportEmail(env));
  return renderPage({
    title: "FizzBuzz Online Privacy Policy",
    heading: "Privacy Policy",
    body: `
      <p>This policy describes how FizzBuzz Online handles account and gameplay data. FizzBuzz Online uses Google, Apple, and email accounts. There is no guest mode.</p>

      <h2>Sign-in data</h2>
      <p>When you create or sign in to an account we collect:</p>
      <ul>
        <li>Your name, as provided by Google, Apple, or your email signup</li>
        <li>Your email address</li>
        <li>The Apple or Google provider ID issued through Supabase Auth</li>
      </ul>
      <p>Authentication is handled by Supabase Auth. We do not store your Google or Apple password.</p>

      <h2>Profile and online play</h2>
      <p>We store your display name, online match stats, and match history so you and the players you faced can see results. Match history is shared with the other players in that match.</p>

      <h2>Reports and blocks</h2>
      <p>If you report or block another player, we store that report or block so moderators can review it and matchmaking can keep blocked players apart. Report notes are optional and limited in length.</p>

      <h2>What we do not collect</h2>
      <p>FizzBuzz Online does not collect voice, video, or free-text chat.</p>

      <h2>Data retention</h2>
      <p>Account data is deleted when you delete your account. Shared match history stays available to the other players in those matches, with your user id removed and your name shown as “Deleted player”. Reports you sent, blocks, friendships, stats, and your profile are deleted with the account.</p>

      <h2>Account deletion</h2>
      <p>You can delete your account in the app from <strong>Settings → Delete Account</strong>. You can also request deletion without the app by emailing <a href="mailto:${supportEmail}">${supportEmail}</a>. See the <a href="/account-deletion">account deletion</a> page for both paths.</p>

      <h2>Contact</h2>
      <p>Questions about this policy: <a href="mailto:${supportEmail}">${supportEmail}</a>.</p>
    `,
  });
}

export function renderAccountDeletionHtml(env: NodeJS.ProcessEnv = process.env): string {
  const supportEmail = escapeHtml(resolveSupportEmail(env));
  return renderPage({
    title: "Delete your FizzBuzz Online account",
    heading: "Account deletion",
    body: `
      <p>You can delete your FizzBuzz Online account at any time. Deletion removes your sign-in account and the data tied to it.</p>

      <h2>Delete your account in the app</h2>
      <ol>
        <li>Open FizzBuzz Online and sign in with Google, Apple, or email.</li>
        <li>Open <strong>Settings</strong>.</li>
        <li>Choose <strong>Delete Account</strong> and confirm.</li>
      </ol>
      <p>The app calls the server, signs you out of any active online match, and deletes the account.</p>

      <h2>Request deletion without the app</h2>
      <p>If you cannot open the app, email <a href="mailto:${supportEmail}">${supportEmail}</a> from the address on the account, or include the email, Google, or Apple account you used to sign in. We will delete the account after we confirm the request.</p>

      <h2>What deletion does</h2>
      <ul>
        <li>Deletes your sign-in data (name, email, and Apple or Google provider ID held by Supabase Auth)</li>
        <li>Deletes your display name, profile, online match stats, reports you sent, blocks, and friendships</li>
        <li>Anonymizes shared match history: your user id is removed and your name is shown as “Deleted player” so other players keep their match results</li>
        <li>Revokes Sign in with Apple tokens when Apple revocation is configured</li>
      </ul>
      <p>FizzBuzz Online does not collect voice, video, or free-text chat, so there is no chat history to delete.</p>

      <h2>Privacy</h2>
      <p>See the <a href="/privacy">Privacy Policy</a> for the full list of data we collect and how long we keep it.</p>
    `,
  });
}

function renderPage(input: { title: string; heading: string; body: string }): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(input.title)}</title>
  <style>
    :root { color-scheme: light; }
    body {
      margin: 0;
      font-family: system-ui, -apple-system, Segoe UI, sans-serif;
      line-height: 1.55;
      color: #1f2933;
      background: #f7f4ea;
    }
    main {
      max-width: 42rem;
      margin: 0 auto;
      padding: 1.5rem 1.25rem 3rem;
    }
    h1 { font-size: 1.75rem; margin: 0 0 1rem; }
    h2 { font-size: 1.15rem; margin: 1.75rem 0 0.5rem; }
    p, li { font-size: 1rem; }
    a { color: #9a3412; }
    .card {
      background: #fff;
      border-radius: 12px;
      padding: 1.25rem 1.25rem 1.5rem;
      box-shadow: 0 1px 3px rgba(31, 41, 51, 0.08);
    }
  </style>
</head>
<body>
  <main>
    <article class="card">
      <h1>${escapeHtml(input.heading)}</h1>
      ${input.body}
    </article>
  </main>
</body>
</html>
`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
