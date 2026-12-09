// auto_strom Messlogger fuer den ioBroker JavaScript-Adapter.
// Zeichnet jede Aenderung der relevanten Datenpunkte und die Logs von auto_strom als CSV auf
// und beendet sich nach DAUER_MIN Minuten selbst.

const fs = require('fs');
const path = require('path');

const DAUER_MIN = 60;
const ORDNER = '/opt/iobroker/log';
const INSTANZ = 'auto_strom.0';
const NOTIZ_ID = '0_userdata.0.auto_strom_notiz';

// Hier ergaenzen: Ist-Leistung jedes Wechselrichters, ggf. dessen Limit-Datenpunkt,
// den Rohwert des Stromzaehlers und die Ist-Leistung des Heizstabs, falls vorhanden.
const EXTRA_IDS = [
    // 'opendtu.0.112233445566.power',
    // 'smartmeter.0.1-0:16_7_0__255.value',
];

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const datei = path.join(ORDNER, `auto_strom_${stamp}.csv`);
const metaDatei = path.join(ORDNER, `auto_strom_${stamp}.meta.json`);
let puffer = [];
let anzahl = 0;
let flushTimer = null;

function feld(v) {
    if (v === null || v === undefined) return '';
    const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function zeile(ts, typ, id, wert, ack, von) {
    puffer.push([ts, new Date(ts).toISOString(), typ, id, wert, ack, von].map(feld).join(',') + '\n');
    anzahl++;
}

function flush() {
    if (!puffer.length) return;
    fs.appendFileSync(datei, puffer.join(''));
    puffer = [];
}

function onStateEvent(obj) {
    const s = obj.state || {};
    zeile(s.ts || Date.now(), obj.id === NOTIZ_ID ? 'notiz' : 'state', obj.id, s.val, s.ack, s.from);
}

async function start() {
    const instanz = await getObjectAsync('system.adapter.' + INSTANZ);
    const config = (instanz && instanz.native) || {};
    const geraete = config.devices || [];
    if (!geraete.length) log(`Keine Geraete in der Konfiguration von ${INSTANZ} gefunden`, 'warn');

    const fremdIds = new Set(EXTRA_IDS);
    for (const g of geraete) {
        fremdIds.add(g.id);
        fremdIds.add(g.id.substring(0, g.id.lastIndexOf('.') + 1) + 'alive');
    }
    const eigenPrefix = INSTANZ + '.';
    const fremd = [...fremdIds].filter((id) => !id.startsWith(eigenPrefix));
    const eigene = [];
    $(`state[id=${eigenPrefix}*]`).each((id) => eigene.push(id));

    await createStateAsync(NOTIZ_ID, '', { name: 'Notiz fuer auto_strom Messlog', type: 'string', read: true, write: true });

    fs.mkdirSync(ORDNER, { recursive: true });
    fs.writeFileSync(
        metaDatei,
        JSON.stringify({ start: new Date().toISOString(), dauer_min: DAUER_MIN, config, extra_ids: EXTRA_IDS }, null, 2),
    );
    fs.writeFileSync(datei, 'ts_ms,zeit_utc,typ,id,wert,ack,von\n');

    for (const id of [...fremd, ...eigene]) {
        const s = await getStateAsync(id);
        if (s) zeile(s.ts || Date.now(), 'start', id, s.val, s.ack, s.from);
        else if (!id.endsWith('.alive')) log('Datenpunkt fehlt oder ist leer: ' + id, 'warn');
    }

    on({ id: fremd, change: 'any' }, onStateEvent);
    on({ id: new RegExp('^' + eigenPrefix.replace(/\./g, '\\.')), change: 'any' }, onStateEvent);
    on({ id: NOTIZ_ID, change: 'any' }, onStateEvent);
    onLog('*', (msg) => {
        if (msg.from === INSTANZ) zeile(msg.ts || Date.now(), 'log_' + msg.severity, '', msg.message, '', msg.from);
    });

    flushTimer = setInterval(flush, 2000);
    setTimeout(() => stopScript(''), DAUER_MIN * 60 * 1000);
    log(`Messlog laeuft ${DAUER_MIN} min, ${fremd.length + eigene.length} Datenpunkte -> ${datei}`);
}

onStop(() => {
    if (flushTimer) clearInterval(flushTimer);
    flush();
    log(`Messlog beendet: ${anzahl} Zeilen in ${datei}`);
}, 2000);

start().catch((e) => log('Messlog Fehler: ' + (e && e.stack ? e.stack : e), 'error'));
