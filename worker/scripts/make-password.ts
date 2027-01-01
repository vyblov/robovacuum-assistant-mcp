// No letters and digits that look alike (0 and o, 1 and l): the password may be typed on a phone.
const ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789";

/** 24 characters in groups of 4: 120 random bits. */
export function makePassword(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return [...bytes].map((b, i) => (i && i % 4 === 0 ? "-" : "") + ALPHABET[b % ALPHABET.length]).join("");
}
