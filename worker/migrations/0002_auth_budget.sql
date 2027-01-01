-- Daily count of sign-in and client registration requests. They write to KV before anyone signs in,
-- and the Free plan allows 1,000 KV writes a day for the whole account: a daily cap keeps enough
-- writes for the owner's token refresh even if a stranger hammers the sign-in pages.
CREATE TABLE IF NOT EXISTS auth_budget (
  day TEXT PRIMARY KEY, -- UTC date, YYYY-MM-DD
  n INTEGER NOT NULL
);
