// The Worker: what answers at each address
//   /                        the web panel: static files from public/, then /login, /logout and /api/* (panel.ts)
//   /mcp                     MCP server for Claude and ChatGPT (OAuth: the owner's password, and
//                            optionally the owner's GitHub account or the allowed Google addresses)
//   /authorize               consent page with the password field and the GitHub and Google buttons that are on
//   /callback                GitHub's return; /callback/google is Google's (for the panel too: panel-session.ts)
//   /token, /register and /.well-known/* are served by OAuthProvider
//   cron every 5 minutes     watches the scheduled wet clean and starts a dry clean if it did not start; then tells the
//                            owner's phone what needs the owner (alerts.ts), if an address for that is set
import { env as workerEnv } from "cloudflare:workers";
import OAuthProvider, { OAuthError } from "@cloudflare/workers-oauth-provider";
import { alertAddress, sendAlerts } from "./alerts.ts";
import { handleAuthorize, handleCallback, handleGoogleCallback, isAllowed, registrationAllowed } from "./auth.ts";
import { burstRefused, DAILY_CAP_TEXT, dailyCapReached, tooMany, untilTomorrowS } from "./limits.ts";
import { mcpApiHandler } from "./mcp.ts";
import { APP_NAME } from "./name.ts";
import { handlePanel, isPanelPath } from "./panel.ts";
import { finishSignIn, isPanelSignIn } from "./panel-session.ts";
import { clientFromEnv } from "./session.ts";
import { deleteSetting } from "./store.ts";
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
      // Runs after the library's own checks (1 MiB at most) and just before the client is written to KV. The library
      // passes no env here. When the count fails, it answers 500 and writes nothing.
      clientRegistrationCallback: async ({ clientMetadata }) => {
        if (!registrationAllowed(clientMetadata)) return { code: "invalid_redirect_uri", description: "Only Claude or ChatGPT can register.", status: 400 };
        if (await dailyCapReached(workerEnv.DB)) return { code: "temporarily_unavailable", description: DAILY_CAP_TEXT, status: 429 };
      },
      // The library's own log line, and with a 5xx also the cause, which the library leaves out: a database that could
      // not count. The only 429 is the one above, and its Retry-After can be set only here.
      onError: ({ status, code, description, headers, internal }) => {
        // Some descriptions repeat what the visitor sent: no line breaks, no control codes of a terminal, and not without end.
        const line = `OAuth error response: ${status} ${code} - ${description}`.replace(/\p{Cc}+/gu, " ").slice(0, 300);
        if (status >= 500) console.error(line, internal.detail);
        else console.warn(line);
        if (status === 429) return Response.json({ error: code, error_description: description }, { status, headers: { ...headers, "Retry-After": String(untilTomorrowS()) } });
      },
    });
    providerOrigin = origin;
  }
  return provider;
}

/** What went wrong the last time, or nothing. Kept only while this copy of the Worker lives: a new one says it again. */
const lastProblem = { check: "", alerts: "" };

/**
 * Says in the log that something by the timer did not work, once per problem: on Cloudflare such a run counts as a success.
 * Not an error that is thrown, which would hide the words. The numbers in them do not count: "the next try is in about 7 min" is no news.
 */
function logProblem(part: keyof typeof lastProblem, what: string, why: string | null): void {
  const problem = (why ?? "").replace(/\d+/g, "0");
  if (problem && problem !== lastProblem[part]) console.error(`${what}: ${why}`);
  lastProblem[part] = problem;
}

/** Returns what keeps the messages from the owner's phone, or null. */
async function alertOwner(env: Cloudflare.Env, report: TickReport): Promise<string | null> {
  if (!env.ALERT_URL) {
    await deleteSetting(env.DB, "alerts"); // what happens while there is no address is no news when it is set again
    return null;
  }
  const to = alertAddress(env.ALERT_URL, env.RUNS_AT === "home");
  return "problem" in to ? to.problem : sendAlerts(env.DB, to.url, env.ALERT_LANGUAGE, report, Date.now(), (input, init) => fetch(input, init));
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

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (isPanelPath(url.pathname)) {
      const work = handlePanel(request, env);
      // A phone may close the page while a start is being checked: the work and its records are still finished.
      ctx.waitUntil(work.catch(() => {}));
      return work;
    }
    // The limit per address. The one for everyone together is asked just before something is written (dailyCapReached).
    // /callback and /callback/google are not counted: they write only after a counted /authorize.
    const signingIn = url.pathname === "/authorize" || (url.pathname === "/register" && request.method === "POST");
    if (signingIn && (await burstRefused(request, env, url.pathname))) return tooMany("Too many requests. Try again in a minute.", 60);
    // A copy: the library leaves its helpers in the object it is given, and those of one address do not fit another.
    return oauth(url.origin).fetch(request, { ...env }, ctx);
  },
  async scheduled(_controller, env, _ctx) {
    const report = await tick(env);
    logProblem("check", "The check did not work", report.ok ? null : (report.error ?? "unknown"));
    // The words of an error are left out here: nobody knows whether the address is in them.
    logProblem("alerts", "No message to the phone", await alertOwner(env, report).catch(() => "an error in the program or its database"));
  },
} satisfies ExportedHandler<Cloudflare.Env>;
