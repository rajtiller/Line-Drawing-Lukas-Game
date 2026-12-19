# Line Drawing Lukas Game

A pass-and-play party game. Each player gets a secret word card (like "cow") and a board of random lines, and draws the word by tracing **only lines already on the board**. Then all the boards are shuffled together with decoy word cards, and everyone matches each drawing to its word.

- **Easy:** a web of connected lines. **Hard:** random scribbles.
- Score 1 point per drawing you match correctly, and 1 point per player who matches yours.

**Play it live: https://line-drawing-pictionary.netlify.app**

The whole game is one file, `index.html`, with no build step. Open it in a browser to play.

## Deploying to Netlify (when you're ready)

The repo is already set up for Netlify (`netlify.toml`: no build, publish the repo root). It's live at https://line-drawing-pictionary.netlify.app. To publish changes, run `netlify deploy --prod` from this folder (or connect the repo in Netlify for auto-deploys):

**Option A: connect the repo (auto-deploys on every push)**
1. Go to app.netlify.com → **Add new site** → **Import an existing project** → GitHub.
2. Pick `rajtiller/Line-Drawing-Lukas-Game`. Leave the settings as they are (they're read from `netlify.toml`) and click **Deploy**.

**Option B: one command from your computer (needs Node.js)**
```sh
git clone https://github.com/rajtiller/Line-Drawing-Lukas-Game.git
cd Line-Drawing-Lukas-Game
npx netlify-cli login          # first time only
npx netlify-cli deploy --prod  # asks to create or link a site the first time
```
