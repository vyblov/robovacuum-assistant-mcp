// A message to the owner's phone when something needs the owner. Off unless ALERT_URL is set: a web address that takes
// plain text by POST, for example a topic of ntfy (docs/alerts.md).
//
// The text goes through somebody else's server, so it says only what kind of thing happened. No rooms, times, addresses,
// names or words of an error: those are in the history (the panel, vacuum_history). The address is a secret, because
// whoever knows it can read the messages and send some there. So it stays out of the log, the answers and the database.
//
// What a message can come from: a history line with `alert` in its data, the last check, or the time the robot is away.
import { APP_NAME } from "./name.ts";
import { getConfig, unconfirmedChangeMs } from "./schedule.ts";
import { MAX_GAP_MS } from "./slot.ts";
import { type Alert, changeSetting, getSettings } from "./store.ts";
import type { TickReport } from "./watchdog.ts";
import { b64, type FetchFn, utf8 } from "./xiaomi.ts";

type Message = "on" | Alert | "check" | "away" | "back";

/** In English and in Ukrainian, the two languages of the panel. */
const TEXT: Record<Message, readonly [en: string, uk: string]> = {
  on: ["Alerts are on. A message comes only when something needs you.", "Сповіщення ввімкнено. Повідомлення приходить, лише коли потрібні ви."],
  login: ["The Xiaomi login has expired. Sign in again on your computer with a new QR code.", "Вхід у Xiaomi закінчився. Увійдіть на комп'ютері ще раз за новим QR-кодом."],
  dry: ["A scheduled clean did not start, and the dry clean instead of it came to nothing. The history in the panel says why.", "Прибирання за розкладом не почалося, а із сухим замість нього нічого не вийшло. Причина є в історії в панелі."],
  moving: ["An automatic clean was stopped just as it was starting, so the robot may still set off. If it cleans, press Stop again.", "Автоматичне прибирання зупинили саме тоді, коли воно починалося, тож робот ще може поїхати. Якщо він прибирає, натисніть «Стоп» ще раз."],
  schedule: ["The schedule in the robot has changed. Check the times in the panel and press Save: until then no dry clean starts by itself.", "Розклад у самому роботі змінився. Перевірте час у панелі й натисніть «Зберегти»: доти сухе прибирання саме не запуститься."],
  check: ["The automatic check does not work: the same error came twice in a row. The history in the panel names it.", "Автоматична перевірка не працює: та сама помилка двічі поспіль. Вона є в історії в панелі."],
  away: ["The robot has not been reached for an hour. Until it is, no dry clean starts by itself. The panel says more.", "З роботом немає зв'язку вже годину. Доки його немає, сухе прибирання саме не запуститься. Докладніше в панелі."],
  back: ["The robot can be reached again.", "Зв'язок із роботом знову є."],
};

const HOUR = 3_600_000;
/** The same message about once a day at most. Not 24 hours, because tomorrow's clean may be looked at some minutes earlier than today's. */
const AGAIN_MS = 20 * HOUR;
/** One request and no more: the check is over by now, but at home the next one waits for this. */
const TIMEOUT_MS = 10_000;

/** The row "alerts" of the table settings. */
export type AlertState = {
  /** Shows that ALERT_URL is another one now. Too short to get the address back from it. */
  address: string;
  /** The last history line that was looked at. */
  upto: number;
  /** When each message got through last. */
  sent: Partial<Record<Message, number>>;
  /** The owner knows that the robot is away. */
  away?: true;
  /** The last check, if it did not work. */
  failed?: { atMs: number; error: string };
  /** A run is sending, at most until then. Another one at the same moment leaves it alone. */
  busyUntil?: number;
};

/** Names and addresses that only a home network has. */
const HOME_NETWORK = /^([^.:]+|.+\.(local|lan|internal|home\.arpa)|(10|127|192\.168|172\.(1[6-9]|2\d|3[01]))(\.\d+)+)$/;

/**
 * Only https: on its way over http anybody could read the address, and with it every message. The program at home may also
 * use http to a server in the same network, which seldom has a certificate. What is wrong is said without the address.
 */
export function alertAddress(raw: string, atHome: boolean): { url: string } | { problem: string } {
  const url = URL.canParse(raw) ? new URL(raw) : null;
  const safe = url?.protocol === "https:" || (atHome && url?.protocol === "http:" && HOME_NETWORK.test(url.hostname));
  if (!url || !safe || url.username || url.password) return { problem: `ALERT_URL has to be an address with https://${atHome ? " (http:// only to a server in the home network)" : ""}, without a user name in it` };
  return { url: url.href };
}

/** Returns why the message did not get through, or null. The words of an error are left out: the address may be in them. */
async function post(url: string, body: string, doFetch: FetchFn): Promise<string | null> {
  try {
    // A redirect would count as one more request, turn the message into an empty question, or take it to a place the owner did not choose.
    const res = await doFetch(url, { method: "POST", body, headers: { Title: APP_NAME }, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
    void res.body?.cancel().catch(() => {});
    return res.ok ? null : `the server answered HTTP ${res.status}`;
  } catch {
    return "the server could not be reached (a wrong name, a certificate that is not accepted, or no answer within 10 seconds)";
  }
}

/** Writes the state, unless another run has written it since it was read (`before`). Returns whether it did. */
async function save(db: D1Database, before: AlertState | undefined, after: AlertState, now: number): Promise<boolean> {
  const was = JSON.stringify(before);
  let mine = true;
  if (was !== JSON.stringify(after)) {
    await changeSetting(db, "alerts", now, (row) => {
      mine = JSON.stringify(row?.value) === was;
      return mine ? after : (row?.value ?? after);
    });
  }
  return mine;
}

/**
 * After every check (`report`): sends what the owner has to know, all in one message. Returns why it did not get through,
 * or null. Then only the last check is remembered, so the next one tries again.
 */
export async function sendAlerts(db: D1Database, url: string, language: string | undefined, report: TickReport, now: number, doFetch: FetchFn): Promise<string | null> {
  const { alerts: read, cloud_error: trouble } = await getSettings(db, "alerts", "cloud_error");
  if ((read?.busyUntil ?? 0) > now) return null;
  const address = b64(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(url))).slice(0, 4));
  // Another address, or the first one: what happened before is old, and the message that alerts are on shows whether it works.
  const last: AlertState = read?.address === address ? read : { address, upto: (await db.prepare("SELECT MAX(id) AS id FROM events").first<{ id: number | null }>())?.id ?? 0, sent: {} };
  /** The check before this one did not work either. Not one from before a night in which the computer slept. */
  const before = last.failed && now - last.failed.atMs <= MAX_GAP_MS ? last.failed : null;
  const failed = report.ok ? undefined : { atMs: now, error: report.error ?? "" };

  const next: AlertState = { address, upto: last.upto, sent: { ...last.sent }, away: last.away, failed };
  const news = new Set<Message>();
  /** `another`: the last case was settled, so this one is news at once. */
  const tell = (m: Message, another = false) => {
    if (!another && now - (next.sent[m] ?? -Infinity) < AGAIN_MS) return false;
    next.sent[m] = now;
    news.add(m);
    return true;
  };
  if (last.sent.on === undefined) tell("on");
  const { results } = await db
    .prepare("SELECT id, json_extract(data, '$.alert') AS alert FROM events WHERE id > ? ORDER BY id")
    .bind(last.upto)
    .all<{ id: number; alert: Alert | null }>();
  for (const { id, alert } of results) {
    next.upto = id;
    if (alert === "schedule") {
      const config = await getConfig(db);
      // Not if the owner has confirmed the times by now: the message could not get through before, and nothing waits any more.
      if ((await unconfirmedChangeMs(db, config)) !== null) tell(alert, config.timesConfirmedMs > (next.sent.schedule ?? 0));
    } else if (alert) tell(alert, alert === "login"); // a login that expires has worked until then
  }
  if (report.broken && before?.error === report.error) tell("check");
  // An expired login keeps the robot away too, and was told already.
  if (trouble && !next.away && before && now - trouble.sinceMs >= HOUR && (next.sent.login ?? 0) < trouble.sinceMs && tell("away")) next.away = true;
  if (!trouble && next.away) {
    next.away = undefined;
    news.add("back"); // always: the owner waits for it
  }

  if (!news.size) {
    await save(db, read, next, now);
    return null;
  }
  const old: AlertState = { ...last, failed, busyUntil: undefined };
  const sending: AlertState = { ...old, busyUntil: now + 2 * TIMEOUT_MS };
  if (!(await save(db, read, sending, now))) return null; // another run was faster
  const uk = language?.trim().toLowerCase() === "uk";
  const problem = await post(url, [...news].map((m) => TEXT[m][uk ? 1 : 0]).join("\n"), doFetch);
  await save(db, sending, problem ? old : next, now);
  return problem && `${problem}. The next check tries again`;
}
