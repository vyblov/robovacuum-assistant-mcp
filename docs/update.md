# Update and removal

Look at [CHANGELOG.md](../CHANGELOG.md) first: if an update needs a step by hand, it is there. How to hear of a new version: [SECURITY.md](../SECURITY.md#which-version).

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

**Update with Docker**, in the main folder: `git pull`, the same `docker build`, `docker rm -f robovacuum-assistant`, and the same `docker run`. The build and the run command are under [With Docker or Podman](home.md#with-docker-or-podman); keep what you changed in them, such as the time zone. The data stays in the volume `robovacuum-assistant-data`. The `--pull` in the build command brings the newest Node.js 24 too. With Docker Compose: `git pull`, then `docker compose up -d --build`.

If you came without Git, download the new ZIP. Copy your folder `.secrets` into the new folder, and your two ids and settings into the new `wrangler.jsonc`.

**Remove from Cloudflare**, in the folder `worker`. This deletes the history and the settings too, and cannot be undone:

```sh
npx wrangler delete
npx wrangler d1 delete robovacuum-assistant-db
npx wrangler kv namespace delete --binding OAUTH_KV
```

**Remove from Docker**, with all data: `docker rm -f robovacuum-assistant` and `docker volume rm robovacuum-assistant-data`.

In every case, also remove the connector in Claude or ChatGPT, and delete the folder of the project with `.secrets` in it.
