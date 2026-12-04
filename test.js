import assert from 'node:assert/strict';
import { parseTopology, classifySource } from './sonos.js';

const sample = `&lt;ZoneGroupState&gt;&lt;ZoneGroups&gt;&lt;ZoneGroup Coordinator="RINCON_1" ID="RINCON_1:5"&gt;&lt;ZoneGroupMember UUID="RINCON_1" Location="http://192.168.1.10:1400/xml/device_description.xml" ZoneName="Wohnzimmer" /&gt;&lt;ZoneGroupMember UUID="RINCON_S" Location="http://192.168.1.11:1400/xml/device_description.xml" ZoneName="Wohnzimmer" Invisible="1" /&gt;&lt;ZoneGroupMember UUID="RINCON_2" Location="http://192.168.1.12:1400/xml/device_description.xml" ZoneName="K&amp;uuml;che" /&gt;&lt;/ZoneGroup&gt;&lt;/ZoneGroups&gt;&lt;/ZoneGroupState&gt;`;
const g = parseTopology(sample);
assert.equal(g.length, 1);
assert.equal(g[0].members.length, 2, 'unsichtbare Mitglieder werden ignoriert');
assert.equal(g[0].members[1].ip, '192.168.1.12');
const withSub = parseTopology(`&lt;ZoneGroupState&gt;&lt;ZoneGroups&gt;&lt;ZoneGroup Coordinator="RINCON_1" ID="RINCON_1:5"&gt;&lt;ZoneGroupMember UUID="RINCON_1" Location="http://192.168.1.10:1400/xml/device_description.xml" ZoneName="TV" HTSatChanMapSet="RINCON_1:LF,RF;RINCON_S:SW"&gt;&lt;Satellite UUID="RINCON_S" Location="http://192.168.1.11:1400/xml/device_description.xml" ZoneName="Sub" Invisible="1" /&gt;&lt;/ZoneGroupMember&gt;&lt;/ZoneGroup&gt;&lt;/ZoneGroups&gt;&lt;/ZoneGroupState&gt;`);
assert.equal(withSub[0].members[0].hasSub, true, 'Sub im Verbund erkannt');
const withRears = parseTopology(`&lt;ZoneGroupState&gt;&lt;ZoneGroups&gt;&lt;ZoneGroup Coordinator="RINCON_1" ID="RINCON_1:5"&gt;&lt;ZoneGroupMember UUID="RINCON_1" Location="http://192.168.1.10:1400/xml/device_description.xml" ZoneName="TV" HTSatChanMapSet="RINCON_1:LF,RF;RINCON_R:LR,LTR;RINCON_Q:RR,RTR"&gt;&lt;/ZoneGroupMember&gt;&lt;/ZoneGroup&gt;&lt;/ZoneGroups&gt;&lt;/ZoneGroupState&gt;`);
assert.equal(withRears[0].members[0].hasRears, true, 'Rears im Verbund erkannt'); assert.equal(withRears[0].members[0].rears, 2, 'zwei Rear-Lautsprecher gezählt'); assert.equal(withSub[0].members[0].rears, 0); assert.equal(withSub[0].members[0].hasRears, false); assert.equal(g[0].members[0].hasSub, false);
assert.deepEqual(['x-sonos-htastream:R:spdif', 'x-sonos-spotify:abc', 'x-rincon-stream:R', 'x-sonosapi-stream:s1?sid=3', 'x-file-cifs://a', ''].map(classifySource), ['tv', 'spotify', 'linein', 'radio', 'other', null]);
console.log('parseTopology ok');

process.env.SONOS_MOCK = '1'; process.env.SONOS_DATA = '/tmp/sonos-test-presets.json';
await (await import('node:fs/promises')).rm(process.env.SONOS_DATA, { force: true }); // frischer Zustand pro Lauf
await (await import('node:fs/promises')).writeFile(process.env.SONOS_DATA, JSON.stringify({ 'Küche': { presets: [{ id: 'alt', name: 'Alt', volume: 1 }], active: 'alt' } })); // alter Stand: Presets unter Raumname
 process.env.PORT = '0';
const { server, pollSources } = await import('./server.js');
const { mock } = await import('./mock.js');
await new Promise((r) => server.listen(0, r));
const base = `http://localhost:${server.address().port}`;
const api = (p, b) => fetch(base + p, b && { method: 'POST', body: JSON.stringify(b) }).then((r) => r.json());
let favs; let { groups } = await api('/api/groups');
assert.equal(groups.length, 5, '3 Gruppen + 2 Lautsprecher der Gruppe einzeln'); assert.deepEqual(groups.slice(3).map((g) => [g.key, g.name, g.member]), [['RINCON_A', 'Wohnzimmer', true], ['RINCON_B', 'Küche', true]]);
const key = groups[0].key;
const migriert = groups.find((g) => g.key === 'RINCON_B' && g.member);
assert.deepEqual(groups.find((g) => g.key === 'RINCON_A' && g.member).setup, { sub: true, rears: 2 }, 'Sub und Rears als Etikett'); assert.equal(migriert.setup, undefined);
assert.equal(migriert.active, 'alt', 'unter Raumname gespeicherte Presets wandern auf die ID'); assert.equal(migriert.presets[0].name, 'Alt');
await api('/api/preset/apply', { key, presetId: 'bass' });
({ groups } = await api('/api/groups'));
assert.equal(groups[0].current.bass, 6); assert.equal(groups[0].active, 'bass');
assert.equal(groups[1].current.bass, 0, 'andere Gruppe unverändert');
await api('/api/apply', { key, volume: 10 });
({ groups } = await api('/api/groups'));
assert.equal(groups[0].active, null);
await api('/api/preset/update', { key, presetId: 'bass', volume: 22, bass: 3 });
await api('/api/preset/apply', { key, presetId: 'bass' });
({ groups } = await api('/api/groups'));
assert.equal(groups[0].current.bass, 3, 'Preset wurde überschrieben'); assert.equal(groups[0].presets.find((x) => x.id === 'bass').volume, 22);
assert.equal(groups[0].current.sub, 0, 'Sub wird gelesen'); assert.equal(groups[2].current.sub, undefined, 'Gruppe ohne Sub hat keinen Sub-Wert');
await api('/api/preset/update', { key, presetId: 'bass', volume: 22, bass: 3, sub: 7, rear: 4, rearMusic: -2 });
await api('/api/preset/apply', { key, presetId: 'bass' });
({ groups } = await api('/api/groups'));
assert.equal(groups[0].current.sub, 7, 'Sub-Pegel wird mit dem Preset gesetzt');
assert.equal(groups[0].current.rear, 4, 'Rear-Pegel (TV) wird mit dem Preset gesetzt'); assert.equal(groups[0].current.rearMusic, -2, 'Rear-Pegel (Musik) wird gesetzt'); assert.equal(groups[2].current.rear, undefined, 'Gruppe ohne Rears hat keinen Rear-Wert');
await api('/api/default/set', { key, title: 'Klassik Radio' });
await api('/api/default/play', { key });
({ groups, favorites: favs } = await api('/api/groups'));
assert.equal(groups[0].defaultFav, 'Klassik Radio', 'Standard-Wiedergabe wird gespeichert'); assert.ok(favs.includes('Deutschlandfunk'), 'Favoriten werden geliefert');
await api('/api/apply', { key: 'RINCON_B', volume: 5 });
({ groups } = await api('/api/groups'));
assert.equal(groups.find((g) => g.key === 'RINCON_B' && g.member).current.volume, 5, 'Einzel-Lautsprecher in der Gruppe: eigene Lautstärke');
assert.notEqual(groups.find((g) => g.key === 'RINCON_A' && g.member).current.volume, 5, 'Partner in der Gruppe unverändert');
// Quellen-Automatik: TV -> Preset „bass“ (Gruppe 0 = RINCON_A)
const poll = async (n = 1) => { for (let i = 0; i < n; i++) await pollSources(); };
await api('/api/preset/apply', { key, presetId: 'normal' });
await api('/api/auto/set', { key, source: 'tv', presetId: 'bass' });
await api('/api/auto/set', { key: 'RINCON_B', source: 'tv', presetId: 'alt' }); // Küche einzeln: bei TV „Alt“ (Lautstärke 1)
mock.setSource('RINCON_A', 'x-rincon-stream:RINCON_A'); await poll(3);                // Ausgangszustand: Line-in, keine Automatik hinterlegt
({ groups } = await api('/api/groups')); assert.equal(groups[0].active, 'normal'); assert.equal(groups[0].source.type, 'linein');
mock.setSource('RINCON_A', 'x-sonos-htastream:RINCON_A:spdif'); await poll(1);       // 1 Messung = Flackern, noch nichts
({ groups } = await api('/api/groups')); assert.equal(groups[0].active, 'normal', 'erst nach 2 Messungen');
await poll(1);
({ groups } = await api('/api/groups')); assert.equal(groups[0].active, 'bass', 'TV löst Preset aus'); assert.equal(groups[0].source.type, 'tv');
assert.equal(groups.find((g) => g.key === 'RINCON_B' && g.member).current.volume, 1, 'Raum-Automatik überschreibt Gruppe nur für diesen Raum');
assert.equal(groups.find((g) => g.key === 'RINCON_A' && g.member).current.volume, 22, 'anderer Raum bleibt beim Gruppen-Preset');
await api('/api/apply', { key, volume: 5 }); await poll(3);
({ groups } = await api('/api/groups')); assert.equal(groups[0].current.volume, 5, 'kein erneutes Anwenden ohne Wechsel');
assert.equal((await api('/api/auto/set', { key, source: 'xyz', presetId: null })).error, 'Unbekannte Quelle');
await api('/api/preset/delete', { key, presetId: 'bass' });
({ groups } = await api('/api/groups')); assert.deepEqual(groups[0].auto, {}, 'Automatik-Eintrag verschwindet mit dem Preset');
// „Beim Play Standard starten“: nur nach Stopp (oder 1 h Pause), nicht nach kurzer Pause
await api('/api/default/set', { key, title: 'Klassik Radio', playDefault: true });
mock.played.length = 0; const U = 'x-sonosapi-stream:s1234?sid=254';
mock.setSource('RINCON_A', U, 'PLAYING'); await poll(1);
mock.setSource('RINCON_A', U, 'PAUSED_PLAYBACK'); await poll(1); mock.setSource('RINCON_A', U, 'PLAYING'); await poll(1);
assert.equal(mock.played.length, 0, 'kurze Pause: weiter wie zuvor');
mock.setSource('RINCON_A', U, 'STOPPED'); await poll(1); mock.setSource('RINCON_A', U, 'PLAYING'); await poll(2);
assert.deepEqual(mock.played, [['RINCON_A', 'Klassik Radio']], 'nach Stopp startet die Standard-Wiedergabe genau einmal');
// Läuft nach dem Stopp schon die Standard-Wiedergabe (gleiche URI), wird sie nicht neu gestartet
const realNow = Date.now; Date.now = () => realNow() + 60_000; // 20-s-Schutz gegen Doppelstart überspringen
mock.setSource('RINCON_A', 'x-rincon-mp3radio://other', 'STOPPED'); await poll(1); mock.played.length = 0;
mock.setSource('RINCON_A', 'x-rincon-mp3radio://other', 'PLAYING'); await poll(2);
assert.equal(mock.played.length, 1, 'andere Quelle nach Stopp: Standard startet (Gegenprobe)');
Date.now = () => realNow() + 120_000;
mock.setSource('RINCON_A', 'x-rincon-mp3radio://klassik', 'STOPPED'); await poll(1); mock.played.length = 0;
mock.setSource('RINCON_A', 'x-rincon-mp3radio://klassik', 'PLAYING'); await poll(2);
assert.equal(mock.played.length, 0, 'gleiche Quelle wie der Standard: kein Neustart');
Date.now = () => realNow() + 180_000;
mock.setSource('RINCON_A', 'x-sonos-htastream:RINCON_A:spdif', 'STOPPED'); await poll(1); mock.played.length = 0;
mock.setSource('RINCON_A', 'x-sonos-htastream:RINCON_A:spdif', 'PLAYING'); await poll(2);
assert.equal(mock.played.length, 0, 'TV-Ton startet keine Standard-Wiedergabe'); Date.now = realNow;
// Play/Stop-Buttons
mock.played.length = 0; Date.now = () => realNow() + 300_000;
await api('/api/transport', { key, action: 'stop' }); ({ groups } = await api('/api/groups'));
assert.equal(groups[0].playState, 'stopped', 'Stop wird angezeigt');
await api('/api/transport', { key, action: 'play' }); ({ groups } = await api('/api/groups'));
assert.equal(groups[0].playState, 'playing', 'Play wird angezeigt'); assert.equal(mock.played.length, 1, 'Play nach Stopp startet den Standard');
Date.now = realNow;
console.log('API ok'); server.close();
