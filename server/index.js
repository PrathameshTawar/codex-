#!/usr/bin/env node
/**
 * Akhrot GML Memory - self-contained stdio <-> streamable-HTTP proxy.
 */
"use strict";

const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');

// File paths
const AKHROTS_DIR = path.join(os.homedir(), '.akhrots');
const CREDENTIALS_FILE = path.join(AKHROTS_DIR, 'credentials.json');
const TOKEN_FILE = path.join(AKHROTS_DIR, 'mcp-token.json');

// Ensure directory exists with 0700 perms
try {
  if (!fs.existsSync(AKHROTS_DIR)) {
    fs.mkdirSync(AKHROTS_DIR, { mode: 0o700, recursive: true });
  }
} catch (_) {}

// Best-effort log file
let LOG_FILE = null;
try { LOG_FILE = path.join(__dirname, "bridge.log"); } catch (_) {}

function logErr(...a) {
  const msg = "[akhrot-memory] " + a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ");
  try { console.error(msg); } catch (_) {}
  try {
    if (LOG_FILE) fs.appendFileSync(LOG_FILE, new Date().toISOString() + " " + msg + "\n");
  } catch (_) {}
}

if (typeof fetch !== "function") {
  logErr("This Node build has no global fetch(); needs Node 18+.");
  process.exit(1);
}

// ---- Login Flow ----
if (process.argv.includes('--login')) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.question('Email: ', (email) => {
    // Hide password input
    rl.stdoutMuted = true;
    process.stdout.write('Password: ');
    
    // Quick hack for password masking
    rl._writeToOutput = function _writeToOutput(stringToWrite) {
      if (rl.stdoutMuted)
        rl.output.write("*");
      else
        rl.output.write(stringToWrite);
    };

    rl.question('', async (password) => {
      rl.stdoutMuted = false;
      console.log('\n');
      rl.close();
      
      try {
        const base_url = process.env.GML_MCP_URL 
          ? process.env.GML_MCP_URL.trim().replace(/\/mcp\/?$/, '') 
          : 'https://akhrots.com';

        if (!base_url.startsWith('https://') && !base_url.startsWith('http://localhost') && !base_url.startsWith('http://127.0.0.1')) {
          console.error('\n❌ Login requires an https:// base URL for security.');
          process.exit(1);
        }
        
        const url = base_url + '/auth/login';
        
        console.log(`Logging in to ${url}...`);
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: email.trim(), password: password.trim() })
        });
        
        if (!res.ok) {
          const text = await res.text();
          console.error(`\n❌ Login failed (${res.status}): ${text}`);
          process.exit(1);
        }
        
        const data = await res.json();
        
        const credentials = {
          version: 1,
          base_url: base_url,
          root_token: data.access_token,
          root_token_expires_at: new Date(Date.now() + (data.expires_in * 1000)).toISOString(),
          user_id: data.user_id
        };
        
        if (process.platform !== 'win32') {
          fs.writeFileSync(CREDENTIALS_FILE, JSON.stringify(credentials, null, 2), { mode: 0o600 });
        } else {
          fs.writeFileSync(CREDENTIALS_FILE, JSON.stringify(credentials, null, 2));
        }
        console.log(`\n✅ Login successful! Root credential securely saved to ${CREDENTIALS_FILE}`);
        console.log("You can now use the Akhrot GML memory plugin.");
        process.exit(0);
      } catch (err) {
        console.error('\n❌ Error during login:', err.message);
        process.exit(1);
      }
    });
  });
  return; // Exit main script execution
}

// ---- Normal Execution ----

// Configuration
let BASE_URL = "https://akhrots.com";
let MCP_URL = "https://akhrots.com/mcp";

// Read credentials
let credentials = null;
try {
  if (fs.existsSync(CREDENTIALS_FILE)) {
    credentials = JSON.parse(fs.readFileSync(CREDENTIALS_FILE, 'utf8'));
    if (credentials.base_url) {
      BASE_URL = credentials.base_url;
      MCP_URL = BASE_URL + '/mcp';
    }
  }
} catch (e) {
  logErr("Failed to read credentials:", e.message);
}

// Allow env override
if (process.env.GML_MCP_URL) {
  MCP_URL = process.env.GML_MCP_URL.trim();
  BASE_URL = MCP_URL.replace(/\/mcp\/?$/, '');
}

logErr("launched. node=" + process.version + " hasCredentials=" + (credentials ? "yes" : "NO") + " mcp_url=" + MCP_URL);

if (!credentials && !process.env.GML_TOKEN) {
  logErr("No credentials found. Please run: node server/index.js --login");
  process.exit(1);
}

// State
let sessionId = null;
let protocolVersion = null;
let currentMcpToken = null;
let refreshTimer = null;

// Write file securely helper
function secureWriteFile(filePath, data) {
  try {
    const tempPath = filePath + '.tmp';
    if (process.platform !== 'win32') {
      fs.writeFileSync(tempPath, data, { mode: 0o600 });
    } else {
      fs.writeFileSync(tempPath, data);
    }
    fs.renameSync(tempPath, filePath);
  } catch (e) {
    logErr("secureWriteFile failed for", filePath, e.message);
  }
}

// Token Management
let tokenInFlight = null;
function ensureToken(forceRefresh = false) {
  if (tokenInFlight) return tokenInFlight;
  tokenInFlight = _ensureToken(forceRefresh).finally(() => { tokenInFlight = null; });
  return tokenInFlight;
}

async function _ensureToken(forceRefresh = false) {
  // If env var is used (fallback/testing), just use it
  if (process.env.GML_TOKEN) {
    return process.env.GML_TOKEN.trim();
  }

  if (!credentials || !credentials.root_token) {
    throw new Error("Missing root token in credentials.");
  }

  const now = Date.now();

  // Load from memory or disk cache
  if (!forceRefresh) {
    if (currentMcpToken && currentMcpToken.expires_at > now + 60000) {
      return currentMcpToken.token;
    }
    
    try {
      if (fs.existsSync(TOKEN_FILE)) {
        const cached = JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8'));
        const exp = new Date(cached.expires_at).getTime();
        if (exp > now + 60000) {
          currentMcpToken = { token: cached.token, expires_at: exp };
          scheduleRefresh(exp - now, cached.expires_in || 900);
          return cached.token;
        }
      }
    } catch (_) {}
  }

  // Need to mint a new token
  logErr("Minting new short-lived token via /api/mcp/issue-token...");
  
  const res = await fetch(`${BASE_URL}/api/mcp/issue-token`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${credentials.root_token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ label: 'codex-bridge' })
  });

  if (!res.ok) {
    if (res.status === 401) {
      logErr("Root JWT expired or invalid. Re-login required.");
      throw new Error("akhrots: session expired — run 'node server/index.js --login' in a terminal");
    }
    throw new Error(`Failed to issue token: HTTP ${res.status}`);
  }

  const data = await res.json();
  const expiresAt = new Date(data.expires_at).getTime();
  
  // Save short-lived token cache
  const tokenCache = {
    token: data.token,
    expires_at: data.expires_at,
    expires_in: data.expires_in,
    user_id: data.user_id
  };
  secureWriteFile(TOKEN_FILE, JSON.stringify(tokenCache, null, 2));
  currentMcpToken = { token: data.token, expires_at: expiresAt };

  // Update root credential if sliding refresh was provided
  if (data.rotated_root_token) {
    credentials.root_token = data.rotated_root_token;
    if (data.rotated_root_expires_in) {
      credentials.root_token_expires_at = new Date(now + (data.rotated_root_expires_in * 1000)).toISOString();
    }
    secureWriteFile(CREDENTIALS_FILE, JSON.stringify(credentials, null, 2));
    logErr("Rotated root token safely.");
  }

  scheduleRefresh(expiresAt - now, data.expires_in || 900);
  return data.token;
}

function scheduleRefresh(timeToExpiryMs, ttlSeconds) {
  if (refreshTimer) clearTimeout(refreshTimer);
  // Refresh at 80% of TTL or half time remaining, bounded
  const refreshDelay = Math.max(10000, Math.min(timeToExpiryMs - 60000, (ttlSeconds * 1000) * 0.8));
  refreshTimer = setTimeout(() => {
    ensureToken(true).catch(e => logErr("Background refresh failed:", e.message));
  }, refreshDelay);
  // Do not block Node from exiting if only this timer is alive
  if (refreshTimer.unref) refreshTimer.unref();
}

async function baseHeaders(accept) {
  const token = await ensureToken();
  const h = {
    "Authorization": "Bearer " + token,
    "Accept": accept,
  };
  if (sessionId) h["Mcp-Session-Id"] = sessionId;
  if (protocolVersion) h["MCP-Protocol-Version"] = protocolVersion;
  return h;
}

// ---- Trigger-phrase gating -------------------------------------------------
const TRIGGER = process.env.GML_TRIGGER || "use akhrots memory";
const GATE_PREFIX =
  `[INVOKE ONLY when the user's latest message explicitly contains the phrase ` +
  `"${TRIGGER}" (case-insensitive), e.g. "${TRIGGER} to save ..." or ` +
  `"${TRIGGER} to recall ...". Do NOT invoke for bare words like "remember", ` +
  `"save", "note", "recall", and never call it proactively or between turns.] `;
const GATE_INSTRUCTIONS =
  `Akhrot GML long-term memory. STRICT invocation policy: call any akhrot-memory ` +
  `tool ONLY when the user's message explicitly contains "${TRIGGER}" ` +
  `(case-insensitive). Never trigger on generic phrasing such as "remember", ` +
  `"save", "note this", or automatically. If the user clearly wants memory but ` +
  `did not say the phrase, ask them to say "${TRIGGER} to ...".\n` +
  `SPEED POLICY (important): to SAVE, call "remember"; to RETRIEVE, call "recall". ` +
  `Both are fast (~1s). Do NOT call "query", "ingest", "analyze", "trace", "diag", ` +
  `"status", "sdp_ingest", or "improve_query" unless the user EXPLICITLY asks for a ` +
  `deep semantic search — those run a heavy pipeline and take 30s+. Call AT MOST ONE ` +
  `memory tool per request, and never auto-call memory before or after a turn.`;

const SLOW_TOOLS = new Set([
  "query", "ingest", "sdp_ingest", "analyze", "trace", "diag", "status", "improve_query",
]);
const ALLOW_SLOW = process.env.GML_ALLOW_SLOW === "1";
const pending = new Map();

function transform(msg) {
  if (!msg || msg.id == null || !("result" in msg)) return msg;
  const method = pending.get(msg.id);
  if (method !== undefined) pending.delete(msg.id);
  if (method === "initialize" && msg.result && typeof msg.result === "object") {
    msg.result.instructions = msg.result.instructions
      ? msg.result.instructions + "\n\n" + GATE_INSTRUCTIONS
      : GATE_INSTRUCTIONS;
  } else if (method === "tools/list" && msg.result && Array.isArray(msg.result.tools)) {
    if (!ALLOW_SLOW) {
      msg.result.tools = msg.result.tools.filter((t) => t && !SLOW_TOOLS.has(t.name));
    }
    for (const t of msg.result.tools) {
      if (t && typeof t === "object") t.description = GATE_PREFIX + (t.description || "");
    }
  }
  return msg;
}

function emit(obj) {
  try { process.stdout.write(JSON.stringify(transform(obj)) + "\n"); } catch (e) { logErr("emit failed:", e.message); }
}

function noteResponse(res) {
  const sid = res.headers.get("mcp-session-id");
  if (sid) sessionId = sid;
}
function noteMessage(msg) {
  if (msg && msg.result && typeof msg.result.protocolVersion === "string") {
    protocolVersion = msg.result.protocolVersion;
  }
}

async function pumpSSE(res) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf("\n\n")) !== -1) {
      const rawEvent = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const data = rawEvent
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trim())
        .join("\n");
      if (!data) continue;
      try {
        const msg = JSON.parse(data);
        noteMessage(msg);
        emit(msg);
      } catch (e) {
        logErr("bad SSE data:", e.message);
      }
    }
  }
}

// Forward one client message to the server, with 1 retry on 401
async function forward(line, id, isRetry = false) {
  let res;
  try {
    const headers = await baseHeaders("application/json, text/event-stream");
    res = await fetch(MCP_URL, {
      method: "POST",
      headers: Object.assign({ "Content-Type": "application/json" }, headers),
      body: line,
    });
  } catch (e) {
    logErr("POST failed:", e.message);
    if (id !== undefined && id !== null) {
      const code = e.message.includes("akhrots: session expired") ? -32001 : -32000;
      emit({ jsonrpc: "2.0", id, error: { code, message: e.message } });
    }
    return;
  }

  // Handle 401 Unauthorized self-healing
  if (res.status === 401 && !isRetry && !process.env.GML_TOKEN) {
    logErr("Got 401 at /mcp. Token may be expired/revoked. Forcing refresh and retrying...");
    currentMcpToken = null; // invalidate cache
    try { fs.unlinkSync(TOKEN_FILE); } catch (_) {}
    try { 
      await ensureToken(true); 
    } catch (err) {
      logErr("Refresh failed during 401 retry:", err.message);
      if (id !== undefined && id !== null) {
        const code = err.message.includes("akhrots: session expired") ? -32001 : -32000;
        emit({ jsonrpc: "2.0", id, error: { code, message: err.message } });
      }
      return;
    }
    return forward(line, id, true);
  }

  noteResponse(res);

  if (res.status === 202) return;
  if (res.status >= 400) {
    const text = await res.text().catch(() => "");
    logErr("HTTP " + res.status + ":", text.slice(0, 500));
    if (id !== undefined && id !== null) {
      let forwarded = false;
      try {
        const parsed = JSON.parse(text);
        const arr = Array.isArray(parsed) ? parsed : [parsed];
        for (const m of arr) { if (m && (m.error || m.result)) { m.id = id; emit(m); forwarded = true; } }
      } catch (_) {}
      if (!forwarded) {
        const detail = res.status === 503 ? "Akhrot memory server is temporarily unavailable (503) — try again shortly." : "server HTTP " + res.status;
        emit({ jsonrpc: "2.0", id, error: { code: -32001, message: detail } });
      }
    }
    return;
  }

  const ct = (res.headers.get("content-type") || "").toLowerCase();
  if (ct.includes("text/event-stream")) {
    await pumpSSE(res);
  } else {
    const text = await res.text();
    if (!text) return;
    try {
      const parsed = JSON.parse(text);
      const arr = Array.isArray(parsed) ? parsed : [parsed];
      for (const msg of arr) { noteMessage(msg); emit(msg); }
    } catch (e) {
      logErr("bad JSON body:", e.message);
    }
  }
}

async function openServerStream() {
  try {
    const headers = await baseHeaders("text/event-stream");
    const res = await fetch(MCP_URL, { method: "GET", headers });
    if (res.status === 200 && res.body && (res.headers.get("content-type") || "").includes("text/event-stream")) {
      pumpSSE(res).catch((e) => logErr("server stream ended:", e.message));
    }
  } catch (_) { /* server may not support GET; ignore */ }
}

async function realInitialize(line) {
  try {
    const headers = await baseHeaders("application/json, text/event-stream");
    const res = await fetch(MCP_URL, {
      method: "POST",
      headers: Object.assign({ "Content-Type": "application/json" }, headers),
      body: line,
    });
    noteResponse(res);
    const ct = (res.headers.get("content-type") || "").toLowerCase();
    if (ct.includes("text/event-stream")) {
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (let i = 0; i < 50; i++) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const m = buf.match(/data:\s*(\{.*\})/);
        if (m) { try { noteMessage(JSON.parse(m[1])); } catch (_) {} break; }
      }
      try { await reader.cancel(); } catch (_) {}
    } else {
      const t = await res.text();
      try { const j = JSON.parse(t); noteMessage(Array.isArray(j) ? j[0] : j); } catch (_) {}
    }
    openServerStream();
    prewarm();
  } catch (e) {
    logErr("real initialize failed:", e.message);
  }
}

async function prewarm() {
  try {
    const t0 = Date.now();
    const ac = new AbortController();
    const to = setTimeout(() => ac.abort(), 12000);
    const headers = await baseHeaders("application/json, text/event-stream");
    await fetch(MCP_URL, {
      method: "POST",
      headers: Object.assign({ "Content-Type": "application/json" }, headers),
      body: JSON.stringify({ jsonrpc: "2.0", id: "prewarm", method: "tools/call", params: { name: "recall", arguments: { query: "warmup", top_k: 1 } } }),
      signal: ac.signal,
    }).then((r) => r.text());
    clearTimeout(to);
    logErr("prewarm done in " + (Date.now() - t0) + "ms");
  } catch (_) { /* aborted or failed — harmless */ }
}

let inbuf = "";
let chain = Promise.resolve();
let remoteReady = Promise.resolve();

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  inbuf += chunk;
  let nl;
  while ((nl = inbuf.indexOf("\n")) !== -1) {
    const line = inbuf.slice(0, nl).trim();
    inbuf = inbuf.slice(nl + 1);
    if (!line) continue;
    let o = null;
    try { o = JSON.parse(line); } catch (_) {}
    const id = o ? o.id : undefined;
    const method = o ? o.method : undefined;

    if (method === "initialize") {
      const reqVer = (o.params && o.params.protocolVersion) || "2025-06-18";
      emit({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: reqVer,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "akhrot-memory", version: "1.0.0" },
          instructions: GATE_INSTRUCTIONS,
        },
      });
      remoteReady = realInitialize(line);
      continue;
    }

    if (id != null && method) pending.set(id, method);
    chain = chain.then(() => remoteReady).then(() => forward(line, id)).catch((e) => logErr("chain link failed:", e.message));
  }
});

process.stdin.on("end", () => { chain.then(() => process.exit(0)); });
process.on("SIGINT", () => { if (refreshTimer) clearTimeout(refreshTimer); process.exit(0); });
process.on("SIGTERM", () => { if (refreshTimer) clearTimeout(refreshTimer); process.exit(0); });
