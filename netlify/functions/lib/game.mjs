// Game logic for online play. Storage is injected so it runs on Netlify Blobs
// in production and on an in-memory store in local tests.
//
// Keys:  g/<CODE>/meta              written only by the host (settings, round, secret words, roomId)
//        g/<CODE>/r/<roomId>/p/<id> written only by that player (name, drawing, guesses)
//        g/<CODE>/r/<roomId>/t/<n>  when guessing started in round n (first writer wins)
// Each writer owns its own key, so players acting at the same time never overwrite each other.
// Scoping player/timer keys by roomId keeps a reclaimed code isolated from the old room's data.

export const WORDS = ("cow,horse,pig,cat,dog,fish,snake,bird,duck,rabbit,mouse,elephant,giraffe,lion,turtle,snail,spider,octopus,whale,frog,owl,penguin,butterfly,crab," +
  "apple,banana,pizza,burger,carrot,ice cream,cake,donut,cherry,pear,egg,cheese,hot dog,pineapple,watermelon,cookie,lollipop,taco," +
  "house,car,boat,plane,rocket,bike,train,tree,flower,sun,moon,star,cloud,umbrella,cup,chair,lamp,key,hat,shoe,glasses,clock,guitar," +
  "crown,sword,castle,tent,mountain,bridge,ladder,kite,balloon,book,scissors,phone,robot,ghost,heart,anchor,candle,bell,shovel,tooth").split(",");

// Room code format: change these two constants to switch length or allowed characters (e.g. numbers).
export const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ"; // A-Z without I and O (24 letters, 13,824 codes)
export const CODE_LENGTH = 3;
export const ROOM_TTL_MS = 4 * 60 * 60 * 1000; // idle rooms expire after 4 hours

// Codes skipped when generating new rooms (profanity, slurs, explicit/offensive abbreviations).
export const BLOCKED_CODES = new Set([
  "ASS", "BCH", "CNT", "CUM", "DCK", "DYK", "FAG", "FCK", "FKU",
  "FUC", "FUK", "FUQ", "FUX", "GAY", "JAP", "JEW", "JZZ", "KKK",
  "KYS", "LSD", "NGR", "PMS", "PNS", "PRN", "PUS", "SEX", "SHT",
  "SLT", "STD", "SUC", "SUK", "SUX", "VAG", "WTF", "XXX",
]);

const escapeRegExp = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const CODE_VALID_RE = new RegExp(`^[${escapeRegExp(CODE_CHARS)}]{${CODE_LENGTH}}$`);
const CODE_HAS_LOWER = /[a-z]/.test(CODE_CHARS);
const CODE_HAS_UPPER = /[A-Z]/.test(CODE_CHARS);
const CODE_IS_DIGITS = /^[0-9]+$/.test(CODE_CHARS);
const CODE_IS_LETTERS = /^[A-Za-z]+$/.test(CODE_CHARS);
const MISSING_LETTERS = CODE_IS_LETTERS
  ? "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("").filter(ch => !CODE_CHARS.toUpperCase().includes(ch))
  : [];
const CODE_KIND = CODE_IS_DIGITS ? "numbers" : CODE_IS_LETTERS ? "letters" : "characters";
const CODE_EXAMPLE = CODE_IS_LETTERS && CODE_LENGTH === 3 ? "ABC"
  : CODE_IS_LETTERS && CODE_LENGTH === 4 ? "ABCD"
  : CODE_IS_DIGITS && CODE_LENGTH === 3 ? "042"
  : Array.from({ length: CODE_LENGTH }, (_, i) => CODE_CHARS[i % CODE_CHARS.length]).join("");
const TOTAL_CODES = CODE_CHARS.length ** CODE_LENGTH;
const ACTIVE_BLOCKED = new Set([...BLOCKED_CODES].filter(c => CODE_VALID_RE.test(c)));
const AVAILABLE_CODES = TOTAL_CODES - ACTIVE_BLOCKED.size;
const EMPTY_ROOM_GRACE_MS = 5000; // grace between claiming meta and writing host player doc
const CODE_REST_MS = 2 * 60 * 1000; // a finished room keeps its code this long, so late requests can't reach a new room
const MAX_ENUM_CODES = 15000;
const RANDOM_CODE_TRIES = 30;
const EXPIRE_CHECK_BATCH = 16;

export function normalizeCode(raw) {
  let s = String(raw ?? "").replace(/\s+/g, "");
  if (CODE_HAS_UPPER && !CODE_HAS_LOWER) s = s.toUpperCase();
  else if (CODE_HAS_LOWER && !CODE_HAS_UPPER) s = s.toLowerCase();
  return s;
}
export const isValidCode = c => CODE_VALID_RE.test(c);
export const isBlockedCode = c => ACTIVE_BLOCKED.has(c);
const randomCode = () => {
  for (let i = 0; i < 50; i++) {
    const c = Array.from({ length: CODE_LENGTH }, () => CODE_CHARS[rnd(CODE_CHARS.length)]).join("");
    if (!ACTIVE_BLOCKED.has(c)) return c;
  }
  return null;
};
const invalidCodeMsg = () => MISSING_LETTERS.length
  ? `Game codes are ${CODE_LENGTH} letters (no ${MISSING_LETTERS.join(" or ")}), like ${CODE_EXAMPLE}.`
  : `Game codes are ${CODE_LENGTH} ${CODE_KIND}, like ${CODE_EXAMPLE}.`;

const MAX_PLAYERS = 16;
const rid = () => crypto.randomUUID().replace(/-/g, "");
const rnd = n => Math.floor(Math.random() * n);
const shuffle = a => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = rnd(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const cleanName = s => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, 16);
const int = (v, lo, hi, d) => { v = Number.parseInt(v, 10); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; };

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const fail = (s, m) => { throw new HttpError(s, m); };

const metaKey = c => `g/${c}/meta`;
const roomPrefix = (c, meta) => meta?.roomId ? `g/${c}/r/${meta.roomId}/` : `g/${c}/`;
const pPrefix = (c, meta) => `${roomPrefix(c, meta)}p/`;
const pKey = (c, id, meta) => `${pPrefix(c, meta)}${id}`;
const tKey = (c, round, meta) => `${roomPrefix(c, meta)}t/${round}`; // when guessing started in a round (first writer wins)
const GRACE = 1500; // ms after a timer ends during which last saves still count
const DRAW_SECS = [0, 45, 60, 90, 120, 180, 240];
const GUESS_SECS = [0, 30, 45, 60, 90, 120];

async function listAllKeys(store, prefix) {
  const res = await store.list({ prefix });
  const keys = (res?.blobs ?? []).map(b => b.key);
  let cursor = res?.next_cursor ?? res?.cursor;
  while (cursor) {
    const next = await store.list({ prefix, cursor });
    for (const b of next?.blobs ?? []) keys.push(b.key);
    cursor = next?.next_cursor ?? next?.cursor;
  }
  return keys;
}

async function readMeta(store, code) {
  if (typeof store.getWithMetadata === "function") {
    const entry = await store.getWithMetadata(metaKey(code), { type: "json" });
    if (!entry || !entry.data) return null;
    return { data: entry.data, etag: entry.etag ?? null, hasCas: true };
  }
  const data = await store.get(metaKey(code), { type: "json" });
  return data ? { data, etag: null, hasCas: false } : null;
}

const saveMeta = (store, code, meta, opts) => {
  meta.updated = Date.now();
  return store.setJSON(metaKey(code), meta, opts);
};

async function loadPlayers(store, code, meta) {
  const keys = await listAllKeys(store, pPrefix(code, meta));
  const docs = await Promise.all(keys.map(k => store.get(k, { type: "json" })));
  return docs.filter(Boolean).sort((a, b) => a.joined - b.joined);
}

const metaLastActive = meta => Math.max(meta?.updated ?? 0, meta?.roundStart ?? 0, meta?.created ?? 0);

function isRoomExpiredWithPlayers(meta, players, now) {
  if (!meta || meta.finished) return true;
  if (active(players).length === 0 && now - (meta.created ?? 0) > EMPTY_ROOM_GRACE_MS) return true;
  const lastPlayer = Math.max(0, ...players.map(p => Math.max(p.updated ?? 0, p.joined ?? 0)));
  return now - Math.max(metaLastActive(meta), lastPlayer) > ROOM_TTL_MS;
}

async function isRoomExpired(store, code, meta, now) {
  if (!meta) return true;
  if (now - Math.max(metaLastActive(meta), meta.finished ?? 0) <= CODE_REST_MS) return false;
  if (meta.finished) return true;
  const players = await loadPlayers(store, code, meta);
  for (const p of players) if (meta.kicked?.includes(p.id)) p.left = true;
  return isRoomExpiredWithPlayers(meta, players, now);
}

async function cleanupOldRoom(store, code, oldMeta) {
  if (!oldMeta) return;
  try {
    const prefixes = oldMeta.roomId ? [roomPrefix(code, oldMeta)] : [`g/${code}/p/`, `g/${code}/t/`];
    for (const prefix of prefixes) {
      const keys = await listAllKeys(store, prefix);
      await Promise.all(keys.map(k => store.delete(k)));
    }
  } catch (e) {
    console.error("Cleanup failed for reused room", code, e);
  }
}

function makeMeta(code, roomId, hostId, b, now) {
  return {
    code, roomId, created: now, updated: now, hostId,
    level: b.level === "hard" ? "hard" : "easy",
    decoys: int(b.decoys, 0, 8, 3), rerolls: int(b.rerolls, 0, 5, 2),
    drawSecs: 90, guessSecs: 60, round: 0, forced: 0, roster: [], history: [],
    words: {}, seeds: {}, decoyWords: [], order: [], allWords: [],
  };
}

async function tryClaimCode(store, code, roomId, hostId, b, now) {
  const meta = makeMeta(code, roomId, hostId, b, now);
  const entry = await readMeta(store, code);
  if (!entry) {
    const res = await store.setJSON(metaKey(code), meta, { onlyIfNew: true });
    return res?.modified ? meta : null;
  }
  if (!await isRoomExpired(store, code, entry.data, now)) return null;
  if (entry.hasCas && entry.etag != null) {
    const res = await store.setJSON(metaKey(code), meta, { onlyIfMatch: entry.etag });
    if (!res?.modified) return null;
    await cleanupOldRoom(store, code, entry.data);
    return meta;
  }
  await store.delete(metaKey(code));
  const res = await store.setJSON(metaKey(code), meta, { onlyIfNew: true });
  if (!res?.modified) return null;
  await cleanupOldRoom(store, code, entry.data);
  return meta;
}

async function allocateRoom(store, roomId, hostId, b, now) {
  const tried = new Set();
  const maxRandom = Math.min(RANDOM_CODE_TRIES, AVAILABLE_CODES);
  while (tried.size < maxRandom) {
    const c = randomCode();
    if (!c) break;
    if (tried.has(c)) continue;
    tried.add(c);
    const meta = await tryClaimCode(store, c, roomId, hostId, b, now);
    if (meta) return meta;
  }
  if (TOTAL_CODES <= MAX_ENUM_CODES) {
    const keys = await listAllKeys(store, "g/");
    const metaRe = new RegExp(`^g/([${escapeRegExp(CODE_CHARS)}]{${CODE_LENGTH}})/meta$`);
    const existingSet = new Set();
    for (const k of keys) {
      const m = metaRe.exec(k);
      if (m) existingSet.add(m[1]);
    }
    const unclaimed = [], existing = [];
    for (let i = 0; i < TOTAL_CODES; i++) {
      let n = i, c = "";
      for (let k = 0; k < CODE_LENGTH; k++) {
        c = CODE_CHARS[n % CODE_CHARS.length] + c;
        n = Math.floor(n / CODE_CHARS.length);
      }
      if (tried.has(c) || ACTIVE_BLOCKED.has(c)) continue;
      (existingSet.has(c) ? existing : unclaimed).push(c);
    }
    for (const c of shuffle(unclaimed)) {
      const meta = await tryClaimCode(store, c, roomId, hostId, b, now);
      if (meta) return meta;
    }
    const shuffledExisting = shuffle(existing);
    for (let i = 0; i < shuffledExisting.length; i += EXPIRE_CHECK_BATCH) {
      const batch = shuffledExisting.slice(i, i + EXPIRE_CHECK_BATCH);
      const checks = await Promise.all(batch.map(async c => {
        const entry = await readMeta(store, c);
        if (!entry) return c;
        return (await isRoomExpired(store, c, entry.data, now)) ? c : null;
      }));
      for (const c of checks) {
        if (!c) continue;
        const meta = await tryClaimCode(store, c, roomId, hostId, b, now);
        if (meta) return meta;
      }
    }
    fail(503, "All game codes are currently in use. Please try again in a few minutes.");
  }
  fail(503, "Couldn't find a free game code right now. Please try again.");
}

async function loadGame(store, rawCode) {
  const code = normalizeCode(rawCode);
  if (!code) fail(404, "Enter the game code.");
  if (!isValidCode(code)) fail(404, invalidCodeMsg());
  const entry = await readMeta(store, code);
  if (!entry) fail(404, "No active game with that code. Check the code and try again.");
  const meta = entry.data;
  const [players, t] = await Promise.all([
    loadPlayers(store, code, meta),
    meta.round ? store.get(tKey(code, meta.round, meta), { type: "json" }) : null,
  ]);
  for (const p of players) if (meta.kicked?.includes(p.id)) p.left = true;
  const now = Date.now();
  if (isRoomExpiredWithPlayers(meta, players, now)) {
    fail(410, "That game has ended or expired. Ask the host for a new code.");
  }
  const g = { code, meta, metaEtag: entry.etag, metaHasCas: entry.hasCas, players, guessStart: t?.at ?? null, now };
  // Record when guessing began, so everyone's guess timer counts from the same moment.
  if (phaseOf(g) !== "draw" && meta.round && g.guessStart == null) {
    const at = meta.drawSecs && !meta.forced && !activeRoster(g).every(p => cur(meta, p)?.drawn) ? meta.roundStart + meta.drawSecs * 1000 : g.now;
    await store.setJSON(tKey(code, meta.round, meta), { at }, { onlyIfNew: true });
    g.guessStart = (await store.get(tKey(code, meta.round, meta), { type: "json" }))?.at ?? at;
  }
  return g;
}

function auth(players, pid, token) {
  const me = players.find(p => p.id === pid);
  if (!me || me.token !== token || me.left) fail(403, "You're not in this game. Join it again with the code.");
  return me;
}

// Per-round fields of a player doc only count when they belong to the current round.
const cur = (meta, p) => p && p.round === meta.round ? p : null;
const active = players => players.filter(p => !p.left);
const roster = (meta, players) => meta.roster.map(id => players.find(p => p.id === id)).filter(Boolean);
const activeRoster = g => roster(g.meta, g.players).filter(p => !p.left);
const drawEnds = meta => meta.drawSecs ? meta.roundStart + meta.drawSecs * 1000 : null;
const guessEnds = g => g.meta.guessSecs && g.guessStart != null ? g.guessStart + g.meta.guessSecs * 1000 : null;

function phaseOf(g) {
  const { meta, now } = g;
  if (meta.round === 0) return "lobby";
  const r = activeRoster(g);
  const drawOver = meta.forced >= 1 || r.every(p => cur(meta, p)?.drawn) || (drawEnds(meta) && now > drawEnds(meta) + GRACE);
  if (!drawOver) return "draw";
  const ge = guessEnds(g);
  if (meta.forced >= 2 || r.every(p => cur(meta, p)?.guessed) || (ge && now > ge + GRACE)) return "results";
  return "guess";
}

const seedOf = (meta, p) => cur(meta, p)?.seed ?? meta.seeds[p.id];
const tracedOf = (meta, p) => cur(meta, p)?.traced ?? [];

function roundScores(meta, players) {
  const s = Object.fromEntries(meta.roster.map(id => [id, 0]));
  meta.order.forEach((owner, b) => {
    for (const g of roster(meta, players)) {
      if (g.id !== owner && cur(meta, g)?.guesses?.[b] === meta.words[owner]) { s[g.id]++; s[owner]++; }
    }
  });
  return s;
}

function newRound(g) {
  const { meta, players } = g;
  if (meta.round > 0 && phaseOf(g) === "results") meta.history.push(roundScores(meta, players));
  const ids = active(players).map(p => p.id);
  if (ids.length < 2) fail(400, "You need at least 2 players.");
  const words = shuffle(WORDS);
  meta.round++;
  meta.forced = 0;
  meta.roundStart = Date.now();
  meta.roster = ids;
  meta.words = Object.fromEntries(ids.map((id, i) => [id, words[i]]));
  meta.seeds = Object.fromEntries(ids.map(id => [id, rnd(1e9)]));
  meta.decoyWords = words.slice(ids.length, ids.length + meta.decoys);
  meta.order = shuffle(ids);
  meta.allWords = shuffle([...Object.values(meta.words), ...meta.decoyWords]);
}

function view(g, me) {
  const { meta, players } = g;
  const phase = phaseOf(g);
  const inRound = meta.roster.includes(me.id);
  const r = activeRoster(g);
  const v = {
    code: meta.code, phase, round: meta.round, level: meta.level, decoys: meta.decoys,
    drawSecs: meta.drawSecs, guessSecs: meta.guessSecs, now: g.now,
    endsAt: phase === "draw" ? drawEnds(meta) : phase === "guess" ? guessEnds(g) : null,
    isHost: meta.hostId === me.id, hostName: players.find(p => p.id === meta.hostId)?.name ?? "", me: { id: me.id, name: me.name }, inRound,
    players: (phase === "lobby" ? active(players) : r).map(p => ({ id: p.id, name: p.name, host: p.id === meta.hostId, drawn: !!cur(meta, p)?.drawn, guessed: !!cur(meta, p)?.guessed })),
    waiting: phase === "lobby" ? [] : active(players).filter(p => !meta.roster.includes(p.id)).map(p => p.name),
  };
  const totals = Object.fromEntries(players.map(p => [p.id, 0]));
  for (const h of meta.history) for (const [id, n] of Object.entries(h)) if (id in totals) totals[id] += n;
  if (phase === "results") for (const [id, n] of Object.entries(roundScores(meta, players))) if (id in totals) totals[id] += n;
  v.scores = active(players).filter(p => meta.round > 0).map(p => ({ name: p.name, total: totals[p.id] }));

  if (!inRound && phase !== "results") return v;
  if (phase === "draw") {
    const c = cur(meta, me);
    v.draw = { word: meta.words[me.id], seed: seedOf(meta, me), traced: tracedOf(meta, me), rerollsLeft: meta.rerolls - (c?.rerollsUsed ?? 0), done: !!c?.drawn };
  }
  if (phase === "guess" || phase === "results") {
    v.boards = meta.order.map(id => { const p = players.find(x => x.id === id) ?? { id }; return { mine: id === me.id, seed: seedOf(meta, p), traced: tracedOf(meta, p) }; });
    v.myWord = meta.words[me.id];
    v.words = meta.allWords.filter(w => w !== meta.words[me.id]);
    v.guesses = cur(meta, me)?.guesses ?? {};
    v.guessed = !!cur(meta, me)?.guessed;
  }
  if (phase === "results") {
    const s = roundScores(meta, players);
    v.boards.forEach((b, i) => {
      const owner = meta.order[i];
      b.owner = players.find(p => p.id === owner)?.name ?? "someone who left";
      b.word = meta.words[owner];
      b.guesses = r.filter(g => g.id !== owner).map(g => ({ name: g.name, guess: cur(meta, g)?.guesses?.[i] ?? null }));
    });
    v.decoyWords = meta.decoyWords;
    v.roundScores = r.map(p => ({ name: p.name, points: s[p.id] }));
  }
  return v;
}

async function addPlayer(store, code, name, meta) {
  const now = Date.now();
  const p = { id: rid(), token: rid(), name, joined: now, updated: now, round: 0 };
  await store.setJSON(pKey(code, p.id, meta), p);
  return p;
}

async function markMetaOnLeave(store, code, g, meId, remaining) {
  const apply = async (target, etag, hasCas) => {
    if (remaining.length === 0) target.finished = Date.now();
    else if (target.hostId === meId) target.hostId = remaining[0].id;
    else return { modified: true };
    const opts = hasCas && etag != null ? { onlyIfMatch: etag } : undefined;
    return saveMeta(store, code, target, opts);
  };
  const res = await apply(g.meta, g.metaEtag, g.metaHasCas);
  if (res?.modified === false) {
    const fresh = await readMeta(store, code);
    if (fresh && fresh.data.roomId === g.meta.roomId && !fresh.data.finished) {
      await apply(fresh.data, fresh.etag, fresh.hasCas);
    }
  }
  if (remaining.length) return;
  // Someone may have joined while the last player was leaving: keep the room open for them.
  const late = active(await loadPlayers(store, code, g.meta)).filter(p => p.id !== meId && !g.meta.kicked?.includes(p.id));
  if (!late.length) return;
  const fresh = await readMeta(store, code);
  if (fresh?.data.roomId !== g.meta.roomId || !fresh.data.finished) return;
  delete fresh.data.finished;
  fresh.data.hostId = late[0].id;
  await saveMeta(store, code, fresh.data, fresh.hasCas && fresh.etag != null ? { onlyIfMatch: fresh.etag } : undefined);
}

export async function handle(store, action, body = {}) {
  try {
    return { status: 200, body: await run(store, action, body) };
  } catch (e) {
    if (e instanceof HttpError) return { status: e.status, body: { error: e.message } };
    console.error(e);
    return { status: 500, body: { error: "Something went wrong on the server. Try again." } };
  }
}

async function run(store, action, b) {
  if (action === "create") {
    const name = cleanName(b.name) || fail(400, "Enter your name.");
    const now = Date.now();
    const roomId = rid();
    const host = { id: rid(), token: rid(), name, joined: now, updated: now, round: 0 };
    const meta = await allocateRoom(store, roomId, host.id, b, now);
    await store.setJSON(pKey(meta.code, host.id, meta), host);
    return { code: meta.code, pid: host.id, token: host.token };
  }

  const g = await loadGame(store, b.code);
  const { code, meta, players } = g;

  if (action === "join") {
    const name = cleanName(b.name) || fail(400, "Enter your name.");
    if (active(players).length >= MAX_PLAYERS) fail(400, `This game is full (${MAX_PLAYERS} players).`);
    if (active(players).some(p => p.name.toLowerCase() === name.toLowerCase())) fail(400, "Someone in this game already has that name. Pick another.");
    const p = await addPlayer(store, code, name, meta);
    const still = await readMeta(store, code);
    if (still?.data.roomId !== meta.roomId || still.data.finished) {
      await store.setJSON(pKey(code, p.id, meta), { ...p, left: true });
      fail(410, "That game has ended or expired. Ask the host for a new code.");
    }
    return { code, pid: p.id, token: p.token };
  }

  const me = auth(players, b.pid, b.token);
  const phase = phaseOf(g);
  const host = meta.hostId === me.id;
  const save = p => { p.updated = Date.now(); return store.setJSON(pKey(code, p.id, meta), p); };
  // Start this player's per-round record if it is from an older round.
  const mine = () => { if (me.round !== meta.round) Object.assign(me, { round: meta.round, seed: undefined, traced: [], drawn: false, guesses: {}, guessed: false, rerollsUsed: 0 }); return me; };

  switch (action) {
    case "state": return view(g, me);

    case "settings": {
      host || fail(403, "Only the host can change settings.");
      phase === "lobby" || phase === "results" || fail(409, "Settings can change between rounds.");
      if (b.level) meta.level = b.level === "hard" ? "hard" : "easy";
      if (b.decoys != null) meta.decoys = int(b.decoys, 0, 8, meta.decoys);
      if (b.rerolls != null) meta.rerolls = int(b.rerolls, 0, 5, meta.rerolls);
      if (DRAW_SECS.includes(b.drawSecs)) meta.drawSecs = b.drawSecs;
      if (GUESS_SECS.includes(b.guessSecs)) meta.guessSecs = b.guessSecs;
      await saveMeta(store, code, meta);
      return view(g, me);
    }

    case "start": {
      host || fail(403, "Only the host can start a round.");
      phase === "lobby" || phase === "results" || fail(409, "A round is already going.");
      newRound(g);
      await saveMeta(store, code, meta);
      return view(g, me);
    }

    case "skip": {
      host || fail(403, "Only the host can move the game on.");
      if (phase === "draw") meta.forced = 1;
      else if (phase === "guess") meta.forced = 2;
      else fail(409, "Nothing to skip right now.");
      await saveMeta(store, code, meta);
      return view(g, me);
    }

    case "draw": {
      phase === "draw" || fail(409, "Drawing time is over.");
      meta.roster.includes(me.id) || fail(409, "You'll join in the next round.");
      const p = mine();
      if (Array.isArray(b.traced)) p.traced = [...new Set(b.traced.filter(n => Number.isInteger(n) && n >= 0 && n < 2000))].slice(0, 2000);
      if (b.reroll) {
        p.rerollsUsed < meta.rerolls || fail(400, "No new boards left.");
        p.rerollsUsed++; p.seed = rnd(1e9); p.traced = [];
      }
      if (typeof b.done === "boolean") p.drawn = b.done;
      await save(p);
      return view(g, me);
    }

    case "guess": {
      phase === "guess" || fail(409, "Guessing is closed.");
      meta.roster.includes(me.id) || fail(409, "You'll join in the next round.");
      const p = mine();
      if (b.guesses && typeof b.guesses === "object") {
        const g = {}, used = new Set();
        for (const [k, w] of Object.entries(b.guesses)) {
          const i = int(k, 0, meta.order.length - 1, -1);
          if (i < 0 || meta.order[i] === me.id || !meta.allWords.includes(w) || w === meta.words[me.id] || used.has(w)) continue;
          g[i] = w; used.add(w);
        }
        p.guesses = g;
      }
      if (typeof b.done === "boolean") p.guessed = b.done;
      await save(p);
      return view(g, me);
    }

    case "kick": {
      host || fail(403, "Only the host can remove players.");
      const target = active(players).find(p => p.id === b.target);
      target || fail(404, "That player isn't in the game.");
      target.id === me.id && fail(400, "Use Leave to leave the game yourself.");
      meta.kicked = [...(meta.kicked ?? []), target.id];
      target.left = true;
      await saveMeta(store, code, meta);
      return view(g, me);
    }

    case "leave": {
      // Mark the player as gone rather than deleting them, so their drawing and guesses stay in this round.
      me.left = true;
      await save(me);
      const latest = await loadPlayers(store, code, meta);
      for (const p of latest) if (meta.kicked?.includes(p.id)) p.left = true;
      await markMetaOnLeave(store, code, g, me.id, active(latest));
      return { left: true };
    }
  }
  fail(404, "Unknown action.");
}
