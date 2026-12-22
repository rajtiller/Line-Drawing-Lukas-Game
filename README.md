# Line Drawing Lukas Game

**Play it live: https://line-drawing-pictionary.netlify.app**

An online party drawing game. Everyone plays at the same time on their own phone:

1. One person creates a game and sends the 4-letter code (or invite link) to everyone else.
2. Each player gets a secret word (like "cow") and their own random board of lines.
3. Everyone draws at once by tracing **only lines already on the board**.
4. When all the drawings are in, everyone sees every board, mixed with decoy words, and guesses which word goes with which drawing.
5. You score 1 point per drawing you guess right, and 1 point per player who guesses yours. Scores carry over between rounds.

Drawing and guessing are timed (90 and 60 seconds by default), so everyone moves through the round together; whatever is on your board when time runs out counts. The host picks easy boards (a web of lines) or hard ones (random scribbles), the number of decoys, and the timers (or no limit), and can move the game on early. Anyone can leave at any time from the Leave button; if the host leaves, someone else becomes host. People who join mid-round play from the next round, and the host can remove anyone who's gone idle. There's also a solo **Practice** mode that never touches the server, and an optional beep and buzz for the last 5 seconds of a timer (off by default). Works on phones and desktop.

## How it's built

- `public/index.html`: the whole front end, plain HTML/JS, no build step.
- `netlify/functions/api.mjs`: one Netlify Function serving `/api/<action>`.
- `netlify/functions/lib/game.mjs`: the game rules. Games are stored in Netlify Blobs; each player only ever writes their own record, so people acting at the same time can't overwrite each other. Secret words are never sent to other players until the results.

## Run it locally

```sh
npm install
npm run dev     # http://localhost:8888 (in-memory games, reset when you stop it)
```

Open it in a few browser windows (or private windows) to play against yourself.

## Deploy to Netlify

```sh
git pull
npm install
netlify deploy --prod
```

Netlify Blobs needs no setup; it's turned on automatically for Netlify sites. Or connect the repo in the Netlify dashboard so every push deploys automatically.
