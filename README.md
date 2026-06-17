# Akhrot GML Memory — Codex plugin

Install from inside Codex:

1. Unzip this anywhere (or point Codex at it).
2. In Codex run `/plugins`, choose **Install plugin**, complete any prompt,
   then start a new thread.

Usage: say "use akhrots memory to save ..." / "use akhrots memory to recall ...".
The bundled bridge gates the tools to that phrase. Requires Node 18+ on PATH.

**First-Time Setup**:
You must link your Akhrots account locally before using the plugin. Open a terminal in the plugin folder and run:
`node server/index.js --login`

This securely authenticates and fetches your dynamic tokens. You only need to do this once every 7 days (or less if the background rotation keeps the session alive).
