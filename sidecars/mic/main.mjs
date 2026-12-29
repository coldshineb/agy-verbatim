import { createServer, get as httpGet } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, posix, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(__dirname, '..', '..');
const PLUGIN_JSON_PATH = join(PLUGIN_ROOT, 'plugin.json');
const LOGO_SVG_PATH = join(PLUGIN_ROOT, 'assets', 'logo.svg');
const INJECT_SCRIPT_PATH = join(__dirname, 'renderer-inject.js');
const UI_HTML_PATH = join(__dirname, 'ui.html');
const PLUGIN_DATA_DIR = join(homedir(), '.gemini', 'antigravity', 'plugin_data', basename(PLUGIN_ROOT));
const CONFIG_PATH = join(PLUGIN_DATA_DIR, 'config.json');

const DEFAULT_CONFIG = {
  defaultEnabled: true
};

function readVersion() {
  try {
    return JSON.parse(readFileSync(PLUGIN_JSON_PATH, 'utf8')).version || '1.0.0';
  } catch {
    return '1.0.0';
  }
}

function ensureDataDir() {
  if (!existsSync(PLUGIN_DATA_DIR)) mkdirSync(PLUGIN_DATA_DIR, { recursive: true });
}

function loadConfig() {
  ensureDataDir();
  try {
    if (existsSync(CONFIG_PATH)) {
      return { ...DEFAULT_CONFIG, ...JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) };
    }
  } catch {}
  return { ...DEFAULT_CONFIG };
}

function saveConfig(patch) {
  ensureDataDir();
  const next = { ...loadConfig(), ...patch };
  writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

const VERSION = readVersion();
let config = loadConfig();
let currentEnabled = Boolean(config.defaultEnabled);
const recentInterceptions = [];
const sidecarPort = Number.parseInt(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || '', 10) || 0;

// Cross-platform DevToolsActivePort resolution
function antigravityUserDataDir() {
  if (process.env.ANTIGRAVITY_USER_DATA_DIR) return process.env.ANTIGRAVITY_USER_DATA_DIR;
  const home = homedir();
  if (process.platform === 'win32') {
    return win32.join(process.env.APPDATA || win32.join(home, 'AppData', 'Roaming'), 'Antigravity');
  }
  if (process.platform === 'darwin') {
    return posix.join(home, 'Library', 'Application Support', 'Antigravity');
  }
  return posix.join(process.env.XDG_CONFIG_HOME || posix.join(home, '.config'), 'Antigravity');
}

function devToolsPortFile() {
  return process.env.ANTIGRAVITY_CDP_PORT_FILE
    || process.env.AGY_BROWSER_ACTIVE_PORT_FILE
    || (process.platform === 'win32' ? win32 : posix).join(antigravityUserDataDir(), 'DevToolsActivePort');
}

function readCdpPort() {
  try {
    const file = devToolsPortFile();
    if (!existsSync(file)) return null;
    const lines = readFileSync(file, 'utf8').trim().split(/\r?\n/);
    const port = Number.parseInt(lines[0], 10);
    return Number.isInteger(port) && port > 0 ? port : null;
  } catch {
    return null;
  }
}

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    const req = httpGet(url, res => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch (err) { reject(err); }
      });
    });
    req.on('error', reject);
    req.setTimeout(3000, () => { req.destroy(new Error('timeout')); });
  });
}

const cdpTargets = new Map();

function broadcastEnabled(enabled) {
  const expr = `try { window.__agyVerbatimMic?.setEnabled?.(${JSON.stringify(Boolean(enabled))}); } catch {}`;
  for (const client of cdpTargets.values()) {
    if (client.ready) {
      client.send('Runtime.evaluate', { expression: expr }).catch(() => {});
    }
  }
}

async function injectIntoTarget(client) {
  if (!existsSync(INJECT_SCRIPT_PATH)) return;
  const scriptBody = readFileSync(INJECT_SCRIPT_PATH, 'utf8');
  const expr = `(() => {
    window.__agyVerbatimMicInitialEnabled = ${JSON.stringify(currentEnabled)};
    ${scriptBody}
  })()`;
  await client.send('Runtime.evaluate', { expression: expr });
}

function handleRendererEvent(rawPayload) {
  let msg;
  try { msg = JSON.parse(rawPayload); } catch { return; }
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'mode_changed' && typeof msg.enabled === 'boolean') {
    currentEnabled = msg.enabled;
    return;
  }

  if (msg.type === 'interception' && msg.rawText) {
    recentInterceptions.unshift({
      ts: new Date().toISOString(),
      rawLen: Number(msg.rawLen || String(msg.rawText).length),
      rewrittenLen: Number(msg.rewrittenLen || 0),
      rawText: String(msg.rawText)
    });
    if (recentInterceptions.length > 30) recentInterceptions.length = 30;
  }
}

function createCdpClient(target) {
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let nextId = 1;
  const pending = new Map();

  const client = {
    id: target.id,
    ws,
    ready: false,
    send(method, params = {}) {
      return new Promise((resolve, reject) => {
        if (ws.readyState !== WebSocket.OPEN) {
          reject(new Error('CDP WebSocket not open'));
          return;
        }
        const id = nextId++;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });
    }
  };

  ws.addEventListener('open', async () => {
    try {
      await client.send('Runtime.enable');
      await client.send('Runtime.addBinding', { name: '__agyVerbatimMicHost' });
      await injectIntoTarget(client);
      client.ready = true;
    } catch {}
  });

  ws.addEventListener('message', evt => {
    let msg;
    try { msg = JSON.parse(String(evt.data)); } catch { return; }

    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message || 'CDP error'));
      else resolve(msg.result);
      return;
    }

    if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agyVerbatimMicHost') {
      handleRendererEvent(msg.params.payload);
      return;
    }

    if (msg.method === 'Runtime.executionContextCreated') {
      setTimeout(() => { injectIntoTarget(client).catch(() => {}); }, 400);
    }
  });

  ws.addEventListener('close', () => { cdpTargets.delete(target.id); });
  ws.addEventListener('error', () => { cdpTargets.delete(target.id); });

  return client;
}

async function pollCdpTargets() {
  const port = readCdpPort();
  if (!port) return;
  try {
    const targets = await fetchJson(`http://127.0.0.1:${port}/json/list`);
    if (!Array.isArray(targets)) return;
    for (const target of targets) {
      if (
        target?.type === 'page' &&
        target?.webSocketDebuggerUrl &&
        typeof target.url === 'string' &&
        target.url.startsWith('http://127.0.0.1:') &&
        !target.url.includes('/sidecar') &&
        !cdpTargets.has(target.id)
      ) {
        cdpTargets.set(target.id, createCdpClient(target));
      }
    }
  } catch {}
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > 1024 * 1024) {
        req.destroy(new Error('Body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(data));
}

function getStatusPayload() {
  return {
    version: VERSION,
    enabled: currentEnabled,
    cdpTargetCount: cdpTargets.size,
    config,
    recentInterceptions
  };
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');

  if (req.method === 'GET' && url.pathname === '/') {
    const html = existsSync(UI_HTML_PATH) ? readFileSync(UI_HTML_PATH, 'utf8') : '<h1>Verbatim Lock</h1>';
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
    return;
  }

  if (req.method === 'GET' && url.pathname === '/assets/logo.svg') {
    if (existsSync(LOGO_SVG_PATH)) {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(readFileSync(LOGO_SVG_PATH, 'utf8'));
      return;
    }
    res.writeHead(404);
    res.end('Not found');
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/status') {
    sendJson(res, 200, getStatusPayload());
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/toggle') {
    try {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      currentEnabled = typeof body.enabled === 'boolean' ? body.enabled : !currentEnabled;
      broadcastEnabled(currentEnabled);
      sendJson(res, 200, getStatusPayload());
    } catch (err) {
      sendJson(res, 400, { error: err?.message || 'Bad request' });
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/config') {
    try {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      if (typeof body.defaultEnabled === 'boolean') {
        config = saveConfig({ defaultEnabled: body.defaultEnabled });
      }
      sendJson(res, 200, getStatusPayload());
    } catch (err) {
      sendJson(res, 400, { error: err?.message || 'Bad request' });
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/clear-log') {
    recentInterceptions.length = 0;
    sendJson(res, 200, getStatusPayload());
    return;
  }

  sendJson(res, 404, { error: 'Not found' });
});

server.listen(sidecarPort, '127.0.0.1', () => {
  void pollCdpTargets();
  setInterval(pollCdpTargets, 3000);
});
