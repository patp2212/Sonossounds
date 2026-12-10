import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as sonos from './sonos.js';
import { mock } from './mock.js';

const dir = path.dirname(fileURLToPath(import.meta.url));
// Zeitstempel vor jede Logzeile (nachvollziehen, wann was passiert ist)
for (const m of ['log', 'error']) { const o = console[m].bind(console); console[m] = (...a) => o(new Date().toLocaleString('de-DE', { hour12: false }), ...a); }
const PORT = Number(process.env.PORT ?? 3000);
const DATA = process.env.SONOS_DATA ?? path.join(dir, 'presets.json');
let useMock = process.env.SONOS_MOCK === '1';
let seedIp = process.env.SONOS_IP ?? null;

const DEFAULT_PRESETS = () => [
  { id: 'normal', name: 'Normal', volume: 30, bass: 0, treble: 0, loudness: false },
  { id: 'bass', name: 'Bass+', volume: 40, bass: 6, treble: 1, loudness: true },
  { id: 'nacht', name: 'Nacht', volume: 12, bass: -3, treble: -1, loudness: false },
  { id: 'party', name: 'Party', volume: 60, bass: 8, treble: 4, loudness: true },
];

// Persistenz: { [groupKey]: { presets: [...], active: id|null } }
let store = {};
try { store = JSON.parse(await fs.readFile(DATA, 'utf8')); } catch {}
const save = () => fs.writeFile(DATA, JSON.stringify(store, null, 2));
const entry = (key) => (store[key] ??= { presets: DEFAULT_PRESETS(), active: null });
// Quellen, bei denen automatisch ein Preset angewendet werden kann
const AUTO_SOURCES = { tv: 'TV', radio: 'Radio', spotify: 'Spotify', linein: 'Line-in' };
// Presets hängen an den Lautsprecher-IDs (UUID), nicht an den Raumnamen: Umbenennen in der Sonos-App ändert nichts.
const groupKey = (g) => g.members.map((m) => m.id).sort().join('+');
const nameKey = (g) => g.members.map((m) => m.name).sort().join(' + ');
// Einmalige Umstellung: früher unter Raumnamen gespeicherte Presets wandern auf die IDs
// Unberührter Standard-Eintrag (nur durch Anzeigen angelegt) darf überschrieben werden, angepasste nie
const pristine = (e) => !e.active && !Object.keys(e.auto ?? {}).length && JSON.stringify(e.presets) === JSON.stringify(DEFAULT_PRESETS());
function migrate(zones) {
  let changed = false;
  for (const g of zones) {
    for (const [from, to] of [[nameKey(g), groupKey(g)], ...g.members.map((m) => [m.name, m.id])]) {
      if (from !== to && store[from] && (!store[to] || pristine(store[to]))) { store[to] = store[from]; delete store[from]; changed = true; }
    }
  }
  if (changed) save();
}

async function topology() {
  const zones = await rawTopology();
  migrate(zones);
  return zones;
}
async function rawTopology() {
  if (useMock) return mock.topology();
  if (!seedIp) {
    const ips = await sonos.discover();
    if (!ips.length) throw new Error('Keine Sonos-Lautsprecher gefunden. Setze SONOS_IP=<ip> oder starte mit "npm run demo".');
    seedIp = ips[0];
  }
  try { return await sonos.getTopology(seedIp); } catch (e) { seedIp = process.env.SONOS_IP ?? null; throw e; }
}
const readSpeaker = (m) => (useMock ? mock.read(m.ip) : sonos.readSpeaker(m.ip, m.hasSub, m.hasRears));
const applySettings = (g, s) => (useMock ? mock.apply(g, s) : sonos.applyToGroup(g, s));

// Home-Theater-Ausstattung eines Lautsprechers (Sub, Rears) fürs Etikett; sonst nichts
const setup = (m) => (m.hasSub || m.rears ? { sub: !!m.hasSub, rears: m.rears ?? 0 } : undefined);

// Früher gebildete Gruppen (Presets unter ihrem Schlüssel gespeichert), die gerade nicht gruppiert sind.
// Ihre Lautsprecher werden einzeln angesprochen (each), weil keine gemeinsame Sonos-Gruppe besteht.
function inactiveGroups(groups) {
  const byId = new Map(groups.flatMap((g) => g.members.map((m) => [m.id, m])));
  const live = new Set(groups.map(groupKey));
  return Object.keys(store).filter((k) => k.includes('+') && !live.has(k) && k.split('+').every((id) => byId.has(id)))
    .map((k) => { const members = k.split('+').map((id) => byId.get(id)); return { coordinator: members[0].id, members, each: true, inactive: true }; });
}

// Favoriten ändern sich selten: 60 s zwischenspeichern; sonst fragen wir den ersten Koordinator, der antwortet
let favCache = { at: 0, list: [] };
async function favorites(groups) {
  if (Date.now() - favCache.at < 60_000) return favCache.list;
  let list = favCache.list;
  if (useMock) list = mock.favorites;
  else for (const g of groups) { try { list = await sonos.getFavorites(g.members[0].ip); break; } catch {} }
  favCache = { at: Date.now(), list };
  return list;
}
const playFav = (g, f) => (useMock ? mock.play(g, f) : sonos.playFavorite(g, f));

// Zustand übernehmen; kurz nach Play/Stop (hold) und bei TRANSITIONING den erwarteten Wert behalten, damit die Anzeige nicht zurückspringt
function trackState(st, state) {
  if (state === 'TRANSITIONING') return;
  if (st.hold) { if (state === st.hold.state || Date.now() > st.hold.until) st.hold = null; else return; }
  st.state = state;
}
const playState = (key) => ({ PLAYING: 'playing', PAUSED_PLAYBACK: 'paused', STOPPED: 'stopped' })[sources.get(key)?.state] ?? null;

async function describe() {
  const groups = await topology();
  const cards = await Promise.all(groups.map(async (g) => {
    const key = groupKey(g);
    const states = await Promise.all(g.members.map(readSpeaker));
    const coordState = states[Math.max(0, g.members.findIndex((m) => m.id === g.coordinator))];
    const volume = useMock ? await mock.readGroupVolume(g) : await sonos.readGroupVolume((g.members.find((m) => m.id === g.coordinator) ?? g.members[0]).ip);
    const { presets, active, auto = {}, name } = entry(key);
    const src = sources.get(key);
    const group = { key, name: (g.members.length > 1 && name) || g.members.map((m) => m.name).join(' + '), members: g.members.map((m) => m.name), grouped: g.members.length > 1,
      setup: g.members.length === 1 ? setup(g.members[0]) : undefined,
      current: { volume, bass: coordState.bass, treble: coordState.treble, loudness: coordState.loudness, sub: states.find((s) => s.sub != null)?.sub, rear: states.find((s) => s.rear != null)?.rear, rearMusic: states.find((s) => s.rearMusic != null)?.rearMusic }, presets, active, auto,
      source: src?.now ? { type: src.now, title: src.title } : null };
    // Jeder Lautsprecher einer Gruppe zusätzlich einzeln (Schlüssel = Lautsprecher-ID, Presets wie beim Einzelraum)
    const singles = g.members.length > 1 ? g.members.map((m, i) => {
      const e = entry(m.id); const st = states[i];
      return { key: m.id, name: m.name, members: [m.name], grouped: false, member: true, setup: setup(m),
        current: { volume: st.volume, bass: st.bass, treble: st.treble, loudness: st.loudness, sub: st.sub, rear: st.rear, rearMusic: st.rearMusic }, presets: e.presets, active: e.active, auto: e.auto ?? {}, source: group.source };
    }) : [];
    return { group, singles };
  }));
  const idle = await Promise.all(inactiveGroups(groups).map(async (g) => {
    const key = groupKey(g);
    const states = await Promise.all(g.members.map(readSpeaker));
    const { presets, active, auto = {}, name } = entry(key);
    const first = states[0]; const vols = states.map((x) => x.volume);
    return { key, name: name || g.members.map((m) => m.name).join(' + '), members: g.members.map((m) => m.name), grouped: true, inactive: true,
      current: { volume: Math.round(vols.reduce((a, v) => a + v, 0) / vols.length), bass: first.bass, treble: first.treble, loudness: first.loudness, sub: states.find((x) => x.sub != null)?.sub, rear: states.find((x) => x.rear != null)?.rear, rearMusic: states.find((x) => x.rearMusic != null)?.rearMusic },
      presets, active, auto, source: null };
  }));
  const favs = await favorites(groups);
  const all = [...cards.map((c) => c.group), ...idle, ...cards.flatMap((c) => c.singles)];
  for (const g of all) { const f = store[g.key]?.defaultFav; g.defaultFav = f ?? null; g.playDefault = !!store[g.key]?.playDefault; g.playState = g.inactive ? null : playState(g.key); }
  return { groups: all, favorites: favs.map((f) => f.title) };
}
// ── Quellen-Automatik ────────────────────────────────────────────────────────
// Der Server fragt die Quelle jeder Gruppe ab und wendet bei einem Wechsel das zugeordnete Preset an.
const sources = new Map(); // groupKey -> { type (bestätigt), now, title, cand, idleSince }
const IDLE_MS = 10 * 60_000; // nach so langer Pause zählt "wieder abspielen" als neuer Start
const readSource = (g) => (useMock ? mock.source(g) : sonos.getSource((g.members.find((m) => m.id === g.coordinator) ?? g.members[0]).ip));

// Erst das Preset der Gruppe, danach das eigene Preset jedes Lautsprechers der Gruppe (nur für ihn, überschreibt die Gruppe)
async function autoApply(g, key, type) {
  const targets = [[g, key], ...(g.members.length > 1 ? g.members.map((m) => [{ coordinator: m.id, members: [m], single: true }, m.id]) : [])];
  for (const [tg, tk] of targets) {
    const e = entry(tk); const p = e.presets.find((x) => x.id === e.auto?.[type]);
    if (!p) continue;
    await applySettings(tg, clean(p));
    e.active = p.id; await save();
    console.log(`Quelle ${AUTO_SOURCES[type] ?? type} in „${tg.members.map((m) => m.name).join(' + ')}“ -> Preset „${p.name}“`);
  }
}

// „Beim Play Standard starten“: Startet die Gruppe wieder (Play), nachdem sie gestoppt war oder länger als 1 h pausiert hat, läuft stattdessen die Standard-Wiedergabe
const DEFAULT_PAUSE_MS = 60 * 60_000;
async function maybeStartDefault(g, key, st, state, now, uri) {
  if (state === 'TRANSITIONING') return;
  const playing = state === 'PLAYING';
  if (!playing) {
    if (st.playing) { st.leftAt = Date.now(); st.stopped = false; }
    if (state === 'STOPPED') st.stopped = true;
    st.playing = false; return;
  }
  const started = !st.playing; st.playing = true;
  // Merken, unter welcher URI die Standard-Wiedergabe tatsächlich läuft (Warteschlangen-URIs sagen nichts über den Inhalt)
  if (st.defaultAt && !st.defaultUri && Date.now() - st.defaultAt < 60_000 && !/^x-rincon-queue:/.test(uri)) st.defaultUri = uri;
  const e = store[key];
  if (now === 'tv' || now === 'linein') return; // TV-Ton und Line-in sind bewusst gewählt, die lassen wir in Ruhe
  if (!started || !e?.playDefault || !e.defaultFav || Date.now() - (st.defaultAt ?? 0) < 20_000) return;
  if (!st.stopped && Date.now() - st.leftAt < DEFAULT_PAUSE_MS) return;
  try { await startDefault(g, key, uri); } catch (err) { console.error('Standard-Wiedergabe fehlgeschlagen:', err.message); }
}
async function startDefault(g, key, currentUri) {
  const title = entry(key).defaultFav;
  favCache.at = 0;
  const f = (await favorites(await topology())).find((x) => x.title === title);
  if (!f) throw Object.assign(new Error('Favorit nicht gefunden'), { status: 404 });
  const st = sources.get(key);
  // Läuft schon die Standard-Wiedergabe (wie gemerkt oder laut Favorit), einfach weiterlaufen lassen statt neu zu starten
  if (currentUri && (currentUri === f.uri || (st?.defaultUri && currentUri === st.defaultUri))) return false;
  if (st) { st.defaultAt = Date.now(); st.defaultUri = null; }
  await playFav(g, f);
  console.log(`Standard-Wiedergabe „${title}“ in „${g.members.map((m) => m.name).join(' + ')}“`);
  return true;
}

let lastLayout = null;
export async function pollSources() {
  const groups = await topology();
  // Gruppenänderungen ins Log schreiben, damit sich nachvollziehen lässt, wer (App, Sonos, Routine) gruppiert hat
  const layout = groups.map(nameKey).sort().join(' | ');
  if (lastLayout != null && layout !== lastLayout) console.log(`Gruppierung geändert: ${layout}`);
  lastLayout = layout;
  for (const g of groups) {
    const key = groupKey(g);
    let raw; try { raw = await readSource(g); } catch { continue; }
    const now = raw.state === 'PLAYING' ? sonos.classifySource(raw.uri) : null;
    let st = sources.get(key);
    if (!st) { sources.set(key, { type: now, now, title: raw.title, cand: 0, idleSince: null, playing: raw.state === 'PLAYING', leftAt: Date.now(), stopped: false }); continue; } // erste Messung = Ausgangszustand, nichts anwenden
    st.now = now; st.title = raw.title; st.uri = raw.uri; trackState(st, raw.state);
    await maybeStartDefault(g, key, st, raw.state, now, raw.uri);
    if (now == null) { st.idleSince ??= Date.now(); st.cand = 0; continue; }
    const changed = st.type !== now || (st.idleSince && Date.now() - st.idleSince > IDLE_MS);
    if (!changed) { st.idleSince = null; st.cand = 0; continue; }
    if (++st.cand < 2) continue; // 2 Messungen in Folge: kurzes Flackern beim Umschalten ignorieren
    st.type = now; st.idleSince = null; st.cand = 0;
    try { await autoApply(g, key, now); } catch (e) { console.error('Automatik fehlgeschlagen:', e.message); }
  }
}

async function findGroup(key) {
  const all = await topology();
  const g = all.find((x) => groupKey(x) === key);
  if (g) return g;
  for (const x of all) { // Lautsprecher innerhalb einer Gruppe einzeln ansprechen
    const m = x.members.length > 1 && x.members.find((y) => y.id === key);
    if (m) return { coordinator: m.id, members: [m], single: true };
  }
  const idle = inactiveGroups(all).find((x) => groupKey(x) === key);
  if (idle) return idle;
  throw Object.assign(new Error('Gruppe nicht gefunden (Gruppierung geändert?)'), { status: 404 });
}

const num = (v, lo, hi) => (v == null ? undefined : Math.min(hi, Math.max(lo, Math.round(Number(v)))));
const clean = (b) => ({ volume: num(b.volume, 0, 100), bass: num(b.bass, -10, 10), treble: num(b.treble, -10, 10), loudness: b.loudness == null ? undefined : !!b.loudness, sub: num(b.sub, -15, 15), rear: num(b.rear, -15, 15), rearMusic: num(b.rearMusic, -15, 15) });

const routes = {
  'GET /api/groups': async () => ({ mock: useMock, ...(await describe()) }),
  // Manuelle Einstellung (Slider) – hebt das aktive Preset auf
  'POST /api/apply': async (b) => {
    const g = await findGroup(b.key);
    await applySettings(g, clean(b));
    entry(b.key).active = null; await save();
    return { ok: true };
  },
  // Preset-Switch
  'POST /api/preset/apply': async (b) => {
    const e = entry(b.key); const p = e.presets.find((x) => x.id === b.presetId);
    if (!p) throw Object.assign(new Error('Preset nicht gefunden'), { status: 404 });
    await applySettings(await findGroup(b.key), clean(p));
    e.active = p.id; await save();
    return { ok: true };
  },
  // Bestehendes Preset mit den aktuellen Werten überschreiben (Name/ID bleiben)
  'POST /api/preset/update': async (b) => {
    const e = entry(b.key); const p = e.presets.find((x) => x.id === b.presetId);
    if (!p) throw Object.assign(new Error('Preset nicht gefunden'), { status: 404 });
    Object.assign(p, Object.fromEntries(Object.entries(clean(b)).filter(([, v]) => v !== undefined)));
    e.active = p.id; await save();
    return { ok: true, preset: p };
  },
  // Automatik: bei Quellenwechsel (tv/radio/spotify/linein) dieses Preset anwenden; presetId null = aus
  'POST /api/auto/set': async (b) => {
    if (!(b.source in AUTO_SOURCES)) throw Object.assign(new Error('Unbekannte Quelle'), { status: 400 });
    const e = entry(b.key);
    if (b.presetId != null && !e.presets.some((x) => x.id === b.presetId)) throw Object.assign(new Error('Preset nicht gefunden'), { status: 404 });
    e.auto ??= {};
    if (b.presetId == null) delete e.auto[b.source]; else e.auto[b.source] = b.presetId;
    await save();
    return { ok: true };
  },
  'POST /api/preset/save': async (b) => {
    const e = entry(b.key); const name = String(b.name ?? '').trim().slice(0, 24);
    if (!name) throw Object.assign(new Error('Name fehlt'), { status: 400 });
    const p = { id: Date.now().toString(36), name, ...Object.fromEntries(Object.entries(clean(b)).filter(([, v]) => v !== undefined)) };
    e.presets.push(p); e.active = p.id; await save();
    return { ok: true, preset: p };
  },
  // Standard-Wiedergabe der Gruppe (Titel eines Sonos-Favoriten; null = keine)
  'POST /api/default/set': async (b) => {
    const e = entry(b.key);
    if (b.title) e.defaultFav = String(b.title); else { delete e.defaultFav; delete e.playDefault; }
    if (b.playDefault != null && e.defaultFav) e.playDefault = !!b.playDefault;
    await save();
    return { ok: true };
  },
  'POST /api/default/play': async (b) => {
    const title = entry(b.key).defaultFav;
    if (!title) throw Object.assign(new Error('Keine Standard-Wiedergabe gewählt'), { status: 400 });
    const g = await findGroup(b.key);
    if (g.single) throw Object.assign(new Error('Nur für ganze Gruppen und einzelne Räume'), { status: 400 });
    await startDefault(g, b.key);
    return { ok: true };
  },
  // Play/Stop der Karte. Play startet die Standard-Wiedergabe, wenn die Gruppe gestoppt war (oder > 1 h pausierte); sonst setzt es einfach fort
  'POST /api/transport': async (b) => {
    if (b.action !== 'play' && b.action !== 'stop') throw Object.assign(new Error('Unbekannte Aktion'), { status: 400 });
    const g = await findGroup(b.key);
    if (g.single) throw Object.assign(new Error('Nur für ganze Gruppen und einzelne Räume'), { status: 400 });
    const st = sources.get(b.key);
    const set = (state) => { if (st) { st.state = state; st.hold = { state, until: Date.now() + 8000 }; } };
    if (b.action === 'stop') { await (useMock ? mock.transport(g, 'stop') : sonos.transport(g, 'stop')); set('STOPPED'); return { ok: true }; }
    const title = entry(b.key).defaultFav;
    const fresh = g.each || !st || st.stopped || Date.now() - st.leftAt > DEFAULT_PAUSE_MS;
    if (g.each && !title) throw Object.assign(new Error('Keine Standard-Wiedergabe gewählt'), { status: 400 });
    // Läuft der Standard schon (gleiche Quelle), startet startDefault nichts: dann genügt ein normales Play
    const started = title && fresh && st?.state !== 'PLAYING' && await startDefault(g, b.key, st?.uri);
    if (!started && !g.each) await (useMock ? mock.transport(g, 'play') : sonos.transport(g, 'play'));
    set('PLAYING');
    return { ok: true };
  },
  // Eigene Gruppe anlegen (ohne Sonos-Gruppierung): Lautsprecher-IDs + Name; Presets hängen am ID-Schlüssel
  'POST /api/group/create': async (b) => {
    const ids = [...new Set(Array.isArray(b.ids) ? b.ids : [])].sort();
    const name = String(b.name ?? '').trim().slice(0, 60);
    if (ids.length < 2) throw Object.assign(new Error('Mindestens zwei Lautsprecher wählen'), { status: 400 });
    const known = new Set((await topology()).flatMap((g) => g.members.map((m) => m.id)));
    if (!ids.every((id) => known.has(id))) throw Object.assign(new Error('Unbekannter Lautsprecher'), { status: 400 });
    const e = entry(ids.join('+')); if (name) e.name = name; await save();
    return { ok: true, key: ids.join('+') };
  },
  // Eigene Gruppe vergessen (samt Presets); die Sonos-Gruppierung selbst bleibt unberührt
  'POST /api/group/delete': async (b) => {
    if (!String(b.key).includes('+') || !store[b.key]) throw Object.assign(new Error('Gruppe nicht gefunden (Gruppierung geändert?)'), { status: 404 });
    delete store[b.key]; await save();
    return { ok: true };
  },
  'POST /api/preset/delete': async (b) => {
    const e = entry(b.key); e.presets = e.presets.filter((x) => x.id !== b.presetId);
    for (const [s, id] of Object.entries(e.auto ?? {})) if (id === b.presetId) delete e.auto[s];
    if (e.active === b.presetId) e.active = null; await save();
    return { ok: true };
  },
};

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' };
export const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  const handler = routes[`${req.method} ${url.pathname}`];
  if (handler) {
    try {
      let body = {};
      if (req.method === 'POST') { let raw = ''; for await (const c of req) raw += c; body = raw ? JSON.parse(raw) : {}; }
      return send(200, await handler(body));
    } catch (e) { return send(e.status ?? 502, { error: e.message }); }
  }
  if (req.method !== 'GET') return send(405, { error: 'Method not allowed' });
  const file = path.join(dir, 'public', url.pathname === '/' ? 'index.html' : url.pathname);
  if (!file.startsWith(path.join(dir, 'public'))) return send(403, { error: 'Forbidden' });
  try { const data = await fs.readFile(file); res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream' }); res.end(data); }
  catch { send(404, { error: 'Not found' }); }
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  server.listen(PORT, '0.0.0.0', () => console.log(`Sonossounds läuft auf http://localhost:${PORT}${useMock ? '  (Demo-Modus, simulierte Lautsprecher)' : ''}`));
  let polling = false;
  setInterval(async () => { if (polling) return; polling = true; try { await pollSources(); } catch {} finally { polling = false; } }, 2000);
}
