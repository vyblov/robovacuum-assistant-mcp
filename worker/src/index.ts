// The Worker: what answers at each address
//   /                        the web panel: static files from public/, then /login, /logout and /api/* (panel.ts)
//   /mcp                     MCP server for Claude and ChatGPT (OAuth: the owner's password, and
//                            optionally the owner's GitHub account or the allowed Google addresses)
//   /authorize               consent page with the password field and the GitHub and Google buttons that are on
//   /callback                GitHub's return; /callback/google is Google's (for the panel too: panel-session.ts)
//   /token, /register and /.well-known/* are served by OAuthProvider
//   cron every 5 minutes     watches the scheduled wet clean and starts a dry clean if it did not start
import OAuthProvider, { OAuthError } from "@cloudflare/workers-oauth-provider";
import { handleAuthorize, handleCallback, handleGoogleCallback, isAllowed, registrationAllowed } from "./auth.ts";
import { AUTH_DAILY_CAP, burstRefused } from "./limits.ts";
import { mcpApiHandler } from "./mcp.ts";
import { APP_NAME } from "./name.ts";
import { handlePanel, isPanelPath } from "./panel.ts";
import { finishSignIn, isPanelSignIn } from "./panel-session.ts";
import { clientFromEnv } from "./session.ts";
import { runTick, type TickReport } from "./watchdog.ts";

const pages: ExportedHandler<Cloudflare.Env> = {
  async fetch(request, env) {
    const url = new URL(request.url);
    const panel = isPanelSignIn(url);
    switch (url.pathname) {
      case "/authorize":
        return handleAuthorize(request, env);
      case "/callback":
        return panel ? finishSignIn(request, env, "github", Date.now()) : handleCallback(request, env);
      case "/callback/google":
        return panel ? finishSignIn(request, env, "google", Date.now()) : handleGoogleCallback(request, env);
      case "/":
        return new Response(`${APP_NAME}: OK\n`, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
      default:
        return new Response("Not found\n", { status: 404 });
    }
  },
};

// The protected-resource URL must be absolute, so the provider is built on the first request
// (the origin is the Worker's own address) and reused while the isolate lives.
let provider: OAuthProvider<Cloudflare.Env> | undefined;
let providerOrigin = "";

function oauth(origin: string): OAuthProvider<Cloudflare.Env> {
  if (!provider || providerOrigin !== origin) {
    provider = new OAuthProvider<Cloudflare.Env>({
      apiRoute: "/mcp",
      apiHandler: mcpApiHandler,
      defaultHandler: pages,
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/token",
      clientRegistrationEndpoint: "/register",
      scopesSupported: ["vacuum"],
      accessTokenTTL: 3600,
      // A sign-in lasts 30 days (the library's default refreshTokenTTL), and every refresh moves its
      // end to 30 days after that refresh. Without this the end stays fixed at 30 days after the first
      // sign-in, however often the connector is used. Grants made before this setting get the new end
      // at their next refresh.
      refreshTokenIdleTTL: 30 * 24 * 3600,
      // A new password, a removed address or a turned-off sign-in ends the connection for good: "invalid_grant"
      // also deletes it, and the app asks to connect again.
      tokenExchangeCallback: async ({ props, env }) => {
        if (!(await isAllowed(props, env))) throw new OAuthError("invalid_grant", { description: "This sign-in is no longer allowed. Connect again." });
      },
      resourceMetadata: { resource: `${origin}/mcp`, resource_name: APP_NAME },
      // Runs after the library's own 1 MiB body limit and before the client is written to KV.
      clientRegistrationCallback: ({ clientMetadata }) =>
        registrationAllowed(clientMetadata)
          ? undefined
          : { code: "invalid_redirect_uri", description: "Only Claude or ChatGPT can register.", status: 400 },
    });
    providerOrigin = origin;
  }
  return provider;
}

/** One watchdog run with the real cloud client. */
export function tick(env: Cloudflare.Env): Promise<TickReport> {
  const { client, seedError } = clientFromEnv(env);
  return runTick(env.DB, {
    client,
    seedError,
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    tz: env.TIMEZONE,
    // A cron run may wait: the robot can take up to ~90 s to wake from deep sleep.
    startTimeoutMs: 100_000,
    pollMs: 10_000,
  });
}

/**
 * POST /register and /authorize write to KV before anyone signs in, and the Free plan allows 1,000
 * KV writes a day for the whole account. Two guards keep enough writes for the hourly token refresh
 * of each connected app (Claude, ChatGPT): a burst limit per IP address (no binding in some tests:
 * no burst limit) and a daily cap for everyone together. A stranger can still use up the cap and
 * block new sign-ins until 00:00 UTC, but a connector that is already signed in keeps working.
 * /callback and /callback/google are not counted: they write only after a counted /authorize.
 */
async function authRequestRefused(request: Request, env: Cloudflare.Env, pathname: string): Promise<"burst" | "daily" | null> {
  if (await burstRefused(request, env, pathname)) return "burst";
  // One statement: counts the request, or changes nothing once the cap is reached.
  const day = new Date().toISOString().slice(0, 10);
  const row = await env.DB.prepare(
    "INSERT INTO auth_budget (day, n) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET n = n + 1 WHERE n < ? RETURNING n",
  )
    .bind(day, AUTH_DAILY_CAP)
    .first();
  return row === null ? "daily" : null;
}

function tooManyAuthRequests(kind: "burst" | "daily"): Response {
  const text =
    kind === "burst"
      ? "Too many requests. Try again in a minute.\n"
      : "Too many sign-in attempts today. New sign-ins reopen at 00:00 UTC. A connector that is already connected keeps working.\n";
  const now = Date.now();
  const retryAfter = kind === "burst" ? 60 : Math.max(60, Math.ceil((86_400_000 - (now % 86_400_000)) / 1000));
  return new Response(text, { status: 429, headers: { "Retry-After": String(retryAfter), "Content-Type": "text/plain; charset=utf-8" } });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (isPanelPath(url.pathname)) {
      const work = handlePanel(request, env);
      // A phone may close the page while a start is being checked: the work and its records are still finished.
      ctx.waitUntil(work.catch(() => {}));
      return work;
    }
    const writesKv = url.pathname === "/authorize" || (url.pathname === "/register" && request.method === "POST");
    const refused = writesKv ? await authRequestRefused(request, env, url.pathname) : null;
    if (refused) return tooManyAuthRequests(refused);
    return oauth(url.origin).fetch(request, env, ctx);
  },
  async scheduled(_controller, env, _ctx) {
    await tick(env);
  },
} satisfies ExportedHandler<Cloudflare.Env>;
