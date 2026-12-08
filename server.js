#!/usr/bin/env node
'use strict';

/*
 * Rezonance — MVP server
 * ----------------------
 * "Find the music around you and feel it too."
 * Mobile web app: people send their signal as an anonymous frequency, and
 * people around them tune in. The server keeps every listener's Spotify
 * locked in to the same song, so phones can stay locked in pockets.
 * (In the code a frequency is called a "station".)
 *
 * No dependencies. Needs Node 20.6+.
 * On Render:   start command "node server.js", settings in Render's Environment tab.
 * On a computer: node --env-file=settings.env server.js
 */

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// ---------- Settings (from settings.env) ----------
const env = process.env;
const CLIENT_ID = (env.SPOTIFY_CLIENT_ID || '').trim();
const ON_RENDER = env.RENDER === 'true';
const PORT = Number(env.PORT || 8888);
// Render provides its own https address; PUBLIC_URL overrides it (e.g. for a custom domain).
const PUBLIC_URL = (env.PUBLIC_URL || env.RENDER_EXTERNAL_URL || `http://127.0.0.1:${PORT}`).trim().replace(/\/+$/, '');
// Render needs the server reachable from outside the machine; on a computer, keep it private.
const HOST = env.HOST || (ON_RENDER ? '0.0.0.0' : '127.0.0.1');
const TESTER_CODE = (env.TESTER_CODE || '').trim();
const APP_NAME = (env.APP_NAME || 'Rezonance').trim();
const NEARBY_METERS = Number(env.NEARBY_METERS || 100);
const BROADCAST_MS = Number(env.BROADCAST_HOURS || 2) * 3600_000;
const PAUSE_DROP_MS = Number(env.PAUSE_DROP_MINUTES || 5) * 60_000;
const POLL_MS = Number(env.POLL_SECONDS || 3) * 1000;

const IS_PUBLIC = PUBLIC_URL.startsWith('https://');
// Encrypts the login cookie so testers stay signed in even when the server restarts
// (Render's free plan doesn't keep files). Set SESSION_SECRET to a long random value.
const SESSION_SECRET = (env.SESSION_SECRET || '').trim();
// Keep the server awake while signals are on (Render's free plan sleeps after 15 idle minutes).
const KEEP_AWAKE = ON_RENDER && env.KEEP_AWAKE !== 'false';
const REDIRECT_URI = `${PUBLIC_URL}/callback`;
const DATA_FILE = env.DATA_FILE || path.join(__dirname, 'data.json');
const PAGE_FILE = path.join(__dirname, 'app.html');

// Sync tuning (proven in the sync test)
const DRIFT_LIMIT_MS = 3000;   // re-align a listener further apart than this
const PUSH_LEAD_MS = 400;      // head start covering the play command's own delay
const GRACE_MS = 6000;         // after a push, let the phone catch up before judging it
const END_OF_TRACK_MS = 10000; // ignore autoplay jumping ahead at the end of a song

const API = 'https://api.spotify.com/v1';
const ACCOUNTS = 'https://accounts.spotify.com';
const SCOPES = 'user-read-private user-read-currently-playing user-read-playback-state user-modify-playback-state';

// ---------- Saved data: logins and sessions (data.json) ----------
let db = { users: {}, sessions: {} };
function loadDb() {
  try {
    db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch { /* first run */ }
  db.users = db.users || {};
  db.sessions = db.sessions || {};
  const monthAgo = Date.now() - 30 * 86400_000;
  for (const [sid, s] of Object.entries(db.sessions)) if (s.created < monthAgo) delete db.sessions[sid];
}
let saveTimer = null;
function saveDb() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true }); } catch { /* exists */ }
    fs.writeFile(DATA_FILE, JSON.stringify(db, null, 2), { mode: 0o600 }, (err) => {
      if (err) console.error('Could not save data.json:', err.message);
    });
  }, 200);
}

// ---------- Live state (memory only; a restart ends broadcasts) ----------
const stations = new Map();  // stationId -> station
const listening = new Map(); // userId -> listener state
const notices = new Map();   // userId -> { text, at }
const amRooms = new Map();   // Apple Music test: room -> what the sharer phone is playing

function notify(userId, text) {
  notices.set(userId, { text, at: Date.now() });
}

function logLine(msg) {
  console.log(`${new Date().toLocaleTimeString()}  ${msg}`);
}

// ---------- Anonymous frequency names: "[Greek letter] Wave" ----------
const GREEK = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon', 'Zeta', 'Eta', 'Theta', 'Iota', 'Kappa', 'Lambda', 'Mu',
  'Nu', 'Xi', 'Omicron', 'Pi', 'Rho', 'Sigma', 'Tau', 'Upsilon', 'Phi', 'Chi', 'Psi', 'Omega'];
function stationName() {
  const taken = new Set([...stations.values()].map((s) => s.name));
  const free = GREEK.filter((g) => !taken.has(`${g} Wave`));
  if (free.length) return `${free[crypto.randomInt(free.length)]} Wave`;
  // All 24 letters in use nearby at once: add a number, e.g. "Sigma Wave 2"
  for (let n = 2; ; n++) {
    const options = GREEK.filter((g) => !taken.has(`${g} Wave ${n}`));
    if (options.length) return `${options[crypto.randomInt(options.length)]} Wave ${n}`;
  }
}

// ---------- Spotify auth (PKCE; no client secret) ----------
const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const pendingLogins = new Map(); // state -> { verifier, sid, at }

async function tokenRequest(params) {
  const res = await fetch(`${ACCOUNTS}/api/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: CLIENT_ID, ...params }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Spotify login failed (${res.status}): ${data.error_description || data.error || 'unknown error'}`);
  return data;
}

async function refreshToken(userId) {
  const u = db.users[userId];
  let data;
  try {
    data = await tokenRequest({ grant_type: 'refresh_token', refresh_token: u.refreshToken });
  } catch (err) {
    if (/invalid_grant|revoked|invalid/i.test(err.message)) {
      // Spotify no longer accepts this login: sign them out so the app asks them to reconnect.
      delete db.users[userId];
      for (const s of Object.values(db.sessions)) if (s.userId === userId) s.userId = null;
      saveDb();
      logLine(`Spotify login expired for ${u.name}; they'll be asked to reconnect.`);
    }
    throw err;
  }
  u.accessToken = data.access_token;
  if (data.refresh_token) u.refreshToken = data.refresh_token;
  u.expiresAt = Date.now() + data.expires_in * 1000;
  saveDb();
}

// ---------- Spotify Web API ----------
class SpotifyError extends Error {
  constructor(status, reason, message) {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}

let backoffUntil = 0; // set when Spotify rate-limits us

async function api(userId, method, apiPath, body, retried = false) {
  const u = db.users[userId];
  if (!u) throw new Error('Spotify account not connected.');
  if (Date.now() > u.expiresAt - 60_000) await refreshToken(userId);

  const res = await fetch(API + apiPath, {
    method,
    headers: { Authorization: `Bearer ${u.accessToken}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });

  if (res.status === 401 && !retried) {
    await refreshToken(userId);
    return api(userId, method, apiPath, body, true);
  }
  if (res.status === 202 || res.status === 204) return null;

  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }

  if (!res.ok) {
    const err = data && data.error;
    const reason = (err && err.reason) || '';
    const msg = (err && err.message) || text || `HTTP ${res.status}`;
    if (res.status === 429) {
      const wait = Number(res.headers.get('retry-after')) || 30;
      backoffUntil = Date.now() + wait * 1000;
      logLine(`Rate limited by Spotify — pausing sync for ${wait}s.`);
    }
    throw new SpotifyError(res.status, reason, `${method} ${apiPath.split('?')[0]} → ${res.status} ${reason} ${msg}`.replace(/\s+/g, ' ').trim());
  }
  return data;
}

// Plain-English version of common Spotify problems, shown on the person's phone.
function friendly(err) {
  if (!(err instanceof SpotifyError)) return 'Something went wrong talking to Spotify. Retrying…';
  if (err.reason === 'PREMIUM_REQUIRED') return 'Tuning in needs Spotify Premium.';
  if (err.reason === 'NO_ACTIVE_DEVICE' || err.status === 404) return 'Open Spotify on this phone and play any song for a moment — then it will sync.';
  if (err.status === 403) return 'Spotify refused the request. Ask the organiser to check your account is on the tester list.';
  if (err.status === 429) return 'Spotify asked us to slow down. Back in sync shortly.';
  return 'Having trouble reaching Spotify. Retrying…';
}

// ---------- Sync engine ----------
function trackInfo(item) {
  const imgs = (item.album && item.album.images) || [];
  const art = (imgs.find((i) => i.width && i.width <= 320) || imgs[imgs.length - 1] || {}).url || null;
  return {
    uri: item.uri,
    name: item.name,
    artists: item.artists.map((a) => a.name).join(', '),
    art,
    url: item.external_urls && item.external_urls.spotify,
    durationMs: item.duration_ms,
  };
}

async function findDevice(userId) {
  const d = await api(userId, 'GET', '/me/player/devices');
  const devices = (d && d.devices) || [];
  const dev = devices.find((x) => x.is_active) || devices.find((x) => !x.is_restricted);
  if (!dev) throw new SpotifyError(404, 'NO_ACTIVE_DEVICE', 'no Spotify devices online');
  return dev.id;
}

// ---------- Personal stats ("Your Resonance") ----------
const STAT_KEYS = ['signalMs', 'lockedMs', 'connections', 'frequencies'];
const MAX_TICK_MS = 15_000; // never credit more than this per check (e.g. after a pause in syncing)

function statsOf(userId) {
  const u = db.users[userId];
  if (!u) return null;
  if (!u.stats) u.stats = { signalMs: 0, lockedMs: 0, connections: 0, frequencies: 0 };
  return u.stats;
}

function addTime(userId, field, ms) {
  const s = statsOf(userId);
  if (!s || !(ms > 0)) return;
  s[field] += Math.min(ms, MAX_TICK_MS);
  saveDb();
}

// First time a listener locks in to a given frequency: one connection for the sharer,
// one frequency found for the listener. Re-tuning to the same frequency doesn't count again.
function markLockedIn(userId, L, st) {
  if (L.lockedIn) return;
  L.lockedIn = true;
  if (!st.connected) st.connected = new Set();
  if (st.connected.has(userId)) return;
  st.connected.add(userId);
  const sharer = statsOf(st.ownerId);
  if (sharer) sharer.connections++;
  const listener = statsOf(userId);
  if (listener) listener.frequencies++;
  saveDb();
}

async function pushTrack(userId, L, item, positionMs, deviceId) {
  const pos = Math.max(0, Math.min(Math.round(positionMs), item.duration_ms - 1000));
  const q = deviceId ? `?device_id=${encodeURIComponent(deviceId)}` : '';
  await api(userId, 'PUT', `/me/player/play${q}`, { uris: [item.uri], position_ms: pos });
  L.lastPushedUri = item.uri;
  L.lastPushAt = Date.now();
  L.pausedByUs = false;
  L.selfPaused = false;
}

function leaveStation(userId, reason) {
  const L = listening.get(userId);
  if (!L) return;
  listening.delete(userId);
  if (reason) notify(userId, reason);
  const st = stations.get(L.stationId);
  logLine(`${db.users[userId] ? db.users[userId].name : userId} tuned out of ${st ? st.name : 'a frequency'}${reason ? ` (${reason})` : ''}`);
}

function endStation(st, ownerMsg, listenerMsg) {
  stations.delete(st.id);
  for (const [uid, L] of [...listening]) {
    if (L.stationId === st.id) {
      listening.delete(uid);
      notify(uid, listenerMsg);
    }
  }
  if (ownerMsg) notify(st.ownerId, ownerMsg);
  logLine(`${st.name} signal off.`);
}

async function syncListener(userId, L, st, s, sharerReadAt) {
  const onAir = st.now && st.now.isMusic && st.now.isPlaying;
  const l = await api(userId, 'GET', '/me/player');
  const listenerReadAt = Date.now();
  L.hearing = l && l.item ? trackInfo(l.item) : null;

  // Locked-in time: counts while music plays and this phone is on the frequency's song.
  const lockedNow = onAir && L.lockedIn && l && l.is_playing && l.item && s.item && l.item.uri === s.item.uri;
  if (lockedNow && L.lastCountAt) addTime(userId, 'lockedMs', listenerReadAt - L.lastCountAt);
  L.lastCountAt = listenerReadAt;

  // Station paused / stopped / podcast -> pause the listener if they're on the station's song.
  if (!onAir) {
    if (l && l.is_playing && l.item && l.item.uri === L.lastPushedUri) {
      await api(userId, 'PUT', '/me/player/pause');
      L.pausedByUs = true;
    }
    return;
  }

  const expectedNow = () => s.progress_ms + (Date.now() - sharerReadAt);

  // New song on the station (or just tuned in).
  if (s.item.uri !== L.lastPushedUri) {
    const deviceId = l ? undefined : await findDevice(userId);
    await pushTrack(userId, L, s.item, expectedNow() + PUSH_LEAD_MS, deviceId);
    markLockedIn(userId, L, st);
    return;
  }

  // Station resumed after we paused this listener -> resume them right away.
  if (L.pausedByUs && l && l.item && l.item.uri === s.item.uri && !l.is_playing) {
    await pushTrack(userId, L, s.item, expectedNow() + PUSH_LEAD_MS);
    return;
  }

  if (Date.now() - L.lastPushAt < GRACE_MS) return;

  // Listener's Spotify went idle -> re-sync.
  if (!l || !l.item) {
    const deviceId = l ? undefined : await findDevice(userId);
    await pushTrack(userId, L, s.item, expectedNow() + PUSH_LEAD_MS, deviceId);
    return;
  }

  // Picked their own song -> they've left the station.
  if (l.item.uri !== s.item.uri) {
    if (s.item.duration_ms - expectedNow() < END_OF_TRACK_MS) return; // autoplay at song end
    leaveStation(userId, `You picked your own song, so you tuned out of ${st.name}.`);
    return;
  }

  // Same song.
  if (!l.is_playing) {
    if (L.pausedByUs) await pushTrack(userId, L, s.item, expectedNow() + PUSH_LEAD_MS);
    else L.selfPaused = true;
    return;
  }
  L.selfPaused = false;

  const drift = Math.round(l.progress_ms + (Date.now() - listenerReadAt) - expectedNow());
  L.driftMs = drift;
  if (Math.abs(drift) > DRIFT_LIMIT_MS) {
    const target = Math.round(Math.min(expectedNow() + PUSH_LEAD_MS, s.item.duration_ms - 1000));
    await api(userId, 'PUT', `/me/player/seek?position_ms=${target}`);
    L.lastPushAt = Date.now();
  }
}

async function syncStation(st) {
  if (Date.now() > st.endsAt) {
    endStation(st, `Your signal faded after ${Math.round(BROADCAST_MS / 3600_000)} hours. Send it again any time.`, `Connection lost — ${st.name} faded out.`);
    return;
  }

  let s;
  try {
    s = await api(st.ownerId, 'GET', '/me/player/currently-playing');
    st.problem = null;
  } catch (err) {
    st.problem = friendly(err);
    return; // keep listeners as they are until we can read the station again
  }
  const sharerReadAt = Date.now();
  const isMusic = !!(s && s.currently_playing_type === 'track' && s.item);
  st.now = isMusic
    ? { isMusic: true, isPlaying: !!s.is_playing, ...trackInfo(s.item), progressMs: s.progress_ms, readAt: sharerReadAt }
    : { isMusic: false, isPlaying: false, podcast: !!(s && s.currently_playing_type === 'episode') };

  const onAir = isMusic && s.is_playing;
  if (onAir) st.pausedSince = null;
  else if (!st.pausedSince) st.pausedSince = Date.now();

  // Signal time counts only while music is actually playing.
  const tickAt = Date.now();
  if (onAir && st.lastTickAt) addTime(st.ownerId, 'signalMs', tickAt - st.lastTickAt);
  st.lastTickAt = tickAt;

  for (const [uid, L] of [...listening]) {
    if (L.stationId !== st.id || !listening.has(uid)) continue;
    try {
      await syncListener(uid, L, st, s, sharerReadAt);
      L.problem = null;
    } catch (err) {
      if (err instanceof SpotifyError && err.reason === 'PREMIUM_REQUIRED') {
        // Spotify just told us this account isn't Premium: remember it and tune them out.
        if (db.users[uid]) db.users[uid].product = 'free';
        saveDb();
        leaveStation(uid, 'Tuning in needs Spotify Premium. You can still send your own signal.');
        continue;
      }
      L.problem = friendly(err);
      if (Date.now() < backoffUntil) return;
    }
  }

  if (st.pausedSince && Date.now() - st.pausedSince > PAUSE_DROP_MS) {
    for (const [uid, L] of [...listening]) {
      if (L.stationId === st.id) leaveStation(uid, `Connection lost — ${st.name} stayed static too long.`);
    }
  }
}

let syncing = false;
async function syncAll() {
  if (syncing || Date.now() < backoffUntil) return;
  syncing = true;
  try {
    for (const st of [...stations.values()]) {
      if (Date.now() < backoffUntil) break;
      await syncStation(st);
    }
  } catch (err) {
    console.error('Sync error:', err);
  } finally {
    syncing = false;
  }
}

// ---------- Location ----------
function metersBetween(a, b) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function readLocation(body) {
  const lat = Number(body && body.lat);
  const lng = Number(body && body.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return { lat, lng };
}

// ---------- Views returned to the phone ----------
function songView(now) {
  if (!now || !now.isMusic) return null;
  return { name: now.name, artists: now.artists, art: now.art, url: now.url };
}

function stationStatus(st) {
  if (st.now && st.now.isMusic && st.now.isPlaying) return 'live';
  return 'paused';
}

function listenerCount(stationId) {
  let n = 0;
  for (const L of listening.values()) if (L.stationId === stationId) n++;
  return n;
}

function ownStation(userId) {
  for (const st of stations.values()) if (st.ownerId === userId) return st;
  return null;
}

function meView(session) {
  const userId = session && session.userId;
  const user = userId && db.users[userId];
  const out = {
    appName: APP_NAME,
    unlocked: !!(session && session.unlocked),
    connected: !!user,
    nearbyMeters: NEARBY_METERS,
  };
  if (!user) return out;
  // Spotify stopped reporting the plan to development-mode apps (Feb 2026), so assume Premium
  // unless Spotify has actually refused playback for this account.
  out.user = { name: user.name, premium: user.product !== 'free' };
  out.stats = { ...statsOf(userId) };
  out.mode = 'idle';

  const st = ownStation(userId);
  if (st) {
    out.mode = 'live';
    out.station = {
      name: st.name,
      status: stationStatus(st),
      song: songView(st.now),
      podcast: !!(st.now && st.now.podcast),
      waiting: !st.now,
      listeners: listenerCount(st.id),
      endsInMin: Math.max(0, Math.round((st.endsAt - Date.now()) / 60_000)),
      problem: st.problem,
    };
  }

  const L = listening.get(userId);
  if (L) {
    const lst = stations.get(L.stationId);
    if (lst) {
      out.mode = 'listening';
      out.listening = {
        name: lst.name,
        status: stationStatus(lst),
        song: songView(lst.now),
        listeners: listenerCount(lst.id),
        pausedMin: lst.pausedSince ? Math.floor((Date.now() - lst.pausedSince) / 60_000) : null,
        dropAfterMin: Math.round(PAUSE_DROP_MS / 60_000),
        syncing: !L.lastPushedUri,
        selfPaused: !!L.selfPaused,
        problem: L.problem || null,
      };
    }
  }

  const n = notices.get(userId);
  if (n && Date.now() - n.at < 15 * 60_000) out.notice = n;
  return out;
}

// ---------- HTTP plumbing ----------
function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function getSession(req) {
  const sid = parseCookies(req).sid;
  return sid && db.sessions[sid] ? { sid, ...db.sessions[sid], ref: db.sessions[sid] } : null;
}

const COOKIE_ATTRS = `Path=/; HttpOnly; SameSite=Lax; Max-Age=${30 * 86400}${IS_PUBLIC ? '; Secure' : ''}`;

function addCookie(res, cookie) {
  const prev = res.getHeader('Set-Cookie');
  res.setHeader('Set-Cookie', prev ? [].concat(prev, cookie) : [cookie]);
}

function newSession(res) {
  const sid = b64url(crypto.randomBytes(24));
  db.sessions[sid] = { created: Date.now(), unlocked: !TESTER_CODE, userId: null };
  saveDb();
  addCookie(res, `sid=${sid}; ${COOKIE_ATTRS}`);
  return { sid, ...db.sessions[sid], ref: db.sessions[sid] };
}

// ----- Login memo: an encrypted cookie holding what's needed to restore a login after a restart -----
const MEMO_KEY = crypto.createHash('sha256').update(SESSION_SECRET || crypto.randomBytes(32)).digest();
const codeTag = () => crypto.createHash('sha256').update(`code:${TESTER_CODE}`).digest('hex').slice(0, 12);

function seal(obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', MEMO_KEY, iv);
  const ct = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64url');
}
function unseal(str) {
  try {
    const b = Buffer.from(str, 'base64url');
    const d = crypto.createDecipheriv('aes-256-gcm', MEMO_KEY, b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8'));
  } catch {
    return null; // tampered, or made with a different secret
  }
}

function writeMemo(res, sessRef, statsOwner) {
  const u = sessRef.userId && db.users[sessRef.userId];
  const memo = { k: sessRef.unlocked ? codeTag() : null };
  if (u) Object.assign(memo, { u: sessRef.userId, n: u.name, p: u.product, r: u.refreshToken });
  // Stats travel with the phone. They stay in the cookie even after logout, for that account only.
  const su = sessRef.userId || statsOwner;
  if (su && db.users[su] && db.users[su].stats) Object.assign(memo, { su, s: db.users[su].stats });
  addCookie(res, `rz=${seal(memo)}; ${COOKIE_ATTRS}`);
  sessRef.memoToken = u ? u.refreshToken : null;
  sessRef.memoStats = u && u.stats ? JSON.stringify(u.stats) : null;
}

// Bring back stats saved on the phone (e.g. after the server restarted and forgot them).
function mergeMemoStats(req, session) {
  const userId = session && session.userId;
  if (!userId || !db.users[userId]) return;
  const raw = parseCookies(req).rz;
  const memo = raw && unseal(raw);
  if (!memo || memo.su !== userId || !memo.s) return;
  const s = statsOf(userId);
  for (const k of STAT_KEYS) {
    const v = Number(memo.s[k]);
    if (Number.isFinite(v) && v > s[k]) s[k] = v;
  }
}

// After a restart the server has forgotten everyone; rebuild this person's login from their memo cookie.
function restoreFromMemo(req, res, session) {
  const raw = parseCookies(req).rz;
  const memo = raw && unseal(raw);
  if (!memo) return session;
  const unlockedOk = !TESTER_CODE || memo.k === codeTag();
  const needsUnlock = unlockedOk && !(session && session.unlocked);
  const needsUser = memo.u && memo.r && !(session && session.userId && db.users[session.userId]);
  if (!needsUnlock && !needsUser) return session;
  if (!session) session = newSession(res);
  if (unlockedOk) session.ref.unlocked = true;
  if (needsUser && unlockedOk) {
    if (!db.users[memo.u]) db.users[memo.u] = { name: memo.n, product: memo.p, accessToken: '', refreshToken: memo.r, expiresAt: 0 };
    session.ref.userId = memo.u;
    session.ref.memoToken = memo.r;
  }
  saveDb();
  return { sid: session.sid, ...session.ref, ref: session.ref };
}

function readJson(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 10_000) req.destroy();
    });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

function sameCode(a, b) {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}

const escHtml = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function messagePage(title, body) {
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<body style="font-family:-apple-system,system-ui;background:#0b0a10;color:#f4f2f8;max-width:520px;margin:40px auto;padding:0 20px">
<h2>${escHtml(title)}</h2><p style="color:#a9a4b8;line-height:1.5">${escHtml(body)}</p><p><a style="color:#b79cff" href="/">Back to ${escHtml(APP_NAME)}</a></p></body>`;
}

// ---------- Routes ----------
async function handle(req, res) {
  const url = new URL(req.url, PUBLIC_URL);
  const p = url.pathname;
  const json = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(obj));
  };
  const html = (code, body) => {
    res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(body);
  };
  const redirect = (to) => {
    res.writeHead(302, { Location: to });
    res.end();
  };

  let session = restoreFromMemo(req, res, getSession(req));
  mergeMemoStats(req, session);

  // Page
  if (p === '/' && req.method === 'GET') {
    if (!session) session = newSession(res);
    const page = fs.readFileSync(PAGE_FILE, 'utf8').replaceAll('__APP_NAME__', escHtml(APP_NAME));
    return html(200, page);
  }
  if (p === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    return res.end('ok');
  }
  if (p === '/favicon.ico') {
    res.writeHead(204);
    return res.end();
  }
  if (p === '/manifest.webmanifest') {
    res.writeHead(200, { 'Content-Type': 'application/manifest+json' });
    return res.end(JSON.stringify({ name: APP_NAME, short_name: APP_NAME, start_url: '/', display: 'standalone', background_color: '#0b0a10', theme_color: '#0b0a10' }));
  }

  // Spotify login
  if (p === '/login') {
    if (!session || !session.unlocked) return redirect('/');
    const verifier = b64url(crypto.randomBytes(48));
    const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
    const state = b64url(crypto.randomBytes(16));
    pendingLogins.set(state, { verifier, sid: session.sid, at: Date.now() });
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: CLIENT_ID,
      scope: SCOPES,
      redirect_uri: REDIRECT_URI,
      state,
      code_challenge_method: 'S256',
      code_challenge: challenge,
      show_dialog: 'true', // always show which Spotify account is connecting, with a "Not you?" link
    });
    return redirect(`${ACCOUNTS}/authorize?${params}`);
  }

  if (p === '/callback') {
    const state = url.searchParams.get('state');
    const pending = pendingLogins.get(state);
    pendingLogins.delete(state);
    if (url.searchParams.get('error')) return html(400, messagePage('Spotify login cancelled', 'No problem — you can connect again from the app.'));
    if (!pending || !db.sessions[pending.sid]) return html(400, messagePage('Login expired', 'Open the app and tap Connect Spotify again.'));
    try {
      const tok = await tokenRequest({
        grant_type: 'authorization_code',
        code: url.searchParams.get('code'),
        redirect_uri: REDIRECT_URI,
        code_verifier: pending.verifier,
      });
      const meRes = await fetch(`${API}/me`, { headers: { Authorization: `Bearer ${tok.access_token}` } });
      const me = await meRes.json().catch(() => ({}));
      if (!meRes.ok) {
        const why = meRes.status === 403
          ? 'Spotify refused this account. While the app is in testing, only accounts on the organiser\'s tester list can sign in — ask them to add your Spotify email.'
          : `Spotify returned an error (${meRes.status}).`;
        return html(403, messagePage('Couldn\'t connect Spotify', why));
      }
      db.users[me.id] = {
        name: me.display_name || me.id,
        product: me.product || db.users[me.id]?.product, // usually missing now; keep what we learned before
        accessToken: tok.access_token,
        refreshToken: tok.refresh_token,
        expiresAt: Date.now() + tok.expires_in * 1000,
      };
      db.sessions[pending.sid].userId = me.id;
      mergeMemoStats(req, { userId: me.id }); // pick up stats this phone saved for this account
      saveDb();
      writeMemo(res, db.sessions[pending.sid]);
      logLine(`Connected: ${me.display_name || me.id}${me.product === 'free' ? ' (free account)' : ''}`);
      return redirect('/');
    } catch (err) {
      return html(400, messagePage('Couldn\'t connect Spotify', err.message));
    }
  }

  // ----- Apple Music lock-screen test relay (used by the iPhone test app) -----
  // The sharer phone posts what it's playing; listener phones poll it. Protected by the tester code.
  if (p === '/am/state') {
    const send = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    if (TESTER_CODE && !sameCode(String(req.headers['x-tester-code'] || '').trim(), TESTER_CODE)) {
      return send(403, { error: 'Wrong tester code.' });
    }
    const now = Date.now();
    for (const [k, v] of amRooms) if (now - v.at > 6 * 3600_000) amRooms.delete(k);
    if (req.method === 'GET') {
      const room = String(url.searchParams.get('room') || '').slice(0, 40);
      return send(200, { state: amRooms.get(room) || null, serverNow: now });
    }
    if (req.method === 'POST') {
      const b = await readJson(req);
      const room = String(b.room || '').slice(0, 40);
      if (!room) return send(400, { error: 'Room name missing.' });
      if (b.stop) {
        amRooms.delete(room);
        return send(200, { ok: true, serverNow: now });
      }
      amRooms.set(room, {
        songId: String(b.songId || '').slice(0, 64),
        title: String(b.title || '').slice(0, 200),
        artist: String(b.artist || '').slice(0, 200),
        positionMs: Math.max(0, Number(b.positionMs) || 0),
        isPlaying: !!b.isPlaying,
        at: now,
      });
      return send(200, { ok: true, serverNow: now });
    }
    return send(405, { error: 'Not allowed.' });
  }

  // ----- JSON API -----
  if (!p.startsWith('/api/')) return html(404, messagePage('Not found', 'That page doesn\'t exist.'));
  if (!session) return json(401, { error: 'Please reload the app.' });

  if (p === '/api/me') {
    // Spotify sometimes issues a new refresh token; keep the memo cookie current.
    const u = session.userId && db.users[session.userId];
    const statsNow = u && u.stats ? JSON.stringify(u.stats) : null;
    if (u && (session.ref.memoToken !== u.refreshToken || session.ref.memoStats !== statsNow)) writeMemo(res, session.ref);
    return json(200, meView(session));
  }

  if (req.method !== 'POST') return json(405, { error: 'Not allowed.' });
  const body = await readJson(req);

  if (p === '/api/unlock') {
    if (!TESTER_CODE || sameCode(String(body.code || '').trim(), TESTER_CODE)) {
      session.ref.unlocked = true;
      saveDb();
      writeMemo(res, session.ref);
      return json(200, { ok: true });
    }
    return json(403, { error: 'That code isn\'t right.' });
  }

  if (!session.unlocked) return json(403, { error: 'Enter the tester code first.' });
  const userId = session.userId;
  if (!userId || !db.users[userId]) return json(401, { error: 'Connect Spotify first.' });

  if (p === '/api/logout') {
    const st = ownStation(userId);
    if (st) endStation(st, null, `Connection lost — ${st.name} went quiet.`);
    leaveStation(userId);
    const leaving = session.ref.userId;
    session.ref.userId = null;
    saveDb();
    writeMemo(res, session.ref, leaving); // keeps the tester code and stats, forgets Spotify
    return json(200, { ok: true });
  }

  if (p === '/api/dismiss') {
    notices.delete(userId);
    return json(200, { ok: true });
  }

  if (p === '/api/stations') {
    const here = readLocation(body);
    if (!here) return json(400, { error: 'Location is needed to find frequencies around you.' });
    const mine = listening.get(userId);
    const list = [...stations.values()]
      .filter((st) => st.ownerId !== userId && metersBetween(here, st) <= NEARBY_METERS)
      .map((st) => ({
        id: st.id,
        name: st.name,
        status: stationStatus(st),
        song: songView(st.now),
        listeners: listenerCount(st.id),
        tunedIn: !!(mine && mine.stationId === st.id),
      }))
      .sort((a, b) => (a.status === b.status ? b.listeners - a.listeners : a.status === 'live' ? -1 : 1));
    return json(200, { stations: list });
  }

  if (p === '/api/live') {
    const here = readLocation(body);
    if (!here) return json(400, { error: 'Location is needed to send your signal.' });
    if (ownStation(userId)) return json(200, { ok: true });
    leaveStation(userId);
    const st = {
      id: b64url(crypto.randomBytes(9)),
      ownerId: userId,
      name: stationName(),
      lat: here.lat,
      lng: here.lng,
      startedAt: Date.now(),
      endsAt: Date.now() + BROADCAST_MS,
      now: null,
      pausedSince: null,
      problem: null,
    };
    stations.set(st.id, st);
    notices.delete(userId);
    logLine(`${db.users[userId].name} sent a signal as ${st.name}`);
    syncAll();
    return json(200, { ok: true });
  }

  if (p === '/api/end') {
    const st = ownStation(userId);
    if (st) endStation(st, null, `Connection lost — ${st.name} went quiet.`);
    return json(200, { ok: true });
  }

  if (p === '/api/tune') {
    const here = readLocation(body);
    const st = stations.get(String(body.stationId || ''));
    if (!st) return json(404, { error: 'That frequency just faded out.' });
    if (st.ownerId === userId) return json(400, { error: 'That\'s your own frequency.' });
    if (db.users[userId].product === 'free') return json(403, { error: 'Tuning in needs Spotify Premium.' });
    if (!here || metersBetween(here, st) > NEARBY_METERS) return json(403, { error: 'That frequency is out of range now.' });
    const own = ownStation(userId);
    if (own) endStation(own, null, `Connection lost — ${own.name} went quiet.`);
    leaveStation(userId);
    listening.set(userId, { stationId: st.id, joinedAt: Date.now(), lastPushedUri: null, lastPushAt: 0, pausedByUs: false, selfPaused: false, problem: null });
    notices.delete(userId);
    logLine(`${db.users[userId].name} locked in to ${st.name}`);
    syncAll();
    return json(200, { ok: true });
  }

  if (p === '/api/leave') {
    leaveStation(userId);
    return json(200, { ok: true });
  }

  if (p === '/api/resync') {
    const L = listening.get(userId);
    if (L) {
      L.lastPushedUri = null;
      L.selfPaused = false;
      syncAll();
    }
    return json(200, { ok: true });
  }

  return json(404, { error: 'Unknown request.' });
}

// ---------- Start ----------
function main() {
  const problems = [];
  if (!CLIENT_ID) problems.push(`SPOTIFY_CLIENT_ID is missing ${ON_RENDER ? 'in Render → Environment' : 'in settings.env'}.`);
  if (IS_PUBLIC && !TESTER_CODE) problems.push('TESTER_CODE is required when PUBLIC_URL is a public https address — otherwise anyone with the link could use your app.');
  if (problems.length) {
    console.error('\nCan\'t start:\n  - ' + problems.join('\n  - ') + (ON_RENDER ? '\n' : '\n\nRun with:  node --env-file=settings.env server.js\n'));
    process.exit(1);
  }
  loadDb();
  if (KEEP_AWAKE) {
    setInterval(() => {
      if (stations.size || listening.size) fetch(`${PUBLIC_URL}/healthz`).catch(() => {});
    }, 10 * 60_000);
  }
  setInterval(() => {
    syncAll();
    const tenMin = Date.now() - 10 * 60_000;
    for (const [k, v] of pendingLogins) if (v.at < tenMin) pendingLogins.delete(k);
  }, POLL_MS);

  http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      console.error(err);
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Server error.' }));
    });
  }).listen(PORT, HOST, () => {
    console.log(`\n${APP_NAME} is running.`);
    console.log(`  Open:          ${PUBLIC_URL}`);
    console.log(`  Redirect URI:  ${REDIRECT_URI}   (must be listed in your Spotify dashboard)`);
    console.log(`  Range: ${NEARBY_METERS} m · signals last ${BROADCAST_MS / 3600_000} h`);
    if (!ON_RENDER) console.log('  Stop with Control + C');
    if (IS_PUBLIC && !SESSION_SECRET) console.log('  Note: set SESSION_SECRET so testers stay logged in after restarts.');
    if (KEEP_AWAKE) console.log('  Keep-awake: on while any signal is live.');
    console.log('');
  });
}

if (require.main === module) main();

module.exports = { handle, db, stations, listening, notices, syncAll, loadDb, _setBackoff: (v) => { backoffUntil = v; } };
