# RoboVacuum Assistant

[![Tests](https://github.com/vyblov/robovacuum-assistant-mcp/actions/workflows/tests.yml/badge.svg)](https://github.com/vyblov/robovacuum-assistant-mcp/actions/workflows/tests.yml)

**MCP server and web panel for the Xiaomi Robot Vacuum X20 Max.** (MCP is how Claude and ChatGPT connect to other programs.)

Tell Claude or ChatGPT to clean, by text or by voice, or use a web panel on your phone or computer. The program runs as a small Cloudflare Worker (a program on Cloudflare's servers), so nothing has to stay switched on at home. Without a Cloudflare account it runs [on your own computer or server](docs/home.md); there it talks to an X20 Max directly, in your home network, and needs Xiaomi's cloud only for the map.

It was written for one robot, the X20 Max, and used only with that one. 37 related Xiaomi models have [experimental support](docs/models.md): on paper they take the same commands, but nobody has tried them.

**Start here:** [try the demo](#web-panel) (no robot, no account) · [set up on Cloudflare](docs/cloudflare.md) · [set up on your own computer](docs/home.md)

> Unofficial. This project is not affiliated with, endorsed by or supported by Xiaomi. It reaches the robot in the same undocumented ways as some Home Assistant integrations and other open-source projects: through Xiaomi's cloud or in the home network. Xiaomi can change or block them at any time. Use it at your own risk. It is a program of its own, not a part of Home Assistant.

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

**On Windows**, for all commands here and in the pages of `docs`: use Command Prompt (`cmd`). In PowerShell, `npm` may stop with "running scripts is disabled on this system"; then type `npm.cmd` and `npx.cmd` instead of `npm` and `npx`.

**Without Git:** on the page of the project press Code, Download ZIP, unpack it and open a terminal in its folder `worker` (for Docker: in its main folder).

## What it does

- Starts a dry clean (vacuum only) or a wet clean (vacuum and mop) of the whole home or of named rooms, and checks that the robot really moved: a command is "accepted" before the robot does anything. Only one start runs at a time, and Stop cancels it.
- For one clean, it can change the suction, the water level and the number of passes, or ask the robot to leave the carpets alone. The previous settings go back afterwards; if the robot refuses, the history says so.
- Stops, pauses, resumes, docks and locates the robot. After stop, pause and dock it looks whether the robot obeyed, and says so if it did not. The dock can empty the dust bin, and wash or dry the mop.
- Shows what is left of the mop, brushes, filter and dust bag (and of the detergent, if the model counts it; the X20 Max has no place for detergent), and resets a counter after a replacement.
- **Dry clean instead of a missed wet clean.** Every 5 minutes the program looks at the robot. If a scheduled wet clean did not start (usually because the water tank is empty), it starts a dry clean of the whole home instead, once per scheduled clean, and later puts the cleaning mode back. For this it has to know your time zone and the times of your wet cleans. The switch in the panel turns it on and off at once. When you turn it on, it waits for the next scheduled clean: one whose time has already passed gets no dry clean.
- **Messages to your phone**, if you [set an address for them](docs/alerts.md): when the Xiaomi login has expired, when the dry clean did not start either, or when the robot has not been reached for an hour. Off at first.

## What has been tried

All cleans and commands with a real robot were tried with version 0.1.0 or before it. Since then, large parts of the code that starts, stops and decides were written anew. My own copy on Cloudflare has run that newer code since 2 January 2027 (commit 594db3e). So far it has only read the state and the rooms of the real robot and made its check every 5 minutes: no start, stop or dry clean has been tried with it yet. The repairs made after that commit were tried only with the simulated robot.

- **Through Xiaomi's cloud, on a real X20 Max:** a clean of one room started from the panel, the dry clean instead of a missed wet one, washing and drying the mop, reading and resetting the counters, reading the rooms and the map.
- **Directly in the home network, on a real X20 Max:** one dry clean of one room with pause, resume, stop and the way back to the dock, without the cloud.
- **Not yet, on Cloudflare:** the setup from zero with the password.
- **Not yet, at home:** a clean in the way that the login chooses (directly, with the map from the cloud); Docker with a robot; a Mac, a real Linux machine or a Raspberry Pi; an address from Tailscale or a tunnel.
- **Not yet, anywhere:** another water level or number of passes, leaving real carpets alone, the look whether the robot obeys a stop, a message to a real phone, and any other model.

The tests use a simulated robot. The full list, and the known limits: [docs/limits.md](docs/limits.md).

## Set up

In both places the robot has to be in the Mi Home app first.

| | On Cloudflare | On your own computer or server |
|---|---|---|
| You need | a Cloudflare account (the free plan is enough), Git, Node.js | a computer that stays on, in the same home network as the robot, Git, and Docker, Podman or Node.js |
| The way to the robot | through Xiaomi's cloud | directly or through Xiaomi's cloud |
| For your phone, Claude and ChatGPT | the program gets its own https address | you need an https address, for example from Tailscale (not tried yet) |
| Steps | [docs/cloudflare.md](docs/cloudflare.md) | [docs/home.md](docs/home.md) |

After that: [what Claude and ChatGPT can call](docs/tools.md) · [messages to your phone](docs/alerts.md) · [sign in with GitHub or Google](docs/sign-in.md) · [update and removal](docs/update.md)

If the panel sends you to the README, this is what to do. The commands run in the folder `worker`.

| The panel says | What to do |
|---|---|
| The Xiaomi login is not set up yet, or has expired | on Cloudflare `npm run login -- --upload`, [step 6](docs/cloudflare.md) of the setup; at home `npm run login` (Docker: `docker exec -it robovacuum-assistant npm run login`) |
| The robot does not answer to the saved key | at home `npm run login` again; [more about the key](docs/home.md#directly-or-through-the-cloud) |
| The time zone is not set, or does not exist | on Cloudflare set `TIMEZONE` as in [step 3](docs/cloudflare.md) of the setup, then `npm run deploy` |
| There is no password yet | `npm run password`, [step 5](docs/cloudflare.md) of the setup on Cloudflare |

## If you use Home Assistant

Look at these too:

- Home Assistant has had [its own MCP server](https://www.home-assistant.io/integrations/mcp_server/) since version 2025.2. Its page shows how to connect Claude and ChatGPT. Claude, and ChatGPT on the web, reach it only if your Home Assistant can be reached from the internet.
- Xiaomi supports [an official integration for Home Assistant](https://github.com/XiaoMi/ha_xiaomi_home). You sign in through Xiaomi's own page (OAuth), and you can take this access back later in the Mi Home app (Xiaomi calls it Xiaomi Home).

What they can do with a robot vacuum is not compared here.

## How it is built

```mermaid
flowchart TB
  ai["Claude, ChatGPT"]
  browser["Web panel<br/>in a browser"]
  login["Login script<br/>QR code, once"]
  subgraph program["The program"]
    mcp["mcp.ts<br/>tools"]
    panel["panel.ts<br/>requests of the panel"]
    timer(["Timer<br/>every 5 minutes"])
    actions["actions.ts, halt.ts<br/>shared commands, stop"]
    watchdog["watchdog.ts, start.ts, slot.ts<br/>starts, missed cleans,<br/>settings put back"]
    vacuum["vacuum.ts, session.ts<br/>commands of the robot,<br/>Xiaomi login"]
    db[("D1 database<br/>settings, history,<br/>encrypted login")]
  end
  direct["robot.ts<br/>only at home"]
  cloud["Xiaomi cloud"]
  robot["Robot and dock"]
  mihome["Mi Home app<br/>schedule, map"]
  phone["Your phone<br/>through ntfy or another address"]
  ai -->|"MCP, OAuth"| mcp
  browser -->|"HTTPS, cookie"| panel
  mcp --> actions
  panel --> actions
  timer --> watchdog
  timer -->|"alerts.ts, if you set it up:<br/>what needs you"| phone
  actions -->|"start"| watchdog
  actions -->|"other commands"| vacuum
  watchdog --> vacuum
  actions <--> db
  watchdog <--> db
  vacuum <-->|"the login"| db
  login -->|"on Cloudflare: a secret<br/>at home: a file"| vacuum
  vacuum <-->|"on Cloudflare: everything<br/>at home: the map"| cloud
  vacuum <-->|"at home:<br/>commands, status"| direct
  direct <-->|"home network"| robot
  cloud <--> robot
  mihome --> cloud
```

On Cloudflare every command goes through Xiaomi's cloud, because a program there cannot reach into your home network. At home the same code runs on [Miniflare](https://github.com/cloudflare/workers-sdk/tree/main/packages/miniflare), which Cloudflare makes for developing and testing Workers, and can talk to the robot itself. D1 is Cloudflare's database, OAuth the sign-in that Claude and ChatGPT use.

More: [docs/architecture.md](docs/architecture.md), with a diagram of a start and one of the automation, and the role of each file.

### Why it is built this way

- **A program of its own, not Home Assistant.** I wanted to tell Claude to clean, by text or by voice, and I was curious to build it myself.
- **Two places to run it.** It began on Cloudflare, because I did not want to keep a server running at home. There is nothing to look after there: the database, the timer and a secure address are all in one place, and I already knew it from other projects. The version for your own computer came later, so that people without a Cloudflare account can use the program too, and it does not depend on Cloudflare alone.
- **Each place reaches the robot in its own way.** Cloudflare is outside your home network, so it goes through Xiaomi's cloud. That works from anywhere, and nothing at home has to be opened to the internet. The price is that Xiaomi can change or block this access (see [Limits](docs/limits.md)). At home the program talks to an X20 Max directly and needs Xiaomi's cloud only for the map, or not at all. Commands go on working when Xiaomi's login expires. The robot itself stays connected to Xiaomi's cloud, for Mi Home.
- **The way to the robot never changes by itself.** If the program went over to the cloud when the robot does not answer at home, the same command could reach the robot twice, and you would not know what goes through Xiaomi.
- **One code for both places.** The tools, the panel and the rules are the same, so a mistake in them is fixed once. At home a small server does what Cloudflare does around them, and adds the direct line to the robot.
- **Rather nothing than a guess.** The robot accepts a command before it does anything, so the program looks whether it moves. It starts a dry clean by itself only when it can tell that the robot is on its dock and that the scheduled clean did not run. More of these choices: [docs/architecture.md](docs/architecture.md#choices-that-explain-the-code).

## Security

Whoever has the Xiaomi login has your whole Xiaomi account, not only the vacuum. What the program does to protect it, what it does not do, and how to report a vulnerability: [SECURITY.md](SECURITY.md). It also says how you hear of a fix.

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

The tests run in the local Workers runtime with a temporary database and a simulated robot, and send nothing to Xiaomi. `npm run test:page` runs the script of the panel without a browser. `npm run test:local` starts the program as it runs without Cloudflare; it uses `wrangler`, which sends usage statistics to Cloudflare unless `WRANGLER_SEND_METRICS=false` is set. GitHub runs all of them on every push to `main` and on every pull request, and also builds and starts the Docker image ([tests.yml](.github/workflows/tests.yml)). After changing `wrangler.jsonc`, run `npm run types`. `npm run models` rebuilds the model table (in [docs/models.md](docs/models.md) and in `src/models.generated.ts`) from the public specifications.

[CHANGELOG.md](CHANGELOG.md) says what changed for people who run the program.

## Credits

The protocols of the Xiaomi cloud and of the home network, and the map format, were learned from open-source projects, among them [Xiaomi Cloud Tokens Extractor](https://github.com/PiotrMachowski/Xiaomi-cloud-tokens-extractor), [hass-xiaomi-miot](https://github.com/al-one/hass-xiaomi-miot), [XiaomiGateway3](https://github.com/AlexxIT/XiaomiGateway3) and vacuum-map-parser-xiaomi.

## Licence

Copyright (C) 2026 Oleksandr Vyblov. Licensed under the GNU Affero General Public License, version 3 only ([AGPL-3.0-only](LICENSE)), without any warranty.

In short: you may use, change, share and even sell this program. If you pass on a copy, or let other people use your changed version over a network, you have to offer them its source code under the same licence and keep the copyright notice. Running it for yourself obliges you to nothing. The full text decides, not this summary.

The panel has a "Source code" link. If you run a changed version for other people, point the link in `worker/public/index.html` to your source.
