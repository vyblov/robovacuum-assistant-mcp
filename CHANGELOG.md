# Changelog

What changed for somebody who runs the program. If an update needs a step by hand, its entry begins with that step. Fixes of security problems are marked **Security**.

"Unreleased" is on the branch `main` already, so `git pull` and the ZIP bring it too.

## Unreleased

- **By hand, with Docker or Podman:** build with `docker build --pull -t robovacuum-assistant .` from now on. Without `--pull` a computer that has the image of Node.js keeps that old one, even after an update. Docker Compose does it by itself: `docker compose up -d --build`.
- The instructions moved from the README to the folder [docs](docs). The README is now an introduction.
- The 37 models that nobody has tried are called experimental, also in the answer of `vacuum_status`. What the program does with them is the same.

## 0.1.0

The first public version, 1 January 2027.
