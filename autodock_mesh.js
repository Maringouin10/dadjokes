'use strict';

// AutoDock Connect (protocol v1): this app connects OUT to the mesh hub as an « emitter » and
// exposes its actions, its state and its events. No port is opened here.
//
// Self-contained: Node's built-in WebSocket (Node 22+), no dependency. Runs in the background and
// never throws into the app: if the hub is unreachable, it only logs and retries.
//
//   AUTODOCK_MESH_URL       ws://100.74.71.105:7300/ws by default
//   AUTODOCK_MESH_IDENTITY  identity file (id + secret), default <DATA_DIR>/autodock-mesh.json
//   AUTODOCK_MESH_ENABLED   false = off

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_URL = 'ws://100.74.71.105:7300/ws';
const MIN_BACKOFF = 1000;
const MAX_BACKOFF = 30e3;
const REJECTED_RETRY = 5 * 60e3; // rejected / auth_failed: never loop faster than this
const HELLO_TIMEOUT = 15e3;
const STATE_INTERVAL = 500; // at most ~2 state messages per second
const MAX_STATE_BYTES = 64 * 1024;

const log = (...args) => console.log('[autodock-mesh]', ...args);
const warn = (...args) => console.warn('[autodock-mesh]', ...args);

function slugify(text) {
  return String(text).normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50) || 'app';
}

const ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{1,63}$/;

// Created once, then reused at every start: losing it makes the app a new node to approve.
function loadIdentity(file, slug) {
  try {
    const identity = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (ID_RE.test(identity.id) && /^[0-9a-f]{64}$/.test(identity.secret)) return identity;
    warn(`fichier d'identité invalide (${file}), un nouveau est créé`);
  } catch (err) {
    if (err.code !== 'ENOENT') warn(`lecture de l'identité impossible (${err.message}), un nouveau fichier est créé`);
  }
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const suffix = Array.from(crypto.randomBytes(6), (b) => alphabet[b % alphabet.length]).join('');
  const identity = { id: `${slug}-${suffix}`, secret: crypto.randomBytes(32).toString('hex') };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(identity, null, 2), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
  log(`nouvelle identité ${identity.id} (${file})`);
  return identity;
}

// ---------- Parameter validation (the JSON Schema subset used by the actions) ----------

function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (Number.isInteger(value)) return 'integer';
  return typeof value;
}

function validate(schema, value, where = 'params') {
  if (!schema) return null;
  if (schema.type) {
    const actual = typeOf(value);
    const ok = schema.type === actual || (schema.type === 'number' && actual === 'integer');
    if (!ok) return `${where} : type ${schema.type} attendu (reçu ${actual})`;
  }
  if (schema.enum && !schema.enum.includes(value)) return `${where} : valeur parmi ${schema.enum.map((v) => JSON.stringify(v)).join(', ')}`;
  if (schema.const !== undefined && value !== schema.const) return `${where} : doit valoir ${JSON.stringify(schema.const)}`;
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) return `${where} : minimum ${schema.minimum}`;
    if (schema.maximum !== undefined && value > schema.maximum) return `${where} : maximum ${schema.maximum}`;
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) return `${where} : au moins ${schema.minLength} caractère(s)`;
    if (schema.maxLength !== undefined && value.length > schema.maxLength) return `${where} : au plus ${schema.maxLength} caractères`;
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) return `${where} : format invalide (${schema.pattern})`;
  }
  if (schema.type === 'object' && value && typeof value === 'object') {
    for (const key of schema.required || []) {
      if (value[key] === undefined) return `${where}.${key} : obligatoire`;
    }
    for (const [key, v] of Object.entries(value)) {
      const sub = schema.properties?.[key];
      if (!sub) {
        if (schema.additionalProperties === false) return `${where}.${key} : paramètre inconnu`;
        continue;
      }
      const error = validate(sub, v, `${where}.${key}`);
      if (error) return error;
    }
  }
  if (schema.type === 'array' && Array.isArray(value) && schema.items) {
    for (let i = 0; i < value.length; i++) {
      const error = validate(schema.items, value[i], `${where}[${i}]`);
      if (error) return error;
    }
  }
  return null;
}

// ---------- Client ----------

// actions: [{ name, description, params (JSON Schema), handler: async (params, { by }) => result }]
// getState: () => object, the full state (sent at connection and after refreshState()).
function createMesh({ name, slug, description, actions = [], getState = () => ({}), dataDir }) {
  const enabled = !/^(false|0|no|off|non)$/i.test(String(process.env.AUTODOCK_MESH_ENABLED || '').trim());
  const url = process.env.AUTODOCK_MESH_URL || DEFAULT_URL;
  const identityFile = process.env.AUTODOCK_MESH_IDENTITY || path.join(dataDir || path.join(process.cwd(), 'data'), 'autodock-mesh.json');

  let actionList = actions;
  let identity = null;
  let ws = null;
  let status = 'off'; // off | connecting | pending | approved
  let backoff = MIN_BACKOFF;
  let retryTimer = null;
  let helloTimer = null;
  let stopped = false;
  let nextDelay = null; // forced delay before the next attempt (rejected / auth_failed)
  let warnedDown = false; // « unreachable » is logged once per outage

  let stateDirty = false;
  let stateTimer = null;
  let lastStateAt = 0;

  const byName = () => new Map(actionList.map((a) => [a.name, a]));
  const publicActions = () => actionList.map(({ name: n, description: d, params }) => ({
    name: n, description: d, params: params || { type: 'object', properties: {} },
  }));

  function send(message) {
    if (!ws || ws.readyState !== 1) return false;
    try {
      ws.send(JSON.stringify(message));
      return true;
    } catch (err) {
      warn(`envoi impossible : ${err.message}`);
      return false;
    }
  }

  function safeState() {
    try {
      const state = getState() || {};
      const size = Buffer.byteLength(JSON.stringify(state));
      if (size > MAX_STATE_BYTES) {
        warn(`état trop gros (${size} octets), pas envoyé`);
        return null;
      }
      return state;
    } catch (err) {
      warn(`état illisible : ${err.message}`);
      return null;
    }
  }

  // Throttled: many changes in a row give one message (~2/s at most).
  function flushState() {
    stateTimer = null;
    if (!stateDirty || status !== 'approved') return;
    stateDirty = false;
    lastStateAt = Date.now();
    const state = safeState();
    if (state) send({ type: 'state', state });
  }

  function refreshState() {
    stateDirty = true;
    if (stateTimer || status !== 'approved') return;
    const wait = Math.max(0, STATE_INTERVAL - (Date.now() - lastStateAt));
    stateTimer = setTimeout(flushState, wait);
    stateTimer.unref?.();
  }

  function emit(eventName, data = {}) {
    if (status !== 'approved') return;
    send({ type: 'event', name: eventName, data });
  }

  function setActions(list) {
    actionList = list;
    if (status !== 'off' && status !== 'connecting') send({ type: 'actions', actions: publicActions() });
  }

  async function invoke(message) {
    const callId = message.call_id;
    const reply = (body) => send({ type: 'result', call_id: callId, ...body });
    try {
      if (status !== 'approved') return reply({ ok: false, error: 'node pas encore approuvé' });
      const action = byName().get(message.action);
      if (!action) return reply({ ok: false, error: `action inconnue : ${message.action}` });
      const params = message.params ?? {};
      const error = validate(action.params || { type: 'object' }, params);
      if (error) return reply({ ok: false, error: `paramètres invalides — ${error}` });
      log(`invoke ${action.name}${message.by ? ` (par ${message.by})` : ''}`);
      const result = await action.handler(params, { by: message.by });
      return reply({ ok: true, result: result === undefined ? null : result });
    } catch (err) {
      warn(`action ${message.action} en échec : ${err.message}`);
      return reply({ ok: false, error: err.message || String(err) });
    }
  }

  function onMessage(raw) {
    let message;
    try {
      message = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8'));
    } catch {
      return warn('message illisible du hub (pas du JSON)');
    }
    switch (message.type) {
      case 'welcome':
        clearTimeout(helloTimer);
        backoff = MIN_BACKOFF;
        warnedDown = false;
        status = message.status === 'approved' ? 'approved' : 'pending';
        if (status === 'approved') {
          log(`connecté au hub (${message.node_id || identity.id}), approuvé`);
          refreshState();
        } else {
          log(`connecté au hub (${message.node_id || identity.id}), en attente d'approbation : « Add to mesh » dans l'UI AutoDock Connect`);
        }
        break;
      case 'approved':
        status = 'approved';
        log('approuvé par l’admin du hub');
        refreshState();
        break;
      case 'rejected':
        warn('refusé par l’admin du hub : nouvel essai dans 5 min');
        nextDelay = REJECTED_RETRY;
        break;
      case 'error':
        if (message.code === 'rejected' || message.code === 'auth_failed') {
          warn(`${message.code === 'auth_failed' ? 'authentification refusée (secret différent pour cet id ?)' : 'refusé par le hub'}${message.message ? ` : ${message.message}` : ''} — nouvel essai dans 5 min`);
          nextDelay = REJECTED_RETRY;
        } else {
          warn(`erreur du hub : ${message.code || ''} ${message.message || ''}`.trim());
        }
        break;
      case 'invoke':
        invoke(message); // not awaited: the receive loop stays free, invokes can run in parallel
        break;
      case 'ping':
        send({ type: 'pong' });
        break;
      case 'pong':
        break;
      default:
        break;
    }
  }

  function scheduleReconnect() {
    if (stopped) return;
    clearTimeout(retryTimer);
    let delay;
    if (nextDelay) {
      delay = nextDelay;
      nextDelay = null;
    } else {
      delay = Math.round(backoff / 2 + Math.random() * (backoff / 2)); // jitter
      backoff = Math.min(MAX_BACKOFF, backoff * 2);
    }
    retryTimer = setTimeout(connect, delay);
    retryTimer.unref?.();
  }

  function connect() {
    if (stopped) return;
    status = 'connecting';
    let socket;
    try {
      socket = new WebSocket(url);
    } catch (err) {
      warn(`adresse du hub invalide (${url}) : ${err.message}`);
      status = 'off';
      return scheduleReconnect();
    }
    ws = socket;
    let failed = false;
    let down = false;

    // Called on close AND on error: Node's WebSocket may fire only « error » when the connection fails.
    const teardown = (code) => {
      if (down) return;
      down = true;
      clearTimeout(helloTimer);
      clearTimeout(stateTimer);
      stateTimer = null;
      if (ws === socket) ws = null;
      const was = status;
      status = 'off';
      if (!failed && (was === 'approved' || was === 'pending')) log(`déconnecté du hub (code ${code}), reconnexion`);
      try { socket.close(); } catch { /* already closed */ }
      scheduleReconnect();
    };

    // Covers a hub that hangs during the handshake or never answers the hello.
    helloTimer = setTimeout(() => {
      warn('pas de réponse du hub, reconnexion');
      teardown('timeout');
    }, HELLO_TIMEOUT);
    helloTimer.unref?.();

    socket.addEventListener('open', () => {
      const state = safeState();
      socket.send(JSON.stringify({
        type: 'hello',
        id: identity.id,
        secret: identity.secret,
        name,
        kind: 'emitter',
        description,
        actions: publicActions(),
        ...(state ? { state } : {}),
      }));
    });
    socket.addEventListener('message', (event) => {
      if (!down) onMessage(event.data);
    });
    socket.addEventListener('error', (event) => {
      failed = true;
      if (!warnedDown) {
        warnedDown = true;
        warn(`hub injoignable (${url})${event?.message ? ` : ${event.message}` : ''}, nouvel essai en arrière-plan`);
      }
      teardown('error');
    });
    socket.addEventListener('close', (event) => teardown(event.code));
  }

  function start() {
    if (!enabled) {
      log('désactivé (AUTODOCK_MESH_ENABLED=false)');
      return;
    }
    if (typeof WebSocket !== 'function') {
      warn('WebSocket absent de ce Node (Node 22+ requis) : mesh désactivé');
      return;
    }
    try {
      identity = loadIdentity(identityFile, slug || slugify(name));
    } catch (err) {
      warn(`identité impossible à créer (${identityFile}) : ${err.message} — mesh désactivé`);
      return;
    }
    log(`node ${identity.id} → ${url}`);
    stopped = false;
    connect();
  }

  function stop() {
    stopped = true;
    clearTimeout(retryTimer);
    clearTimeout(stateTimer);
    try { ws?.close(1000, 'shutdown'); } catch { /* ignore */ }
  }

  return { start, stop, emit, refreshState, setActions, get status() { return status; } };
}

module.exports = { createMesh, validate };
