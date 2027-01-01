# Optional ways to sign in

The password is enough. GitHub and Google are two more ways to open the panel and to connect Claude or ChatGPT. The commands run in the folder `worker`.

Without Cloudflare: use your `PUBLIC_URL` instead of the workers.dev address, and give the same names and values as environment variables instead of `wrangler.jsonc` and `wrangler secret put` (Docker: `-e NAME=value` for each; Compose: in the file `.env`).

## Sign-in with GitHub

This is for your own GitHub account.

1. Create a GitHub OAuth App on <https://github.com/settings/applications/new>. Homepage URL: `https://robovacuum-assistant.<subdomain>.workers.dev`. Authorization callback URL: `https://robovacuum-assistant.<subdomain>.workers.dev/callback`.
2. In `wrangler.jsonc`, set `ALLOWED_GITHUB_ID` (the number in `id` on `https://api.github.com/users/<your login>`) and `ALLOWED_GITHUB_LOGIN`, then run `npm run deploy`.
3. Store `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`: `npx wrangler secret put GITHUB_CLIENT_ID` asks for the value; then the same for the other one.

## Sign-in with Google

This lets other people in your home open the panel and connect Claude or ChatGPT without knowing the password.

1. Create a project on <https://console.cloud.google.com/projectcreate> and set up the consent screen on <https://console.cloud.google.com/auth/overview> (audience External).
2. On <https://console.cloud.google.com/auth/audience>, leave the status Testing and add the allowed addresses as test users.
3. On <https://console.cloud.google.com/auth/clients>, create a client of type Web application with the redirect URI `https://robovacuum-assistant.<subdomain>.workers.dev/callback/google`.
4. Store three secrets with `npx wrangler secret put`: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `ALLOWED_GOOGLE_EMAILS` (comma-separated). Google sign-in stays off until all three are set.
