# On your own computer or server, without Cloudflare

The same program and the same panel, on your own computer or server in the same home network as the robot. It can [talk to the robot directly](#directly-or-through-the-cloud); with an X20 Max it does so by itself. **It has to stay running**: while the computer is off or asleep, the panel does not open and no dry clean starts by itself. A home server or a Raspberry Pi 4 or 5 with a 64-bit system suits it better than a laptop (not tried on a Raspberry Pi yet).

If you run the program in two places, for example here and on Cloudflare, leave the automatic dry clean on in only one of them.

Install it [with Docker or Podman](#with-docker-or-podman) or [with Node.js only](#with-nodejs-only). Later: [update and removal](update.md) · [messages to your phone](alerts.md) · [sign-in with GitHub or Google](sign-in.md) · [what Claude and ChatGPT can call](tools.md)

## With Docker or Podman

Install [Docker](https://docs.docker.com/get-started/get-docker/) or [Podman](https://podman.io/docs/installation) (free). On Windows and macOS start it first: open Docker Desktop, or run `podman machine init` (once) and `podman machine start` (after each restart of the computer).

Get the project and go to its main folder, not to `worker`:

```sh
git clone https://github.com/vyblov/robovacuum-assistant-mcp.git
cd robovacuum-assistant-mcp
```

Put the time zone of your home into the second command ([list](https://en.wikipedia.org/wiki/List_of_tz_database_time_zones), column "TZ identifier") and run:

```sh
docker build --pull -t robovacuum-assistant .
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

## With Node.js only

You need [Git](https://git-scm.com/downloads) and [Node.js](https://nodejs.org/en/download) 22.19 or newer. On Windows, see [the note about PowerShell](../README.md#web-panel).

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

## Directly or through the cloud

At home the program can reach the robot in three ways:

| Way | What goes through Xiaomi's cloud | Command to choose it |
|---|---|---|
| Directly | only the map | `npm run connection -- --direct` |
| Directly, without the cloud | nothing. There is no map, usually no names of the rooms, and the login to your Xiaomi account is not kept | `npm run connection -- --direct-only` |
| Through the cloud | everything, as on Cloudflare | `npm run connection -- --cloud` |

The first `npm run login` chooses the first way if the robot is an X20 Max and answers. For a model that nobody has tried it chooses the cloud. A way that you have chosen stays after every later login with the same robot; "without the cloud" stays with another robot too. The QR code is needed for every way, at least once: only Xiaomi can give out the robot's key, the secret that the robot obeys in the home network.

`npm run connection` without anything else shows the way in use and tries the direct one; the robot does not move. With Docker, put `docker exec robovacuum-assistant` in front of these commands. A running program takes the change over by itself. What has been tried on a real robot is [here](limits.md#not-tested-on-a-real-robot-yet).

The names of the rooms come with the map. To keep them without the cloud, use the first way at the start, open the panel once, and then change to `--direct-only`: the names stay until the map is rebuilt. Or give names through Claude or ChatGPT (`name_room`); the panel cannot do that.

The program never changes the way on its own. If the robot does not answer directly, the panel says so. It may be back in a few minutes by itself. If not, look at this:

- **The network.** This computer has to be in the same home network as the robot, not in the guest Wi-Fi. A VPN on this computer may block the home network; allow local access in its settings.
- **The address.** If the robot gets a new address, the program looks for it in the same network by itself. To avoid that, give the robot a fixed address in your router. To tell the program the address: `npm run connection -- --ip 192.168.1.50`. Mi Home shows it in the robot's settings, under the network information.
- **The key.** After you reset the robot or connect it to Wi-Fi again, it has a new key: run `npm run login` again.
- **On a Mac** (macOS 15 or newer), if you use another app than Apple's own Terminal, for example iTerm, Visual Studio Code or Docker Desktop: allow it in System Settings, Privacy & Security, Local Network (not tried).

## From a phone, and from Claude

As set up above, only this computer can open the panel. Other devices need an https address that leads to `http://localhost:8787`. These ways have not been tried yet.

1. Get an address:
   - **Only your own devices:** [Tailscale Serve](https://tailscale.com/kb/1242/tailscale-serve). Install Tailscale on this computer and on the phone, then run `tailscale serve --bg 8787`.
   - **Claude and ChatGPT too:** they call the program from their own servers, so the address must be open to the internet. Without a domain of your own: [Tailscale Funnel](https://tailscale.com/kb/1223/funnel), `tailscale funnel --bg 8787`; the first time it opens a page where you allow it. With your own domain on Cloudflare: [Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/get-started/), with the service URL `http://localhost:8787`. Cloudflare's quick tunnels (`trycloudflare.com`) do not suit: they get a new address each time.
2. Stop the program and start it again with that address:
   - macOS, Linux: `PUBLIC_URL=https://your-address npm run local`
   - Windows, Command Prompt: `set "PUBLIC_URL=https://your-address"`, then `npm run local`
   - Windows, PowerShell: `$env:PUBLIC_URL="https://your-address"`, then `npm.cmd run local`
   - Docker: `docker rm -f robovacuum-assistant`, then the same `docker run` with `-e PUBLIC_URL=https://your-address` added. The data stays.
3. Open that address and sign in. For Claude or ChatGPT add the connector as in [step 8 of the setup on Cloudflare](cloudflare.md), with `https://your-address/mcp`.

Through a tunnel the program sees all visitors as one address. So a stranger who keeps trying passwords can hold up new sign-ins, yours too, until about a minute after they stop. Panels and apps that are already signed in keep working.
