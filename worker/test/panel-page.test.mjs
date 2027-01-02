// The real public/panel.js on the real public/index.html, without a browser: a small stand-in for the page,
// the clock and the server. Run: npm run test:page
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const read = (name) => readFileSync(new URL(`../public/${name}`, import.meta.url), "utf8");
const HTML = read("index.html");
const SCRIPT = read("panel.js");

// ---- the page ----

const VOID = ["meta", "link", "input", "path", "circle", "br", "img"];
/** Only what panel.js uses. As in a browser, a disabled control takes no presses, and an unknown id is null. */
class Element {
  constructor(tag, page) {
    Object.assign(this, { tag, page, parent: null, children: [], attributes: {}, dataset: {}, listeners: {}, hidden: false, disabled: false, checked: false, own: "", type: "", name: "", className: "", open: false, selected: false, style: {} });
  }
  get id() {
    return this.attributes.id ?? "";
  }
  set id(v) {
    this.attributes.id = v;
  }
  get value() {
    return this.tag === "select" ? (this.children.find((o) => o.selected)?.value ?? "") : this.own;
  }
  set value(v) {
    this.own = v;
  }
  get textContent() {
    return this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("");
  }
  set textContent(v) {
    this.replaceChildren(String(v));
  }
  append(...nodes) {
    for (const n of nodes) {
      if (n instanceof Element) n.parent = this;
      this.children.push(n);
    }
  }
  replaceChildren(...nodes) {
    for (const c of this.children) if (c instanceof Element) c.parent = null;
    this.children = [];
    this.append(...nodes);
  }
  setAttribute(k, v) {
    this.attributes[k] = String(v);
    if (["type", "value", "name"].includes(k)) this[k] = String(v);
    if (["hidden", "disabled", "checked"].includes(k)) this[k] = true;
    if (k.startsWith("data-")) this.dataset[k.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = String(v);
  }
  toggleAttribute(k, on) {
    if (on) this.attributes[k] = "";
    else delete this.attributes[k];
  }
  closest(tag) {
    return this.tag === tag ? this : (this.parent?.closest(tag) ?? null);
  }
  *all() {
    for (const c of this.children) {
      if (!(c instanceof Element)) continue;
      yield c;
      yield* c.all();
    }
  }
  addEventListener(type, f) {
    (this.listeners[type] ??= []).push(f);
  }
  /** True unless the page prevented what the browser would do next. */
  fire(type, event = {}) {
    let goesOn = true;
    const e = { target: this, preventDefault: () => (goesOn = false), ...event };
    for (let at = this; at; at = at.parent) for (const f of at.listeners[type] ?? []) f(e);
    return goesOn;
  }
  click() {
    if (this.type === "checkbox") {
      this.checked = !this.checked;
      this.fire("change");
    } else this.fire("click");
  }
  showModal() {
    this.open = true;
  }
  close() {
    this.open = false;
  }
}

function parse(html) {
  const root = new Element("#document");
  let at = root;
  for (const [, comment, close, tag, attrs, words] of html.matchAll(/(<!--[\s\S]*?-->|<!doctype[^>]*>)|<\/([\w-]+)>|<([\w-]+)((?:\s+[\w-]+(?:="[^"]*")?)*)\s*\/?>|([^<]+)/gi)) {
    if (comment) continue;
    if (close) at = at.parent;
    else if (words) at.append(words);
    else if (tag) {
      const e = new Element(tag);
      for (const [, k, v = ""] of attrs.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) e.setAttribute(k, v);
      at.append(e);
      if (!VOID.includes(tag)) at = e;
    }
  }
  assert.equal(at, root, "a tag of index.html is not closed");
  return root;
}

const CAN = { start: false, pause: false, resume: false, stop: false, dock: false, locate: true, wash_mop: false, dry_mop: false, empty_dust: false, stop_wash: false, stop_dry: false };
const robot = (status, can, cleaning = false) => ({ status, cleaning, battery: 90, areaM2: 1, minutes: 1, faults: [], faultsLive: true, can: { ...CAN, ...can } });
const DOCKED = robot(9, { start: true });
const VACUUMING = robot(4, { pause: true, stop: true, dock: true }, true);
const NOW = Date.UTC(2026, 11, 31, 8, 0);

function newState() {
  return {
    ok: true, version: "1.2.3", now: NOW, tz: "Europe/Kyiv", tzProblem: null, tzName: "Europe/Kyiv", place: "cloud", way: "cloud", relogin: false,
    model: { code: "m", name: "X20 Max", verified: true, modes: ["dry", "wet", "mop_only", "dry_then_wet"], passes: [1, 2], carpets: true },
    robot: DOCKED, problem: null, waiting: { start: false, restore: false },
    auto: { enabled: true, times: ["10:00"], days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"], trigger: "missed", waitMinutes: 10, nextCheckMs: NOW + 10 * 60_000, confirmTimes: false },
    events: [{ atMs: NOW, kind: "x", text: "An event" }],
  };
}

/**
 * Opens the page. `server.state` is what /api/state says; `server.on[path]` answers instead of the usual
 * success and may return a promise that the test keeps open (`held()`). `lang` is the browser's language,
 * `saved` what the browser keeps for the page from last time; null = it keeps nothing and refuses to be asked.
 * An answer that is a string is a page that is not the program's, for example "500 <h1>Error</h1>".
 */
async function open({ lang = "en", saved = {}, state = newState(), on = {} } = {}) {
  const server = { state, on, posts: [], reads: 0, answered: [], scrolls: 0 };
  const doc = parse(HTML);
  const win = {};
  const timers = new Map();
  let clock = 0;
  let timerId = 0;
  const errors = [];

  Object.assign(doc, {
    hidden: false,
    documentElement: [...doc.all()].find((e) => e.tag === "html"),
    getElementById: (id) => [...doc.all()].find((e) => e.id === id) ?? null,
    createElement: (tag) => new Element(tag),
    querySelectorAll(selector) {
      const [, key, value, checked] = /^\[([\w-]+)(?:=(\w+))?\](:checked)?$/.exec(selector);
      return [...doc.all()].filter((e) => (key === "name" ? e.name === value : key in e.attributes) && (!checked || e.checked));
    },
  });
  doc.addEventListener = Element.prototype.addEventListener;

  const answer = async (path, body) => {
    const own = server.on[path];
    if (own) return own(body);
    if (path === "/api/state") return server.state;
    if (path === "/api/rooms") return { ok: true, mapUid: "1", rooms: [] };
    if (path === "/api/parts") return { ok: true, parts: [] };
    if (path === "/api/map") return { ok: false, code: "error" };
    if (path === "/api/clean") return { ok: true, code: "started", detail: "", notApplied: [], wrongMode: null };
    if (path === "/api/auto") {
      const { wait_minutes, ...rest } = body;
      Object.assign(server.state.auto, rest, wait_minutes ? { waitMinutes: wait_minutes } : {}, rest.times || rest.days ? { confirmTimes: false } : {});
    }
    return { ok: true, code: "accepted", detail: "" };
  };
  const context = {
    document: doc,
    location: { protocol: "https:", hostname: "x", host: "x", hash: "", pathname: "/" },
    localStorage: { getItem: (k) => (saved ? (saved[k] ?? null) : assert.fail("not allowed")), setItem: (k, v) => (saved ? void (saved[k] = String(v)) : assert.fail("not allowed")) },
    navigator: { language: lang },
    history: { replaceState() {} },
    fetch: async (path, init) => {
      const body = init.body && JSON.parse(init.body);
      if (body) server.posts.push({ path, body });
      if (path === "/api/state") server.reads++;
      const gone = new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(init.signal.reason)));
      const value = structuredClone(await Promise.race([answer(path, body), gone]));
      const status = typeof value === "string" ? Number.parseInt(value) : value.code === "sign_in" ? 401 : 200;
      server.answered.push(path);
      return { status, ok: status === 200, json: async () => (typeof value === "string" ? JSON.parse(value) : value) };
    },
    AbortController,
    setTimeout: (f, ms) => (timers.set(++timerId, { f, at: clock + ms }), timerId),
    clearTimeout: (id) => timers.delete(id),
    addEventListener: (type, f) => (win[type] ??= []).push(f),
    ResizeObserver: class { observe() {} },
    RobotMap: { prepare: async () => ({}), draw() {}, fit() {}, roomAt() {} },
    scrollTo: () => server.scrolls++,
    console: { error: (e) => errors.push(e) },
    Intl,
  };
  vm.runInNewContext(SCRIPT, context);

  const $ = (id) => doc.getElementById(id) ?? assert.fail(`no #${id} on the page`);
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const page = {
    server, $, settle, errors,
    html: doc.documentElement,
    text: (id) => $(id).textContent,
    /** Shown: neither it nor anything around it is hidden, also not by the rules for the first loading. */
    shown(id) {
      const waits = "data-wait" in $("app").attributes;
      for (let e = $(id); e; e = e.parent) if (e.hidden || (waits && (e.tag === "main" || /\b(facts|note|auto|hist)\b/.test(e.attributes.class ?? "")))) return false;
      return true;
    },
    buttons: (id) => [...$(id).all()].filter((e) => e.tag === "button").map((b) => b.dataset.command + (b.disabled ? " (off)" : "")),
    async press(e) {
      if (typeof e === "string") e = $(e);
      if (e.disabled) return false;
      e.click();
      if (e.id === "save") $("autof").fire("submit");
      await settle();
      return true;
    },
    /** Enter with the focus on `e`: in a form the browser then submits it, also from a checkbox. */
    async enter(e, event = {}) {
      if (e.fire("keydown", { key: "Enter", ...event }) && e.closest("form")) e.closest("form").fire("submit");
      await settle();
    },
    command: (c, where = "acts") => page.press([...$(where).all()].find((b) => b.dataset.command === c) ?? assert.fail(`no button ${c} in #${where}`)),
    async type(value) {
      $("newtime").value = value;
      $("newtime").fire("input");
      await settle();
    },
    /** Lets time pass, with everything that was to happen in it. */
    async pass(ms) {
      const end = clock + ms;
      for (;;) {
        const next = [...timers].filter(([, x]) => x.at <= end).sort(([, a], [, b]) => a.at - b.at)[0];
        if (!next) break;
        timers.delete(next[0]);
        clock = next[1].at;
        next[1].f();
        await settle();
      }
      clock = end;
    },
    toast: () => ($("toast").hidden ? "" : $("toast").textContent),
    /** Whether the browser would ask before leaving the page. */
    asksToLeave() {
      let asked = false;
      for (const f of win.beforeunload ?? []) f({ preventDefault: () => (asked = true) });
      return asked;
    },
    sent: (path) => server.posts.filter((p) => p.path === path).map((p) => p.body),
  };
  await settle();
  return page;
}

/** An answer that the test gives when it wants. */
function held() {
  let give;
  const promise = new Promise((resolve) => (give = resolve));
  return { promise, give };
}
/** The mark that the Ukrainian page puts before the server's own words. */
const SAYS = "Відповідь програми, англійською: ";
const failsWith = (e) => () => Promise.reject(e);
const day = (p, value) => [...p.$("days").all()].find((e) => e.value === value);
async function choose(p, id, value) {
  for (const o of p.$(id).children) o.selected = o.value === value;
  p.$(id).fire("change");
  await p.settle();
}

// ---- the two languages ----

const CYRILLIC = /\p{Script=Cyrillic}/u;
/** Everything the page says: its texts and the attributes that are read aloud or shown. */
const words = (p) => [p.text("app"), p.text("login"), p.text("ask-no"), ...[...p.$("app").all()].map((e) => ["aria-label", "title", "placeholder"].map((k) => e.attributes[k] ?? "").join(" "))].join("\n");
const isIn = (p, lang) => {
  assert.equal(p.html.attributes.lang ?? "", "en", "the file itself is in English");
  assert.equal(p.html.lang, lang);
  assert.equal(p.text("start"), lang === "uk" ? "Почати" : "Start");
  assert.equal(p.text("out"), lang === "uk" ? "Вийти" : "Sign out");
  assert.equal(p.text("lang"), lang === "uk" ? "English" : "Українською");
  assert.equal(p.text("head"), lang === "uk" ? "На базі, заряджений" : "On the dock, charged");
  assert.equal(p.$("newtime").attributes["aria-label"], lang === "uk" ? "Час" : "Time");
  if (lang === "en") assert.doesNotMatch(words(p).replace("Українською", ""), CYRILLIC);
};

test("the file is in English, and every text of it has its Ukrainian one", () => {
  const all = [...parse(HTML).all()];
  assert.equal(all.find((e) => e.tag === "html").attributes.lang, "en");
  const pairs = all.filter((e) => "data-uk" in e.attributes);
  assert.ok(pairs.length > 30);
  for (const e of pairs) {
    assert.match(e.attributes["data-uk"], CYRILLIC);
    assert.match(e.textContent, /^[^\u0400-\u04ff]*[a-z][^\u0400-\u04ff]*$/i);
  }
  // What has no pair is a name or a number, or is written by panel.js.
  const alone = all.filter((e) => !("data-uk" in e.attributes)).flatMap((e) => e.children.filter((c) => typeof c === "string" && /\p{L}/u.test(c)).map((c) => c.trim()));
  assert.deepEqual(alone, ["RoboVacuum Assistant", "RoboVacuum Assistant", "Українською", "© 2026 Oleksandr Vyblov · AGPL-3.0 ·"]);
  assert.doesNotMatch(HTML.replace(/ data-uk="[^"]*"/g, "").replace("Українською", ""), CYRILLIC, "attributes too");
  assert.doesNotMatch(read("manifest.webmanifest"), CYRILLIC);
});

test("the page starts in the browser's language: Ukrainian for uk, ru and be, English for any other", async () => {
  for (const lang of ["uk", "uk-UA", "ru-RU", "be"]) isIn(await open({ lang }), "uk");
  for (const lang of ["en-GB", "de", "pl-PL", "ja", undefined]) isIn(await open({ lang: lang ?? "" }), "en");
  // A browser that keeps nothing for the page: its language still counts, and the switch works.
  isIn(await open({ lang: "de", saved: null }), "en");
  const p = await open({ lang: "uk", saved: null });
  isIn(p, "uk");
  await p.press("lang");
  isIn(p, "en");
});

test("the switch of the language works both ways, and the page remembers the last choice", async () => {
  for (const [lang, own, other] of [["de", "en", "uk"], ["uk", "uk", "en"]]) {
    const saved = {};
    const p = await open({ lang, saved });
    isIn(p, own);
    assert.deepEqual(saved, {}, "only the owner's choice is kept");
    await p.press("lang");
    isIn(p, other);
    isIn(await open({ lang, saved }), other);
    await p.press("lang");
    isIn(p, own);
    isIn(await open({ lang: other, saved }), own);
    assert.deepEqual(saved, { lang: own });
  }
});

test("the server's words follow the page's own sentence, and the Ukrainian page says that they are in English", async () => {
  const refused = [
    ["/api/clean", "error", (p) => p.press("start"), "The clean did not start.", "Прибирання не запущено."],
    ["/api/clean", "busy", (p) => p.press("start"), "The clean did not start.", "Прибирання не запущено."],
    ["/api/clean", "failed", (p) => p.press("start"), "The clean did not start.", "Прибирання не запущено."],
    ["/api/command", "refused", (p) => p.command("locate", "dockb"), "The command did not go through.", "Команда не пройшла."],
    ["/api/command", "unconfirmed", (p) => p.command("locate", "dockb"), "The command was sent, but the robot did not confirm it. Look at what it is doing.", "Команду надіслано, але робот її не підтвердив. Гляньте, що він робить."],
    ["/api/command", "unconfirmed", (p) => p.command("stop"), "The command was sent, but the robot did not confirm it. Look at what it is doing.", "Команду надіслано, але робот її не підтвердив. Гляньте, що він робить."],
    ["/api/command", "offline", (p) => p.command("stop"), "The command did not go through.", "Команда не пройшла. Робот не в мережі."],
    ["/api/reset", "not_reset", reset, "The counter was not reset.", "Лічильник не скинуто."],
    ["/api/reset", "unclear", reset, "It is not clear whether the counter was reset. Look in Mi Home.", "Не ясно, чи лічильник скинуто. Подивіться в Mi Home."],
    ["/api/auto", "error", (p) => p.press("auto-on"), "Not saved.", "Не збережено."],
    ["/api/auto", "error", (p) => p.press("save"), "Not saved.", "Не збережено."],
  ];
  async function reset(p) {
    await p.press([...p.$("parts").all()].find((e) => e.dataset.reset === "filter"));
    await p.press("ask-yes");
  }
  const state = { ...newState(), robot: robot(9, { start: true, stop: true }) };
  const parts = () => ({ ok: true, parts: [{ id: "filter", percent: 50, hours: null, reset: true }] });
  for (const [path, code, act, en, uk] of refused) {
    for (const [lang, says] of [["en", `${en}\nThe reason.`], ["uk", `${uk}\n${SAYS}The reason.`]]) {
      const p = await open({ lang, state, on: { "/api/parts": parts, [path]: () => ({ ok: false, code, detail: "The reason." }) } });
      await act(p);
      assert.equal(p.toast(), says, `${path} ${code}`);
      // Without a reason there is nothing to mark.
      p.server.on[path] = () => ({ ok: false, code });
      await act(p);
      assert.equal(p.toast(), lang === "uk" ? uk : en);
    }
  }
});

test("settings that were not changed, a state that did not load and the history: in Ukrainian the server's words are marked", async () => {
  const clean = () => ({ ok: true, code: "started", detail: "Not for the page.", notApplied: ["suction: refused", "water: refused"], wrongMode: null });
  for (const [lang, says] of [["en", "The robot is moving.\nNot changed: suction: refused; water: refused."], ["uk", `Робот поїхав.\nДеякі налаштування не змінено. ${SAYS}suction: refused; water: refused.`]]) {
    const p = await open({ lang, on: { "/api/clean": clean } });
    await p.press("start");
    assert.equal(p.toast(), says);
  }
  for (const [lang, says] of [["en", "Something went wrong in the program itself. The panel will try again by itself. (D1_ERROR)"], ["uk", `У самій програмі сталася помилка. Панель спробує ще раз сама. (${SAYS}D1_ERROR)`]]) {
    const p = await open({ lang, on: { "/api/state": () => ({ ok: false, code: "error", detail: "D1_ERROR" }) } });
    assert.equal(p.text("sub"), says);
  }
  for (const lang of ["en", "uk"]) {
    const p = await open({ lang });
    assert.equal([...p.$("hist").all()].find((e) => e.textContent === "An event").attributes.lang, "en", "read aloud as English on both pages");
  }
});

test("in Ukrainian the page has its own sentence for every problem of the server, and no English one", async () => {
  for (const problem of ["no_login", "relogin", "unsupported", "offline", "error", "silent", "robot_key"]) {
    const p = await open({ lang: "uk", state: { ...newState(), robot: null, problem, detail: "An English reason." } });
    assert.match(p.text("sub"), CYRILLIC);
    assert.doesNotMatch(p.text("app"), /English reason/);
  }
  const p = await open({ lang: "uk", on: { "/api/rooms": () => ({ ok: false, code: "error", detail: "An English reason." }), "/api/parts": () => ({ ok: false, code: "error", detail: "An English reason." }), "/api/map": () => ({ ok: false, code: "error", detail: "An English reason." }) } });
  await p.settle();
  assert.match(p.text("map-where"), /^Карта не прочиталася\.$/);
  assert.match(p.text("rooms"), /Кімнати не прочиталися/);
  assert.match(p.text("parts"), /Не прочиталося/);
  assert.doesNotMatch(p.text("app"), /English reason/);
});

// ---- the switch and the form of the automation (N10, N9) ----

test("the switch saves itself at once and nothing else, and the word beside it follows", async () => {
  const p = await open();
  assert.equal(p.text("auto-word"), "On");
  await p.press(day(p, "mon")); // an unsaved change of the rest of the form
  const wait = held();
  p.server.on["/api/auto"] = () => wait.promise;
  await p.press("auto-on");
  assert.deepEqual(p.sent("/api/auto"), [{ enabled: false }]);
  assert.equal(p.text("auto-word"), "Saving…");
  p.server.state.auto.enabled = false;
  wait.give({ ok: true, code: "saved" });
  await p.settle();
  assert.equal(p.$("auto-on").checked, false);
  assert.equal(p.text("auto-word"), "Off");
  assert.equal(p.toast(), "Saved: off.");
  // The unsaved day is still there, and still unsaved.
  assert.equal(day(p, "mon").checked, false);
  assert.match(p.text("unsaved"), /unsaved changes/);
  await p.press("save");
  assert.deepEqual(p.sent("/api/auto")[1], { days: ["tue", "wed", "thu", "fri", "sat", "sun"] });
  assert.equal(p.$("auto-on").checked, false);
});

test("after the switch the page shows no next check until the server tells it: turned on, it may be a later one", async () => {
  const p = await open();
  assert.match(p.text("next"), /31 Dec, 10:10/);
  await p.press("auto-on");
  p.server.on["/api/state"] = () => held().promise;
  await p.press("auto-on");
  assert.equal(p.$("auto-on").checked, true);
  assert.equal(p.text("next"), "");
});

test("a switch that was not saved goes back and says why", async () => {
  for (const [answer, says] of [[{ ok: false, code: "error", detail: "The reason" }, /^Not saved\.\nThe reason$/], [null, /may not be saved/]]) {
    const p = await open({ on: { "/api/auto": answer ? () => answer : failsWith(new Error("no network")) } });
    p.server.on["/api/state"] = () => held().promise; // not only because the next reading says so
    await p.press("auto-on");
    assert.equal(p.$("auto-on").checked, true);
    assert.equal(p.text("auto-word"), "On");
    assert.match(p.toast(), says);
  }
  const uk = await open({ lang: "uk", on: { "/api/auto": () => ({ ok: false, code: "error", detail: "The reason." }) } });
  await uk.press("auto-on");
  assert.equal(uk.toast(), `Не збережено.\n${SAYS}The reason.`);
});

test("two quick presses of the switch: the last one counts, one request after the other", async () => {
  const p = await open();
  const first = held();
  const second = held();
  const answers = [first, second];
  p.server.on["/api/auto"] = () => answers.shift().promise;
  await p.press("auto-on");
  await p.press("auto-on");
  assert.deepEqual(p.sent("/api/auto"), [{ enabled: false }]);
  assert.equal(p.asksToLeave(), true, "it is not saved yet");
  p.server.state.auto.enabled = false;
  first.give({ ok: true });
  await p.settle();
  assert.deepEqual(p.sent("/api/auto"), [{ enabled: false }, { enabled: true }]);
  assert.equal(p.$("auto-on").checked, true);
  second.give({ ok: false, code: "error" });
  await p.settle();
  assert.equal(p.$("auto-on").checked, false, "the first press was saved, the second was not");
  assert.equal(p.text("auto-word"), "Off");
});

test("unsaved changes are shown beside Save, survive a refresh, and the browser asks before leaving", async () => {
  const p = await open();
  assert.equal(p.text("unsaved"), "");
  assert.equal(p.asksToLeave(), false);
  await p.press([...p.$("times").all()].find((e) => e.dataset.time === "10:00"));
  await p.press("addtime"); // now 18:00 instead of 10:00
  assert.match(p.text("unsaved"), /unsaved changes/);
  assert.equal(p.asksToLeave(), true);
  await p.pass(16_000);
  assert.match(p.text("times"), /18:00/);
  await p.press("save");
  assert.deepEqual(p.sent("/api/auto")[0].times, ["18:00"]);
  assert.equal(p.text("unsaved"), "");
  assert.equal(p.asksToLeave(), false);
  assert.equal(p.toast(), "Saved: 18:00; every day.");
});

test("changes made while the form is being saved stay unsaved; a failed save loses nothing", async () => {
  const p = await open();
  await p.press(day(p, "mon"));
  const wait = held();
  p.server.on["/api/auto"] = () => wait.promise;
  await p.press("save");
  assert.equal(p.text("unsaved"), "Saving…");
  assert.equal(p.asksToLeave(), true);
  await p.press(day(p, "tue"));
  p.server.state.auto.days = ["tue", "wed", "thu", "fri", "sat", "sun"];
  wait.give({ ok: true });
  await p.settle();
  assert.match(p.text("unsaved"), /unsaved changes/);
  assert.equal(day(p, "tue").checked, false);
  p.server.on["/api/auto"] = () => ({ ok: false, code: "error", detail: "x" });
  await p.press("save");
  assert.match(p.toast(), /^Not saved/);
  assert.match(p.text("unsaved"), /unsaved changes/);
  assert.equal(day(p, "mon").checked, false);
});

test("a time typed and not added is saved too; the first value of the field is not", async () => {
  const p = await open();
  await p.press("save");
  assert.deepEqual(p.sent("/api/auto")[0].times, ["10:00"]);
  await p.type("07:30");
  assert.match(p.text("unsaved"), /unsaved changes/);
  assert.equal(p.asksToLeave(), true);
  await p.press("save");
  assert.deepEqual(p.sent("/api/auto")[1].times, ["07:30", "10:00"]);
  assert.equal(p.toast(), "Saved: 07:30, 10:00; every day. The time 07:30 from the field was added too.");
  // Removed again: what stands in the field does not bring it back.
  await p.press([...p.$("times").all()].find((e) => e.dataset.time === "07:30"));
  await p.press("save");
  assert.deepEqual(p.sent("/api/auto")[2].times, ["10:00"]);
});

test("only what the owner changed is sent, and the message names what is in force on the server", async () => {
  const p = await open();
  await choose(p, "wait", "20");
  p.server.state.auto.times = ["11:00"]; // changed through Claude, and this page has not read it yet
  await p.press("save");
  assert.deepEqual(p.sent("/api/auto"), [{ wait_minutes: 20 }]);
  assert.equal(p.toast(), "Saved: 11:00; every day.");
  assert.match(p.text("times"), /11:00/);
  assert.doesNotMatch(p.text("times"), /10:00/);
  assert.equal(p.text("unsaved"), "");
  const uk = await open({ lang: "uk" });
  await choose(uk, "trigger", "water");
  uk.server.state.auto.times = ["11:00"];
  await uk.press("save");
  assert.deepEqual(uk.sent("/api/auto"), [{ trigger: "water" }]);
  assert.equal(uk.toast(), "Збережено: 11:00; щодня.");
});

test("a form left open with an unsaved change takes over what was changed elsewhere", async () => {
  const p = await open();
  await p.press(day(p, "sun"));
  p.server.state.auto.times = ["11:00"];
  p.server.state.auto.waitMinutes = 30;
  await p.pass(15_000);
  assert.match(p.text("times"), /^11:00 ×$/);
  assert.equal(p.$("wait").value, "30");
  assert.equal(day(p, "sun").checked, false, "the owner's own change stays");
  assert.match(p.text("unsaved"), /^There are unsaved changes\. Until/);
  // A day less elsewhere too: both changes count, and the page says that there were two.
  p.server.state.auto.days = ["mon", "tue", "wed", "thu", "fri", "sun"];
  await p.pass(15_000);
  assert.ok(!day(p, "sat").checked && !day(p, "sun").checked && day(p, "mon").checked);
  assert.match(p.text("unsaved"), /changed elsewhere too.*Check them before you save/);
  await p.press("save");
  assert.deepEqual(p.sent("/api/auto"), [{ days: ["mon", "tue", "wed", "thu", "fri"] }]);
  assert.equal(p.text("unsaved"), "");
});

test("a change that was undone is not unsaved", async () => {
  const p = await open();
  await p.press(day(p, "sun"));
  await p.press(day(p, "sun"));
  assert.equal(p.text("unsaved"), "");
  assert.equal(p.asksToLeave(), false);
});

test("times added here and elsewhere are never more than six", async () => {
  const p = await open();
  p.server.on["/api/state"] = () => held().promise;
  for (const time of ["01:00", "02:00", "03:00"]) {
    await p.type(time);
    await p.press("addtime");
  }
  p.server.state.auto.times = ["05:00", "06:00", "07:00", "10:00"];
  delete p.server.on["/api/state"];
  await p.pass(15_000);
  await p.press("save");
  assert.deepEqual(p.sent("/api/auto"), []);
  assert.equal(p.toast(), "Not saved: six times at most.");
});

test("Save with nothing changed confirms the times, and only then", async () => {
  for (const [lang, saved, again, confirmed] of [
    ["en", "Saved: 10:00; every day. The times are not confirmed yet: check them and press Save once more.", /^Saving…$/, "The times are confirmed: 10:00; every day."],
    ["uk", "Збережено: 10:00; щодня. Час ще не підтверджено: перевірте його та натисніть «Зберегти» ще раз.", /^Зберігаю…$/, "Час підтверджено: 10:00; щодня."],
  ]) {
    const state = newState();
    state.auto.confirmTimes = true; // the robot's own schedule has changed
    const p = await open({ lang, state });
    assert.ok(p.shown("confirm-times"));
    await choose(p, "wait", "20");
    // Two quick presses are one: the second must not count as "the times are right".
    const save = held();
    p.server.on["/api/auto"] = () => save.promise;
    await p.press("save");
    await p.press("save");
    assert.match(p.text("unsaved"), again);
    assert.equal(p.$("save").attributes["aria-disabled"], "true");
    p.server.state.auto.waitMinutes = 20;
    save.give({ ok: true });
    await p.settle();
    assert.deepEqual(p.sent("/api/auto"), [{ wait_minutes: 20 }]);
    assert.equal(p.toast(), saved);
    assert.ok(p.shown("confirm-times"));
    delete p.server.on["/api/auto"];
    await p.press("save");
    assert.deepEqual(p.sent("/api/auto")[1], { times: ["10:00"], days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] });
    assert.equal(p.toast(), confirmed);
    assert.equal(p.shown("confirm-times"), false);
  }
});

test("an old page neither confirms nor changes times that were changed elsewhere before the owner has seen them", async () => {
  for (const [lang, elsewhere, unread] of [
    ["en", /^Nothing was saved yet: the times or days were changed elsewhere/, /^Nothing was saved: the settings did not load/],
    ["uk", /^Поки нічого не збережено: час або дні тим часом змінили в іншому місці/, /^Нічого не збережено: налаштування не прочиталися/],
  ]) {
    for (const add of [false, true]) {
      const p = await open({ lang });
      if (add) await p.press("addtime"); // 18:00
      p.server.state.auto.times = ["11:00"];
      await p.press("save");
      assert.deepEqual(p.sent("/api/auto"), []);
      assert.match(p.toast(), elsewhere);
      assert.equal(p.text("times"), add ? "11:00 ×18:00 ×" : "11:00 ×");
      p.server.on["/api/state"] = failsWith(new Error("no network"));
      await p.press("save");
      assert.match(p.toast(), unread);
      p.server.on["/api/state"] = () => held().promise;
      await p.press("save");
      await p.pass(20_000);
      assert.match(p.toast(), unread);
      assert.deepEqual(p.sent("/api/auto"), []);
      delete p.server.on["/api/state"];
      await p.press("save");
      assert.deepEqual(p.sent("/api/auto")[0].times, add ? ["11:00", "18:00"] : ["11:00"]);
    }
    // Only the days were changed elsewhere.
    for (const add of [false, true]) {
      const p = await open({ lang });
      if (add) await p.press("addtime");
      p.server.state.auto.days = ["sat", "sun"];
      await p.press("save");
      assert.deepEqual(p.sent("/api/auto"), []);
      assert.match(p.toast(), elsewhere);
      assert.ok(day(p, "sat").checked && !day(p, "mon").checked);
      await p.press("save");
      assert.deepEqual(p.sent("/api/auto"), [add ? { times: ["10:00", "18:00"] } : { times: ["10:00"], days: ["sat", "sun"] }]);
    }
  }
});

test("the note about changes from two places goes away with the last unsaved change", async () => {
  const both = async () => {
    const p = await open();
    await p.press(day(p, "sun"));
    p.server.state.auto.days = ["mon", "tue", "wed", "thu", "fri", "sun"];
    await p.pass(15_000);
    assert.match(p.text("unsaved"), /changed elsewhere too/);
    return p;
  };
  const undone = await both();
  await undone.press(day(undone, "sun"));
  assert.equal(undone.text("unsaved"), "");
  assert.equal(undone.asksToLeave(), false);
  const saved = await both();
  saved.server.on["/api/auto"] = () => {
    saved.server.on["/api/state"] = failsWith(new Error("no network"));
    return { ok: true };
  };
  await saved.press("save");
  assert.equal(saved.toast(), "Saved.");
  assert.equal(saved.text("unsaved"), "");
});

test("Save goes on when a newer reading overtakes the one it waits for", async () => {
  // The reading before the save.
  const p = await open();
  await p.press(day(p, "sun"));
  const old = held();
  p.server.on["/api/state"] = () => old.promise;
  await p.press("save");
  p.server.on["/api/state"] = () => ({ ...p.server.state, robot: VACUUMING });
  await p.command("locate", "dockb");
  assert.equal(p.text("head"), "Vacuuming");
  assert.deepEqual(p.sent("/api/auto"), []);
  old.give(newState());
  await p.settle();
  assert.deepEqual(p.sent("/api/auto"), [{ days: ["mon", "tue", "wed", "thu", "fri", "sat"] }]);
  assert.equal(p.toast(), "Saved: 10:00; Mon, Tue, Wed, Thu, Fri, Sat.");
  // The reading after it.
  const state = newState();
  state.auto.confirmTimes = true;
  const q = await open({ state });
  await choose(q, "wait", "20");
  const after = held();
  q.server.on["/api/state"] = () => after.promise;
  await q.press("save");
  delete q.server.on["/api/state"];
  await q.command("locate", "dockb");
  after.give(newState());
  await q.settle();
  assert.equal(q.toast(), "Saved: 10:00; every day. The times are not confirmed yet: check them and press Save once more.");
});

test("a save whose answer was lost is told as it is, and Save after it does not confirm the times", async () => {
  const all = { times: ["10:00"], days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] };
  const noNetwork = failsWith(new Error("no network"));
  for (const [lang, unconfirmed, tryAgain, confirmed] of [
    ["en", "Saved: 10:00; every day. The times are not confirmed yet: check them and press Save once more.", /^The server did not answer, so the changes may not be saved\. Try again\.$/, "The times are confirmed: 10:00; every day."],
    ["uk", "Збережено: 10:00; щодня. Час ще не підтверджено: перевірте його та натисніть «Зберегти» ще раз.", /^Сервер не відповів, тож зміни могли не зберегтися\. Спробуйте ще раз\.$/, "Час підтверджено: 10:00; щодня."],
  ]) {
    /** The change arrives or not, its answer never; the state after it loads or not. */
    const lost = async (arrives, loads) => {
      const state = newState();
      state.auto.confirmTimes = true;
      const p = await open({ lang, state });
      await choose(p, "wait", "20");
      p.server.on["/api/auto"] = () => {
        if (arrives) state.auto.waitMinutes = 20;
        if (!loads) p.server.on["/api/state"] = noNetwork;
        return noNetwork();
      };
      await p.press("save");
      p.server.on = {}; // the connection is back
      return p;
    };
    const known = await lost(true, true);
    assert.equal(known.toast(), unconfirmed);
    assert.equal(known.text("unsaved"), "");

    // Pressed again at once, or after the page has read that the change is in force.
    for (const ms of [0, 3000]) {
      const p = await lost(true, false);
      assert.match(p.toast(), tryAgain);
      await p.pass(ms);
      await p.press("save");
      assert.deepEqual(p.sent("/api/auto"), [{ wait_minutes: 20 }]);
      assert.equal(p.toast(), unconfirmed);
      assert.ok(p.shown("confirm-times"));
      // Now the owner was asked to look at them.
      await p.press("save");
      assert.deepEqual(p.sent("/api/auto")[1], all);
      assert.equal(p.toast(), confirmed);
    }

    for (const loads of [true, false]) {
      const p = await lost(false, loads);
      assert.match(p.toast(), tryAgain);
      await p.press("save");
      assert.deepEqual(p.sent("/api/auto"), [{ wait_minutes: 20 }, { wait_minutes: 20 }]);
      assert.equal(p.toast(), unconfirmed);
    }
  }
  // Times changed elsewhere meanwhile are still shown before anything is sent.
  const p = await open({ on: { "/api/auto": noNetwork } });
  await p.press("addtime"); // 18:00
  await p.press("save");
  p.server.on = {};
  p.server.state.auto.times = ["11:00"];
  await p.press("save");
  assert.equal(p.sent("/api/auto").length, 1);
  assert.match(p.toast(), /changed elsewhere meanwhile/);
  assert.equal(p.text("times"), "11:00 ×18:00 ×");
});

test("a confirmation of the times whose answer was lost: said when it arrived, else tried again", async () => {
  for (const arrives of [true, false]) {
    const state = newState();
    state.auto.confirmTimes = true;
    const p = await open({ state });
    p.server.on["/api/auto"] = () => {
      state.auto.confirmTimes = !arrives;
      return Promise.reject(new Error("no network"));
    };
    await p.press("save");
    assert.equal(p.toast(), arrives ? "The times are confirmed: 10:00; every day." : "The server did not answer, so the times may not be confirmed. Try again.");
    p.server.on = {};
    if (!arrives) await p.press("save");
    assert.equal(p.toast(), "The times are confirmed: 10:00; every day.");
    assert.equal(p.shown("confirm-times"), false);
  }
});

test("a Save and a stopped start that the end of the session cut off do not hold up the next session", async () => {
  const p = await open({ on: { "/api/clean": () => held().promise } });
  await p.press("start");
  await p.command("stop");
  assert.equal(p.text("sum"), "Cancelling the start…");
  p.server.on["/api/state"] = () => held().promise;
  await p.press("save");
  assert.equal(p.asksToLeave(), true, "nothing was changed, but Save has not ended");
  p.server.on["/api/command"] = () => ({ ok: false, code: "sign_in" });
  await p.command("stop");
  assert.ok(p.shown("login"));
  p.server.on = { "/api/clean": () => held().promise };
  p.$("loginf").fire("submit");
  await p.settle();
  await p.press("save");
  assert.equal(p.sent("/api/auto").length, 1);
  await p.press("start");
  assert.equal(p.text("sum"), "Checking that the robot moves…");
});

test("a saved form says so also when the state after it does not load", async () => {
  for (const [answer, ms] of [[failsWith(new Error("no network")), 0], [() => held().promise, 5000]]) {
    const p = await open();
    await choose(p, "wait", "20");
    p.server.on["/api/state"] = answer;
    await p.press("save");
    await p.pass(ms);
    assert.equal(p.toast(), "Saved.");
    assert.equal(p.text("unsaved"), "");
    assert.equal(p.$("wait").value, "20");
  }
});

test("Save and the switch in one queue: each sends its own, and neither undoes the other", async () => {
  const p = await open();
  const first = held();
  p.server.on["/api/auto"] = () => first.promise;
  await p.press("auto-on");
  await p.press(day(p, "sun"));
  await p.press("save");
  assert.deepEqual(p.sent("/api/auto"), [{ enabled: false }], "one after the other");
  // A reading from before both does not bring the old values back.
  await p.pass(15_000);
  assert.equal(day(p, "sun").checked, false);
  delete p.server.on["/api/auto"];
  p.server.state.auto.enabled = false;
  first.give({ ok: true });
  await p.settle();
  assert.deepEqual(p.sent("/api/auto")[1], { days: ["mon", "tue", "wed", "thu", "fri", "sat"] });
  assert.equal(p.server.state.auto.enabled, false);
  assert.equal(p.$("auto-on").checked, false);
  assert.equal(p.toast(), "Saved: 10:00; Mon, Tue, Wed, Thu, Fri, Sat.");
  assert.equal(p.text("unsaved"), "");
});

test("a time that was in the list already does not come back from the field after it is removed", async () => {
  for (const add of [true, false]) {
    const state = newState();
    state.auto.times = ["10:00", "11:00"];
    const p = await open({ state });
    await p.type("10:00");
    if (add) await p.press("addtime");
    assert.equal(p.text("unsaved"), "");
    await p.press([...p.$("times").all()].find((e) => e.dataset.time === "10:00"));
    await p.press("save");
    assert.deepEqual(p.sent("/api/auto"), [{ times: ["11:00"] }]);
    assert.equal(p.toast(), "Saved: 11:00; every day.");
  }
  // Nor when it was removed elsewhere.
  const p = await open();
  await p.type("10:00");
  await p.press("addtime");
  p.server.state.auto.times = ["11:00"];
  await p.pass(15_000);
  assert.equal(p.text("unsaved"), "");
});

test("a change taken back while it is being saved is not lost", async () => {
  const p = await open();
  const save = held();
  p.server.on["/api/auto"] = () => save.promise;
  await choose(p, "wait", "20");
  await p.press("save");
  await choose(p, "wait", "10");
  p.server.state.auto.waitMinutes = 20;
  await p.pass(15_000); // the server has it, and its answer is still on the way
  save.give({ ok: true });
  await p.settle();
  assert.equal(p.$("wait").value, "10");
  assert.match(p.text("unsaved"), /unsaved changes/);
  delete p.server.on["/api/auto"];
  await p.press("save");
  assert.deepEqual(p.sent("/api/auto"), [{ wait_minutes: 20 }, { wait_minutes: 10 }]);
});

test("Enter on the switch switches it, on a day it does nothing, and in the field of the time it saves", async () => {
  const p = await open();
  await p.enter(p.$("auto-on"));
  assert.equal(p.$("auto-on").checked, false);
  await p.enter(p.$("auto-on"), { repeat: true }); // the key is held down
  await p.enter(day(p, "mon"));
  assert.equal(day(p, "mon").checked, true);
  assert.deepEqual(p.sent("/api/auto"), [{ enabled: false }]);
  await p.type("07:30");
  await p.enter(p.$("newtime"));
  assert.deepEqual(p.sent("/api/auto")[1], { times: ["07:30", "10:00"] });
});

test("a seventh time is refused aloud, and nothing is saved without it", async () => {
  const state = newState();
  state.auto.times = ["01:00", "02:00", "03:00", "04:00", "05:00", "06:00"];
  const p = await open({ state });
  await p.type("07:30");
  await p.press("save");
  assert.deepEqual(p.sent("/api/auto"), []);
  assert.match(p.toast(), /07:30 was not added.*Nothing was saved/);
});

test("signing out with unsaved changes asks first", async () => {
  const p = await open();
  await p.press(day(p, "mon"));
  await p.press("out");
  assert.equal(p.$("ask").open, true);
  assert.deepEqual(p.sent("/logout"), []);
  await p.press("ask-yes");
  assert.equal(p.sent("/logout").length, 1);
  assert.equal(p.shown("app"), false);
});

test("the foot of the page names the running version, but not to somebody who is signed out", async () => {
  const p = await open();
  assert.equal(p.text("version"), " · 1.2.3");
  await p.press("out");
  assert.equal(p.shown("app"), false);
  assert.equal(p.text("version"), "");
});

/** The browser's cookies: /logout deletes the session, and an answer to an old one brings it back. */
const signedInStill = (p) => p.server.answered.lastIndexOf("/logout") < Math.max(...["/api/state", "/api/map", "/api/rooms", "/api/parts", "/api/command", "/api/auto"].map((x) => p.server.answered.lastIndexOf(x)));

test("signing out: a reading or a command that is still on its way does not sign this browser in again", async () => {
  const state = held();
  const out = held();
  const other = held();
  const p = await open({ on: { "/api/map": () => other.promise, "/api/rooms": () => other.promise, "/api/parts": () => other.promise } });
  p.server.on["/api/state"] = () => state.promise;
  p.server.on["/logout"] = () => out.promise;
  await p.pass(15_000);
  await p.press("out");
  assert.equal(p.text("head"), "On the dock, charged", "no word about the connection meanwhile");
  assert.equal(p.text("map-where"), "Loading the map…");
  out.give({ ok: true, ways: { password: true } });
  state.give(newState());
  other.give({ ok: false });
  await p.settle();
  assert.ok(p.shown("login") && !p.shown("app"));
  assert.equal(signedInStill(p), false);
  // The page works as before after signing in again.
  p.server.on = {};
  p.$("loginf").fire("submit");
  await p.settle();
  assert.equal(p.text("head"), "On the dock, charged");
  await p.pass(15_000);
  assert.equal(p.sent("/logout").length, 1, "the new session is not ended");
  assert.ok(p.server.answered.lastIndexOf("/api/map") > p.server.answered.lastIndexOf("/login"));
  assert.ok(p.server.answered.lastIndexOf("/api/rooms") > p.server.answered.lastIndexOf("/login"));

  // A Stop goes on; what its answer brings is deleted once more.
  const stop = held();
  const q = await open({ state: { ...newState(), robot: VACUUMING }, on: { "/api/command": () => stop.promise } });
  await q.command("stop");
  await q.press("out");
  assert.ok(q.shown("login"));
  stop.give({ ok: true, code: "accepted" });
  await q.settle();
  assert.deepEqual(q.sent("/api/command"), [{ command: "stop" }]);
  assert.equal(signedInStill(q), false);
});

test("a sign-out that did not reach the server says so, and the page goes on", async () => {
  const p = await open({ on: { "/logout": failsWith(new Error("no network")) } });
  p.server.on["/api/state"] = () => held().promise;
  await p.pass(15_000); // a reading is on its way
  await p.press("out");
  assert.match(p.toast(), /The server does not answer/);
  assert.ok(p.shown("app") && !p.shown("login"));
  delete p.server.on["/api/state"];
  p.server.state = { ...newState(), robot: VACUUMING };
  await p.pass(15_000);
  assert.equal(p.text("head"), "Vacuuming");
  await p.command("stop");
  assert.equal(p.sent("/logout").length, 1);
});

test("an error page that is not the program's own is not called a missing connection", async () => {
  for (const status of [500, 429]) {
    const page = `${status} <h1>Error</h1>`;
    const p = await open({ on: { "/api/state": () => page, "/login": () => page } });
    assert.equal(p.text("sub"), `Something went wrong in the program itself. The panel will try again by itself. (HTTP ${status})`);
    delete p.server.on["/api/state"];
    await p.pass(15_000);
    p.server.on["/api/state"] = () => page;
    await p.pass(15_000);
    assert.equal(p.text("sub"), "Something went wrong in the program itself. The panel will try again by itself.");
    // A command may have arrived all the same.
    p.server.on["/api/command"] = p.server.on["/api/auto"] = () => page;
    await p.command("stop");
    assert.match(p.toast(), /may have arrived/);
    await p.press("auto-on");
    assert.match(p.toast(), /may not be saved/);
    p.$("loginf").fire("submit");
    await p.settle();
    assert.equal(p.text("login-msg"), "Could not sign in. Reload the page and try again.");
  }
  // A tunnel or a server in between says that nobody answers behind it: that is a missing connection.
  const p = await open({ state: { ...newState(), place: "home" } });
  p.server.on["/api/state"] = () => "502 Bad gateway";
  await p.pass(15_000);
  assert.match(p.text("sub"), /^The program does not answer\. Check that the computer/);
});

test("Save and the switch work while a start is being checked", async () => {
  const p = await open({ on: { "/api/clean": () => held().promise } });
  await p.press("start");
  await p.press(day(p, "mon"));
  assert.equal(await p.press("save"), true);
  await p.press("auto-on");
  assert.deepEqual(p.sent("/api/auto").map((b) => Object.keys(b)), [["days"], ["enabled"]]);
  assert.equal(p.$("start").disabled, true);
  assert.equal(p.text("sum"), "Checking that the robot moves…");
});

// ---- the wrong mode (N33) ----

test("a start in another mode than asked is said in both languages, for the time of a warning", async () => {
  for (const [lang, says] of [["en", /you chose “Dry”.*“Mopping”.*press Stop/], ["uk", /ви вибрали «Сухе».*«Миє підлогу».*натисніть «Стоп»/]]) {
    for (const code of ["started", "accepted"]) {
      const p = await open({ lang, on: { "/api/clean": () => ({ ok: true, code, detail: "", notApplied: [], wrongMode: { asked: "dry", status: 17 } }) } });
      await p.press("start");
      assert.match(p.toast(), says);
      await p.pass(14_000);
      assert.match(p.toast(), says);
      await p.pass(2000);
      assert.equal(p.toast(), "");
    }
  }
  const usual = await open();
  await usual.press("start");
  assert.equal(usual.toast(), "The robot is moving.");
});

test("a start that was stopped by hand, and one that is over already, are told as they are", async () => {
  const cases = [
    ["en", { ok: true, code: "accepted", stoppedByHand: true }, /^The robot set off, but it is no longer cleaning.*stopped it.*The start is not sent again\.$/],
    ["uk", { ok: true, code: "accepted", stoppedByHand: true }, /^Робот рушив, але вже не прибирає.*зупинили.*Повторно запуск не надсилається\.$/],
  ];
  cases.push(
    ["en", { ok: true, code: "started", gone: true, wrongMode: { asked: "dry", status: 16 } }, /^The robot set off, but it is not cleaning the floor now\. You see at the top what it is doing\.$/],
    ["uk", { ok: true, code: "started", gone: true, wrongMode: { asked: "dry", status: 16 } }, /^Робот поїхав, але зараз підлогу не прибирає\. Що він робить, видно вгорі\.$/],
    ["en", { ok: true, code: "started", gone: true, notApplied: ['suction "max": refused'] }, /what it is doing\.\nNot changed: suction "max": refused\.$/],
  );
  for (const [lang, answer, says] of cases) {
    const p = await open({ lang, on: { "/api/clean": () => ({ notApplied: [], wrongMode: null, detail: "Not for the page.", ...answer }) } });
    await p.press("start");
    assert.match(p.toast(), says);
    assert.equal(p.server.scrolls, answer.gone ? 1 : 0, "up to Stop");
    await p.pass(14_000);
    assert.match(p.toast(), says);
    // It can be closed: on a small screen it may lie over a button.
    await p.press("toast");
    assert.equal(p.toast(), "");
  }
  for (const [answer, says] of [[{ ok: false, code: "cancelled", stoppedByHand: false }, /^The start was cancelled\.$/], [{ ok: true, code: "accepted", stoppedByHand: false }, /has not moved yet/]]) {
    const p = await open({ on: { "/api/clean": () => answer } });
    await p.press("start");
    assert.match(p.toast(), says);
  }
});

// ---- the time zone (N7, M8) ----

test("the times of the automation stand next to the home's time zone", async () => {
  const p = await open();
  assert.equal(p.text("zone"), "The home's time zone: Europe/Kyiv.");
  assert.equal(p.text("next"), "Next check: 31 Dec, 10:10 (Europe/Kyiv).");
  assert.equal(p.shown("tz-bad"), false);
  assert.equal(p.shown("note-tz"), false);
});

test("without a usable time zone the page works and says that the automation is on hold", async () => {
  const cases = [
    ["missing", "", "en", /time zone of the home is not set.*TIMEZONE.*in UTC/, /on hold.*not set/],
    ["invalid", "Kyiv", "en", /no time zone called “Kyiv”.*TIMEZONE.*in UTC/, /on hold.*not a valid name/],
    ["missing", "", "uk", /не вказано часовий пояс дому.*TIMEZONE.*за UTC/, /зараз не працює.*не вказано/],
    ["invalid", "Kyiv", "uk", /часового поясу «Kyiv» не існує.*TIMEZONE.*за UTC/, /зараз не працює.*неправильно/],
  ];
  for (const [tzProblem, tzName, lang, below, above] of cases) {
    const state = { ...newState(), tz: "UTC", tzProblem, tzName };
    state.auto.nextCheckMs = null;
    const p = await open({ lang, state });
    assert.match(p.text("tz-bad"), below);
    assert.ok(p.shown("tz-bad") && p.shown("note-tz"));
    assert.match(p.text("note-tz"), above);
    assert.doesNotMatch(p.text("app"), /Xiaomi/);
    assert.match(p.text("hist"), /08:00/); // the times are in UTC
    assert.equal(p.$("start").disabled, false);
    // With the automation off there is nothing on hold: only the note beside the settings stays.
    await p.press("auto-on");
    assert.ok(p.shown("tz-bad") && !p.shown("note-tz"));
    assert.deepEqual(p.errors, []);
  }
});

test("a zone that this browser does not know, or a drawing that fails, does not stop the page", async () => {
  const p = await open({ state: { ...newState(), tz: "Kyiv" } });
  assert.equal(p.text("head"), "On the dock, charged");
  const bad = newState();
  bad.events = null; // cannot be drawn
  p.server.state = bad;
  await p.pass(15_000);
  assert.equal(p.errors.length, 1);
  p.server.state = { ...newState(), robot: VACUUMING };
  await p.pass(15_000);
  assert.equal(p.text("head"), "Vacuuming");
});

// ---- Stop (H3) and the reading after a command (N8) ----

test("Stop is there from the moment Start is pressed until the state after it is known", async () => {
  const clean = held();
  const p = await open({ on: { "/api/clean": () => clean.promise } });
  assert.deepEqual(p.buttons("acts"), []);
  p.$("start").fire("click"); // not waiting for anything
  assert.deepEqual(p.buttons("acts"), ["stop"]);
  assert.deepEqual(p.buttons("halt"), ["stop"], "beside Start too: the top may be out of sight");
  assert.ok(p.shown("halt"));
  await p.pass(16_000); // read again meanwhile: the robot still stands on its dock
  assert.deepEqual(p.buttons("acts"), ["stop"]);
  assert.match(p.text("sub"), /waiting for the robot to move/);
  const state = held();
  p.server.on["/api/state"] = () => state.promise;
  clean.give({ ok: true, code: "started", notApplied: [], wrongMode: null });
  await p.settle();
  p.$("lang").fire("click"); // draws the page again while that state is being read
  assert.deepEqual(p.buttons("acts"), ["stop"]);
  state.give({ ...newState(), robot: VACUUMING });
  await p.settle();
  assert.deepEqual(p.buttons("acts"), ["pause", "stop", "dock"]);
  assert.equal(p.shown("halt"), false);
});

test("Stop pressed during the check of a start goes out at once", async () => {
  const clean = held();
  const p = await open({ on: { "/api/clean": () => clean.promise } });
  await p.press("start");
  await p.command("stop", "halt");
  assert.deepEqual(p.sent("/api/command"), [{ command: "stop" }]);
  assert.equal(p.toast(), "Stop: the command was accepted.");
  assert.equal(p.$("start").disabled, true, "the start is still being checked");
  clean.give({ ok: false, code: "cancelled" });
  await p.settle();
  assert.equal(p.toast(), "Stop: the command was accepted.", "what Stop did counts, not that the start is over");
  assert.equal(p.$("start").disabled, false);
});

test("a start that Stop cancelled does not hide that the program still looks at the robot, nor what it saw", async () => {
  for (const before of [true, false]) {
    const clean = held();
    const stop = held();
    const p = await open({ state: { ...newState(), robot: robot(1, { start: true, stop: true }) }, on: { "/api/clean": () => clean.promise, "/api/command": () => stop.promise } });
    await p.press("start");
    await p.command("stop", "halt");
    assert.equal(p.text("sum"), "Cancelling the start…", "said at once: the answer to Stop comes last");
    assert.doesNotMatch(p.text("sub"), /waiting for the robot to move/);
    const cancelled = async () => {
      clean.give({ ok: false, code: "cancelled" });
      await p.settle();
    };
    if (before) {
      await cancelled();
      await p.pass(10_000);
      assert.equal(p.toast(), "Stop: sending, then looking whether the robot obeys…");
    }
    stop.give({ ok: false, code: "not_obeyed", obeyed: false, status: 4 });
    await p.settle();
    if (!before) await cancelled();
    assert.match(p.toast(), /^Stop: the command was sent, but the robot goes on\./);
  }
});

test("'resume' that a stop overtook says so, and does not hide the answer to that stop", async () => {
  for (const pressed of [true, false]) {
    const resume = held();
    const p = await open({ state: { ...newState(), robot: robot(5, { resume: true, stop: true }) }, on: { "/api/command": ({ command }) => (command === "resume" ? resume.promise : { ok: true, code: "accepted", obeyed: true, status: 2 }) } });
    await p.command("resume");
    if (pressed) await p.command("stop"); // else it came from Claude or another page
    resume.give({ ok: false, code: "refused", newer: true, detail: "Not for the page." });
    await p.settle();
    assert.equal(p.toast(), pressed ? "Stop: the robot is not cleaning any more." : "Resume: another command came after it.");
  }
});

test("after an accepted Stop the page no longer says that it waits for the robot to move", async () => {
  for (const c of ["stop", "dock", "pause"]) {
    const clean = held();
    const p = await open({ state: { ...newState(), robot: robot(1, { start: true, stop: true, dock: true, pause: true }) }, on: { "/api/clean": () => clean.promise } });
    await p.press("start");
    assert.match(p.text("sub"), /waiting for the robot to move/);
    // Not while it is only on its way or was refused.
    p.server.on["/api/command"] = () => ({ ok: false, code: "refused" });
    await p.command(c);
    assert.match(p.text("sub"), /waiting for the robot to move/);
    delete p.server.on["/api/command"];
    await p.command(c);
    await p.pass(10_000);
    assert.doesNotMatch(p.text("sub"), /waiting/);
    assert.equal(p.text("sum"), "Cancelling the start…");
    assert.deepEqual(p.buttons("halt"), ["stop"], "Stop can still be pressed");
    p.server.on["/api/command"] = () => ({ ok: false, code: "refused" });
    await p.command("stop", "halt");
    assert.equal(p.text("sum"), "Cancelling the start…", "the first one was accepted");
    clean.give({ ok: false, code: "cancelled" });
    await p.settle();
    assert.doesNotMatch(p.text("sum"), /Cancelling/);
    // The next start is told as usual.
    p.server.on["/api/clean"] = () => held().promise;
    await p.press("start");
    assert.equal(p.text("sum"), "Checking that the robot moves…");
    assert.match(p.text("sub"), /waiting for the robot to move/);
  }
});

test("Stop, Pause and To the dock say what the robot did", async () => {
  const START = [" But a start was on its way before it: if the robot still sets off, press Stop again.", " Але перед цим прибирання вже запускали: якщо робот усе ж поїде, натисніть «Стоп» ще раз."];
  const said = [
    ["stop", { obeyed: true, status: 1 }, "Stop: the robot is not cleaning any more.", "«Стоп»: робот більше не прибирає."],
    ["pause", { obeyed: true, status: 5 }, "Pause: the robot stands still.", "«Пауза»: робот стоїть."],
    ["dock", { obeyed: true, status: 6 }, "To the dock: the robot is on its way to the dock or there already.", "«На базу»: робот їде на базу або вже на ній."],
    ["stop", { obeyed: true, status: 9, starting: true }, `Stop: the robot is not cleaning any more.${START[0]}`, `«Стоп»: робот більше не прибирає.${START[1]}`],
    ["stop", { obeyed: false, status: 4 }, "Stop: the command was sent, but the robot goes on. Press it again, or press the button on the robot.", "«Стоп»: команду надіслано, але робот їде далі. Спробуйте ще раз або натисніть кнопку на самому роботі."],
    ["pause", { obeyed: true, status: 2, starting: true, again: "stop" }, `Pause: the program sent Stop after it, and the robot stands still.${START[0]}`, `«Пауза»: програма надіслала після неї «Стоп», і робот стоїть.${START[1]}`],
    ["pause", { obeyed: false, status: 4, late: true, again: "stop" }, "Pause: the robot did not obey, so the program has just sent Stop. Look at what it is doing.", "«Пауза»: робот не послухався, тож програма щойно надіслала «Стоп». Гляньте, що він робить."],
    ["stop", { obeyed: false, status: 4, late: true, again: "stop" }, "Stop: the robot did not obey, so the program has just sent the command once more. Look at what it is doing.", "«Стоп»: робот не послухався, тож програма щойно надіслала команду ще раз. Гляньте, що він робить."],
    ["dock", { obeyed: false, status: 5 }, "To the dock: the command was sent, but the robot has not set off to the dock.", "«На базу»: команду надіслано, але робот не поїхав на базу."],
    ["dock", { obeyed: false, status: 1 }, "To the dock: the command was sent, but the robot has not set off to the dock. It may be on the dock already.", "«На базу»: команду надіслано, але робот не поїхав на базу. Можливо, він уже на ній."],
    ["dock", { obeyed: false, status: 4 }, "To the dock: the command was sent, but the robot goes on. Press it again, or press the button on the robot.", "«На базу»: команду надіслано, але робот їде далі. Спробуйте ще раз або натисніть кнопку на самому роботі."],
    ["stop", { obeyed: null, status: 7 }, "Stop: the command was sent, but the dock is still working. If the robot sets off, press Stop again.", "«Стоп»: команду надіслано, але база ще працює. Якщо робот поїде, натисніть «Стоп» ще раз."],
    ["stop", { obeyed: null, status: null }, "Stop: the command was sent, but the program could not see whether the robot obeyed. Look at the robot.", "«Стоп»: команду надіслано, але не видно, чи робот послухався. Гляньте на нього."],
    ["stop", { obeyed: null, status: null, newer: true }, "Stop: another command came after it.", "«Стоп»: після цього надійшла інша команда."],
  ];
  for (const [c, got, en, uk] of said) {
    for (const [lang, text] of [["en", en], ["uk", uk]]) {
      const ok = got.obeyed !== false;
      const p = await open({ lang, state: { ...newState(), robot: VACUUMING }, on: { "/api/command": () => ({ ok, code: ok ? "accepted" : "not_obeyed", detail: "", ...got }) } });
      await p.command(c);
      assert.equal(p.toast(), text);
      assert.equal(p.server.scrolls, got.obeyed || got.newer ? 0 : 1, "up to Stop when the owner has to act");
    }
  }
});

test("the answer to an older command does not hide what the page says about the newer one", async () => {
  const pause = held();
  const stop = held();
  const p = await open({ state: { ...newState(), robot: VACUUMING }, on: { "/api/command": ({ command }) => (command === "pause" ? pause : stop).promise } });
  await p.command("pause");
  await p.command("stop");
  pause.give({ ok: true, code: "accepted", obeyed: null, status: null, newer: true });
  await p.settle();
  assert.equal(p.toast(), "Stop: sending, then looking whether the robot obeys…");
  stop.give({ ok: true, code: "accepted", obeyed: true, status: 2 });
  await p.settle();
  assert.equal(p.toast(), "Stop: the robot is not cleaning any more.");
});

test("Stop does not wait for another command, and two quick presses send it once", async () => {
  const pause = held();
  const stop = held();
  const p = await open({ state: { ...newState(), robot: VACUUMING }, on: { "/api/command": ({ command }) => (command === "pause" ? pause : stop).promise } });
  await p.command("pause");
  assert.deepEqual(p.buttons("acts"), ["pause (off)", "stop", "dock"]);
  const button = [...p.$("acts").all()].find((b) => b.dataset.command === "stop");
  button.fire("click");
  button.fire("click"); // the same button, before the page could be drawn again
  await p.settle();
  assert.deepEqual(p.sent("/api/command"), [{ command: "pause" }, { command: "stop" }]);
  assert.equal(p.toast(), "Stop: sending, then looking whether the robot obeys…");
  // No answer at all: after a few seconds it can be pressed again.
  await p.pass(5000);
  assert.deepEqual(p.buttons("acts"), ["pause", "stop", "dock"]);
  await p.command("stop");
  assert.equal(p.sent("/api/command").length, 3);
});

test("Stop is there whenever the robot may be moving and its state did not read", async () => {
  const p = await open({ state: { ...newState(), robot: VACUUMING } });
  for (const problem of ["offline", "error", "relogin", "silent", "robot_key"]) {
    p.server.state = { ...newState(), robot: null, problem };
    await p.pass(15_000);
    assert.deepEqual(p.buttons("acts"), ["stop", "dock"], problem);
  }
  for (const answer of [failsWith(new Error("no network")), () => ({ ok: false, code: "error", detail: "D1" })]) {
    p.server.on["/api/state"] = answer;
    await p.pass(15_000);
    assert.deepEqual(p.buttons("acts"), ["stop", "dock"]);
    assert.doesNotMatch(p.text("sub"), /Xiaomi/, "the state did not come from the program itself");
  }
  await p.command("stop");
  assert.deepEqual(p.sent("/api/command"), [{ command: "stop" }]);
  // A status this program does not know, washing the mop, driving to the dock: the server says that Stop fits.
  delete p.server.on["/api/state"];
  for (const status of [null, 7, 6, 20]) {
    p.server.state = { ...newState(), robot: robot(status, { stop: true }) };
    await p.pass(15_000);
    await p.command("stop");
  }
  assert.equal(p.sent("/api/command").length, 5);
  for (const problem of ["no_login", "unsupported"]) {
    p.server.state = { ...newState(), robot: null, problem };
    await p.pass(15_000);
    assert.deepEqual(p.buttons("acts"), []);
  }
});

test("after an accepted Stop an older reading does not put 'Vacuuming' back", async () => {
  const p = await open({ state: { ...newState(), robot: VACUUMING } });
  const older = held();
  const newer = held();
  const answers = [older, newer];
  p.server.on["/api/state"] = () => answers.shift().promise;
  await p.pass(15_000); // the usual reading begins and hangs
  await p.command("stop");
  assert.equal(answers.length, 0, "read again at once, not after the older reading");
  assert.equal(p.text("head"), "Looking at what the robot is doing…");
  assert.ok(p.buttons("acts").includes("stop"));
  older.give({ ...newState(), robot: VACUUMING });
  await p.settle();
  assert.doesNotMatch(p.text("head"), /Vacuuming/);
  newer.give({ ...newState(), robot: robot(1, { start: true, dock: true }) });
  await p.settle();
  assert.equal(p.text("head"), "Idle");
  // The robot itself may be slow to obey: one more look soon.
  delete p.server.on["/api/state"];
  const { reads } = p.server;
  await p.pass(3000);
  assert.equal(p.server.reads, reads + 1);
});

test("a refresh leaves a button that did not change in its place: a press on it is not lost", async () => {
  const p = await open({ state: { ...newState(), robot: VACUUMING } });
  const [before] = p.$("acts").children;
  await p.pass(15_000);
  assert.equal(p.$("acts").children[0], before);
});

// ---- the first loading (N12) ----

test("while the first state loads the page says so, and offers Stop when it takes long", async () => {
  const state = held();
  const p = await open({ on: { "/api/state": () => state.promise } });
  assert.ok(p.shown("app"));
  assert.equal(p.text("head"), "Reading the robot's state…");
  assert.equal(p.shown("start"), false);
  assert.equal(p.shown("again"), false);
  await p.pass(3000);
  await p.command("stop");
  assert.deepEqual(p.sent("/api/command"), [{ command: "stop" }]);
  state.give(newState());
  await p.settle();
  assert.equal(p.text("head"), "On the dock, charged");
  assert.ok(p.shown("start"));
});

test("a first state that fails leaves the reason, a retry and Stop on the page", async () => {
  const p = await open({ on: { "/api/state": () => ({ ok: false, code: "error", detail: "D1_ERROR" }) } });
  for (let i = 0; i < 2; i++) {
    assert.equal(p.text("head"), "The robot's state did not load");
    assert.match(p.text("sub"), /in the program itself.*D1_ERROR/);
    assert.ok(p.shown("again") && p.shown("lang") && p.shown("out"));
    assert.deepEqual(p.buttons("acts"), ["stop", "dock"]);
    await p.pass(20_000); // also after the readings that the page repeats by itself
  }
  const state = held();
  p.server.on["/api/state"] = () => state.promise;
  await p.press("again");
  assert.equal(p.text("head"), "Reading the robot's state…");
  state.give(newState());
  await p.settle();
  assert.equal(p.text("head"), "On the dock, charged");
  assert.equal(p.shown("again"), false);
});

test("without a session there is only the sign-in, and signing in shows that the state loads", async () => {
  const p = await open({ on: { "/api/state": () => ({ ok: false, code: "sign_in", ways: { password: true, github: false, google: false } }) } });
  assert.ok(p.shown("login") && !p.shown("app"));
  const state = held();
  p.server.on["/api/state"] = () => state.promise;
  p.$("loginf").fire("submit");
  await p.settle();
  assert.ok(p.shown("app") && !p.shown("login"));
  assert.equal(p.text("head"), "Reading the robot's state…");
});

// ---- the dialog and the stylesheet (N20, N18) ----

test("the dialog has a name and opens on Cancel; the stylesheet is whole", () => {
  const page = parse(HTML);
  const byId = (id) => [...page.all()].find((e) => e.id === id);
  assert.equal(byId("ask").attributes["aria-labelledby"], "ask-h");
  assert.deepEqual([...byId("ask").all()].filter((e) => "autofocus" in e.attributes).map((e) => e.id), ["ask-no"]);
  const css = read("panel.css").replace(/\/\*[\s\S]*?\*\//g, "").replace(/"[^"]*"/g, "");
  let depth = 0;
  for (const c of css) {
    if (c === "{") depth++;
    if (c === "}") depth--;
    assert.ok(depth >= 0);
  }
  assert.equal(depth, 0);
  // On a phone held sideways the message lies beside the robot's buttons.
  assert.match(css, /@media\(min-width:560px\) and \(max-height:480px\)\{#toast\{margin-left:0;/);
  assert.match(css, /@media\(min-width:560px\) and \(max-width:820px\) and \(max-height:480px\)\{#toast\{margin:auto 0 auto auto;/);
});

// ---- the program at home that talks to the robot directly ----

test("at home the panel says how the program reaches the robot, and in both languages", async () => {
  for (const [lang, words] of Object.entries({ en: { cloud: /through the Xiaomi cloud\.$/, direct: /directly, in the home network\. Only the map/, direct_only: /So there is no map\.$/ }, uk: { cloud: /через хмару Xiaomi\.$/, direct: /напряму, у домашній мережі\. Через хмару/, direct_only: /Тому карти немає\.$/ } })) {
    for (const [way, text] of Object.entries(words)) {
      const p = await open({ lang, state: { ...newState(), place: "home", way } });
      assert.match(p.text("note-text"), text);
      assert.equal(p.shown("map-box"), way !== "direct_only");
    }
    const p = await open({ lang, state: { ...newState(), place: "home", robot: null, model: null, problem: "no_login" } });
    assert.doesNotMatch(p.text("note-text"), /Xiaomi/, "nothing about a way before there is a login");
  }
});

test("without the cloud the map is not asked for", async () => {
  const p = await open({ state: { ...newState(), place: "home", way: "direct_only" } });
  await p.pass(120_000);
  assert.ok(!p.server.answered.includes("/api/map"));
  assert.ok(p.server.answered.includes("/api/rooms"));
});

test("directly: offline speaks of the home network, and an expired Xiaomi login only of the map", async () => {
  const direct = { ...newState(), place: "home", way: "direct" };
  const p = await open({ state: { ...direct, robot: null, problem: "offline" } });
  assert.equal(p.text("head"), "The robot is offline");
  assert.match(p.text("sub"), /that the computer with the program is in the same network/);

  const noMap = () => ({ ok: false, code: "error" });
  const q = await open({ state: { ...direct, relogin: true }, on: { "/api/map": noMap } });
  await q.settle();
  assert.match(q.text("map-where"), /^The map did not load\. It comes only through the Xiaomi cloud, and the Xiaomi login has expired\. Everything else works\./);
  assert.deepEqual(q.buttons("acts"), (await open()).buttons("acts"));
  const off = await open({ state: { ...direct, relogin: true, robot: null, problem: "offline" }, on: { "/api/map": noMap } });
  await off.settle();
  assert.match(off.text("map-where"), /the Xiaomi login has expired\. Sign in again/, "not that everything else works");
  const r = await open({ state: { ...direct, way: "cloud", relogin: true }, on: { "/api/map": noMap } });
  await r.settle();
  assert.equal(r.text("map-where"), "The map did not load.");
});

test("the map comes as soon as there can be one, not only when the robot does something else", async () => {
  const p = await open({ state: { ...newState(), place: "home", way: "direct_only" } });
  await p.pass(60_000);
  p.server.state = { ...newState(), place: "home", way: "direct" };
  await p.pass(20_000);
  assert.ok(p.server.answered.includes("/api/map"));
});
