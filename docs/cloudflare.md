# Set up on Cloudflare

You need the robot in the Mi Home app, a Cloudflare account (the free plan is enough), [Git](https://git-scm.com/downloads) and [Node.js](https://nodejs.org/en/download) 22.19 or newer. On Windows, see [the note about PowerShell](../README.md#web-panel). What has not been tried is listed [here](limits.md#not-tested-on-a-real-robot-yet).

1. Get the project, install its packages and sign in to Cloudflare. The last command opens a browser; allow the access there. All later commands run in the same folder, `worker`:
   ```sh
   git clone https://github.com/vyblov/robovacuum-assistant-mcp.git
   cd robovacuum-assistant-mcp/worker
   npm ci
   npx wrangler login
   ```
2. Create the database and the key-value storage. The commands write the two ids into `wrangler.jsonc` themselves:
   ```sh
   npx wrangler d1 create robovacuum-assistant-db --binding DB
   npx wrangler kv namespace create robovacuum-assistant-oauth --binding OAUTH_KV
   ```
3. Open `wrangler.jsonc` in a text editor. The two ids must no longer be zeros. Set `TIMEZONE` to the time zone of your home, for example `"Europe/Berlin"` ([list](https://en.wikipedia.org/wiki/List_of_tz_database_time_zones), column "TZ identifier"). While it is empty or wrong, the panel says so and no dry clean starts by itself.
4. Create the tables. Answer yes; every file in the list gets a green check mark:
   ```sh
   npm run db:migrate:remote
   ```
5. Deploy the Worker and make the owner's password:
   ```sh
   npm run deploy
   npm run password
   ```
   If the first command asks to register a workers.dev subdomain, answer yes and choose a name. At the end it prints your address, `https://robovacuum-assistant.<subdomain>.workers.dev`. The second command shows the password once; save it in your password manager. The warnings about `cf` and `CIMD` are harmless; do not follow their advice.
6. Sign in to Xiaomi on a computer in your home network:
   ```sh
   npm run login -- --upload
   ```
   A picture with a QR code opens; scan it with Mi Home ("+", Scan) and confirm. The script does not ask for your Xiaomi password. It asks every Xiaomi server region for your robot. If there are several supported robots, or if a region does not answer, it prints the command that chooses your robot: `npm run login -- --upload --did <id>`. Run it and scan a new code.
   A copy of the login stays in the folder `.secrets`, next to `worker`. Git ignores it.
7. Open your address and sign in with the password. The panel shows the robot and its battery. On an iPhone or Android phone you can add the page to the home screen.
8. Add the connector with the address `https://robovacuum-assistant.<subdomain>.workers.dev/mcp`:
   - Claude: <https://claude.ai/customize/connectors>, "+ Add", Add custom connector, then Connect. The Free plan allows one custom connector. In a Team or Enterprise organisation an owner adds it first.
   - ChatGPT (website only): <https://chatgpt.com/plugins>, "+", Add custom MCP server, authentication OAuth, then accept the warning and press Create as a plugin. OpenAI's [help page](https://help.openai.com/en/articles/12584461) names only the Business, Enterprise and Edu plans, so first check that you see "Add custom MCP server". ChatGPT normally asks you to confirm a command.

   The page that opens asks for the same password.
9. Set the times of your wet cleans from Mi Home in the panel, or tell Claude, for example "my wet clean runs every day at 10:00".

Later: [update and removal](update.md) · [messages to your phone](alerts.md) · [sign-in with GitHub or Google](sign-in.md) · [what Claude and ChatGPT can call](tools.md)
