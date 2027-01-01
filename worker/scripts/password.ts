// Makes the owner's password and stores it in the Worker as the secret OWNER_PASSWORD.
//   npm run password              a new password, shown once and uploaded with wrangler
//   npm run password -- --show    only shows a new password, uploads nothing (for .dev.vars)
// A new password signs out every panel opened with the old one and disconnects every app connected with it.
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makePassword } from "./make-password.ts";

async function main(): Promise<void> {
  const password = makePassword();
  if (!process.argv.includes("--show")) {
    const child = spawn(process.platform === "win32" ? "npx.cmd" : "npx", ["wrangler", "secret", "put", "OWNER_PASSWORD"], {
      cwd: path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
      stdio: ["pipe", "inherit", "inherit"],
      shell: process.platform === "win32",
    });
    child.stdin.end(password);
    const code: number | null = await new Promise((r) => child.on("close", r));
    if (code !== 0) throw new Error("wrangler secret put did not finish, so the password may not have changed. Run the command again");
  }
  console.log(`\nPassword: ${password}\n`);
  console.log("Save it now, it is not shown again.");
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
