# Architecture

A diagram of the parts, and the reasons for the design, are in the [README](../README.md#how-it-is-built).

The program is a Cloudflare Worker, or the same code on your own computer. On Cloudflare every command and every status goes through the Xiaomi cloud, because a program there cannot reach into your home network. At home the program can talk to the robot itself, and then only the map comes from the cloud; [other ways](home.md#directly-or-through-the-cloud) can be chosen.

MCP (Model Context Protocol) is the way Claude and ChatGPT call outside tools, OAuth their sign-in. D1 is Cloudflare's database, cron its timer. A Worker secret is a value that Cloudflare stores encrypted and does not show again.

| File in `worker/src` | Role |
|---|---|
| `index.ts` | entry point: HTTP routes, OAuth provider, cron |
| `name.ts` | the name and the version of the program |
| `auth.ts` | sign-in for Claude and ChatGPT: password, GitHub or Google, and who is allowed in |
| `password.ts` | the owner's password |
| `panel-session.ts` | the panel's session, and signing in to it with GitHub or Google |
| `mcp.ts` | the tools that Claude and ChatGPT see |
| `panel.ts` | what the web panel calls; the page itself is in `worker/public` |
| `actions.ts` | the commands shared by the tools and the panel |
| `limits.ts` | the limit of requests from one address, and the day's limit of new sign-ins for everyone together |
| `models.ts`, `models.generated.ts` | supported models and what each of them lacks |
| `vacuum.ts` | property and action numbers, dock commands, consumables |
| `start.ts` | starting a clean, and looking until the robot really moves |
| `halt.ts` | after stop, pause and "to the dock": looking whether the robot obeys, and sending the command once more |
| `watchdog.ts` | the cron job: missed cleans, repeated starts, putting settings back |
| `alerts.ts` | messages to the owner's phone, after the work of the cron job |
| `slot.ts` | the rules for a missed clean: start a dry one, wait, or leave it |
| `schedule.ts`, `time.ts` | settings of the automation, local time |
| `rooms.ts`, `map.ts` | the robot's map: room names, and the picture that `worker/public/map.js` draws in the panel |
| `session.ts` | the way to the robot, directly or through the cloud; keeping and renewing the Xiaomi login |
| `xiaomi.ts` | Xiaomi's cloud: QR login, request signing and encryption |
| `store.ts` | D1 tables: settings (the type `Saved` lists all of them), events, observations, decisions; the files in `worker/migrations` make them |

`worker/local/server.ts` runs the same Worker without Cloudflare. It uses [workerd](https://github.com/cloudflare/workerd), Cloudflare's open-source runtime, and keeps the database in a folder. [Miniflare](https://github.com/cloudflare/workers-sdk/tree/main/packages/miniflare) starts it; its version is fixed in `worker/package.json`. `worker/local/robot.ts` is its line to the robot. It is outside the Worker, because a Worker cannot send the kind of messages (UDP) that the robot understands. The robot's key stays in this part and does not get into the Worker. `worker/scripts/connection.ts` changes the way to the robot.

## How a start works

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
    Note over P: Removes the mark,<br/>so nothing more of the start is sent
    P->>X: stop
    Note over P,X: If the start was on its way through the cloud,<br/>the start itself sends the stop once more
    loop every 5 seconds, for up to 15 seconds
      P->>X: has it stopped?
      X-->>P: status
      opt once, if the robot still cleans after 10 seconds
        P->>X: stop, once more
      end
    end
    P-->>App: the start was cancelled, the robot is not moving
  end
```

In the code this is `worker/src/start.ts`. `judgeLook` decides what one look at the robot means. If the robot seems to clean in another mode than asked, `settleMode` looks on for up to 15 seconds before the program says so. The word `progress` says how far the start got: no reaction, reacted, set off but came back or stopped, running, or left the floor again.

The second stop has two ways. The start or "resume" that finds, after its command has gone out, that a stop came meanwhile sends that stop again; the request of the stop sends it again when the robot still cleans about 10 seconds later. Both take the right to do so from the same row in the database, so a second stop goes out at most once for each stop, and never after a newer start or "resume" of the owner. If it does not get through, the right goes back into the row, and the next look may use it. A stop that the database took only after the command was sent gets no such right, because a newer command may have come in between. While the second stop is being sent, a new start and "resume" have to wait, because the cloud could deliver the stop after them. When the program talks to the robot directly, the commands keep their order, and only the second way is used.

## How the automation decides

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

The diagram leaves out the details. The rules for a dry clean that has not reached the robot yet are in one table in `worker/src/slot.ts`, strongest first, and the first one that fits decides.

A dry clean that the robot accepted but did not begin is sent again at the next checks, at most twice. `handlePendingStart` in `worker/src/watchdog.ts` decides that: not after a stop, not when the robot or the dock has done anything since, and not once the automation is off, quiet hours have begun or the schedule in the robot has changed.

With a battery below 20 % the program first waits for the charge, but at the last check of the 3 hours it starts anyway.

If you stop or pause the robot, or send it to the dock, through the program at or after the time of a scheduled clean, no dry clean starts instead of that clean. This holds even if your command was meant for another clean. A stop with the robot's own button or in Mi Home counts too, but only if the program could notice it.

## Choices that explain the code

- The Worker prefers doing nothing to guessing. It starts the replacement dry clean only when its history shows that the robot stayed on the dock, or, after a gap in the history, when the robot reports no water and the area of its last job has not changed. A robot that stands idle counts as docked only if the history shows that it was on the dock.
- The X20 Max has no water level sensor that the program could read. "No water" is recognised by fault codes, mainly 210030. 23 of the 37 other models list such a sensor (property 2.98); the program does not use it yet.
- The format of the robot's own schedule is undocumented, so you tell the Worker once when your wet cleans are scheduled (`set_auto_dry`, or the panel). The times are in the zone `TIMEZONE`.
- The messages to the phone need no list of their own of what went wrong. The history line that needs the owner has a mark (`alert` in its data), and after each check `alerts.ts` looks at the lines that came since the last message. Two things have no marked line: an error that came twice in a row, and the robot that was not reached for an hour. All that is due goes out in one request, and a row in the database lets only one of two checks at the same moment send it. What was sent is written down only after the server took it.
- A setting is changed only if its old value could be read, because otherwise it could not be put back.

## How a release is made

1. In the folder `worker`: `npm version 0.2.0 --no-git-tag-version` (with the new number). Write the same number into `APP_VERSION` in `src/name.ts`.
2. In `CHANGELOG.md`, put the number in the place of "Unreleased", and the date below it, as with 0.1.0. A test compares the three places. Take out the sentence about "Unreleased" above it until there is such a part again. Check that [What has been tried](../README.md#what-has-been-tried) and [docs/limits.md](limits.md) still say the truth.
3. When the tests have passed on `main`, [publish a release](https://github.com/vyblov/robovacuum-assistant-mcp/releases/new) with the tag `v0.2.0` and the entry of the changelog. A tag alone is not enough: [SECURITY.md](../SECURITY.md#which-version) tells people to watch the releases.
