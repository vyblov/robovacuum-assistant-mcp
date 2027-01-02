# Security

## Report a vulnerability

Please do not open a public issue for it. Report it privately: on the [Security page](https://github.com/vyblov/robovacuum-assistant-mcp/security) of the project press **Report a vulnerability**. Only the maintainer sees the report. If the button is missing, open an issue that only asks for a private contact, without details.

Tell what you found, how to repeat it, and what somebody could do with it. Do not send your own secrets: nothing from the folder `.secrets`, no passwords, tokens or cookies, and no device id (`did`).

This is a spare-time project of one person, so there is no fixed time for an answer or a fix. Once the problem is fixed, a new release and a short description are published here, with your name if you want it.

## Which version

Only the latest version gets fixes. A fix comes out as a new [release](https://github.com/vyblov/robovacuum-assistant-mcp/releases), and [CHANGELOG.md](CHANGELOG.md) marks it **Security** and says what to do. The branch `main` is the latest release or newer; a copy of it shows the number of the latest release, even when it is newer than that release. Fixes that are not in a release yet are on `main`, and the changelog lists them under "Unreleased". How to update: [Update and removal](docs/update.md). The panel shows your version at the bottom of the page once you are signed in, and `vacuum_status` names it.

The program does not look for new versions itself. To hear about a fix, press **Watch**, **Custom** on the [page of the project](https://github.com/vyblov/robovacuum-assistant-mcp) and choose **Releases**. Without a GitHub account, follow the [feed of releases](https://github.com/vyblov/robovacuum-assistant-mcp/releases.atom) in a feed reader.

## What counts

Above all, anything that lets somebody without the owner's password or an allowed account

- control the robot, or read its state, its map or the history,
- get the Xiaomi login, the robot's key, the password or a session,
- connect an app of their own to the owner's program.

Problems in Xiaomi's cloud, in the robot itself or in Mi Home belong to Xiaomi. One of them is how the robot is made: in the home network it obeys everybody who has its key. How the program protects its secrets, and the limits that are already known, are [below](#security-notes).

## Security notes

- Anyone who can use the connector or the panel can control the vacuum. The password gets in, and, if you turned them on, the GitHub account with the id in `ALLOWED_GITHUB_ID` and the Google addresses in `ALLOWED_GOOGLE_EMAILS`. This is checked on every request: after you remove an address, change the password or turn a sign-in off, the app has to connect again.
- `npm run password` (in the folder `worker`; without Cloudflare `npm run local:password`) makes a new password of 24 random characters. It signs out every panel opened with the password and disconnects every app connected with the old one. A password shorter than 16 characters does not work at all.
- `GITHUB_CLIENT_SECRET` and `GOOGLE_CLIENT_SECRET`, if you use them, are worth as much as the password: the sessions of the panel that are opened with these sign-ins are signed with them, so whoever knows one can make a session of their own (with Google, if they also know an allowed address). If one leaks, make a new one on the page of GitHub or Google and store it in the program.
- The panel's session lasts 30 days from the last use. "Sign out" only removes it from that browser, and a copied cookie would go on working; to end the sessions on every device, make a new password (for sessions opened with GitHub or Google: a new client secret). An address taken off `ALLOWED_GOOGLE_EMAILS` loses its sessions at once.
- Only Claude and ChatGPT can register as OAuth clients (OAuth is the sign-in that they use). A sign-in goes back only to one exact address of Claude (on claude.ai or claude.com) or to the two kinds of address that ChatGPT uses for it, not to any other page of these sites. The sign-in page cannot tell whose Claude or ChatGPT is asking: enter the password there, or press a sign-in button, only when you have just started to connect it yourself, never after a link from somebody else.
- `XIAOMI_SESSION` gives access to your whole Xiaomi account, not only to the vacuum. Treat it and the folder `.secrets` like a password. If it leaks, a new password of the panel does not help: change the password of your Xiaomi account, then sign in again with a new QR code. Nobody has checked yet that this ends the old login. In the database the session is kept encrypted (AES-GCM); the key is in the Worker secret and in the copy in `.secrets`.
- Without Cloudflare, the password, the Xiaomi login, the robot's key and the database are files in the data folder or volume, not encrypted by this program. The first start also prints the password: it stays in that window and in `docker logs`, so leave that part out when you show the log to somebody. With `--direct-only` the Xiaomi login is not among them. Whoever has the key and is in your home network can control the robot without any password. If the key leaks, connect the robot to Wi-Fi again in Mi Home, which gives it a new key, and run `npm run login`. A login made for Cloudflare does not contain the key. The program answers only to `localhost` and to `PUBLIC_URL`.
- The address in `ALERT_URL` ([messages to your phone](docs/alerts.md), off at first) is a secret: whoever knows it can read the messages and send you false ones. The program does not show it in the log, in an answer or in the panel, and keeps only a short fingerprint of it in the database. At home, whoever can look into the settings of the container or into `.env` can read it. The messages have no rooms, times, addresses, names or texts of errors, no link, and never ask for a password: one that does is not from the program. If the address leaks, choose another topic.
- The connector's sign-in pages accept about 10 requests a minute from one address to each page. They write to the storage before anyone has signed in, and such writes are limited too: at most 50 a day for everyone together. Connecting an app takes two of them (its registration and the sign-in page), with GitHub or Google three. Requests that are refused do not count. A stranger who sends correct requests can still use up the 50; then a new app cannot be connected until 00:00 UTC. The panel and the apps already connected keep working.
- Cloudflare's free plan allows 100,000 requests a day for all Workers of an account together ([limits](https://developers.cloudflare.com/workers/platform/limits/)). The program refuses most requests of strangers, but Cloudflare counts those too. Somebody who knows the address can use them up, and then neither the panel nor the connector answers until 00:00 UTC; the check every 5 minutes may stop too (not tried). Mi Home and the robot's own schedule are not affected.
- Wrong passwords are limited per address, not per day: about 10 tries a minute from one address in the panel, and as many on the connector's sign-in page. There is no limit for all addresses together, so the 50 are no protection against guessing. That protection is the length of the password. At home, behind a tunnel or a proxy on the same computer, all visitors count as one address: the tries of a stranger can then keep you out of the sign-in for as long as they go on.
- Each connected app refreshes its token about once an hour, which makes about 48 KV writes a day per connection (KV is Cloudflare's key-value storage). The free plan allows 1,000 a day.
