# Messages to your phone

The program can send a short message to your phone when something needs you. This is off until you give it an address, `ALERT_URL`. Any web address that takes plain text by POST will do; the steps below use [ntfy](https://ntfy.sh/), a free and open service with an app for Android and iPhone that needs no account.

| The message says | What happened |
|---|---|
| Alerts are on | The address works. It comes once, at the first check after you set or changed the address. |
| The Xiaomi login has expired | Sign in again with a new QR code: [what to run](../README.md#set-up). |
| A scheduled clean did not start, and the dry clean instead of it came to nothing | Every try failed, there was no other chance after a try that failed, or the robot took the command and then did not move or reported an error. |
| An automatic clean was stopped just as it was starting | The start had gone out already, so the robot may still set off. Look at it. |
| The schedule in the robot has changed | No dry clean starts by itself until you check the times in the panel and press Save. |
| The automatic check does not work | The same error came in two checks in a row. |
| The robot has not been reached for an hour | And later, when it is there again: The robot can be reached again. |

The same message comes at most once in 20 hours; a second case in that time is only in the history. Two are told again even then: a new login that expired too, and a schedule that changed once more after you had pressed Save. What happened exactly is in the history: in the panel, or ask Claude or ChatGPT.

## Set it up

1. **Make a long random topic name.** A topic is the name under which ntfy passes messages on. It works like a password: whoever knows or guesses it can read your messages, and send you false ones. So do not think one up. In a terminal, this prints an address with a random name (Docker: put `docker exec robovacuum-assistant` in front):
   ```sh
   node -e "console.log('https://ntfy.sh/' + crypto.randomUUID())"
   ```
2. **On the phone,** install the app ([links for Android and iPhone](https://docs.ntfy.sh/subscribe/phone/)), add a subscription, and give it the name: the part of the address after `https://ntfy.sh/`.
3. **Give the address to the program.**
   - On Cloudflare, in the folder `worker`. The command asks for the address:
     ```sh
     npx wrangler secret put ALERT_URL
     ```
   - At home with Node.js: set the environment variable `ALERT_URL` before every start, in the way shown [for `PUBLIC_URL`](home.md#from-a-phone-and-from-claude).
   - At home with Docker: `docker rm -f robovacuum-assistant`, then the same `docker run` with `-e ALERT_URL=https://ntfy.sh/your-topic` added. The data stays. With Docker Compose: write `ALERT_URL=https://ntfy.sh/your-topic` into the file `.env` and run `docker compose up -d`.
4. **Wait for "Alerts are on".** It comes within about 5 minutes. If it does not, the log says why, once for each problem. On Cloudflare, open the Worker `robovacuum-assistant` on <https://dash.cloudflare.com/> and look at its logs (`npx wrangler tail` shows only what comes after you start it, so it may miss the line). At home it is the window of the program or `docker logs robovacuum-assistant`. The log does not show the address. If it says nothing about the phone, the message has left, and the name in the app is probably another one.

For messages in Ukrainian, set `ALERT_LANGUAGE` to `uk` in the same way. Without it they are in English.

To turn the messages off, run `npx wrangler secret delete ALERT_URL`; at home start the program without the variable.

## What they cannot tell

- **Silence does not mean that all is well.** The messages come from the program itself. While the computer at home is off, asleep or without internet, or while Cloudflare does not work, nothing is sent.
- There is no message when a dry clean started as it should, nor when the program decided not to start one, for example because the robot was not on its dock. The history says so.
- If a try of the dry clean failed, and the program then did not run until three hours after the scheduled time, no message tells you that it came to nothing. The history has only the failed try.
- There is no message while the program has no Xiaomi login at all or does not know your time zone, nor when it could not put a setting back after a clean. The panel or the history says so.
- A start that you gave yourself gets no message: you had the answer.
- A message that does not get through is sent again at the next check, every 5 minutes until it does. ntfy.sh keeps it for 12 hours; a phone that is offline for longer does not get it.

## Who can read them

The messages go through the server behind the address, so they carry no rooms, times, addresses, names or texts of errors, only the sentences above. That server still sees when they come and from which internet address. More about the address as a secret: [security notes](../SECURITY.md#security-notes).

ntfy.sh is free and [limited](https://docs.ntfy.sh/publish/#limitations), at this time to 250 messages a day from one internet address. The program needs far fewer. On Cloudflare it shares its address with programs of other people, so ntfy.sh may refuse a message now and then; it is sent again 5 minutes later.

You can also use [your own ntfy server](https://docs.ntfy.sh/install/) or another service:

- It has to take the text as the body of a POST request and answer with a status from 200 to 299 within 10 seconds. It also gets the name of the program in the header `Title`. The program follows no redirect, so give the final address.
- The address has to begin with `https://`, because over `http://` anybody on the way could read it. Only the program at home may use `http://`, and only to a server in the same network: `localhost`, an address such as `192.168.1.5`, a name without a dot, or one that ends in `.local`, `.lan`, `.internal` or `.home.arpa`. In a container, `localhost` is the container itself, not your computer.
- A user name and password in front of the host are refused. If your ntfy server wants a login, put it into the address as [`?auth=`](https://docs.ntfy.sh/publish/#query-param).
