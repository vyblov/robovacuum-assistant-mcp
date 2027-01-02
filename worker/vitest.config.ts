import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Tests run inside the local Workers runtime (Miniflare) with a local D1.
// Nothing touches Cloudflare or Xiaomi: the cloud is replaced by fakes.
export default defineConfig(async () => {
  const migrations = await readD1Migrations(path.resolve("migrations"));
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            OWNER_PASSWORD: "test-owner-password-1",
            // The placeholder 0 in wrangler.jsonc lets nobody in; the tests need an account that may.
            ALLOWED_GITHUB_ID: "1234567",
            ALLOWED_GITHUB_LOGIN: "octo-owner",
            GITHUB_CLIENT_ID: "test-client-id",
            GITHUB_CLIENT_SECRET: "test-client-secret",
            // Google sign-in is on in tests (they turn it off by changing env). The list has spaces,
            // capitals and an empty entry on purpose: it is trimmed, case-insensitive and skips blanks.
            GOOGLE_CLIENT_ID: "test-google-client.apps.googleusercontent.com",
            GOOGLE_CLIENT_SECRET: "test-google-secret",
            ALLOWED_GOOGLE_EMAILS: " Friend@Example.com , ,second@example.org",
            // The plugin loads worker/.dev.vars (or .env) like `wrangler dev`: never the real Xiaomi session, nor the owner's phone.
            XIAOMI_SESSION: "",
            ALERT_URL: "",
          },
        },
      }),
    ],
    test: {
      // local/server.test.ts runs in Node instead: npm run test:local.
      include: ["test/**/*.test.ts"],
      setupFiles: ["./test/apply-migrations.ts"],
      // A few tests go through many cron ticks; on a slow or busy computer they need more than the usual 5 seconds.
      testTimeout: 30_000,
    },
  };
});
