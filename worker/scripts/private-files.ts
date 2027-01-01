// Files with secrets, readable only by the current user.
import { spawnSync } from "node:child_process";
import { chmodSync, closeSync, existsSync, fchownSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import path from "node:path";

/** Creates `dir` (if needed) and makes it readable only by the current user. */
export function privateDir(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") return chmodSync(dir, 0o700); // mode applies only to a new folder
  // Node ignores modes on Windows. Replace the inherited ACL; Windows passes it on to the files inside.
  const user = process.env.USERDOMAIN && process.env.USERNAME ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}` : userInfo().username;
  const r = spawnSync("icacls", [dir, "/inheritance:r", "/grant:r", `${user}:(OI)(CI)F`], { stdio: "ignore", windowsHide: true });
  if (r.status !== 0) {
    console.warn(`Warning: other users of this computer may be able to read ${dir} (icacls: ${r.error?.message ?? r.status}).`);
  }
}

/**
 * Writes a secret file readable only by the current user (on Windows the folder's ACL does that). It is written
 * next to the old one and then takes its place, so that a full disk or a power cut does not leave half a login.
 */
export function writePrivate(file: string, data: string) {
  const part = `${file}.new`;
  try {
    rmSync(part, { force: true }); // mode applies only to a new file
    const f = openSync(part, "w", 0o600);
    try {
      if (process.getuid?.() === 0) {
        // Run once with sudo, it must not take the file away from the user that the program runs as.
        const { uid, gid } = statSync(existsSync(file) ? file : path.dirname(file));
        fchownSync(f, uid, gid);
      }
      writeFileSync(f, data);
      fsyncSync(f);
    } finally {
      closeSync(f);
    }
    try {
      renameSync(part, file);
    } catch {
      // Windows refuses while another program, for example a virus scanner, has the old one open.
      writeFileSync(file, data, { mode: 0o600 });
      if (process.platform !== "win32") chmodSync(file, 0o600);
      rmSync(part, { force: true });
    }
  } catch (e) {
    rmSync(part, { force: true });
    throw e;
  }
}
