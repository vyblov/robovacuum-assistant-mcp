# Changelog

What changed for somebody who runs the program. If an update needs a step by hand, that step comes first. Fixes of security problems are marked **Security**.

"Unreleased" is on the branch `main` already, so `git pull` and the ZIP bring it too.

## Unreleased

### Do this by hand

- **With Docker or Podman:** build with `docker build --pull -t robovacuum-assistant .` from now on. Without `--pull` a computer that has the image of Node.js keeps that old one, even after an update. Docker Compose does it by itself: `docker compose up -d --build`.
- **On Cloudflare:** run `npm run db:migrate:remote` before `npm run deploy`, as in [docs/update.md](docs/update.md). It gives the table of the scheduled cleans a new column. Without it, one dry clean that does not get through at the first try stops the automation until three hours after the scheduled time: every check ends with an error. At home the program does this by itself when it starts. Version 0.1.0 still works with the new column, if you go back. With it, `vacuum_history` gives the reason in words while a dry clean waits for another try; before, it showed only the number of tries.

### Security

- **Security:** a sign-in goes back only to the exact address that Claude uses for it, on claude.ai or claude.com. Before, every page of these two sites was accepted, so a page there that passes its address on could have got the code of a sign-in. Nobody is known to have used this. There is nothing to do besides the update.
- **Security:** requests that the sign-in of the connector refuses, for example with a wrong password or from an unknown app, no longer use up the 50 a day for everyone together. So they can no longer keep you from connecting a new app until the next day. Correct requests from a stranger still can.
- **Security:** at home the program opens a second port for its own use, with a new number at each start. It now refuses everybody else there. Before, another program on the same computer that found this port could try passwords without the limit per minute. The port was never open to other computers. On the usual port all programs of the same computer count as one visitor for that limit now.
- **Security:** at home a request that makes the program fail no longer gets the words of the error, which named the folder of the program and with it your user name on the computer. They are only in the log now.
- **Security:** what a stranger sends to the sign-in can no longer add lines to the log that look like the program's own.
- The sign-in page for Claude and ChatGPT says that you should allow a connection only if you have just started it yourself.

### New

- Off until you set it up: [messages to your phone](docs/alerts.md) through ntfy or another address of yours, when something needs you. For example, the Xiaomi login has expired, neither the scheduled clean nor the dry one started, or the robot has not been reached for an hour.
- After "Stop", "Pause" and "To the dock" the program looks whether the robot obeys, and says so if it does not. The command goes out as early as before; the answer now comes after 5 to 15 seconds (up to about 35 when Xiaomi's cloud is slow).
- A "Stop" that overtook a start or "Resume" in Xiaomi's cloud, or that the robot seems to have missed, is sent once more by the program itself. The history names it.
- When a check of the automation does not work, the log says why, once per problem. Before, only the history in the panel had it. At home the log is the window of the program or `docker logs robovacuum-assistant`.
- The running version stands at the bottom of the panel, and `vacuum_status` names it.
- The 37 models that nobody has tried are called experimental, also in the answer of `vacuum_status`. What the program does with them is the same.

### Repaired

- If the program's database fails for a moment during a start, or just after it while the result is saved, the program goes on looking at the robot and sends no second command because of that. Before, it reported an error as if nothing had been sent, and the automation sent the start again at the next check. If the database stays away for longer, the automation may still send its dry clean again, but only if the robot has not moved.
- When the database fails for a moment, "Stop", "Pause" and "To the dock" go out all the same. If the login cannot be read from it at all, the answer says that the command was not sent. Before, it was only an error of the database.
- Two changes at the same moment are both saved: two settings of the automation, for example one in the panel and one through Claude, or two names of rooms. Before, one of them could get lost, although the answer said that it was saved.
- The mode and the other settings no longer go back while the robot stands on the floor in the middle of a clean with an error. Before, they did when its own water tank had run dry, and when it had left the dock between two checks.
- The program looks at the robot once more just before it puts the mode and the other settings back after a clean. Before, a new clean in the same mode that began at that very moment could get the old mode. The moment in which this can still happen is shorter now ([limits](docs/limits.md)).
- The automation no longer sends its dry clean a second time when quiet hours have begun meanwhile or the schedule in the robot has changed.
- If you start a clean while the robot or the dock is still busy with an earlier one, the refusal no longer makes the program forget the earlier one. The answer says so if that one may still be sent again.
- Emptying the dust bin, washing the mop and drying it are no longer sent to a robot that was stopped in the middle of a room. Its state there is "idle", as it can be on the dock; now the history decides. A robot that is idle on its dock, but was last seen elsewhere, is refused them too, and the answer says what to do.
- At home with `PUBLIC_URL`, Claude and ChatGPT can be connected even after the program was opened through `localhost`. Before, connecting then failed until the next start of the program.
- At home a request that the program refuses always gets its answer. Before, "The program did not answer" (502) came now and then in its place.
- On Windows the login opens the picture with the QR code even when the name of a folder above it has an `&` in it. Before, Windows took the rest of the name for a command.

### Also changed

- Newer versions of the libraries for the sign-in, for MCP and for the program at home. `npm ci`, which the [update](docs/update.md) contains, or a new Docker image brings them.
- The instructions are in the folder [docs](docs) now, and no longer in the README.

## 0.1.0

The first public version, 1 January 2027.
