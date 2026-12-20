// Game logic for online play. Storage is injected so it runs on Netlify Blobs
// in production and on an in-memory store in local tests.
//
// Keys:  g/<CODE>/meta       written only by the host (settings, round, secret words)
//        g/<CODE>/p/<id>     written only by that player (name, drawing, guesses)
// Each writer owns its own key, so players acting at the same time never overwrite each other.

export const WORDS = ("cow,horse,pig,cat,dog,fish,snake,bird,duck,rabbit,mouse,elephant,giraffe,lion,turtle,snail,spider,octopus,whale,frog,owl,penguin,butterfly,crab," +
  "apple,banana,pizza,burger,carrot,ice cream,cake,donut,cherry,pear,egg,cheese,hot dog,pineapple,watermelon,cookie,lollipop,taco," +
  "house,car,boat,plane,rocket,bike,train,tree,flower,sun,moon,star,cloud,umbrella,cup,chair,lamp,key,hat,shoe,glasses,clock,guitar," +
  "crown,sword,castle,tent,mountain,bridge,ladder,kite,balloon,book,scissors,phone,robot,ghost,heart,anchor,candle,bell,shovel,tooth").split(",");

const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ";
const MAX_PLAYERS = 16;
const rid = () => crypto.randomUUID().replace(/-/g, "");
const rnd = n => Math.floor(Math.random() * n);
const shuffle = a => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = rnd(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const cleanName = s => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, 16);
const int = (v, lo, hi, d) => { v = Number.parseInt(v, 10); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; };

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const fail = (s, m) => { throw new HttpError(s, m); };

const metaKey = c => `g/${c}/meta`;
const pKey = (c, id) => `g/${c}/p/${id}`;

async function loadPlayers(store, code) {
  const { blobs } = await store.list({ prefix: `g/${code}/p/` });
  const docs = await Promise.all(blobs.map(b => store.get(b.key, { type: "json" })));
  return docs.filter(Boolean).sort((a, b) => a.joined - b.joined);
}

async function loadGame(store, code) {
  code = String(code ?? "").toUpperCase().replace(/[^A-Z]/g, "").slice(0, 4);
  const meta = code && await store.get(metaKey(code), { type: "json" });
  if (!meta) fail(404, "No game with that code. Check the code and try again.");
  return { code, meta, players: await loadPlayers(store, code) };
}

function auth(players, pid, token) {
  const me = players.find(p => p.id === pid);
  if (!me || me.token !== token) fail(403, "You're not in this game. Join it again with the code.");
  return me;
}

// Per-round fields of a player doc only count when they belong to the current round.
const cur = (meta, p) => p && p.round === meta.round ? p : null;
const roster = (meta, players) => meta.roster.map(id => players.find(p => p.id === id)).filter(Boolean);

function phaseOf(meta, players) {
  if (meta.round === 0) return "lobby";
  const r = roster(meta, players);
  if (meta.forced >= 2 || r.every(p => cur(meta, p)?.guessed)) return "results";
  if (meta.forced >= 1 || r.every(p => cur(meta, p)?.drawn)) return "guess";
  return "draw";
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

function newRound(meta, players) {
  if (meta.round > 0 && phaseOf(meta, players) === "results") meta.history.push(roundScores(meta, players));
  const ids = players.map(p => p.id);
  if (ids.length < 2) fail(400, "You need at least 2 players.");
  const words = shuffle(WORDS);
  meta.round++;
  meta.forced = 0;
  meta.roster = ids;
  meta.words = Object.fromEntries(ids.map((id, i) => [id, words[i]]));
  meta.seeds = Object.fromEntries(ids.map(id => [id, rnd(1e9)]));
  meta.decoyWords = words.slice(ids.length, ids.length + meta.decoys);
  meta.order = shuffle(ids);
  meta.allWords = shuffle([...Object.values(meta.words), ...meta.decoyWords]);
}

function view(meta, players, me) {
  const phase = phaseOf(meta, players);
  const inRound = meta.roster.includes(me.id);
  const r = roster(meta, players);
  const v = {
    code: meta.code, phase, round: meta.round, level: meta.level, decoys: meta.decoys,
    isHost: meta.hostId === me.id, me: { id: me.id, name: me.name }, inRound,
    players: (phase === "lobby" ? players : r).map(p => ({ id: p.id, name: p.name, host: p.id === meta.hostId, drawn: !!cur(meta, p)?.drawn, guessed: !!cur(meta, p)?.guessed })),
    waiting: phase === "lobby" ? [] : players.filter(p => !meta.roster.includes(p.id)).map(p => p.name),
  };
  const totals = Object.fromEntries(players.map(p => [p.id, 0]));
  for (const h of meta.history) for (const [id, n] of Object.entries(h)) if (id in totals) totals[id] += n;
  if (phase === "results") for (const [id, n] of Object.entries(roundScores(meta, players))) if (id in totals) totals[id] += n;
  v.scores = players.filter(p => meta.round > 0 && (meta.roster.includes(p.id) || totals[p.id])).map(p => ({ name: p.name, total: totals[p.id] }));

  if (!inRound) return v;
  if (phase === "draw") {
    const c = cur(meta, me);
    v.draw = { word: meta.words[me.id], seed: seedOf(meta, me), traced: tracedOf(meta, me), rerollsLeft: meta.rerolls - (c?.rerollsUsed ?? 0), done: !!c?.drawn };
  }
  if (phase === "guess" || phase === "results") {
    v.boards = meta.order.map(id => { const p = players.find(x => x.id === id); return { mine: id === me.id, seed: seedOf(meta, p), traced: tracedOf(meta, p) }; });
    v.myWord = meta.words[me.id];
    v.words = meta.allWords.filter(w => w !== meta.words[me.id]);
    v.guesses = cur(meta, me)?.guesses ?? {};
    v.guessed = !!cur(meta, me)?.guessed;
  }
  if (phase === "results") {
    const s = roundScores(meta, players);
    v.boards.forEach((b, i) => {
      const owner = meta.order[i];
      b.owner = players.find(p => p.id === owner)?.name;
      b.word = meta.words[owner];
      b.guesses = r.filter(g => g.id !== owner).map(g => ({ name: g.name, guess: cur(meta, g)?.guesses?.[i] ?? null }));
    });
    v.decoyWords = meta.decoyWords;
    v.roundScores = r.map(p => ({ name: p.name, points: s[p.id] }));
  }
  return v;
}

async function addPlayer(store, code, name) {
  const p = { id: rid(), token: rid(), name, joined: Date.now(), round: 0 };
  await store.setJSON(pKey(code, p.id), p);
  return p;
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
    let code;
    for (let i = 0; i < 20 && !code; i++) {
      const c = Array.from({ length: 4 }, () => CODE_CHARS[rnd(CODE_CHARS.length)]).join("");
      if (!await store.get(metaKey(c), { type: "json" })) code = c;
    }
    code || fail(503, "Couldn't make a game code. Try again.");
    const host = await addPlayer(store, code, name);
    const meta = { code, created: Date.now(), hostId: host.id, level: b.level === "hard" ? "hard" : "easy",
      decoys: int(b.decoys, 0, 8, 3), rerolls: int(b.rerolls, 0, 5, 2), round: 0, forced: 0, roster: [], history: [],
      words: {}, seeds: {}, decoyWords: [], order: [], allWords: [] };
    await store.setJSON(metaKey(code), meta);
    return { code, pid: host.id, token: host.token };
  }

  const { code, meta, players } = await loadGame(store, b.code);

  if (action === "join") {
    const name = cleanName(b.name) || fail(400, "Enter your name.");
    if (players.length >= MAX_PLAYERS) fail(400, `This game is full (${MAX_PLAYERS} players).`);
    if (players.some(p => p.name.toLowerCase() === name.toLowerCase())) fail(400, "Someone in this game already has that name. Pick another.");
    const p = await addPlayer(store, code, name);
    return { code, pid: p.id, token: p.token };
  }

  const me = auth(players, b.pid, b.token);
  const phase = phaseOf(meta, players);
  const host = meta.hostId === me.id;
  const save = p => store.setJSON(pKey(code, p.id), p);
  // Start this player's per-round record if it is from an older round.
  const mine = () => { if (me.round !== meta.round) Object.assign(me, { round: meta.round, seed: undefined, traced: [], drawn: false, guesses: {}, guessed: false, rerollsUsed: 0 }); return me; };

  switch (action) {
    case "state": return view(meta, players, me);

    case "settings": {
      host || fail(403, "Only the host can change settings.");
      phase === "lobby" || phase === "results" || fail(409, "Settings can change between rounds.");
      if (b.level) meta.level = b.level === "hard" ? "hard" : "easy";
      if (b.decoys != null) meta.decoys = int(b.decoys, 0, 8, meta.decoys);
      if (b.rerolls != null) meta.rerolls = int(b.rerolls, 0, 5, meta.rerolls);
      await store.setJSON(metaKey(code), meta);
      return view(meta, players, me);
    }

    case "start": {
      host || fail(403, "Only the host can start a round.");
      phase === "lobby" || phase === "results" || fail(409, "A round is already going.");
      newRound(meta, players);
      await store.setJSON(metaKey(code), meta);
      return view(meta, players, me);
    }

    case "skip": {
      host || fail(403, "Only the host can move the game on.");
      if (phase === "draw") meta.forced = 1;
      else if (phase === "guess") meta.forced = 2;
      else fail(409, "Nothing to skip right now.");
      await store.setJSON(metaKey(code), meta);
      return view(meta, players, me);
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
      return view(meta, players, me);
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
      return view(meta, players, me);
    }

    case "leave": {
      phase === "lobby" || fail(409, "You can only leave from the lobby.");
      host && fail(400, "The host can't leave the lobby.");
      await store.delete(pKey(code, me.id));
      return { left: true };
    }
  }
  fail(404, "Unknown action.");
}
