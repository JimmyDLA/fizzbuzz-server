# Delete your FizzBuzz Online account

You can delete your FizzBuzz Online account at any time. Deletion removes your sign-in account and the data tied to it.

## Delete your account in the app

1. Open FizzBuzz Online and sign in with Google, Apple, or email.
2. Open **Settings**.
3. Choose **Delete Account** and confirm.

The app calls `DELETE /api/account`, signs you out of any active online match, and deletes the account.

## Request deletion without the app

If you cannot open the app, email support (`SUPPORT_EMAIL`, default `support@fizzbuzz.app`) from the address on the account, or include the email, Google, or Apple account you used to sign in. We will delete the account after we confirm the request.

The public HTML page is served at `GET /account-deletion`.

## What deletion does

- Deletes your sign-in data (name, email, and Apple or Google provider ID held by Supabase Auth)
- Deletes your display name, profile, online match stats, reports you sent, blocks, and friendships
- Anonymizes shared match history: your user id is removed and your name is shown as “Deleted player” so other players keep their match results
- Revokes Sign in with Apple tokens when Apple revocation is configured

FizzBuzz Online does not collect voice, video, or free-text chat, so there is no chat history to delete.

## Privacy

See [privacy policy](./privacy-policy.md) for the full list of data we collect and how long we keep it.
