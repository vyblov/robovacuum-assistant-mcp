# RoboVacuum Assistant

[![Tests](https://github.com/vyblov/robovacuum-assistant-mcp/actions/workflows/tests.yml/badge.svg)](https://github.com/vyblov/robovacuum-assistant-mcp/actions/workflows/tests.yml)

**MCP server and web panel for Xiaomi robot vacuums.** (MCP is how Claude and ChatGPT connect to other programs.)

Control a Xiaomi Robot Vacuum X20 Max from Claude or ChatGPT, by text or by voice, or from a web panel on your phone or computer. 37 related Xiaomi models are [expected to work too](#supported-models), but nobody has tried them yet. It runs as a small Cloudflare Worker (a program on Cloudflare's servers), so nothing has to stay switched on at home. Without a Cloudflare account it runs [on your own computer or server](#without-cloudflare); there it talks to an X20 Max directly, in your home network, and needs Xiaomi's cloud only for the map (the untested models use the cloud until you choose [the direct way](#directly-or-through-the-cloud)).

**Start here:** [try the demo](#web-panel) (no robot, no account) · [set up on Cloudflare](#setup-from-zero) · [set up on your own computer](#without-cloudflare)

> Unofficial. This project is not affiliated with, endorsed by or supported by Xiaomi. It reaches the robot in the same undocumented ways as Home Assistant integrations and other open-source projects: through Xiaomi's cloud or in the home network. Xiaomi can change or block them at any time. Use it at your own risk. It is a program of its own, not a part of Home Assistant.

Made by Oleksandr Vyblov. The architecture and [the decisions](#why-it-is-built-this-way) are mine; the code was written with [Claude Code](https://claude.com/claude-code).

## Web panel

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/panel-dark.png">
  <img src="docs/panel-light.png" alt="Three screens of the panel on a phone: the robot vacuums the living room and the map shows its way; a new wet clean of the kitchen and the hall is chosen on the map; the settings of the dry clean instead of a missed wet one.">
</picture>

The panel is a web page of your own program, for a phone or a computer; it opens with the owner's password. It shows the robot, starts and stops cleans, runs the dock, shows the wear of the parts, and has the settings of the automation. Its map shows the rooms, the dock, the robot and the way it has driven, so you can see where it got stuck; tap one or more rooms to clean only those. While the robot drives, the map is read again every 20 seconds. The panel is in English and Ukrainian; the history and the details of an error are in English only.

**Demo.** To look at the panel without a robot or any account, you need [Git](https://git-scm.com/downloads) and [Node.js](https://nodejs.org/en/download) 22.19 or newer:

```sh
git clone https://github.com/vyblov/robovacuum-assistant-mcp.git
cd robovacuum-assistant-mcp/worker
npm ci
npm run demo
```

Open the address it prints. The password is `demo-demo-demo-demo`. To see a robot that is cleaning, open `http://localhost:8787/demo?status=4` and go back to the panel. More states are listed at the top of `demo/worker.ts`. If port 8787 is taken: `npm run demo -- --port 8788`.

The robot is simulated, and nothing is sent to Xiaomi. Cloudflare's tool `wrangler`, which runs the demo, checks for updates and sends its own usage statistics to Cloudflare; it sends no statistics if you set the environment variable `WRANGLER_SEND_METRICS=false`.

**On Windows**, for all commands in this file: use Command Prompt (`cmd`). In PowerShell, `npm` may stop with "running scripts is disabled on this system"; then type `npm.cmd` and `npx.cmd` instead of `npm` and `npx`.

**Without Git:** on the page of the project press Code, Download ZIP, unpack it and open a terminal in its folder `worker` (for Docker: in its main folder).

## What it does

- Starts a dry clean (vacuum only) or a wet clean (vacuum and mop) of the whole home or of named rooms, and checks that the robot really moved: a command is "accepted" before the robot does anything. Only one start runs at a time, and Stop cancels it.
- For one clean, it can change the suction, the water level and the number of passes, or ask the robot to leave the carpets alone. The previous settings go back afterwards; if the robot refuses, the history says so.
- Stops, pauses, resumes, docks and locates the robot. The dock can empty the dust bin, and wash or dry the mop.
- Shows what is left of the mop, brushes, filter and dust bag (and of the detergent, if the model counts it; the X20 Max has no place for detergent), and resets a counter after a replacement.
- **Dry clean instead of a missed wet clean.** Every 5 minutes the program looks at the robot. If a scheduled wet clean did not start (usually because the water tank is empty), it starts a dry clean of the whole home instead, once per scheduled clean, and later puts the cleaning mode back. For this it has to know your time zone and the times of your wet cleans. The switch in the panel turns it on and off at once. When you turn it on, it waits for the next scheduled clean: one whose time has already passed gets no dry clean.

## Setup from zero

This is the way with Cloudflare. You need the robot in the Mi Home app, a Cloudflare account (the free plan is enough), [Git](https://git-scm.com/downloads) and [Node.js](https://nodejs.org/en/download) 22.19 or newer. On Windows, see [the note about PowerShell](#web-panel). What has not been tried is listed [below](#not-tested-on-a-real-robot-yet).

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
4. Create the tables. Answer yes; both files get a green check mark:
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

## Without Cloudflare

The same program and the same panel, on your own computer or server in the same home network as the robot. It can [talk to the robot directly](#directly-or-through-the-cloud); with an X20 Max it does so by itself. **It has to stay running**: while the computer is off or asleep, the panel does not open and no dry clean starts by itself. A home server or a Raspberry Pi 4 or 5 with a 64-bit system suits it better than a laptop (not tried on a Raspberry Pi yet).

If you run the program in two places, for example here and on Cloudflare, leave the automatic dry clean on in only one of them.

### With Docker or Podman

Install [Docker](https://docs.docker.com/get-started/get-docker/) or [Podman](https://podman.io/docs/installation) (free). On Windows and macOS start it first: open Docker Desktop, or run `podman machine init` (once) and `podman machine start` (after each restart of the computer).

Get the project and go to its main folder, not to `worker`:

```sh
git clone https://github.com/vyblov/robovacuum-assistant-mcp.git
cd robovacuum-assistant-mcp
```

Put the time zone of your home into the second command ([list](https://en.wikipedia.org/wiki/List_of_tz_database_time_zones), column "TZ identifier") and run:

```sh
docker build -t robovacuum-assistant .
docker run -d --name robovacuum-assistant --init --restart unless-stopped -p 127.0.0.1:8787:8787 -e TIMEZONE=Europe/Berlin -v robovacuum-assistant-data:/data robovacuum-assistant
docker logs robovacuum-assistant
docker exec -it robovacuum-assistant npm run login
```

With Podman, write `podman` instead of `docker`, and `--restart always` instead of `--restart unless-stopped`.

The third command shows the password of the panel; if it shows nothing yet, repeat it after a few seconds. The last one signs in to Xiaomi: it prints a link to a QR code; open it, scan the code with Mi Home and confirm. Then it says [which way](#directly-or-through-the-cloud) to the robot the program will use. Open <http://localhost:8787>.

- **Several robots.** If the login lists more than one supported robot, choose yours and scan a new code: `docker exec -it robovacuum-assistant npm run login -- --did <id>`.
- **Port 8787 is taken.** Change only the first number: `-p 127.0.0.1:8788:8787`.
- **After a restart of the computer.** Docker starts the program again by itself once Docker runs. With Podman on Windows and macOS run `podman machine start` and `podman start robovacuum-assistant`. With Podman on Linux, run this once (not tried yet): `systemctl --user enable podman-restart.service` and `loginctl enable-linger`.
- **A new password:** `docker exec robovacuum-assistant npm run local:password`. The first password also stays in the log of the container.

`compose.yaml` does the same for Docker Compose, with the same data. So far only the automatic check on GitHub starts it, without a robot. Copy `.env.example` to `.env`, put your time zone there and run `docker compose up -d` instead of `docker run`.

### With Node.js only

You need [Git](https://git-scm.com/downloads) and [Node.js](https://nodejs.org/en/download) 22.19 or newer. On Windows, see [the note about PowerShell](#web-panel).

```sh
git clone https://github.com/vyblov/robovacuum-assistant-mcp.git
cd robovacuum-assistant-mcp/worker
npm ci
npm run login
npm run local
```

`npm run login` opens a picture with a QR code; scan it with Mi Home ("+", Scan) and confirm. On a computer without a screen, open the link it prints. Then it says [which way](#directly-or-through-the-cloud) to the robot the program will use. If it lists more than one supported robot, choose yours and scan a new code: `npm run login -- --did <id>`.

`npm run local` shows the password at the first start; `npm run local:password` makes a new one. Wait for the line `RoboVacuum Assistant: http://localhost:8787` and open that address. Leave the window open; Ctrl+C stops the program. The warnings about `cf` and `CIMD` are harmless; do not follow their advice.

The same line shows the time zone and where it comes from. If it is not the one of your home, stop the program, set the environment variable `TIMEZONE`, for example to `Europe/Berlin`, and start it again. The program remembers this time zone; to change it, set `TIMEZONE` again.

If the start ends with `EADDRINUSE`, the port is taken: set `PORT`, for example to `8788`. How to set a variable is shown below for `PUBLIC_URL`. A variable set that way lasts only for that window or that one command, and the program remembers only `TIMEZONE`: set the others, such as `PORT` and `PUBLIC_URL`, before every start. To set one for good, run `setx PORT 8788` on Windows and open a new window; on macOS or Linux add the line `export PORT=8788` to `~/.zshrc` or `~/.bashrc`.

`npm run local` builds the program with Cloudflare's tool `wrangler`, which checks for updates and sends its own usage statistics to Cloudflare; it sends no statistics if you set the environment variable `WRANGLER_SEND_METRICS=false`.

The password, the login, the time zone you gave and the database are in the folder `.secrets`, next to `worker`.

### Directly or through the cloud

At home the program can reach the robot in three ways:

| Way | What goes through Xiaomi's cloud | Command to choose it |
|---|---|---|
| Directly | only the map | `npm run connection -- --direct` |
| Directly, without the cloud | nothing. There is no map, usually no names of the rooms, and the login to your Xiaomi account is not kept | `npm run connection -- --direct-only` |
| Through the cloud | everything, as on Cloudflare | `npm run connection -- --cloud` |

The first `npm run login` chooses the first way if the robot is an X20 Max and answers. For a model that nobody has tried it chooses the cloud. A way that you have chosen stays after every later login with the same robot; "without the cloud" stays with another robot too. The QR code is needed for every way, at least once: only Xiaomi can give out the robot's key, the secret that the robot obeys in the home network.

`npm run connection` without anything else shows the way in use and tries the direct one; the robot does not move. With Docker, put `docker exec robovacuum-assistant` in front of these commands. A running program takes the change over by itself. What has been tried on a real robot is [below](#not-tested-on-a-real-robot-yet).

The names of the rooms come with the map. To keep them without the cloud, use the first way at the start, open the panel once, and then change to `--direct-only`: the names stay until the map is rebuilt. Or give names through Claude or ChatGPT (`name_room`); the panel cannot do that.

The program never changes the way on its own. If the robot does not answer directly, the panel says so. It may be back in a few minutes by itself. If not, look at this:

- **The network.** This computer has to be in the same home network as the robot, not in the guest Wi-Fi. A VPN on this computer may block the home network; allow local access in its settings.
- **The address.** If the robot gets a new address, the program looks for it in the same network by itself. To avoid that, give the robot a fixed address in your router. To tell the program the address: `npm run connection -- --ip 192.168.1.50`. Mi Home shows it in the robot's settings, under the network information.
- **The key.** After you reset the robot or connect it to Wi-Fi again, it has a new key: run `npm run login` again.
- **On a Mac** (macOS 15 or newer), if you use another app than Apple's own Terminal, for example iTerm, Visual Studio Code or Docker Desktop: allow it in System Settings, Privacy & Security, Local Network (not tried).

### From a phone, and from Claude

As set up above, only this computer can open the panel. Other devices need an https address that leads to `http://localhost:8787`. These ways have not been tried yet.

1. Get an address:
   - **Only your own devices:** [Tailscale Serve](https://tailscale.com/kb/1242/tailscale-serve). Install Tailscale on this computer and on the phone, then run `tailscale serve --bg 8787`.
   - **Claude and ChatGPT too:** they call the program from their own servers, so the address must be open to the internet. Without a domain of your own: [Tailscale Funnel](https://tailscale.com/kb/1223/funnel), `tailscale funnel --bg 8787`; the first time it opens a page where you allow it. With your own domain on Cloudflare: [Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/get-started/), with the service URL `http://localhost:8787`. Cloudflare's quick tunnels (`trycloudflare.com`) do not suit: they get a new address each time.
2. Stop the program and start it again with that address:
   - macOS, Linux: `PUBLIC_URL=https://your-address npm run local`
   - Windows, Command Prompt: `set "PUBLIC_URL=https://your-address"`, then `npm run local`
   - Windows, PowerShell: `$env:PUBLIC_URL="https://your-address"`, then `npm.cmd run local`
   - Docker: `docker rm -f robovacuum-assistant`, then the same `docker run` with `-e PUBLIC_URL=https://your-address` added. The data stays.
3. Open that address and sign in. For Claude or ChatGPT add the connector as in step 8 of the setup, with `https://your-address/mcp`.

Through a tunnel the program sees all visitors as one address. So a stranger who keeps trying passwords can hold up new sign-ins, yours too, until about a minute after they stop. Panels and apps that are already signed in keep working.

## Update and removal

**Update on Cloudflare**, in the folder `worker`. The two `stash` commands keep your settings in `wrangler.jsonc`:

```sh
git stash
git pull
git stash pop
npm ci
npm run db:migrate:remote
npm run deploy
```

If `git stash pop` says CONFLICT, open `wrangler.jsonc`. The part between `<<<<<<<` and `=======` is the new one, the part below it is yours. Put your two ids, `TIMEZONE` and the `ALLOWED_` values into the new part. Then delete your old part and the three lines that start with `<<<<<<<`, `=======` and `>>>>>>>`. Then run `git reset` and `git stash drop`, and go on with `npm ci`.

**Update with Node.js only:** stop the program, then run `git pull`, `npm ci` and `npm run local`. If you use `PORT`, `PUBLIC_URL` or another variable, set it again before the last command; the program remembers only `TIMEZONE`.

**Update with Docker**, in the main folder: `git pull`, the same `docker build`, `docker rm -f robovacuum-assistant`, and the same `docker run`. The data stays in the volume `robovacuum-assistant-data`.

If you came without Git, download the new ZIP. Copy your folder `.secrets` into the new folder, and your two ids and settings into the new `wrangler.jsonc`.

**Remove from Cloudflare**, in the folder `worker`. This deletes the history and the settings too, and cannot be undone:

```sh
npx wrangler delete
npx wrangler d1 delete robovacuum-assistant-db
npx wrangler kv namespace delete --binding OAUTH_KV
```

**Remove from Docker**, with all data: `docker rm -f robovacuum-assistant` and `docker volume rm robovacuum-assistant-data`.

In every case, also remove the connector in Claude or ChatGPT, and delete the folder of the project with `.secrets` in it.

## Optional ways to sign in

The password is enough. GitHub and Google are two more ways to open the panel and to connect Claude or ChatGPT.

Without Cloudflare: use your `PUBLIC_URL` instead of the workers.dev address, and give the same names and values as environment variables instead of `wrangler.jsonc` and `wrangler secret put` (Docker: `-e NAME=value` for each; Compose: in the file `.env`).

### Sign-in with GitHub

This is for your own GitHub account.

1. Create a GitHub OAuth App on <https://github.com/settings/applications/new>. Homepage URL: `https://robovacuum-assistant.<subdomain>.workers.dev`. Authorization callback URL: `https://robovacuum-assistant.<subdomain>.workers.dev/callback`.
2. In `wrangler.jsonc`, set `ALLOWED_GITHUB_ID` (the number in `id` on `https://api.github.com/users/<your login>`) and `ALLOWED_GITHUB_LOGIN`, then run `npm run deploy`.
3. Store `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`: `npx wrangler secret put GITHUB_CLIENT_ID` asks for the value; then the same for the other one.

### Sign-in with Google

This lets other people in your home open the panel and connect Claude or ChatGPT without knowing the password.

1. Create a project on <https://console.cloud.google.com/projectcreate> and set up the consent screen on <https://console.cloud.google.com/auth/overview> (audience External).
2. On <https://console.cloud.google.com/auth/audience>, leave the status Testing and add the allowed addresses as test users.
3. On <https://console.cloud.google.com/auth/clients>, create a client of type Web application with the redirect URI `https://robovacuum-assistant.<subdomain>.workers.dev/callback/google`.
4. Store three secrets with `npx wrangler secret put`: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `ALLOWED_GOOGLE_EMAILS` (comma-separated). Google sign-in stays off until all three are set.

## Tools

What Claude and ChatGPT can call:

| Tool | What it does |
|---|---|
| `vacuum_status` | model and its support level, robot state, battery, faults, automation settings, Xiaomi login state, latest events |
| `start_cleaning` | `mode`: `dry`, `wet`, `mop_only`, `dry_then_wet`. Optional, for this clean only: `rooms`, `suction`, `carpets: avoid`, `water` (not with `dry`), `passes` (1 to 3) |
| `vacuum_command` | `stop`, `pause`, `resume`, `dock`, `locate`, `empty_dust`, `wash_mop`, `stop_wash`, `dry_mop`, `stop_dry`. Dock commands are sent only when the robot's state fits |
| `vacuum_consumables` | what is left of each part, in percent and hours. A value the robot does not report is shown as unknown |
| `reset_consumable` | resets one counter after a replacement. The old value cannot be brought back |
| `list_rooms`, `name_room` | the robot's rooms, and names for voice commands |
| `set_auto_dry` | times and days of the scheduled wet cleans, and when to start a dry clean instead |
| `vacuum_history` | what the Worker did, the faults it saw, and how each scheduled clean went |

With `carpets: avoid`, the Worker sets both carpet properties of the specification (2.21 and 2.73; `d102cn` has only the first) and reads them back. If the old values cannot be read, or the robot refuses the setting or does not show it, the clean does not start. Whether the robot then really goes around a carpet is untested on a real carpet.

The tools answer in English, and the program asks Claude and ChatGPT to speak your language. Rooms keep the names they have in Mi Home, in any language (without the cloud: [see above](#directly-or-through-the-cloud)).

## Security notes

Found a vulnerability? [SECURITY.md](SECURITY.md) says how to report it privately.

- Anyone who can use the connector or the panel can control the vacuum. The password gets in, and, if you turned them on, the GitHub account with the id in `ALLOWED_GITHUB_ID` and the Google addresses in `ALLOWED_GOOGLE_EMAILS`. This is checked on every request: after you remove an address, change the password or turn a sign-in off, the app has to connect again.
- `npm run password` makes a new password of 24 random characters. It signs out every panel opened with the password and disconnects every app connected with the old one. A password shorter than 16 characters does not work at all.
- The panel's session lasts 30 days from the last use. "Sign out" only removes it from that browser, and a copied cookie would go on working; to end the sessions on every device, make a new password (for sessions opened with GitHub or Google: a new client secret). An address taken off `ALLOWED_GOOGLE_EMAILS` loses its sessions at once.
- Only Claude and ChatGPT can register as OAuth clients (OAuth is the sign-in that they use).
- `XIAOMI_SESSION` gives access to your whole Xiaomi account, not only to the vacuum. Treat it and the folder `.secrets` like a password. If it leaks, a new password of the panel does not help: change the password of your Xiaomi account, then sign in again with a new QR code. Nobody has checked yet that this ends the old login. In the database the session is kept encrypted (AES-GCM); the key is in the Worker secret and in the copy in `.secrets`.
- Without Cloudflare, the password, the Xiaomi login, the robot's key and the database are files in the data folder or volume, not encrypted by this program. With `--direct-only` the Xiaomi login is not among them. Whoever has the key and is in your home network can control the robot without any password. If the key leaks, connect the robot to Wi-Fi again in Mi Home, which gives it a new key, and run `npm run login`. A login made for Cloudflare does not contain the key. The program answers only to `localhost` and to `PUBLIC_URL`.
- The connector's sign-in pages accept about 10 requests a minute from one address to each page, and at most 50 a day in total, because they write to the storage before anyone has signed in. A stranger can use up the 50; then a new app cannot be connected until 00:00 UTC. The panel and the apps already connected keep working. The panel's sign-in accepts about 10 tries a minute from one address.
- Each connected app refreshes its token about once an hour, which makes about 48 KV writes a day per connection (KV is Cloudflare's key-value storage). The free plan allows 1,000 a day.

## Limits

- Xiaomi has no official API for this. The login may expire: the panel and `vacuum_status` then ask for a new QR login (step 6; without Cloudflare: `npm run login`). A program that talks to the robot directly loses only the map, and the names of new rooms, until then. An update of the robot's firmware could close the direct way.
- While the robot is out of your home Wi-Fi, no command reaches it, not even "Stop": press the button on the robot. The program says that the command did not get through, and does not send it again later. For a quarter of an hour after a clean, an X20 Max on its dock kept dropping out of the network, once for almost 8 minutes; why is not known. The program puts the mode back once the robot is there again.
- After a login with another robot, the program drops the state and the room names it saved about the old one; the history stays for up to 90 days. Confirm the times of your wet cleans again (in the panel: check them and press Save; or with `set_auto_dry`); until then there is no automatic dry clean.
- Room ids change when the map is rebuilt. Names given with `name_room` must then be given again.
- The fault table is not complete: nobody has published one for the X20 Max. Unknown codes are shown as numbers and logged.

## Not tested on a real robot yet

Nothing at all was tried on the 37 untested models. On the X20 Max, these work through Xiaomi's cloud: the dry clean instead of a missed wet one, with the mode put back afterwards, washing and drying the mop, stopping both, and reading and resetting the counters. The following was not tried. The numbers for these come from the specification. The tests use a simulated robot.

- The web panel: with a real X20 Max, through Xiaomi's cloud, it showed the robot, and a clean of one room started from the panel went to the right room. Its other commands were sent only to the simulated robot. Not tried on an iPhone or a Mac.
- Running without Cloudflare: tried only on Windows, with Node.js and with Podman. Through Xiaomi's cloud, with Node.js, it read the state, the rooms and the map of a real X20 Max, and renewed the login by itself. Not tried: Docker itself with a robot (the automatic check on GitHub only builds and starts it), Mac, Linux on a real machine, Raspberry Pi, tunnels.
- The direct way, which the login chooses for an X20 Max at home. After such a login the program, with Node.js, read the state, the rooms and the map of a real X20 Max. Set to work without the cloud (`--direct-only`), the program started a dry clean of one room on a real X20 Max, paused it, went on with it, stopped it, sent the robot to the dock and then put the mode back. With Podman it has only read the robot. The sound was tried with a small test script that uses the same protocol. Not tried directly: a clean while the map comes from the cloud, all other commands, every other model, and a robot that is cut off from the internet.
- The message that the robot cleans in another mode than asked: tried only with the simulated robot.
- `water` and `passes`, especially for rooms with their own settings in Mi Home.
- `carpets: avoid`: untested on a real carpet. It is not known whether the robot really goes around it, which of the two properties it obeys, and whether that works in vacuum-only mode.
- A mop wash started by hand shortly after the time of a scheduled clean: the program may take it for that clean.
- A stop while the dock washes the mop before a clean: it is not known what the robot reports then, so the program may misjudge whether that clean ran. If you stop it with the robot's button or in Mi Home, the program may not notice and may start it again within 20 minutes; a stop through the program is always known.
- A full tank of dirty water: it is not known which status the robot shows then.
- A start given while the robot drives home: it is not known whether the robot takes it. The program repeats it when the dock is free.
- How long the robot still reports its old status after a stop.
- Whether switching the general mode to dry is enough for rooms with their own settings in Mi Home.

The setup on Cloudflare as described here, from zero and with the password, has not been done on a real account yet. My own copy, with nearly the same code, runs there and signs in with GitHub. The commands of step 2 and the removal commands were tried only with a stand-in for Cloudflare.

## Supported models

The login script (step 6 of the setup) reads the model code of your robot and prints it. There are three levels:

| Level | Models | What happens |
|---|---|---|
| Verified | Xiaomi Robot Vacuum X20 Max, `xiaomi.vacuum.d109gl` | written for and used with a real robot |
| Expected to work, untested | the models in the table below | only the functions in that model's specification are on, and the program says that the model is untested |
| Not supported | every other model and brand | the program says so and sends nothing to the robot |

The untested models have the same command numbers as the X20 Max in the [public MIoT specifications](https://miot-spec.org/miot-spec-v2/instances?status=all). That is a comparison on paper: nobody has tried them. The specification may also list a function that the robot or its dock does not have. If you own one, please report how it went with the "Model report" form under Issues.

All codes start with `xiaomi.vacuum.`. Names come from the product pages on [home.miot-spec.com](https://home.miot-spec.com/spec/xiaomi.vacuum.d109gl); an empty name means that the page has none. "preview" and "debug" specifications may still change.

<!-- models:start (written by `npm run models`) -->
| Code | Name | Specification | Left out: not in its specification |
|---|---|---|---|
| `c107` | 米家全能扫拖机器人M30 Pro | released |  |
| `d101` | 米家扫拖机器人 H40 | released | empty dust, dust bag counter, detergent counter |
| `d102cn` |  | debug | dust bag counter |
| `d102ev` | 米家全能扫拖机器人 M30 | released |  |
| `d102gl` | Xiaomi Robot Vacuum X20 Pro | released |  |
| `d105` |  | debug |  |
| `d110cn` |  | debug |  |
| `e101gb` | Xiaomi Robot Vacuum S40C | released | stop dry |
| `ov21cn` | 米家扫拖机器人 5 Pro | released |  |
| `ov21gl` | Xiaomi Robot Vacuum 5 Pro | released |  |
| `ov31cn` | 米家扫拖机器人 M40 S | released |  |
| `ov31gl` | Xiaomi Robot Vacuum 5 | released |  |
| `ov42cn` | 米家扫拖机器人 5C | released |  |
| `ov42gl` | Xiaomi Robot Vacuum H50 Pro | released |  |
| `ov43gb` | Xiaomi Robot Vacuum H50 | released |  |
| `ov51gl` | Xiaomi Robot Vacuum H40 | released |  |
| `ov71gl` | Xiaomi Robot Vacuum S40 Pro | released | dry mop, dust bag counter, detergent counter |
| `ov81cn` | 米家扫拖机器人 4 | released | 3 passes, empty dust, wash mop, stop wash, dry mop, stop dry, dust bag counter, detergent counter |
| `ov81gl` | Xiaomi Robot Vacuum S40 | released |  |
| `pv11cn` | 米家扫拖机器人 6 Max | released | mop only |
| `pv11gl` | Xiaomi Robot Vacuum 6 Max | released | mop only |
| `pv21cn` | 米家扫拖机器人 6 Pro | released | mop only, mop counter |
| `pv21gl` | Xiaomi Robot Vacuum 6 Pro | released | mop only, mop counter |
| `pv31cn` | 米家扫拖机器人 5 | released |  |
| `pv32cn` | 米家扫拖机器人 6 | released | mop only, wash mop, mop counter, detergent counter |
| `pv32gl` | Xiaomi Robot Vacuum 6 | released | mop only, wash mop, mop counter, detergent counter |
| `pv51gl` | Xiaomi Robot Vacuum S60+ | released | wash mop, stop wash, dry mop, stop dry, detergent counter |
| `pv81gl` | Xiaomi Robot Vacuum S60 | released | empty dust, wash mop, stop wash, dry mop, stop dry, dust bag counter, detergent counter |
| `qv12cn` | 米家扫拖机器人 7 Max | released | mop only, 3 passes, dust bag hours |
| `qv12gl` |  | released | mop only, 3 passes, dust bag hours, detergent counter |
| `qv22cn` |  | preview | mop only, 3 passes, dust bag hours |
| `qv32cn` |  | preview | mop only, 3 passes, mop counter, dust bag hours, detergent counter |
| `qv32gl` |  | preview | mop only, 3 passes, mop counter, dust bag hours, detergent counter |
| `qv41cn` | 米家扫拖机器人 7C | released | mop only, wash mop, mop counter, detergent counter |
| `qv41gl` |  | released | mop only, wash mop, mop counter, detergent counter |
| `qv42gl` |  | released | mop counter, detergent counter |
| `qv71gl` |  | released | dry mop, dust bag counter, detergent counter |
<!-- models:end -->

What to know about an untested model:

- **Fault codes** were not compared. "No water" may have another code there, and the automation depends on it.
- **Rooms.** The formats of the room list and the map were not compared. If a room cannot be recognised for sure, cleaning by room is refused, not guessed. You can name the rooms yourself with `name_room`.
- **Unknown statuses.** Some models have statuses that the X20 Max does not have. In such a status the program does not start a clean, does not change the settings, and does not assume that the robot is free or on the dock.
- **Missing statuses.** Five models (`qv12cn`, `qv12gl`, `qv22cn`, `qv32cn`, `qv32gl`) have no error or mopping status: the program cannot see there that the robot is stuck or in the wrong mode.
- **Sleep.** `d102cn`, `qv32cn` and `qv32gl` have a "sleeping" status. A clean you ask for is still sent then, but dock commands are not, and a robot that is asleep at the time of a scheduled clean, or falls asleep after it, gets no automatic dry clean.

The table is built from the specifications with `npm run models` and stored in the repository, so the program never downloads it.

## Architecture

```mermaid
flowchart TB
  ai["Claude, ChatGPT"]
  browser["Web panel<br/>in a browser"]
  login["Login script<br/>QR code, once"]
  subgraph program["The program"]
    mcp["mcp.ts<br/>tools"]
    panel["panel.ts<br/>requests of the panel"]
    timer(["Timer<br/>every 5 minutes"])
    actions["actions.ts<br/>shared commands"]
    watchdog["watchdog.ts<br/>starts, missed cleans,<br/>settings put back"]
    vacuum["vacuum.ts, session.ts<br/>commands of the robot,<br/>Xiaomi login"]
    db[("D1 database<br/>settings, history,<br/>encrypted login")]
  end
  direct["robot.ts<br/>only at home"]
  cloud["Xiaomi cloud"]
  robot["Robot and dock"]
  mihome["Mi Home app<br/>schedule, map"]
  ai -->|"MCP, OAuth"| mcp
  browser -->|"HTTPS, cookie"| panel
  mcp --> actions
  panel --> actions
  timer --> watchdog
  actions -->|"start"| watchdog
  actions -->|"other commands"| vacuum
  watchdog --> vacuum
  watchdog <--> db
  login -->|"on Cloudflare: a secret<br/>at home: a file"| vacuum
  vacuum <-->|"on Cloudflare: everything<br/>at home: the map"| cloud
  vacuum <-->|"at home:<br/>commands, status"| direct
  direct <-->|"home network"| robot
  cloud <--> robot
  mihome --> cloud
```

The program is a Cloudflare Worker, or the same code on your own computer. On Cloudflare every command and every status goes through the Xiaomi cloud, because a program there cannot reach into your home network. At home the program can talk to the robot itself, and then only the map comes from the cloud; [other ways](#directly-or-through-the-cloud) can be chosen.

MCP (Model Context Protocol) is the way Claude and ChatGPT call outside tools, OAuth their sign-in. D1 is Cloudflare's database, cron its timer. A Worker secret is a value that Cloudflare stores encrypted and does not show again.

| File in `worker/src` | Role |
|---|---|
| `index.ts` | entry point: HTTP routes, OAuth provider, cron |
| `name.ts` | the name of the program |
| `auth.ts` | sign-in for Claude and ChatGPT: password, GitHub or Google, and who is allowed in |
| `password.ts` | the owner's password |
| `panel-session.ts` | the panel's session, and signing in to it with GitHub or Google |
| `mcp.ts` | the tools that Claude and ChatGPT see |
| `panel.ts` | what the web panel calls; the page itself is in `worker/public` |
| `actions.ts` | the commands shared by the tools and the panel |
| `limits.ts` | the limit of requests from one address |
| `models.ts`, `models.generated.ts` | supported models and what each of them lacks |
| `vacuum.ts` | property and action numbers, starting a clean, dock commands, consumables |
| `watchdog.ts` | the cron job: missed cleans, repeated starts, putting settings back |
| `schedule.ts`, `time.ts` | settings of the automation, local time |
| `rooms.ts`, `map.ts` | the robot's map: room names, and the picture that `worker/public/map.js` draws in the panel |
| `session.ts` | the way to the robot, directly or through the cloud; keeping and renewing the Xiaomi login |
| `xiaomi.ts` | Xiaomi's cloud: QR login, request signing and encryption |
| `store.ts` | D1 tables: settings, events, observations, decisions |

`worker/local/server.ts` runs the same Worker without Cloudflare. It uses [workerd](https://github.com/cloudflare/workerd), Cloudflare's open-source runtime, and keeps the database in a folder. `worker/local/robot.ts` is its line to the robot. It is outside the Worker, because a Worker cannot send the kind of messages (UDP) that the robot understands. The robot's key stays in this part and does not get into the Worker. `worker/scripts/connection.ts` changes the way to the robot.

### Why it is built this way

- **A program of its own, not Home Assistant.** I wanted to tell Claude to clean, by text or by voice, and I was curious to build it myself.
- **Two places to run it.** It began on Cloudflare, because I did not want to keep a server running at home. There is nothing to look after there: the database, the timer and a secure address are all in one place, and I already knew it from other projects. The version for your own computer came later, so that people without a Cloudflare account can use the program too, and it does not depend on Cloudflare alone.
- **Each place reaches the robot in its own way.** Cloudflare is outside your home network, so it goes through Xiaomi's cloud. That works from anywhere, and nothing at home has to be opened to the internet. The price is that Xiaomi can change or block this access (see [Limits](#limits)). At home the program talks to an X20 Max directly and needs Xiaomi's cloud only for the map, or not at all. Commands go on working when Xiaomi's login expires. The robot itself stays connected to Xiaomi's cloud, for Mi Home.
- **The way to the robot never changes by itself.** If the program went over to the cloud when the robot does not answer at home, the same command could reach the robot twice, and you would not know what goes through Xiaomi.
- **One code for both places.** Only the last step to the robot differs, so a mistake is fixed once.

### How a start works

A command is accepted before the robot has done anything, so the program looks at the robot until it moves.

```mermaid
sequenceDiagram
  actor You
  participant App as Claude or panel
  participant P as Program
  participant X as Robot, directly or<br/>through the Xiaomi cloud
  You->>App: Vacuum the kitchen
  App->>P: start: dry, kitchen
  Note over P: Marks the start in the database,<br/>only one runs at a time
  P->>X: state and rooms?
  X-->>P: on the dock, kitchen found
  Note over P: Saves the settings it will change
  P->>X: settings and start
  X-->>P: accepted
  loop every 5 seconds, for up to 25 seconds
    P->>X: has it moved?
    X-->>P: status
  end
  alt it moved
    P-->>App: started
  else not yet
    P-->>App: accepted, not moving yet
    Note over P: The timer looks again later
  else you say stop meanwhile
    App->>P: stop
    Note over P: Removes the mark,<br/>so nothing more is sent
    P->>X: stop
    P-->>App: the start was cancelled
  end
```

### How the automation decides

It starts a dry clean only when it can tell that the robot stayed on the dock. In every other case it does nothing and writes the reason into the history. It decides within 3 hours after the time of the clean: if the program does not run then, cannot reach the robot, or you turned the automation on only after that time, the history may say nothing about that clean.

```mermaid
flowchart TD
  tick["Every 5 minutes:<br/>read the robot, save its status"] --> due{"Was a wet clean due<br/>10 minutes ago or more?"}
  due -->|"no"| rest["Do nothing"]
  due -->|"yes"| moved{"What did the robot do<br/>since that time?"}
  moved -->|"it cleaned"| fine["Write: the robot was cleaning<br/>at about that time,<br/>so no dry clean"]
  moved -->|"not clear"| later["Look again in 5 minutes.<br/>After 3 hours: do nothing,<br/>write why"]
  moved -->|"stayed on the dock"| free{"Can it go now?<br/>Quiet hours,<br/>times confirmed"}
  free -->|"no"| later
  free -->|"yes"| dry["Switch to vacuum only, start,<br/>check that it moved"]
  dry --> back["After the clean:<br/>put the mode back"]
```

With a battery below 20 % the program first waits for the charge, but at the last check of the 3 hours it starts anyway.

If you stop or pause the robot, or send it to the dock, through the program at or after the time of a scheduled clean, no dry clean starts instead of that clean. This holds even if your command was meant for another clean. A stop with the robot's own button or in Mi Home counts too, but only if the program could notice it.

### Choices that explain the code

- The Worker prefers doing nothing to guessing. It starts the replacement dry clean only when its history shows that the robot stayed on the dock, or, after a gap in the history, when the robot reports no water and the area of its last job has not changed. A robot that stands idle counts as docked only if the history shows that it was on the dock.
- The X20 Max has no water level sensor that the program could read. "No water" is recognised by fault codes, mainly 210030. 23 of the 37 other models list such a sensor (property 2.98); the program does not use it yet.
- The format of the robot's own schedule is undocumented, so you tell the Worker once when your wet cleans are scheduled (`set_auto_dry`, or the panel). The times are in the zone `TIMEZONE`.
- A setting is changed only if its old value could be read, because otherwise it could not be put back.

## Development

```sh
cd worker
npm ci
npm run typecheck
npm run lint
npm test
npm run test:page
npm run test:local
```

The tests run in the local Workers runtime with a temporary database and a simulated robot, and send nothing to Xiaomi. `npm run test:page` runs the script of the panel without a browser. `npm run test:local` starts the program as it runs without Cloudflare; it uses `wrangler`, which sends usage statistics to Cloudflare unless `WRANGLER_SEND_METRICS=false` is set. GitHub runs all of them on every push to `main` and on every pull request, and also builds and starts the Docker image ([tests.yml](.github/workflows/tests.yml)). After changing `wrangler.jsonc`, run `npm run types`. `npm run models` rebuilds the model table (here and in `src/models.generated.ts`) from the public specifications.

## Credits

The protocols of the Xiaomi cloud and of the home network, and the map format, were learned from open-source projects, among them [Xiaomi Cloud Tokens Extractor](https://github.com/PiotrMachowski/Xiaomi-cloud-tokens-extractor), [hass-xiaomi-miot](https://github.com/al-one/hass-xiaomi-miot), [XiaomiGateway3](https://github.com/AlexxIT/XiaomiGateway3) and vacuum-map-parser-xiaomi.

## Licence

Copyright (C) 2026 Oleksandr Vyblov. Licensed under the GNU Affero General Public License, version 3 only ([AGPL-3.0-only](LICENSE)), without any warranty.

In short: you may use, change, share and even sell this program. If you pass on a copy, or let other people use your changed version over a network, you have to offer them its source code under the same licence and keep the copyright notice. Running it for yourself obliges you to nothing. The full text decides, not this summary.

The panel has a "Source code" link. If you run a changed version for other people, point the link in `worker/public/index.html` to your source.
