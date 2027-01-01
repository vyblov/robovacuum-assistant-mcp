// The panel: shows what /api/* says about the robot and sends the owner's commands. No libraries, no build step.
// Every text that comes from the server goes into the page as text, never as markup.
"use strict";
// A custom domain may open over plain http: the password must not be typed there.
if (location.protocol === "http:" && !["localhost", "127.0.0.1", "[::1]"].includes(location.hostname)) {
  location.replace(`https://${location.host}${location.pathname}`);
} else {
  const $ = (id) => document.getElementById(id);
  let lang = /^(uk|ru|be)/.test(navigator.language) ? "uk" : "en";
  try {
    lang = localStorage.getItem("lang") ?? lang;
  } catch {}
  /** A pair [Ukrainian, English] in the chosen language. */
  const L = (pair) => pair[lang === "uk" ? 0 : 1];
  const t = (uk, en) => L([uk, en]);

  // ---- words ----

  const STATUS = {
    1: ["Вільний", "Idle"],
    2: ["На базі, заряджається", "On the dock, charging"],
    3: ["Заряджається, щоб доприбирати", "Charging to finish the clean"],
    4: ["Пилососить", "Vacuuming"],
    5: ["На паузі", "Paused"],
    6: ["Повертається на базу", "Going to the dock"],
    7: ["База миє швабру", "The dock is washing the mop"],
    8: ["Ручне керування", "Manual control"],
    9: ["На базі, заряджений", "On the dock, charged"],
    10: ["Будує карту", "Mapping"],
    11: ["Оновлює прошивку", "Updating its firmware"],
    12: ["База працює", "The dock is working"],
    13: ["Повертається на зарядку", "Going to charge"],
    14: ["База миє або сушить швабру", "The dock is washing or drying the mop"],
    15: ["Помилка", "Error"],
    16: ["Пилососить і миє", "Vacuuming and mopping"],
    17: ["Миє підлогу", "Mopping"],
    18: ["Побудову карти призупинено", "Mapping is paused"],
    19: ["Повертається зарядитися посеред прибирання", "Going to charge in the middle of a clean"],
    20: ["Повертається помити швабру", "Going to wash the mop"],
    21: ["Повертається на базу, будує карту", "Going to the dock while mapping"],
    128: ["Спить", "Asleep"],
  };
  const FAULT = {
    100025: ["Мало води: долийте бак", "Little water: refill the tank"],
    210009: ["Не вдалося повернутися на базу", "Could not get back to the dock"],
    210013: ["Не встановлено контейнер для пилу", "The dust bin is missing"],
    210024: ["У баку робота немає води", "No water in the robot's tank"],
    210026: ["Не встановлено тримач швабри", "The mop holder is missing"],
    210030: ["Чистої води мало або немає: долийте бак на базі", "Little or no clean water: refill the tank on the dock"],
    210040: ["Не встановлено лоток для миття", "The washing tray is missing"],
    210050: ["Не встановлено бак чистої води", "The clean water tank is missing"],
    210060: ["Бак брудної води повний: вилийте воду", "The dirty water tank is full: empty it"],
    210070: ["Не встановлено бак брудної води", "The dirty water tank is missing"],
    210080: ["Не встановлено мішок для пилу", "The dust bag is missing"],
  };
  const CLEAN_WATER = { 210030: ["долийте", "refill"], 210024: ["долийте", "refill"], 100025: ["долийте", "refill"], 210050: ["немає бака", "no tank"] };
  const DIRTY_WATER = { 210060: ["вилийте", "empty it"], 210070: ["немає бака", "no tank"] };
  const PART = {
    mop: ["Швабра", "Mop"],
    main_brush: ["Основна щітка", "Main brush"],
    side_brush: ["Бічна щітка", "Side brush"],
    filter: ["Фільтр", "Filter"],
    dust_bag: ["Мішок для пилу", "Dust bag"],
    detergent: ["Мийний засіб", "Detergent"],
  };
  const KEEP = ["Як зазвичай", "As usual"];
  const CHOICE = {
    mode: { dry: ["Сухе", "Dry"], wet: ["Вологе", "Wet"], mop_only: ["Лише миття", "Mop only"], dry_then_wet: ["Сухе, потім вологе", "Dry, then wet"] },
    suction: { "": KEEP, quiet: ["Тихе", "Quiet"], normal: ["Звичайне", "Normal"], strong: ["Сильне", "Strong"], max: ["Максимальне", "Max"] },
    water: { "": KEEP, low: ["Мало", "Low"], medium: ["Середньо", "Medium"], high: ["Багато", "High"] },
    passes: { "": KEEP, 1: ["Один", "One"], 2: ["Два", "Two"], 3: ["Три", "Three"] },
    days: { mon: ["Пн", "Mon"], tue: ["Вт", "Tue"], wed: ["Ср", "Wed"], thu: ["Чт", "Thu"], fri: ["Пт", "Fri"], sat: ["Сб", "Sat"], sun: ["Нд", "Sun"] },
    trigger: { missed: ["щоразу, коли вологе не почалося", "whenever the wet one did not start"], water: ["лише коли немає води", "only when there is no water"] },
  };
  const COMMAND = {
    pause: ["Пауза", "Pause"],
    resume: ["Продовжити", "Resume"],
    stop: ["Стоп", "Stop"],
    dock: ["На базу", "To the dock"],
    stop_wash: ["Зупинити миття", "Stop washing"],
    stop_dry: ["Зупинити сушіння", "Stop drying"],
    wash_mop: ["Помити швабру", "Wash the mop"],
    dry_mop: ["Посушити швабру", "Dry the mop"],
    empty_dust: ["Вивантажити пил", "Empty the dust bin"],
    locate: ["Знайти робота", "Find the robot"],
  };
  /** At home: how the program reaches the robot. */
  const HOME_WAY = {
    cloud: ["З роботом вона говорить через хмару Xiaomi.", "It talks to the robot through the Xiaomi cloud."],
    direct: ["З роботом вона говорить напряму, у домашній мережі. Через хмару Xiaomi приходить лише карта.", "It talks to the robot directly, in the home network. Only the map comes through the Xiaomi cloud."],
    direct_only: ["З роботом вона говорить напряму, у домашній мережі, без хмари Xiaomi. Тому карти немає.", "It talks to the robot directly, in the home network, without the Xiaomi cloud. So there is no map."],
  };
  const PROBLEM = {
    no_login: ["Вхід у Xiaomi ще не налаштовано. Увійдіть на комп'ютері, як написано в README.", "The Xiaomi login is not set up yet. Sign in on your computer, as the README says."],
    relogin: ["Вхід у Xiaomi закінчився. Увійдіть на комп'ютері ще раз, як написано в README.", "The Xiaomi login has expired. Sign in again on your computer, as the README says."],
    unsupported: ["Ця модель робота не підтримується. Роботу нічого не надсилається.", "This robot model is not supported. Nothing is sent to it."],
    offline: ["Перевірте, чи робот увімкнений і чи працює Wi-Fi.", "Check that the robot is on and Wi-Fi works."],
    offline_direct: ["Робот не відповідає в домашній мережі. Перевірте, чи він увімкнений, чи працює Wi-Fi і чи комп'ютер із програмою в тій самій мережі.", "The robot does not answer in the home network. Check that it is on, that Wi-Fi works, and that the computer with the program is in the same network."],
    silent: ["Робот у домашній мережі, але цього разу не відповів. Панель спробує ще раз сама.", "The robot is in the home network, but it did not answer this time. The panel will try again by itself."],
    robot_key: ["Робот у домашній мережі, але не відповідає на збережений ключ. Після скидання або нового підключення до Wi-Fi ключ інший. Увійдіть у Xiaomi на комп'ютері ще раз, як написано в README.", "The robot is in the home network, but it does not answer to the saved key. After a reset or a new connection to Wi-Fi the key is another one. Sign in to Xiaomi again on your computer, as the README says."],
    error: ["Хмара Xiaomi не відповіла як слід. Панель спробує ще раз сама.", "The Xiaomi cloud did not answer properly. The panel will try again by itself."],
    program: ["У самій програмі сталася помилка. Панель спробує ще раз сама.", "Something went wrong in the program itself. The panel will try again by itself."],
    network: ["Сервер не відповідає. Перевірте інтернет.", "The server does not answer. Check the internet connection."],
    network_home: ["Програма не відповідає. Перевірте, чи ввімкнений комп'ютер, на якому вона працює, і чи її не закрили.", "The program does not answer. Check that the computer it runs on is on and that nobody closed the program."],
  };

  // ---- state ----

  /** The last answer of /api/state, with the rooms and parts read apart from it. */
  let S = null;
  let rooms = null;
  let parts = null;
  /** The last map that could be drawn (map.js), and whether the latest reading of it failed. */
  let map = null;
  let mapFailed = false;
  let roomsFailed = false;
  let partsFailed = false;
  /** `rooms`: ids on the map `mapUid`; none = the whole home. `again`: that map or a room is gone, the owner must choose anew. */
  const pick = { mode: "wet", rooms: [], mapUid: null, again: false, suction: "", water: "", passes: "", carpets: false };
  /** Why the first reading of the state failed; the page has nothing else to show then. */
  let failed = null;
  /** The first reading takes long: the owner may be here to stop the robot, and that needs no state. */
  let slow = false;
  /** A command to halt was answered, and the state shown is from before it. */
  let stale = false;
  /** The automation form without its switch, which is saved apart, and the server's values behind it; null until the first answer. */
  let auto = null;
  let base = null;
  /** The times or the days were changed both here and elsewhere: the form shows the two changes together. */
  let mixed = false;
  /** The owner has typed a time and not added it. The 18:00 that stands in the field at first is nobody's choice. */
  let typed = false;
  /** What the pressed switch has to become; null once the server has answered. */
  let switching = null;
  /** Saves of the automation that are on their way. */
  let saving = 0;
  /** Save was pressed and has not said yet how it ended. */
  let savingForm = false;
  /** The answer to a save of changes was lost. The next press of Save is to try again, not to confirm the times. */
  let unsure = false;
  /** A command is on its way. */
  let busy = false;
  /** That command is a start: it is checked for half a minute, and the owner must be able to stop it meanwhile. */
  let starting = false;
  /** Stop or another command to halt was pressed during that check, and the server did not refuse it. Its answer may come last. */
  let halted = false;
  /** Commands that never wait for another one; `going`: those of them that are on their way. */
  const URGENT = ["stop", "pause", "dock", "stop_wash"];
  const going = new Set();
  let signedIn = false;
  /** Which ways to sign in are on; the server says so when there is no session. */
  let ways = { password: true, github: false, google: false };

  // ---- server ----

  /** Cancels the readings that are on their way. */
  let readings = new AbortController();
  /** The answer to /logout; null while nobody has signed out. */
  let leaving = null;

  async function api(path, body) {
    const isRead = body === undefined;
    let res;
    let value;
    try {
      res = await fetch(path, isRead ? { cache: "no-store", signal: readings.signal } : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      value = await res.json();
    } catch {
      // Cancelled by signOut: once signed out, nobody waits for this answer.
      if (isRead && (await leaving) && !signedIn) return new Promise(() => {});
      // An error page that is not the program's: the connection works. A command may have arrived all the same.
      const page = res && !res.ok && res.status < 502 && (isRead || path.startsWith("/login"));
      value = page ? { ok: false, code: "error", detail: `HTTP ${res.status}` } : { ok: false, code: "network" };
    }
    if (res?.status === 401) showLogin(value);
    // A command that was on its way during the sign-out: its answer may have brought a new cookie.
    if (leaving && res?.ok && path.startsWith("/api/")) api("/logout", {});
    return value;
  }

  // ---- page helpers ----

  function el(tag, props = {}, ...children) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === "data") Object.assign(e.dataset, v);
      else if (k in e) e[k] = v;
      else e.setAttribute(k, v);
    }
    e.append(...children);
    return e;
  }
  const text = (id, value) => {
    if ($(id).textContent !== value) $(id).textContent = value;
  };

  let toastTimer;
  /** How many there were: tells whether another one came since. */
  let toasts = 0;
  function toast(message, ms = 7000) {
    toasts++;
    $("toast").textContent = message;
    $("toast").hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => ($("toast").hidden = true), ms);
  }

  /** The Worker's own words are in English; the Ukrainian page says so. */
  const fromServer = (words) => t("Відповідь програми, англійською: ", "") + words;
  /** The page's own sentence, then the server's reason if there is one. */
  const withDetail = (message, detail) => (!detail ? message : `${message}\n${fromServer(detail)}`);
  /** The most usual reason has a Ukrainian sentence of its own. */
  const refused = (message, got) => withDetail(message + (got.code === "offline" ? t(" Робот не в мережі.", "") : ""), got.detail);
  const notSaved = (detail) => withDetail(t("Не збережено.", "Not saved."), detail);

  let afterYes;
  function ask(title, message, yes, action) {
    text("ask-h", title);
    text("ask-p", message);
    text("ask-yes", yes);
    afterYes = action;
    $("ask").showModal();
  }

  /** The home's time zone, or this browser's own when it does not know that name: a wrong name must not stop the page. */
  function zoneOf(tz) {
    try {
      new Intl.DateTimeFormat("en", { timeZone: tz });
      if (tz) return tz;
    } catch {}
    return new Intl.DateTimeFormat().resolvedOptions().timeZone;
  }
  const time = (ms, options) => new Intl.DateTimeFormat(lang === "uk" ? "uk-UA" : "en-GB", { timeZone: S?.zone, ...options }).format(ms);
  const dayTime = (ms) => time(ms, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

  // ---- drawing ----

  function options(id, type, entries, checked) {
    $(id).replaceChildren(
      ...entries.map(([value, label]) =>
        el("label", {}, el("input", { type, name: id, id: `${id}-${value || "keep"}`, value, checked: checked(value) }), el("span", {}, label)),
      ),
    );
  }

  /** The parts of the page that hold the owner's choices: drawn when the language, model, rooms or saved settings change, not on every refresh. */
  function drawForms() {
    document.documentElement.lang = lang;
    for (const e of document.querySelectorAll("[data-uk]")) {
      e.dataset.en ??= e.textContent;
      e.textContent = e.dataset[lang];
    }
    text("lang", t("English", "Українською"));
    $("newtime").setAttribute("aria-label", t("Час", "Time"));
    const m = S?.model;
    // "As usual" goes first; JavaScript itself would put the number keys of `passes` before it.
    const of = (name, keep = () => true) => Object.entries(CHOICE[name]).filter(([k]) => keep(k)).sort(([x], [y]) => Number(x !== "") - Number(y !== "")).map(([k, v]) => [k, L(v)]);
    if (m?.modes.length && !m.modes.includes(pick.mode)) pick.mode = m.modes[0];
    options("mode", "radio", of("mode", (k) => !m || m.modes.includes(k)), (v) => v === pick.mode);
    options("suction", "radio", of("suction"), (v) => v === pick.suction);
    options("water", "radio", of("water"), (v) => v === pick.water);
    options("passes", "radio", of("passes", (k) => !k || !m || m.passes.includes(Number(k))), (v) => v === pick.passes);
    $("passes-set").hidden = !!m && m.passes.length === 0;
    $("carpets-set").hidden = !!m && !m.carpets;
    drawRooms();
    drawAuto();
    draw();
    drawMap();
  }

  function drawRooms() {
    const known = rooms?.rooms ?? [];
    // Never fall back to other rooms or the whole home by itself: after a new map the same id may be another room.
    if (rooms && pick.rooms.length && (pick.mapUid !== rooms.mapUid || !pick.rooms.every((id) => known.some((r) => String(r.id) === id)))) {
      pick.rooms = [];
      pick.again = true;
    }
    options("rooms", "checkbox", [["all", t("Уся квартира", "Whole home")], ...known.map((r) => [String(r.id), roomName(r)])], (v) =>
      v === "all" ? pick.rooms.length === 0 && !pick.again : pick.rooms.includes(v),
    );
    drawMap();
    if (roomsFailed) $("rooms").append(el("button", { type: "button", className: "link", data: { load: "rooms" } }, t("Кімнати не прочиталися. Спробувати ще", "The rooms did not load. Try again")));
  }
  const roomName = (r) => r.name ?? t(`Без назви (${r.id})`, `No name (${r.id})`);

  /** On the dock or on the way into it: the robot is not cleaning, and its last way would only hide the map. */
  const atDock = () => [2, 7, 9, 12, 14].includes(S?.robot?.status);
  /** A tap may choose rooms only while the map and the list of rooms are of the same map. */
  const canChoose = () => !!rooms && !!map?.live && map.mapUid === rooms.mapUid;

  /** Without a login, without the cloud or on an unsupported model there is no map to wait for. */
  const noMap = () => !S || ["no_login", "unsupported"].includes(S.problem) || S.way === "direct_only";

  function drawMap() {
    $("map-box").hidden = noMap();
    $("map").toggleAttribute("hidden", !map); // an SVG has no `hidden` property
    $("map-again").hidden = !mapFailed;
    // With the cloud as the only way the top of the page says it already.
    const signIn = S?.relogin && S.way === "direct" ? t(" Вона приходить лише через хмару Xiaomi, а вхід у Xiaomi закінчився.", " It comes only through the Xiaomi cloud, and the Xiaomi login has expired.") + (S.robot ? t(" Усе інше працює.", " Everything else works.") : "") + t(" Увійдіть на комп'ютері ще раз, як написано в README.", " Sign in again on your computer, as the README says.") : "";
    const failed = t("Карта не прочиталася.", "The map did not load.") + signIn;
    if (!map) {
      text("map-where", mapFailed ? failed : t("Читаю карту…", "Loading the map…"));
      text("map-hint", "");
      return;
    }
    const known = new Map((rooms?.rooms ?? map.names).map((r) => [String(r.id), r]));
    const r = S?.robot;
    $("map").setAttribute("aria-label", t("Карта квартири. Кімнати можна вибрати й у списку «Де».", "The map of the home. The rooms can also be chosen in the list “Where”."));
    RobotMap.draw($("map"), map, {
      names: Object.fromEntries([...known].map(([id, room]) => [id, room.name ?? id])),
      chosen: canChoose() ? pick.rooms : [],
      canChoose: canChoose(),
      robot: r && (r.status === 15 || (r.faultsLive && r.faults.length)) ? "bad" : "ok",
      showPath: !atDock(),
    });
    const id = map.robot && RobotMap.roomAt(map, map.robot);
    const room = id && known.has(id) ? roomName(known.get(id)) : null;
    const lost = !map.live || !r;
    const old = map.atMs && S.now - map.atMs > 12 * 3600_000;
    text(
      "map-where",
      [
        mapFailed ? t("Нова карта не прочиталася, це попередня.", "The new map did not load, this is the one before.") + signIn : "",
        lost ? t("Робот не на зв'язку.", "The robot does not answer.") : "",
        !map.robot ? t("Де робот, невідомо.", "Where the robot is, is unknown.") : atDock() ? t("Робот на базі.", "The robot is on its dock.") : lost ? t(`Востаннє був тут: ${room ?? "див. карту"}.`, `Last seen here: ${room ?? "see the map"}.`) : room ? t(`Робот тут: ${room}.`, `The robot is here: ${room}.`) : "",
        map.atMs ? t("Карта станом на ", "Map as of ") + (old ? dayTime(map.atMs) : time(map.atMs, { hour: "2-digit", minute: "2-digit" })) + "." : "",
      ].filter(Boolean).join(" "),
    );
    text("map-hint", canChoose() && map.areas.length ? t("Торкніться однієї чи кількох кімнат, щоб прибрати лише їх.", "Tap one or more rooms to clean only those.") : "");
  }

  function drawAuto() {
    drawSaved();
    if (!auto) return;
    $("times").replaceChildren(
      ...auto.times.map((x) => el("button", { type: "button", data: { time: x }, "aria-label": t(`Прибрати час ${x}`, `Remove ${x}`) }, `${x} ×`)),
    );
    options("days", "checkbox", Object.entries(CHOICE.days).map(([k, v]) => [k, L(v)]), (v) => auto.days.includes(v));
    $("trigger").replaceChildren(...Object.entries(CHOICE.trigger).map(([k, v]) => el("option", { value: k, selected: k === auto.trigger }, L(v))));
    const waits = [...new Set([5, 10, 20, 30, 60, auto.waitMinutes])].sort((a, b) => a - b);
    $("wait").replaceChildren(...waits.map((n) => el("option", { value: String(n), selected: n === auto.waitMinutes }, t(`${n} хв`, `${n} min`))));
  }

  /** The time that waits in the field to be added, if the owner typed one. */
  const typedTime = () => (typed && auto && !auto.times.includes($("newtime").value) ? $("newtime").value : "");
  const same = (a, b) => JSON.stringify([a].flat().sort()) === JSON.stringify([b].flat().sort());
  /** The fields of the form that the owner changed. */
  const changed = () => Object.keys(auto ?? {}).filter((k) => !same(auto[k], base[k]));
  const unsaved = () => changed().length > 0 || typedTime() !== "";

  /**
   * What was changed elsewhere, for example by Claude, comes into the form, and what the owner changed here stays:
   * a time added here joins the times saved there.
   */
  function takeSettings({ times, days, trigger, waitMinutes }) {
    const now = { times, days, trigger, waitMinutes };
    const mine = auto ?? now;
    const was = base ?? now;
    const list = (k) => [...mine[k].filter((x) => now[k].includes(x) || !was[k].includes(x)), ...now[k].filter((x) => !mine[k].includes(x) && !was[k].includes(x))];
    const one = (k) => (mine[k] === was[k] ? now[k] : mine[k]);
    auto = { times: list("times").sort(), days: list("days"), trigger: one("trigger"), waitMinutes: one("waitMinutes") };
    base = now;
    mixed = changed().length > 0 && (mixed || ["times", "days"].some((k) => !same(mine[k], was[k]) && !same(now[k], was[k]) && !same(now[k], mine[k])));
    if (mine === now || JSON.stringify(auto) !== JSON.stringify(mine)) drawAuto();
  }

  /** The switch, and whether the server has everything that the form shows. */
  function drawSaved() {
    const on = switching ?? S?.auto.enabled ?? false;
    $("auto-on").checked = on;
    text("auto-word", switching !== null ? t("Зберігаю…", "Saving…") : on ? t("Увімкнено", "On") : t("Вимкнено", "Off"));
    $("save").setAttribute("aria-disabled", savingForm); // not `disabled`: that would take the keyboard's focus away
    text("unsaved", savingForm ? t("Зберігаю…", "Saving…")
      : mixed && changed().length ? t("Є незбережені зміни. Час або дні тим часом змінили і в іншому місці, тут показано все разом. Перевірте, перш ніж зберегти.", "There are unsaved changes. The times or days were changed elsewhere too, and here you see both changes together. Check them before you save.")
      : unsaved() ? t("Є незбережені зміни. Поки що діють попередні налаштування.", "There are unsaved changes. Until you save, the previous settings apply.") : "");
  }

  /** The automation does nothing without the home's time zone. */
  function drawZone() {
    const missing = S.tzProblem === "missing";
    const on = S.auto.enabled && !!S.tzProblem;
    text(
      "zone",
      !S.tzProblem ? t(`Часовий пояс дому: ${S.tz}.`, `The home's time zone: ${S.tz}.`)
        : missing ? t("Часовий пояс дому: не вказано.", "The home's time zone: not set.")
        : t(`Часовий пояс дому: «${S.tzName}», такого не існує.`, `The home's time zone: “${S.tzName}”, which does not exist.`),
    );
    text(
      "tz-bad",
      !S.tzProblem ? ""
        : (missing ? t("Поки що сухе саме не запуститься: не вказано часовий пояс дому. Укажіть його в TIMEZONE, наприклад Europe/Kyiv, як написано в README.", "For now no dry clean starts by itself: the time zone of the home is not set. Set TIMEZONE, for example to Europe/Kyiv, as the README says.")
          : t(`Поки що сухе саме не запуститься: часового поясу «${S.tzName}» не існує. Виправте TIMEZONE, наприклад на Europe/Kyiv, як написано в README.`, `For now no dry clean starts by itself: there is no time zone called “${S.tzName}”. Correct TIMEZONE, for example to Europe/Kyiv, as the README says.`)) +
          t(` Доти час на цій сторінці показано за ${S.zone}.`, ` Until then the times on this page are in ${S.zone}.`),
    );
    $("tz-bad").hidden = !S.tzProblem;
    text("note-tz", !on ? "" : t(`«Сухе замість пропущеного вологого» зараз не працює: ${missing ? "не вказано часовий пояс дому" : "часовий пояс дому вказано неправильно"} (TIMEZONE). Подробиці нижче, біля цього налаштування.`, `“Dry clean instead of a missed wet one” is on hold: the home's time zone (TIMEZONE) is ${missing ? "not set" : "not a valid name"}. The details are below, next to that setting.`));
    $("note-tz").hidden = !on;
    return on;
  }

  /** Before the first answer there is only the top of the page: that it is loading, or why it did not load. */
  function drawWait() {
    text("head", failed ? t("Стан робота не прочитався", "The robot's state did not load") : t("Читаю стан робота…", "Reading the robot's state…"));
    text("sub", failed ? L(PROBLEM[trouble(failed)] ?? PROBLEM.program) + (failed.detail ? ` (${fromServer(failed.detail)})` : "") : "");
    $("fault").hidden = true;
    $("again").hidden = !failed;
    $("led").setAttribute("fill", "#b9bbc3");
    drawButtons("acts", failed || slow ? ["stop", "dock"] : []);
  }

  /** What changes by itself: the robot, the buttons that fit its state, the history. */
  function draw() {
    $("app").hidden = !signedIn;
    $("app").toggleAttribute("data-wait", !S);
    drawSaved();
    if (!S) return drawWait();
    text("version", ` · ${S.version}`);
    $("again").hidden = true;
    const r = S.robot;
    const problem = S.problem;
    const faults = r?.faults ?? [];
    text("head", stale ? t("Дивлюся, що робить робот…", "Looking at what the robot is doing…") : r ? L(STATUS[r.status] ?? ["Стан невідомий", "Unknown state"]) : problem === "offline" ? t("Робот не в мережі", "The robot is offline") : t("Немає зв'язку з роботом", "No connection to the robot"));
    const job = r?.areaM2 != null && r.minutes != null ? t(`${r.areaM2}\u00a0м² за ${r.minutes}\u00a0хв`, `${r.areaM2}\u00a0m² in ${r.minutes}\u00a0min`) : null;
    text("sub", stale ? "" : !r ? L(PROBLEM[problem === "offline" && S.way !== "cloud" ? "offline_direct" : problem] ?? PROBLEM.program) : (S.waiting.start || starting) && !halted && !r.cleaning ? t("Команду надіслано, чекаю, поки робот поїде.", "Command sent, waiting for the robot to move.") : !job ? "" : r.cleaning ? t(`Прибрано ${job}.`, `Cleaned ${job}.`) : t(`Останнє прибирання: ${job}.`, `Last clean: ${job}.`));
    text("fault", faults.map((c) => L(FAULT[c] ?? [`Код помилки ${c}`, `Fault code ${c}`])).join(". ") + (r && !r.faultsLive && faults.length ? t(" (остання збережена помилка, могла вже минути)", " (the last stored fault, it may be over)") : ""));
    $("fault").hidden = faults.length === 0;

    // The robot may be driving although its state did not read: stopping it needs no state.
    const can = { ...(r?.can ?? (["no_login", "unsupported"].includes(problem) ? {} : { stop: true, dock: true })) };
    if (starting) can.stop = true;
    drawButtons("acts", ["resume", "pause", "stop", "dock", "stop_wash", "stop_dry"].filter((c) => can[c]));
    drawButtons("dockb", ["wash_mop", "dry_mop", "empty_dust", "locate"], (c) => !can[c]);
    $("dock").style.display = r?.cleaning ? "none" : "";
    $("bot").style.transform = r?.cleaning ? "translateX(10px)" : "";
    $("led").setAttribute("fill", !r ? "#b9bbc3" : faults.length || r.status === 15 ? "#d3281b" : "#1557e0");

    const unknown = t("невідомо", "unknown");
    const water = (names) => {
      if (!r || !r.faultsLive) return [unknown, false];
      const bad = faults.find((c) => names[c]);
      return bad ? [L(names[bad]), true] : [t("без зауважень", "no warning"), false];
    };
    const facts = [
      [t("Заряд", "Battery"), r?.battery == null ? unknown : `${r.battery}%`, r?.battery != null && r.battery < 15],
      [t("Чиста вода", "Clean water"), ...water(CLEAN_WATER)],
      [t("Брудна вода", "Dirty water"), ...water(DIRTY_WATER)],
    ];
    $("facts").replaceChildren(...facts.map(([name, value, bad]) => el("div", {}, el("dt", {}, name), el("dd", { className: bad ? "bad" : "" }, value))));

    const note = S.model && !S.model.verified && !["unsupported", "no_login"].includes(problem)
      ? t(`Модель ${S.model.name ?? S.model.code} на справжньому роботі ще ніхто не перевіряв. Щось може працювати інакше.`, `Nobody has tried the model ${S.model.name ?? S.model.code} on a real robot yet. Something may work differently.`)
      : "";
    const home = S.place === "home" ? t("Програма працює на вашому комп'ютері. Поки він вимкнений або спить, панель не відкриється, а сухе прибирання саме не запуститься.", "The program runs on your own computer. While that computer is off or asleep, this panel does not open and no dry clean starts by itself.") + (S.model ? ` ${L(HOME_WAY[S.way])}` : "") : "";
    text("note-text", [home, note].filter(Boolean).join(" "));
    $("note").hidden = !drawZone() && !home && !note;

    drawStart();
    drawParts();
    $("confirm-times").hidden = !S.auto.confirmTimes;
    text(
      "next",
      !S.auto.enabled ? ""
        : !S.auto.times.length || !S.auto.days.length ? t("Додайте хоча б один час і один день: без них сухе саме не запуститься.", "Add at least one time and one day: without them no dry clean starts by itself.")
        : S.auto.nextCheckMs && !S.auto.confirmTimes ? t(`Наступна перевірка: ${dayTime(S.auto.nextCheckMs)} (${S.zone}).`, `Next check: ${dayTime(S.auto.nextCheckMs)} (${S.zone}).`) : "",
    );
    $("hist").replaceChildren(
      ...(S.events.length ? S.events.map((e) => el("li", {}, el("span", { className: "soft" }, dayTime(e.atMs)), el("span", { lang: "en" }, e.text))) : [el("li", {}, el("span", {}, t("Поки нічого.", "Nothing yet.")))]),
    );
  }

  /** Only when they change: a button that is replaced under the finger does not get the press. */
  function drawButtons(id, commands, off = () => false) {
    const list = commands.map((c) => [c, L(COMMAND[c]), off(c) || (URGENT.includes(c) ? going.has(c) : busy)]);
    const key = JSON.stringify(list);
    if ($(id).dataset.shown === key) return;
    $(id).dataset.shown = key;
    $(id).replaceChildren(...list.map(([c, label, disabled]) => el("button", { type: "button", disabled, data: { command: c } }, label)));
  }

  function drawStart() {
    const r = S?.robot;
    const wet = pick.mode !== "dry";
    $("water-set").hidden = !wet;
    const chosen = (rooms?.rooms ?? []).filter((x) => pick.rooms.includes(String(x.id))).map(roomName);
    const list = [
      L(CHOICE.mode[pick.mode]),
      chosen.length ? chosen.join(", ") : t("Уся квартира", "Whole home"),
      pick.suction && t("всмоктування ", "suction ") + L(CHOICE.suction[pick.suction]).toLowerCase(),
      wet && pick.water && t("води ", "water ") + L(CHOICE.water[pick.water]).toLowerCase(),
      pick.passes && t("проходи: ", "passes: ") + pick.passes,
      pick.carpets && !$("carpets-set").hidden && t("килими не чіпати", "carpets left alone"),
    ];
    const noWater = wet && r?.faultsLive && r.faults.some((c) => CLEAN_WATER[c] || DIRTY_WATER[c]);
    text(
      "sum",
      halted ? t("Скасовую запуск…", "Cancelling the start…")
        : starting ? t("Перевіряю, чи робот поїхав…", "Checking that the robot moves…")
        : !r ? t("Робот не на зв'язку.", "The robot does not answer.")
        : pick.again ? t("Кімнати на карті змінилися. Виберіть ще раз, де прибирати.", "The rooms on the map have changed. Choose again where to clean.")
        : pick.rooms.length && !rooms ? t("Кімнати ще не прочиталися.", "The rooms have not loaded yet.")
        : !r.can.start ? t("Робот зайнятий або його стан невідомий.", "The robot is busy or its state is unknown.")
        : list.filter(Boolean).join(" · ") + (noWater ? t(". Спершу перевірте воду.", ". Check the water first.") : ""),
    );
    // The top of the page may be out of sight: until the check ends, Stop is here too.
    drawButtons("halt", starting ? ["stop"] : []);
    $("halt").hidden = !starting;
    $("start").disabled = busy || !r?.can.start || pick.again || (pick.rooms.length > 0 && !rooms);
  }

  function drawParts() {
    if (!parts) {
      $("parts").replaceChildren(
        partsFailed ? el("button", { type: "button", className: "link", data: { load: "parts" } }, t("Не прочиталося. Спробувати ще", "Did not load. Try again")) : el("p", { className: "soft" }, t("Читаю…", "Loading…")),
      );
      return;
    }
    $("parts").replaceChildren(
      ...parts.map((p) => {
        const left = p.percent === null ? t("невідомо", "unknown") : `${p.percent}%${p.hours === null ? "" : `, ${p.hours}\u00a0${t("год", "h")}`}`;
        const fill = el("u");
        fill.style.width = `${p.percent ?? 0}%`;
        const row = el("div", { className: p.percent !== null && p.percent < 15 ? "part low" : "part" }, el("div", {}, el("span", {}, L(PART[p.id])), el("span", { className: "left" }, left)), el("i", {}, fill));
        if (p.reset) row.append(el("button", { type: "button", className: "link", disabled: busy, data: { reset: p.id }, "aria-label": `${t("Скинути", "Reset")}: ${L(PART[p.id])}` }, t("Скинути", "Reset")));
        return row;
      }),
    );
  }

  // ---- reading ----

  /** Why /api/state itself did not answer; the robot's cloud is not to blame for that. */
  const trouble = ({ code }) => (code === "network" && S?.place === "home" ? "network_home" : code === "error" ? "program" : code);

  let timer;
  /** The latest reading of the state while it is on its way, and its number. */
  let reading = null;
  let reads = 0;
  /** The same reading, also after it has ended: who waited for an older one gets the result of this one. */
  let latest = null;
  /**
   * `fresh`: after a command. A reading that began earlier shows the robot as it was before the command:
   * the new one does not wait for it, and its answer is dropped. Gives true when the state was read.
   */
  function refresh(fresh = false) {
    clearTimeout(timer);
    if (!signedIn || (reading && !fresh)) return reading;
    return (reading = latest = read(++reads, fresh));
  }

  async function read(mine, fresh) {
    const late = !S && setTimeout(() => {
      slow = true;
      draw();
    }, 3000);
    const got = await api("/api/state");
    clearTimeout(late);
    if (mine !== reads) return latest;
    reading = null;
    if (!signedIn) return;
    stale = false;
    try {
      show(got);
    } catch (e) {
      console.error(e); // one bad drawing must not end the refreshing
    }
    // A hidden page asks nothing; it catches up when it is shown again. The robot needs a moment to obey a command.
    if (!document.hidden) timer = setTimeout(() => refresh(), fresh ? 3000 : 15_000);
    return got.ok;
  }

  function show(got) {
    if (got.ok) {
      const first = S === null;
      const model = S?.model?.code;
      S = got;
      S.zone = zoneOf(got.tz);
      failed = null;
      // While a save is on its way this may be from before it; the reading after the save counts.
      if (!saving) takeSettings(got.auto);
      if (first || model !== got.model?.code) drawForms();
      else draw();
      drawMap();
      // The robot began or stopped doing something: its place on the map is old now.
      const doing = `${noMap()} ${got.robot?.status}`;
      if (doing !== mapFor) {
        mapFor = doing;
        loadMap();
      }
      if (got.robot && !rooms && !roomsFailed) loadRooms();
      if (got.robot && !parts && !partsFailed) loadParts();
    } else if (S) {
      S = { ...S, robot: null, problem: trouble(got) };
      draw();
      drawMap();
    } else {
      failed = got;
      draw();
    }
  }

  let mapTimer;
  let mapReading = false;
  /** Whether there can be a map, and the robot's status, when the map was last asked for. */
  let mapFor = null;
  /** The robot sends a new map every few tens of seconds while it drives, and hardly ever on its dock. */
  async function loadMap() {
    clearTimeout(mapTimer);
    if (!signedIn || mapReading || noMap()) return;
    mapReading = true;
    const got = await api("/api/map");
    try {
      if (!got.ok) throw new Error(got.code);
      const ready = await RobotMap.prepare(got, map);
      if (signedIn) map = ready;
      mapFailed = false;
    } catch {
      mapFailed = true;
    }
    mapReading = false;
    if (!signedIn) return;
    drawMap();
    // The robot has another map than the list of rooms was read for.
    if (rooms && !mapFailed && map.live && map.mapUid !== rooms.mapUid) loadRooms();
    if (!document.hidden) mapTimer = setTimeout(loadMap, S?.robot && !atDock() && S.robot.status !== 1 ? 20_000 : 60_000);
  }

  async function loadRooms() {
    roomsFailed = false;
    const got = await api("/api/rooms");
    if (got.ok) rooms = got;
    else roomsFailed = true;
    drawRooms();
    drawStart();
  }
  async function loadParts() {
    partsFailed = false;
    drawParts();
    const got = await api("/api/parts");
    if (got.ok) parts = got.parts;
    else partsFailed = true;
    drawParts();
  }

  const noAnswer = () => toast(t("Сервер не відповів. Команда могла дійти: гляньте, що робить робот.", "The server did not answer. The command may have arrived: look at what the robot is doing."), 12_000);

  /** Stop, pause and dock go out at once, also while a start is being checked or another of them is on its way. */
  async function sendUrgent(c, done) {
    if (going.has(c)) return;
    going.add(c);
    // An answer that never comes must not keep the owner from pressing again.
    setTimeout(() => going.delete(c) && draw(), 5000);
    const looks = c !== "stop_wash";
    toast(t(`«${COMMAND[c][0]}»: надсилаю${looks ? " і дивлюся, чи робот послухається" : ""}…`, `${COMMAND[c][1]}: sending${looks ? ", then looking whether the robot obeys" : ""}…`), 60_000);
    const mine = toasts;
    const before = halted; // one that was accepted counts, whatever becomes of this one
    halted = starting;
    draw();
    const got = await api("/api/command", { command: c });
    // A newer command took over the look, and this page already tells about that one.
    if (got.newer && mine !== toasts) return;
    going.delete(c);
    if (!signedIn) return;
    if (got.code === "network") noAnswer();
    else done(got);
    stale = got.ok || ["network", "unconfirmed", "not_obeyed"].includes(got.code);
    if (!got.ok && got.obeyed === undefined && !before) halted = false;
    draw();
    await refresh(true);
  }

  /** Sends one command at a time and then looks at the robot again. */
  async function send(path, body, done) {
    if (busy) return;
    busy = true;
    const mine = toasts;
    draw();
    const got = await api(path, body);
    if (!signedIn) return;
    if (got.code === "network") noAnswer();
    else if (!got.newer || mine === toasts) done(got);
    // The next command, and hiding Stop after a start, wait for the state after this one.
    await refresh(true);
    busy = starting = halted = false;
    draw();
  }

  // ---- commands ----

  function start() {
    if (busy) return;
    toast(t("Перевіряю, чи робот поїхав. Це займає до пів хвилини.", "Checking that the robot moves. This takes up to half a minute."), 60_000);
    const body = { mode: pick.mode, rooms: pick.rooms.map(Number), mapUid: pick.rooms.length ? pick.mapUid : null };
    if (pick.suction) body.suction = pick.suction;
    if (pick.water && pick.mode !== "dry") body.water = pick.water;
    if (pick.passes) body.passes = Number(pick.passes);
    if (pick.carpets && !$("carpets-set").hidden) body.carpets = "avoid";
    starting = true;
    send("/api/clean", body, (got) => {
      const w = got.wrongMode;
      const does = w && L(STATUS[w.status] ?? ["Стан невідомий", "Unknown state"]);
      const unchanged = got.notApplied?.length ? `\n${t("Деякі налаштування не змінено. ", "Not changed: ")}${fromServer(got.notApplied.join("; "))}.` : "";
      const lost =
        (w ? `\n${t(`Увага: ви вибрали «${L(CHOICE.mode[w.asked])}», а робот робить інше: «${does}». Якщо так не треба, натисніть «Стоп».`, `Careful: you chose “${L(CHOICE.mode[w.asked])}”, but the robot is doing something else: “${does}”. If that is not what you want, press Stop.`)}` : "") + unchanged;
      if (got.code === "started" && got.gone) {
        toast(t("Робот поїхав, але зараз підлогу не прибирає. Що він робить, видно вгорі.", "The robot set off, but it is not cleaning the floor now. You see at the top what it is doing.") + unchanged, 15_000);
        scrollTo({ top: 0 });
      } else if (got.code === "started") {
        toast(t("Робот поїхав.", "The robot is moving.") + lost, lost ? 15_000 : 7000);
        scrollTo({ top: 0 });
      } else if (got.stoppedByHand) toast(t("Робот рушив, але вже не прибирає: схоже, його зупинили кнопкою на роботі або в Mi Home. Повторно запуск не надсилається.", "The robot set off, but it is no longer cleaning: it looks like somebody stopped it at the robot or in Mi Home. The start is not sent again.") + lost, 15_000);
      else if (got.code === "accepted") toast(t("Команду прийнято, але робот ще не рушив. Програма сама перевірить ще раз за кілька хвилин.", "The command was accepted, but the robot has not moved yet. The program will check again in a few minutes.") + lost, 15_000);
      else if (got.code === "cancelled") halted || toast(t("Запуск скасовано.", "The start was cancelled.")); // the answer to Stop says more
      else {
        toast(refused(t("Прибирання не запущено.", "The clean did not start."), got), 15_000);
        if (got.code === "error") loadRooms();
      }
    });
  }

  /** What came of stop, pause or "to the dock", once the program has looked at the robot. */
  function tellHalt(c, { obeyed, status, starting: before, again, late, newer }) {
    const say = (ms, uk, en) => toast(t(`«${COMMAND[c][0]}»: ${uk}`, `${COMMAND[c][1]}: ${en}`), ms);
    if (newer) return say(5000, "після цього надійшла інша команда.", "another command came after it.");
    if (obeyed) {
      const [uk, en] = {
        stop: ["робот більше не прибирає.", "the robot is not cleaning any more."],
        pause: again ? ["програма надіслала після неї «Стоп», і робот стоїть.", "the program sent Stop after it, and the robot stands still."] : ["робот стоїть.", "the robot stands still."],
        dock: ["робот їде на базу або вже на ній.", "the robot is on its way to the dock or there already."],
      }[c];
      if (!before) return say(5000, uk, en);
      return say(15_000, `${uk} Але перед цим прибирання вже запускали: якщо робот усе ж поїде, натисніть «Стоп» ще раз.`, `${en} But a start was on its way before it: if the robot still sets off, press Stop again.`);
    }
    if (late) say(15_000, `робот не послухався, тож програма щойно надіслала ${c === "pause" ? "«Стоп»" : "команду ще раз"}. Гляньте, що він робить.`, `the robot did not obey, so the program has just sent ${c === "pause" ? "Stop" : "the command once more"}. Look at what it is doing.`);
    else if (obeyed === false && c === "dock" && ![3, 4, 8, 10, 16, 17, 19, 20].includes(status)) say(15_000, `команду надіслано, але робот не поїхав на базу.${[1, 15, 128].includes(status) ? " Можливо, він уже на ній." : ""}`, `the command was sent, but the robot has not set off to the dock.${[1, 15, 128].includes(status) ? " It may be on the dock already." : ""}`);
    else if (obeyed === false) say(15_000, "команду надіслано, але робот їде далі. Спробуйте ще раз або натисніть кнопку на самому роботі.", "the command was sent, but the robot goes on. Press it again, or press the button on the robot.");
    else if ([7, 12, 14].includes(status)) say(15_000, "команду надіслано, але база ще працює. Якщо робот поїде, натисніть «Стоп» ще раз.", "the command was sent, but the dock is still working. If the robot sets off, press Stop again.");
    else say(15_000, "команду надіслано, але не видно, чи робот послухався. Гляньте на нього.", "the command was sent, but the program could not see whether the robot obeyed. Look at the robot.");
    scrollTo({ top: 0 }); // to Stop
  }

  function command(c) {
    (URGENT.includes(c) ? (done) => sendUrgent(c, done) : (done) => send("/api/command", { command: c }, done))((got) =>
      got.newer || got.obeyed !== undefined ? tellHalt(c, got) : toast(got.ok ? t(`«${COMMAND[c][0]}»: команду прийнято.`, `${COMMAND[c][1]}: the command was accepted.`) : refused(got.code === "unconfirmed" ? t("Команду надіслано, але робот її не підтвердив. Гляньте, що він робить.", "The command was sent, but the robot did not confirm it. Look at what it is doing.") : t("Команда не пройшла.", "The command did not go through."), got), got.ok ? 5000 : 12_000),
    );
  }

  function reset(id) {
    const name = L(PART[id]);
    ask(
      t(`Скинути лічильник «${name}»?`, `Reset the counter “${name}”?`),
      t("Робіть це, лише якщо деталь уже замінено. Старе значення повернути не можна.", "Do this only if the part has been replaced. The old value cannot be brought back."),
      t("Скинути", "Reset"),
      () =>
        send("/api/reset", { part: id }, (got) => {
          const says = { reset: ["Лічильник скинуто.", "The counter is reset."], not_reset: ["Лічильник не скинуто.", "The counter was not reset."] }[got.code] ?? ["Не ясно, чи лічильник скинуто. Подивіться в Mi Home.", "It is not clear whether the counter was reset. Look in Mi Home."];
          toast(got.ok ? L(says) : withDetail(L(says), got.detail), got.ok ? 5000 : 12_000);
          loadParts();
        }),
    );
  }

  let saves = Promise.resolve();
  /** One after another, for the server changes all the settings as one. The robot's commands do not hold them up. */
  async function saveSettings(body) {
    saving++;
    drawSaved();
    const got = await (saves = saves.then(() => api("/api/auto", body)));
    saving--;
    return got;
  }

  let presses = 0;
  /** The switch acts at once and alone: what else was changed in the form stays there, unsaved. */
  async function saveSwitch(on) {
    const mine = ++presses;
    switching = on;
    const got = await saveSettings({ enabled: on });
    if (!signedIn || !S) return;
    if (got.ok) Object.assign(S.auto, { enabled: on, nextCheckMs: null }); // the server tells the next check: turned on, it may be a later one
    if (mine !== presses) return; // pressed again meanwhile: the answer to the last press tells how it ended
    switching = null;
    if (got.ok) toast(on ? t("Збережено: увімкнено.", "Saved: on.") : t("Збережено: вимкнено.", "Saved: off."), 4000);
    else if (got.code === "network") toast(t("Сервер не відповів, тож перемикач міг не зберегтися. Перевірте його, коли з'явиться зв'язок.", "The server did not answer, so the switch may not be saved. Check it when the connection is back."), 12_000);
    else toast(notSaved(got.detail), 12_000);
    draw();
    await refresh(true);
  }

  /** The rest of the form. */
  async function saveAuto() {
    if (!auto || !S || savingForm) return;
    const late = typedTime();
    if (late && auto.times.length >= 6) return toast(t(`Час ${late} не додано: можна не більше шести часів. Нічого не збережено.`, `The time ${late} was not added: six times at most. Nothing was saved.`), 12_000);
    if ((switching ?? S.auto.enabled) && ((!auto.times.length && !late) || !auto.days.length)) return toast(t("Не збережено. Додайте хоча б один час і один день.", "Not saved. Add at least one time and one day."));
    if (late) addTime(late);
    if (auto.times.length > 6) return toast(t("Не збережено: можна не більше шести часів.", "Not saved: six times at most."), 12_000); // some were added elsewhere
    // A second press waits for the end of the first: with nothing left to change it would confirm the times.
    savingForm = true;
    drawSaved();
    const [message, ms] = await sendForm(late);
    savingForm = false;
    if (!signedIn || !auto) return;
    drawSaved();
    toast(message, ms);
  }

  /** Sends only what the owner changed; with nothing changed, the times and days, which confirms them. Gives the message about it. */
  async function sendForm(late) {
    const seen = base;
    if (unsure) await within(5000, refresh(true));
    if (!signedIn || !auto) return [];
    const fields = changed();
    const arrived = unsure && fields.length === 0; // the save whose answer was lost: nothing is left to send
    const confirms = !unsure && fields.length === 0;
    const sent = Object.fromEntries((confirms ? ["times", "days"] : fields).map((k) => [k, auto[k]]));
    if (sent.times || sent.days) {
      // They go out as whole lists. Those of this page may be older than a change made elsewhere, which must not be undone.
      if (!(await within(20_000, refresh(true)))) return [t("Нічого не збережено: налаштування не прочиталися. Спробуйте ще раз.", "Nothing was saved: the settings did not load. Try again."), 12_000];
      if (!same(S.auto.times, seen.times) || !same(S.auto.days, seen.days)) return [t("Поки нічого не збережено: час або дні тим часом змінили в іншому місці. Перевірте їх і натисніть «Зберегти» ще раз.", "Nothing was saved yet: the times or days were changed elsewhere meanwhile. Check them and press Save again."), 12_000];
    }
    const { waitMinutes, ...rest } = sent;
    const got = arrived ? { ok: true } : await saveSettings(waitMinutes === undefined ? rest : { ...rest, wait_minutes: waitMinutes });
    if (!signedIn || !auto) return [];
    const lost = got.code === "network";
    const next = refresh(true);
    if (!got.ok && !lost) return [notSaved(got.detail), 12_000];
    if (got.ok) Object.assign(base, sent);
    // What is in force now is what the server says, not what this page sent.
    const read = await within(5000, next);
    if (!signedIn || !auto) return [];
    const inForce = read && (confirms ? !S.auto.confirmTimes : fields.every((k) => same(S.auto[k], sent[k])));
    unsure = lost && !inForce && !confirms;
    if (lost && !inForce) {
      return [confirms ? t("Сервер не відповів, тож час міг не підтвердитися. Спробуйте ще раз.", "The server did not answer, so the times may not be confirmed. Try again.")
        : t("Сервер не відповів, тож зміни могли не зберегтися. Спробуйте ще раз.", "The server did not answer, so the changes may not be saved. Try again."), 12_000];
    }
    const { times, days, confirmTimes } = S?.auto ?? {};
    const when = read ? `: ${times.join(", ") || t("часу не вказано", "no times")}; ${days.length === 7 ? t("щодня", "every day") : days.map((d) => L(CHOICE.days[d])).join(", ") || t("днів не вказано", "no days")}` : "";
    const more = (late ? t(` Час ${late} з поля теж додано.`, ` The time ${late} from the field was added too.`) : "") +
      (read && confirmTimes ? t(" Час ще не підтверджено: перевірте його та натисніть «Зберегти» ще раз.", " The times are not confirmed yet: check them and press Save once more.") : "");
    return [(confirms ? t(`Час підтверджено${when}.`, `The times are confirmed${when}.`) : t(`Збережено${when}.`, `Saved${when}.`)) + more, more ? 7000 : 5000];
  }
  /** What the promise gives, or nothing if it takes longer. */
  const within = (ms, promise) => Promise.race([promise, new Promise((resolve) => setTimeout(resolve, ms))]);

  function addTime(v) {
    auto.times = [...auto.times, v].sort();
    typed = false;
    drawAuto();
  }

  // ---- sign-in ----

  /** GitHub's or Google's sign-in ended without a session: the reason is in the address, shown once. */
  let signInFailed = /^#signin=(\w+)$/.exec(location.hash)?.[1] ?? null;
  if (signInFailed) history.replaceState(null, "", location.pathname);

  function showLogin(answer = {}) {
    signedIn = false;
    clearTimeout(timer);
    clearTimeout(mapTimer);
    S = rooms = parts = auto = base = map = mapFor = failed = switching = null;
    // A reading that is still on its way belongs to the ended session.
    reading = latest = null;
    reads++;
    going.clear();
    mapFailed = mapReading = false;
    $("map").replaceChildren();
    roomsFailed = partsFailed = typed = busy = starting = halted = savingForm = unsure = mixed = stale = slow = false;
    if ($("ask").open) $("ask").close();
    $("toast").hidden = true;
    // Only for those who are signed in: a stranger need not know which version runs here.
    text("version", "");
    $("login").hidden = false;
    drawForms();
    if (answer.ways) ways = answer.ways;
    $("with-github").hidden = !ways.github;
    $("with-google").hidden = !ways.google;
    // With nothing on, the password field stays under the message that says how to make one.
    $("with-password").hidden = !ways.password && (ways.github || ways.google);
    loginMessage(answer.code === "password_off" ? answer.code : signInFailed);
    signInFailed = null;
  }
  function loginMessage(code) {
    const says = {
      wrong_password: ["Неправильний пароль.", "Wrong password."],
      too_many: ["Забагато спроб. Зачекайте хвилину.", "Too many tries. Wait a minute."],
      password_off: ["Пароль ще не створено. Запустіть на комп'ютері npm run password, як написано в README.", "There is no password yet. Run npm run password on your computer, as the README says."],
      expired: ["Вхід тривав задовго або почався в іншому браузері. Спробуйте ще раз.", "The sign-in took too long or began in another browser. Try again."],
      cancelled: ["Вхід скасовано.", "The sign-in was cancelled."],
      not_allowed: ["Цей акаунт не має доступу до пилососа.", "This account has no access to the vacuum."],
      network: PROBLEM.network,
    }[code] ?? ["Не вдалося ввійти. Оновіть сторінку й спробуйте ще раз.", "Could not sign in. Reload the page and try again."];
    text("login-msg", code ? L(says) : "");
    $("login-msg").hidden = !code;
  }

  $("loginf").addEventListener("submit", async (e) => {
    e.preventDefault();
    const got = await api("/login", { password: $("pass").value });
    if (!got.ok) return loginMessage(got.code);
    $("pass").value = "";
    loginMessage(null);
    $("login").hidden = true;
    leaving = null;
    signedIn = true;
    draw();
    refresh();
  });
  for (const way of ["github", "google"]) {
    $(`with-${way}`).addEventListener("click", async () => {
      const got = await api("/login/start", { with: way });
      if (got.ok) location.assign(got.url);
      else loginMessage(got.code);
    });
  }
  async function signOut() {
    // The answer to a reading may bring a new cookie. After /logout that would sign this browser in again.
    // Commands go on: Stop must arrive (see api).
    readings.abort();
    readings = new AbortController();
    const got = await (leaving = api("/logout", {}));
    if (got.code !== "network") return showLogin(got);
    leaving = null;
    toast(L(PROBLEM.network));
  }
  $("out").addEventListener("click", () => {
    if (!unsaved()) return signOut();
    ask(t("Вийти без збереження?", "Sign out without saving?"), t("Зміни, які ще не збережено, пропадуть.", "The changes that are not saved yet will be lost."), t("Вийти", "Sign out"), signOut);
  });

  // ---- the owner's hand ----

  document.addEventListener("click", (e) => {
    const d = e.target.closest?.("button")?.dataset;
    if (!d) return;
    if (d.command) command(d.command);
    if (d.reset) reset(d.reset);
    if (d.load === "rooms") loadRooms();
    if (d.load === "parts") loadParts();
    if (d.load === "map") loadMap();
    if (d.load === "state") {
      failed = null;
      draw();
      refresh(true);
    }
    if (d.time) {
      auto.times = auto.times.filter((x) => x !== d.time);
      if ($("newtime").value === d.time) typed = false; // or the field would bring it back
      drawAuto();
    }
  });
  /** Rooms chosen on the map or in the list; none = the whole home. */
  function chooseRooms(ids) {
    pick.again = false;
    pick.mapUid = rooms?.mapUid ?? null;
    pick.rooms = ids;
    for (const x of document.querySelectorAll("[name=rooms]")) x.checked = x.value === "all" ? ids.length === 0 : ids.includes(x.value);
    drawMap();
    drawStart();
  }
  $("map").addEventListener("click", (e) => {
    const id = e.target.dataset?.room;
    if (!id || !canChoose() || !rooms.rooms.some((r) => String(r.id) === id)) return;
    chooseRooms(pick.rooms.includes(id) ? pick.rooms.filter((x) => x !== id) : [...pick.rooms, id]);
  });
  new ResizeObserver(() => RobotMap.fit($("map"))).observe($("map"));

  document.addEventListener("change", (e) => {
    const { name, id, value, checked } = e.target;
    if (["mode", "suction", "water", "passes"].includes(name)) pick[name] = value;
    else if (id === "carpets") pick.carpets = checked;
    else if (name === "rooms") {
      return chooseRooms(value === "all" ? [] : [...document.querySelectorAll("[name=rooms]:checked")].map((x) => x.value).filter((x) => x !== "all"));
    } else if (id === "auto-on") return saveSwitch(checked);
    else if (auto && ["days", "trigger", "wait"].includes(name || id)) {
      auto.days = [...document.querySelectorAll("[name=days]:checked")].map((x) => x.value);
      auto.trigger = $("trigger").value;
      auto.waitMinutes = Number($("wait").value);
      return drawSaved();
    } else return;
    drawStart();
  });
  // Only the button starts a clean: Enter on one of the choices must not send the robot off.
  $("clean").addEventListener("submit", (e) => e.preventDefault());
  $("start").addEventListener("click", start);
  $("autof").addEventListener("submit", (e) => {
    e.preventDefault();
    saveAuto();
  });
  // Enter on a checkbox would press Save. On the switch it switches, on a day it does nothing.
  $("autof").addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.target.type !== "checkbox") return;
    e.preventDefault();
    if (e.target.id === "auto-on" && !e.repeat) e.target.click();
  });
  $("addtime").addEventListener("click", () => {
    const v = $("newtime").value;
    if (auto.times.includes(v)) typed = false; // it is in the list already
    if (!v || auto.times.includes(v)) return drawSaved();
    if (auto.times.length >= 6) return toast(t("Можна не більше шести часів.", "Six times at most."));
    addTime(v);
  });
  $("newtime").addEventListener("input", () => {
    typed = true;
    drawSaved();
  });
  addEventListener("beforeunload", (e) => {
    if (!unsaved() && !saving && !savingForm) return;
    e.preventDefault();
    e.returnValue = true; // for older browsers
  });
  $("toast").addEventListener("click", () => ($("toast").hidden = true));
  $("ask-yes").addEventListener("click", () => {
    $("ask").close();
    afterYes();
  });
  $("ask-no").addEventListener("click", () => $("ask").close());
  $("lang").addEventListener("click", () => {
    lang = lang === "uk" ? "en" : "uk";
    try {
      localStorage.setItem("lang", lang);
    } catch {}
    drawForms();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    refresh();
    loadMap();
  });

  // The page itself is public and empty; whether this browser is signed in, the first answer tells.
  signedIn = true;
  drawForms();
  refresh();
}
