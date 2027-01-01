// Draws the robot's map. panel.js decides what is shown on it and what a tap does.
"use strict";
const RobotMap = (() => {
  const svg = (tag, attrs = {}, ...children) => {
    const e = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    e.append(...children);
    return e;
  };

  /** The grid with the top row first: 0 = outside, 1 = floor, 2 = wall, 3 and more = a room that can be chosen. */
  async function unpack({ cells, width, height, rooms }) {
    const packed = Uint8Array.from(atob(cells), (c) => c.charCodeAt(0));
    const raw = new Uint8Array(await new Response(new Blob([packed]).stream().pipeThrough(new DecompressionStream("deflate"))).arrayBuffer());
    if (raw.length < width * height) throw new Error("The map is cut off");
    const own = new Set(rooms.map((r) => r.cell));
    const grid = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const v = raw[(height - 1 - y) * width + x];
        grid[y * width + x] = v === 0 ? 0 : v > 63 ? 2 : own.has(v) ? v : 1;
      }
    }
    return grid;
  }

  /** The outline of all cells that hold `value`, as an SVG path; a hole is a loop of its own (fill-rule evenodd). */
  function outline(grid, w, h, value) {
    const is = (x, y) => x >= 0 && y >= 0 && x < w && y < h && grid[y * w + x] === value;
    const next = new Map(); // corner -> corners its edges lead to
    const edge = (x1, y1, x2, y2) => {
      const from = y1 * (w + 1) + x1;
      if (!next.has(from)) next.set(from, []);
      next.get(from).push(y2 * (w + 1) + x2);
    };
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (!is(x, y)) continue;
        if (!is(x, y - 1)) edge(x, y, x + 1, y);
        if (!is(x + 1, y)) edge(x + 1, y, x + 1, y + 1);
        if (!is(x, y + 1)) edge(x + 1, y + 1, x, y + 1);
        if (!is(x - 1, y)) edge(x, y + 1, x, y);
      }
    }
    let d = "";
    for (const [start, ends] of next) {
      while (ends.length) {
        let at = start;
        let step = 0;
        do {
          const to = next.get(at).pop();
          // Only the corners where the line turns are written.
          if (to - at !== step) d += `${step ? "L" : "M"}${at % (w + 1)} ${Math.floor(at / (w + 1))}`;
          step = to - at;
          at = to;
        } while (at !== start);
        d += "Z";
      }
    }
    return d;
  }

  /** The place in each room that is farthest from its edges: the name goes there. `free`: cells to the edge. */
  function middles(grid, w, h) {
    const far = new Uint16Array(w * h);
    const best = new Map(); // cell value -> the deepest cells of the room
    const near = (x, y, dx, dy) => (x + dx >= 0 && y + dy >= 0 && x + dx < w && y + dy < h && grid[(y + dy) * w + x + dx] === grid[y * w + x] ? far[(y + dy) * w + x + dx] : 0);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (grid[y * w + x] > 2) far[y * w + x] = 1 + Math.min(near(x, y, -1, 0), near(x, y, 0, -1));
    for (let y = h - 1; y >= 0; y--) {
      for (let x = w - 1; x >= 0; x--) {
        const i = y * w + x;
        if (grid[i] < 3) continue;
        far[i] = Math.min(far[i], 1 + near(x, y, 1, 0), 1 + near(x, y, 0, 1));
        const b = best.get(grid[i]);
        if (!b || far[i] > b.free) best.set(grid[i], { free: far[i], all: [[x + 0.5, y + 0.5]] });
        else if (far[i] === b.free) b.all.push([x + 0.5, y + 0.5]);
      }
    }
    // In a long room many cells are equally deep: the one nearest to their middle.
    for (const [value, { free, all }] of best) {
      const mean = [0, 1].map((k) => all.reduce((sum, c) => sum + c[k], 0) / all.length);
      const [x, y] = all.reduce((a, c) => (Math.hypot(c[0] - mean[0], c[1] - mean[1]) < Math.hypot(a[0] - mean[0], a[1] - mean[1]) ? c : a));
      best.set(value, { x, y, free });
    }
    return best;
  }

  /** Turns an answer of /api/map into something to draw. `before`: the last result, reused while the rooms stay the same. */
  async function prepare(m, before) {
    const key = `${m.width}.${m.height}.${JSON.stringify(m.rooms)}.${m.cells}`;
    if (before?.key === key) return { ...before, ...m };
    const { width: w, height: h } = m;
    const grid = await unpack(m);
    let [left, top, right, bottom] = [w, h, 0, 0];
    for (let i = 0; i < grid.length; i++) {
      if (!grid[i]) continue;
      const x = i % w;
      const y = Math.floor(i / w);
      left = Math.min(left, x);
      right = Math.max(right, x + 1);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y + 1);
    }
    if (right <= left) throw new Error("The map is empty");
    const middle = middles(grid, w, h);
    return {
      ...m,
      key,
      grid,
      box: [left - 3, top - 3, right - left + 6, bottom - top + 6],
      floor: outline(grid, w, h, 1),
      walls: outline(grid, w, h, 2),
      areas: m.rooms.filter((r) => middle.has(r.cell)).map((r) => ({ id: String(r.id), d: outline(grid, w, h, r.cell), middle: middle.get(r.cell) })),
    };
  }

  /** The room under the robot, or the nearest one within 30 cm or so: at a wall or a door it may stand between cells. */
  function roomAt(p, [x, y]) {
    let found = null;
    let best = 7;
    for (let dy = -6; dy <= 6; dy++) {
      for (let dx = -6; dx <= 6; dx++) {
        const cx = Math.floor(x) + dx;
        const cy = Math.floor(y) + dy;
        const away = Math.hypot(dx, dy);
        if (away >= best || cx < 0 || cy < 0 || cx >= p.width || cy >= p.height) continue;
        const room = p.rooms.find((r) => r.cell === p.grid[cy * p.width + cx]);
        if (room) [found, best] = [String(room.id), away];
      }
    }
    return found;
  }

  /** A sign that keeps its size on the screen however large the map is drawn. */
  const sign = ([x, y], className, ...children) => svg("g", { class: className, "data-x": x, "data-y": y }, ...children);

  /** `names`: room id -> its name on the map. `robot`: "ok", "bad" (a fault) or null when it is not shown. */
  function draw(target, p, { names, chosen, canChoose, robot, showPath }) {
    target.setAttribute("viewBox", p.box.join(" "));
    target.replaceChildren(
      svg("path", { class: "floor", d: p.floor }),
      ...p.areas.map((a) => svg("path", { class: `room${chosen.includes(a.id) ? " on" : ""}${canChoose ? " tap" : ""}`, d: a.d, "data-room": a.id })),
      svg("path", { class: "wall", d: p.walls }),
      ...(showPath ? p.path.map((line) => svg("polyline", { class: "way", points: line.join(" ") })) : []),
      ...(p.dock ? [sign(p.dock, "dock", svg("rect", { x: -11, y: -11, width: 22, height: 22, rx: 6 }), svg("path", { d: "M1.5-7-4 1.5h3.5L-1.5 7 4-1.5H.5z" }))] : []),
      ...p.areas.map((a) => {
        const s = sign([a.middle.x, a.middle.y], `name${chosen.includes(a.id) ? " on" : ""}`, svg("text", {}, names[a.id] ?? a.id));
        s.dataset.free = a.middle.free;
        return s;
      }),
      ...(robot && p.robot ? [sign(p.robot, `robot ${robot}`, svg("circle", { class: "ring", r: 17 }), svg("circle", { class: "body", r: 10 }), svg("circle", { class: "led", r: 3.5 }))] : []),
    );
    fit(target);
  }

  function fit(target) {
    const box = target.viewBox.baseVal;
    if (!box?.width || !target.clientWidth) return;
    const cell = Math.min(target.clientWidth / box.width, target.clientHeight / box.height); // in CSS pixels
    for (const g of target.querySelectorAll("[data-x]")) {
      let size = 1 / cell;
      const label = g.dataset.free && g.firstChild;
      // A long name in a small room is written smaller, but stays readable.
      if (label) size *= Math.max(0.75, Math.min(1, (g.dataset.free * 2.6 * cell) / (label.getComputedTextLength() || 1)));
      g.setAttribute("transform", `translate(${g.dataset.x} ${g.dataset.y}) scale(${size})`);
    }
  }

  return { prepare, draw, fit, roomAt };
})();
