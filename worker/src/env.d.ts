import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

// Secrets are set with `wrangler secret put` and are not in wrangler.jsonc,
// so `wrangler types` cannot see them. OAUTH_PROVIDER is added by OAuthProvider at runtime.
declare global {
  namespace Cloudflare {
    interface Env {
      /** "home": started by local/server.ts, not in the cloud. */
      RUNS_AT?: string;
      /** JSON written by scripts/xiaomi-login.ts (the first Xiaomi session). */
      XIAOMI_SESSION?: string;
      /** Only at home, when the program talks to the robot directly: the way to local/robot.ts, and which robot it is. */
      ROBOT?: { fetch: typeof fetch };
      HOME_ROBOT?: string;
      /** The owner's password for the panel and for connecting Claude or ChatGPT (`npm run password`). */
      OWNER_PASSWORD?: string;
      /** GitHub sign-in, off unless both are set and ALLOWED_GITHUB_ID is not 0. */
      GITHUB_CLIENT_ID?: string;
      GITHUB_CLIENT_SECRET?: string;
      /**
       * Google sign-in, off unless all three are set. ALLOWED_GOOGLE_EMAILS is a comma-separated list
       * of addresses (private, so a secret too, never in wrangler.jsonc).
       */
      GOOGLE_CLIENT_ID?: string;
      GOOGLE_CLIENT_SECRET?: string;
      ALLOWED_GOOGLE_EMAILS?: string;
      /** Messages to the owner's phone, off unless it is set: a web address that takes plain text by POST (alerts.ts). A secret. */
      ALERT_URL?: string;
      /** "uk": these messages in Ukrainian. Anything else, or nothing: in English. */
      ALERT_LANGUAGE?: string;
      OAUTH_PROVIDER: OAuthHelpers;
    }
  }
}

export {};
