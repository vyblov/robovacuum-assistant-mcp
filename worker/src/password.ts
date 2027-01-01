// The owner's password: one secret, OWNER_PASSWORD, made by `npm run password`. It opens the web panel and
// lets Claude or ChatGPT connect, with nothing to register at GitHub or Google.
//
// What is signed with the password (passwordTag here, the panel's session in panel-session.ts) stops being
// valid with a new password: it ends every panel session and every connection made with the old one.

import { APP_ID } from "./name.ts";

type PasswordEnv = { OWNER_PASSWORD?: string };

/** A shorter one could be guessed; the script makes one of 24 characters. Sign-in stays off below this. */
export const MIN_PASSWORD_LENGTH = 16;

const utf8 = (s: string) => new TextEncoder().encode(s);

/** Null when password sign-in is off: no password, or one that is too short. */
export function ownerPassword(env: PasswordEnv): string | null {
  const p = String(env.OWNER_PASSWORD ?? "").trim();
  return p.length >= MIN_PASSWORD_LENGTH ? p : null;
}

export const passwordOn = (env: PasswordEnv) => ownerPassword(env) !== null;

async function sign(key: Uint8Array<ArrayBuffer>, text: string): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, utf8(text)));
}

const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

/** HMAC-SHA-256 as hex. */
export const signText = async (key: string, text: string) => hex(await sign(utf8(key), text));

/** Compares two texts without telling by the time taken where they differ. */
export async function same(a: string, b: string): Promise<boolean> {
  const key = crypto.getRandomValues(new Uint8Array(32));
  const [x, y] = await Promise.all([sign(key, a), sign(key, b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}

export async function passwordMatches(given: unknown, env: PasswordEnv): Promise<boolean> {
  const p = ownerPassword(env);
  return p !== null && typeof given === "string" && (await same(given.trim(), p));
}

/** Stored with a connection made by password; it changes with the password. Null when password sign-in is off. */
export async function passwordTag(env: PasswordEnv): Promise<string | null> {
  const p = ownerPassword(env);
  return p === null ? null : (await signText(p, `${APP_ID}:connection`)).slice(0, 32);
}
