import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import vm from "node:vm";
import {
  CODE_CHARS,
  CODE_LENGTH,
  BLOCKED_CODES,
  ROOM_TTL_MS,
  normalizeCode,
  isValidCode,
  isBlockedCode,
  handle,
} from "../netlify/functions/lib/game.mjs";
import { createMemoryStore } from "./server.mjs";

// Helper to stub Math.random so randomCode() emits specific codes in sequence.
function withForcedCodes(codes, fn) {
  const origRandom = Math.random;
  const seq = [];
  for (const code of codes) {
    for (const ch of code) {
      const idx = CODE_CHARS.indexOf(ch);
      assert.ok(idx >= 0, `Test code char ${ch} must be in CODE_CHARS`);
      seq.push((idx + 0.1) / CODE_CHARS.length);
    }
  }
  let i = 0;
  Math.random = () => (i < seq.length ? seq[i++] : origRandom());
  return Promise.resolve().then(fn).finally(() => { Math.random = origRandom; });
}

test("room code constants match 3-letter A-Z without I and O", () => {
  assert.equal(CODE_CHARS, "ABCDEFGHJKLMNPQRSTUVWXYZ");
  assert.equal(CODE_CHARS.length, 24);
  assert.equal(CODE_LENGTH, 3);
  assert.equal(CODE_CHARS.length ** CODE_LENGTH, 13824);
  assert.ok(!CODE_CHARS.includes("I"));
  assert.ok(!CODE_CHARS.includes("O"));
  assert.equal(isValidCode("ABC"), true);
  assert.equal(isValidCode("ZZZ"), true);
  assert.equal(isValidCode("BIO"), false);
  assert.equal(isValidCode("CAT"), true);
  assert.equal(isValidCode("AB"), false);
  assert.equal(isValidCode("ABCD"), false);
  assert.equal(isValidCode("123"), false);
  assert.equal(normalizeCode(" a b c "), "ABC");
  assert.equal(normalizeCode("klm\t"), "KLM");
});

test("generated room codes are valid uppercase 3-letter codes and skip blocked codes", async () => {
  const store = createMemoryStore();
  await withForcedCodes(["ASS", "FUK", "SEX", "ABC"], async () => {
    const res = await handle(store, "create", { name: "Alice" });
    assert.equal(res.status, 200);
    assert.equal(res.body.code, "ABC");
  });

  // Also test a burst of random codes.
  for (let i = 0; i < 100; i++) {
    const res = await handle(store, "create", { name: `P${i}` });
    assert.equal(res.status, 200);
    assert.match(res.body.code, /^[A-HJ-NP-Z]{3}$/);
    assert.equal(isBlockedCode(res.body.code), false);
    assert.equal(BLOCKED_CODES.has(res.body.code), false);
  }
});

test("create never hands out a code that is still in use", async () => {
  const store = createMemoryStore();
  await withForcedCodes(["ABC", "ABC", "DEF"], async () => {
    const r1 = await handle(store, "create", { name: "Alice" });
    const r2 = await handle(store, "create", { name: "Bob" });
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(r1.body.code, "ABC");
    assert.equal(r2.body.code, "DEF");

    const s1 = await handle(store, "state", r1.body);
    const s2 = await handle(store, "state", r2.body);
    assert.equal(s1.body.players[0].name, "Alice");
    assert.equal(s2.body.players[0].name, "Bob");
  });
});

test("concurrent room creation never gives two hosts the same room code", async () => {
  const base = createMemoryStore();
  let reads = 0;
  let releaseBarrier;
  const barrier = new Promise(resolve => { releaseBarrier = resolve; });
  // Delay the first two meta reads so both concurrent creates observe "AAA" as empty.
  const store = {
    ...base,
    async getWithMetadata(k, o) {
      if (k === "g/AAA/meta" && reads < 2) {
        reads++;
        if (reads === 2) releaseBarrier();
        await barrier;
      }
      return base.getWithMetadata(k, o);
    },
  };

  await withForcedCodes(["AAA", "AAA", "BBB"], async () => {
    const [r1, r2] = await Promise.all([
      handle(store, "create", { name: "Alice" }),
      handle(store, "create", { name: "Bob" }),
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.notEqual(r1.body.code, r2.body.code);
    assert.ok([r1.body.code, r2.body.code].includes("AAA"));
    assert.ok([r1.body.code, r2.body.code].includes("BBB"));

    const s1 = await handle(store, "state", r1.body);
    const s2 = await handle(store, "state", r2.body);
    assert.equal(s1.status, 200);
    assert.equal(s2.status, 200);
    assert.equal(s1.body.players.length, 1);
    assert.equal(s2.body.players.length, 1);
  });

  // Stress test 20 simultaneous room creates.
  const burstStore = createMemoryStore();
  const results = await Promise.all(
    Array.from({ length: 20 }, (_, i) => handle(burstStore, "create", { name: `Host${i}` }))
  );
  const codes = new Set(results.map(r => r.body.code));
  assert.equal(codes.size, 20);
  for (const r of results) assert.equal(r.status, 200);
});

test("old expired rooms return 410 and become free again with isolated data", async () => {
  const store = createMemoryStore();
  let oldMeta;
  await withForcedCodes(["KLM"], async () => {
    const alice = await handle(store, "create", { name: "Alice" });
    const bob = await handle(store, "join", { code: "klm", name: "Bob" });
    assert.equal(alice.status, 200);
    assert.equal(bob.status, 200);
    const started = await handle(store, "start", alice.body);
    assert.equal(started.status, 200);

    // Age meta and all players past ROOM_TTL_MS.
    const oldTime = Date.now() - ROOM_TTL_MS - 60_000;
    const metaEntry = store.data.get("g/KLM/meta");
    oldMeta = structuredClone(metaEntry.value);
    metaEntry.value.created = oldTime;
    metaEntry.value.updated = oldTime;
    metaEntry.value.roundStart = oldTime;
    for (const [k, v] of store.data) {
      if (k.startsWith(`g/KLM/r/${oldMeta.roomId}/p/`)) {
        v.value.joined = oldTime;
        v.value.updated = oldTime;
      }
    }

    // Old room now reports 410 on join and state.
    const joinOld = await handle(store, "join", { code: "KLM", name: "Carol" });
    assert.equal(joinOld.status, 410);
    assert.match(joinOld.body.error, /ended or expired/i);

    const stateOld = await handle(store, "state", alice.body);
    assert.equal(stateOld.status, 410);

    // Reclaim the same code for a new game.
    await withForcedCodes(["KLM"], async () => {
      const carol = await handle(store, "create", { name: "Carol" });
      assert.equal(carol.status, 200);
      assert.equal(carol.body.code, "KLM");

      const sCarol = await handle(store, "state", carol.body);
      assert.equal(sCarol.status, 200);
      assert.equal(sCarol.body.phase, "lobby");
      assert.equal(sCarol.body.round, 0);
      assert.deepEqual(sCarol.body.players.map(p => p.name), ["Carol"]);

      // Alice's old token cannot enter Carol's new game.
      const sAlice = await handle(store, "state", alice.body);
      assert.equal(sAlice.status, 403);

      // Old room's blobs were cleaned up.
      const oldKeys = [...store.data.keys()].filter(k => k.startsWith(`g/KLM/r/${oldMeta.roomId}/`));
      assert.equal(oldKeys.length, 0);
    });
  });
});

test("concurrent reclaim of an expired room lets only one host win that code", async () => {
  const base = createMemoryStore();
  await withForcedCodes(["XYZ"], async () => {
    const alice = await handle(base, "create", { name: "Alice" });
    const oldTime = Date.now() - ROOM_TTL_MS - 60_000;
    const entry = base.data.get("g/XYZ/meta");
    entry.value.created = oldTime;
    entry.value.updated = oldTime;
    for (const [k, v] of base.data) {
      if (k.startsWith(`g/XYZ/r/${entry.value.roomId}/p/`)) {
        v.value.joined = oldTime;
        v.value.updated = oldTime;
      }
    }
    assert.equal((await handle(base, "state", alice.body)).status, 410);
  });

  let reads = 0;
  let release;
  const barrier = new Promise(resolve => { release = resolve; });
  const store = {
    ...base,
    async getWithMetadata(k, o) {
      if (k === "g/XYZ/meta" && reads < 2) {
        reads++;
        if (reads === 2) release();
        await barrier;
      }
      return base.getWithMetadata(k, o);
    },
  };

  await withForcedCodes(["XYZ", "XYZ", "WXY"], async () => {
    const [r1, r2] = await Promise.all([
      handle(store, "create", { name: "Carol" }),
      handle(store, "create", { name: "Dave" }),
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.notEqual(r1.body.code, r2.body.code);
    assert.ok([r1.body.code, r2.body.code].includes("XYZ"));
    assert.ok([r1.body.code, r2.body.code].includes("WXY"));
  });
});

test("finished room where everyone leaves closes at once and frees its code after a rest", async () => {
  const store = createMemoryStore();
  await withForcedCodes(["PQR"], async () => {
    const alice = await handle(store, "create", { name: "Alice" });
    const bob = await handle(store, "join", { code: "PQR", name: "Bob" });

    assert.equal((await handle(store, "leave", alice.body)).status, 200);
    // Bob is still active and promoted to host.
    const sb = await handle(store, "state", bob.body);
    assert.equal(sb.status, 200);
    assert.equal(sb.body.isHost, true);

    assert.equal((await handle(store, "leave", bob.body)).status, 200);
    // Now everyone has left -> 410.
    assert.equal((await handle(store, "join", { code: "PQR", name: "Eve" })).status, 410);

    await withForcedCodes(["PQR", "VWX"], async () => {
      // The code rests first, so late requests from the old room can't reach a new one.
      assert.equal((await handle(store, "create", { name: "Early" })).body.code, "VWX");
    });
    const entry = store.data.get("g/PQR/meta");
    for (const k of ["updated", "created", "finished"]) entry.value[k] -= 3 * 60_000;

    await withForcedCodes(["PQR"], async () => {
      const eve = await handle(store, "create", { name: "Eve" });
      assert.equal(eve.status, 200);
      assert.equal(eve.body.code, "PQR");
      const se = await handle(store, "state", eve.body);
      assert.deepEqual(se.body.players.map(p => p.name), ["Eve"]);
    });
  });

  // Simultaneous leaves also free the room.
  await withForcedCodes(["STU"], async () => {
    const p1 = await handle(store, "create", { name: "One" });
    const p2 = await handle(store, "join", { code: "STU", name: "Two" });
    const [l1, l2] = await Promise.all([
      handle(store, "leave", p1.body),
      handle(store, "leave", p2.body),
    ]);
    assert.equal(l1.status, 200);
    assert.equal(l2.status, 200);
    assert.equal((await handle(store, "join", { code: "STU", name: "Three" })).status, 410);
  });
});

test("someone joining while the last player leaves is never left in a dead room", async () => {
  await withForcedCodes(["STU"], async () => {
    for (let delay = 0; delay < 12; delay++) {
      const store = createMemoryStore();
      const slow = new Proxy(store, { get: (t, k) => typeof t[k] !== "function" ? t[k] : async (...a) => {
        for (let i = 0; i < delay; i++) await null;
        return t[k](...a);
      } });
      const host = await handle(store, "create", { name: "One" });
      const [join] = await Promise.all([
        handle(slow, "join", { code: host.body.code, name: "Two" }),
        handle(store, "leave", host.body),
      ]);
      if (join.status === 200) assert.equal((await handle(store, "state", join.body)).status, 200, `delay ${delay}`);
      else assert.equal(join.status, 410);
    }
  });
});

test("room with recent player activity does not expire even if meta is old", async () => {
  const store = createMemoryStore();
  await withForcedCodes(["LMN", "LMN", "RST"], async () => {
    const alice = await handle(store, "create", { name: "Alice" });
    const entry = store.data.get("g/LMN/meta");
    const oldTime = Date.now() - ROOM_TTL_MS - 60_000;
    entry.value.created = oldTime;
    entry.value.updated = oldTime;
    // Alice's player doc remains fresh!

    assert.equal((await handle(store, "state", alice.body)).status, 200);
    const bob = await handle(store, "create", { name: "Bob" });
    assert.equal(bob.status, 200);
    assert.equal(bob.body.code, "RST");
  });
});

test("create returns clear 503 when all codes are in use, and finds the last free code", async () => {
  const now = Date.now();
  const activeMeta = { code: "AAA", roomId: "r1", created: now, updated: now, hostId: "h1", round: 0 };
  const allKeys = [];
  for (let i = 0; i < CODE_CHARS.length ** CODE_LENGTH; i++) {
    let n = i, c = "";
    for (let k = 0; k < CODE_LENGTH; k++) {
      c = CODE_CHARS[n % CODE_CHARS.length] + c;
      n = Math.floor(n / CODE_CHARS.length);
    }
    if (!BLOCKED_CODES.has(c)) allKeys.push({ key: `g/${c}/meta` });
  }

  let freeCode = null;
  const fullStore = {
    async get() { return null; },
    async getWithMetadata(k) {
      if (freeCode && k === `g/${freeCode}/meta`) return null;
      if (k.endsWith("/meta")) return { data: activeMeta, etag: "e1", metadata: {} };
      return null;
    },
    async setJSON(k, v, o = {}) {
      if (freeCode && k === `g/${freeCode}/meta` && o.onlyIfNew) return { modified: true, etag: "e2" };
      if (k.endsWith("/meta") && o.onlyIfNew) return { modified: false };
      return { modified: true, etag: "e2" };
    },
    async delete() {},
    async list({ prefix = "" } = {}) {
      if (prefix === "g/") return { blobs: freeCode ? allKeys.filter(b => b.key !== `g/${freeCode}/meta`) : allKeys };
      return { blobs: [] };
    },
  };

  const fullRes = await handle(fullStore, "create", { name: "Alice" });
  assert.equal(fullRes.status, 503);
  assert.match(fullRes.body.error, /all game codes are currently in use/i);

  // Free exactly one code ("ZZZ") and verify create finds it.
  freeCode = "ZZZ";
  const oneFreeRes = await handle(fullStore, "create", { name: "Bob" });
  assert.equal(oneFreeRes.status, 200);
  assert.equal(oneFreeRes.body.code, "ZZZ");
});

test("join and reload accept lowercase and spaces and reject bad codes clearly", async () => {
  const store = createMemoryStore();
  await withForcedCodes(["ABC"], async () => {
    const host = await handle(store, "create", { name: "Host" });
    assert.equal(host.body.code, "ABC");

    const p1 = await handle(store, "join", { code: "abc", name: "Lower" });
    assert.equal(p1.status, 200);
    assert.equal(p1.body.code, "ABC");

    const p2 = await handle(store, "join", { code: " a b c ", name: "Spaced" });
    assert.equal(p2.status, 200);
    assert.equal(p2.body.code, "ABC");

    // Reconnect/reload with lowercase + spaces still works.
    const state = await handle(store, "state", { ...p1.body, code: " a b c " });
    assert.equal(state.status, 200);
    assert.equal(state.body.code, "ABC");
    assert.equal(state.body.players.length, 3);
  });

  for (const bad of ["", "   "]) {
    const r = await handle(store, "join", { code: bad, name: "X" });
    assert.equal(r.status, 404);
    assert.match(r.body.error, /enter the game code/i);
  }
  for (const bad of ["AB", "ABCD", "BIO", "123", "A1B"]) {
    const r = await handle(store, "join", { code: bad, name: "X" });
    assert.equal(r.status, 404);
    assert.match(r.body.error, /3 letters.*no I or O/i);
  }
  const missing = await handle(store, "join", { code: "ZZZ", name: "X" });
  assert.equal(missing.status, 404);
  assert.match(missing.body.error, /no active game/i);
});

test("vendored qrcode library and license exist and produce a valid QR SVG", async () => {
  const [src, license] = await Promise.all([
    readFile(new URL("../public/vendor/qrcode.js", import.meta.url), "utf8"),
    readFile(new URL("../public/vendor/qrcode.LICENSE", import.meta.url), "utf8"),
  ]);
  assert.match(license, /MIT License/);
  assert.match(license, /Kazuhiko Arase/);

  const ctx = {};
  vm.runInNewContext(src, ctx);
  assert.equal(typeof ctx.qrcode, "function");
  const qr = ctx.qrcode(0, "M");
  qr.addData("https://example.com/?g=ABC");
  qr.make();
  assert.ok(qr.getModuleCount() >= 21);
  const svg = qr.createSvgTag({ cellSize: 1, margin: 4, scalable: true });
  assert.match(svg, /^<svg /);
  assert.match(svg, /fill="white"/);
  assert.match(svg, /<path /);
});

test("dev server serves index, vendored QR library, blocks traversal, and runs API", async () => {
  const port = 18889;
  const proc = spawn(process.execPath, ["tests/server.mjs"], {
    cwd: new URL("..", import.meta.url),
    env: { ...process.env, PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("Server did not start")), 5000);
      proc.stdout.on("data", d => {
        if (String(d).includes("http://localhost:")) { clearTimeout(t); resolve(); }
      });
      proc.on("exit", code => { clearTimeout(t); reject(new Error(`Server exited ${code}`)); });
    });

    const home = await fetch(`http://localhost:${port}/`);
    assert.equal(home.status, 200);
    assert.match(home.headers.get("content-type"), /text\/html/);
    assert.match(await home.text(), /<script src="\/vendor\/qrcode\.js"><\/script>/);

    const qrJs = await fetch(`http://localhost:${port}/vendor/qrcode.js`);
    assert.equal(qrJs.status, 200);
    assert.match(qrJs.headers.get("content-type"), /javascript/);

    const trav = await fetch(`http://localhost:${port}/../package.json`);
    assert.ok(trav.status === 403 || trav.status === 404);

    const created = await fetch(`http://localhost:${port}/api/create`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Host" }),
    }).then(r => r.json());
    assert.match(created.code, /^[A-HJ-NP-Z]{3}$/);

    const joined = await fetch(`http://localhost:${port}/api/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: created.code.toLowerCase(), name: "Guest" }),
    }).then(r => r.json());
    assert.equal(joined.code, created.code);

    const started = await fetch(`http://localhost:${port}/api/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(created),
    }).then(r => r.json());
    assert.equal(started.phase, "draw");
    assert.equal(started.round, 1);
  } finally {
    proc.kill("SIGTERM");
  }
});
