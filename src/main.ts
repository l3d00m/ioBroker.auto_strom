import * as utils from '@iobroker/adapter-core';
import { setTimeout as pause } from 'timers/promises';
import { geraetename, Namensquelle, uebersicht, Uebersichtszeile } from './anzeige';
import { Datenwaechter, holeEvccState, Messwerte, parseEvccState } from './evcc';
import { Lernergebnis, SCHNELL_NACHHER_MS, SCHNELL_VORHER_MS } from './Leistungslerner';
import { parseAdresse, Schnellzaehler } from './Schnellzaehler';
import { Aktion, Geraet, GeraetStatus, Gespeichert, Steuerung } from './Steuerung';

const INTERVALL_MS = 20_000; // evcc misst selbst nur alle paar Sekunden neu
const MIN_MINDESTZEIT_S = 120;

function zahl(wert: unknown, standard: number): number {
    const n = parseFloat(String(wert));
    return Number.isFinite(n) ? n : standard;
}

function istAn(wert: unknown): boolean {
    return wert === true || wert === 1 || wert === '1' || wert === 'true' || wert === 'ON';
}

interface Ablesung {
    wert: unknown;
    /** null, wenn das Gerät keinen solchen Zustand hat */
    alive: boolean | null;
    ack: boolean;
}

class AutoStrom extends utils.Adapter {
    private geraete: Geraet[] = [];
    private steuerung!: Steuerung;
    private readonly waechter = new Datenwaechter();
    private timer: ReturnType<typeof setTimeout> | undefined;
    private beendet = false;
    private testlauf = true;
    /** Fehlende Pflichtangabe, dann wird nicht geregelt */
    private konfigFehler = '';
    private schnellzaehler: Schnellzaehler | undefined;
    /** Zuletzt geschriebene Texte */
    private readonly zustaende: Record<string, string> = {};

    public constructor(options: Partial<utils.AdapterOptions> = {}) {
        super({ ...options, name: 'auto_strom' });
        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    private async onReady(): Promise<void> {
        this.geraete = this.leseGeraete();
        // Fehlt die Einstellung (Update von Version 2), gilt immer Testlauf
        this.testlauf = this.config.testlauf !== false;

        await this.erstelleObjekte();
        await this.uebernimmNamen();
        const gespeichert = await this.ladeGespeichert();
        if (this.testlauf && gespeichert && Object.keys(gespeichert.eigene || {}).length) {
            this.log.warn('Testlauf: zuvor eingeschaltete Geräte werden nicht geschaltet, bitte selbst prüfen');
        }
        this.steuerung = new Steuerung(
            this.geraete,
            {
                testlauf: this.testlauf,
                startSoc: zahl(this.config.start_soc, 90),
                testSoc: zahl(this.config.test_soc, 97),
                minPv: zahl(this.config.min_pv, 500),
                reserve: zahl(this.config.reserve, 100),
                kp: zahl(this.config.kp, 0.2),
                ki: zahl(this.config.ki, 0.01),
            },
            this.testlauf ? null : gespeichert,
        );

        this.log.info(
            `${this.geraete.length} aktive Geräte, ${this.testlauf ? 'TESTLAUF (es wird nichts geschaltet)' : 'Regelung aktiv'}`,
        );
        if (!this.config.evcc_url) this.konfigFehler = 'Keine evcc-Adresse eingestellt';
        else if (!this.config.hauszaehler) this.konfigFehler = 'Kein Zähler für den Hausverbrauch eingestellt';
        if (this.konfigFehler) this.log.error(this.konfigFehler + ', Regelung inaktiv');
        else await this.starteHauszaehler();
        await this.schleife();
    }

    /** Traegt die Namen aus ioBroker in die Einstellungen ein. Nur bei Aenderungen, denn das startet den Adapter neu. */
    private async uebernimmNamen(): Promise<void> {
        const devices = this.config.devices || [];
        const namen = await Promise.all(devices.map((d) => this.leseNamen(d.id)));
        if (devices.every((d, i) => d.name === namen[i])) return;
        this.config.devices = devices.map((d, i) => ({ ...d, name: namen[i] }));
        await this.extendForeignObjectAsync(`system.adapter.${this.namespace}`, {
            native: { devices: this.config.devices },
        });
    }

    private async leseNamen(id: string): Promise<string> {
        const teile = id.split('.');
        // Datenpunkt und die Ebenen darueber, ohne "adapter.0"
        const ids = teile.map((_, i) => teile.slice(0, teile.length - i).join('.')).slice(0, -2);
        const objekte = await Promise.all(
            ids.map(async (i): Promise<Namensquelle | null> => {
                const o = await this.getForeignObjectAsync(i).catch(() => null);
                return o ? { type: o.type, name: o.common.name } : null;
            }),
        );
        return geraetename(id, objekte);
    }

    private anzeigename(id: string): string {
        return this.config.devices.find((d) => d.id === id)?.name || id;
    }

    private async starteHauszaehler(): Promise<void> {
        const wert = await this.getForeignStateAsync(this.config.hauszaehler);
        if (typeof wert?.val !== 'number') {
            this.log.warn('Der Zähler für den Hausverbrauch liefert keine Zahl, Leistungen werden nicht gelernt');
        }
        await this.subscribeForeignStatesAsync(this.config.hauszaehler);
        if (this.config.zaehler_adresse && !parseAdresse(this.config.zaehler_adresse)) {
            this.log.warn('Adresse des Zählers ungültig, es wird ohne schnelle Messung gelernt');
        }
    }

    private leseGeraete(): Geraet[] {
        const geraete: Geraet[] = [];
        for (const [platz, d] of (this.config.devices || []).entries()) {
            if (!d.aktiv) continue;
            const verbrauch = zahl(d.verbrauch, 0);
            if (d.erzeuger) {
                this.log.warn(`${d.id}: Erzeuger werden nicht mehr geschaltet, ignoriert`);
                continue;
            }
            if (verbrauch <= 0) {
                this.log.error(`${d.id}: ungültiger Verbrauch, ignoriert`);
                continue;
            }
            geraete.push({
                id: d.id,
                priority: platz,
                verbrauch,
                analog: !!d.analog,
                min: d.analog ? zahl(d.analog_min, 0) : 0,
                max: d.analog ? zahl(d.analog_max, 100) : 100,
                mindestzeitMs: Math.max(zahl(d.delay, 0), MIN_MINDESTZEIT_S) * 1000,
                maxLaufzeitMs: zahl(d.max_laufzeit, 0) * 60_000,
            });
        }
        return geraete;
    }

    private async erstelleObjekte(): Promise<void> {
        const zustand = (id: string, common: Partial<ioBroker.StateCommon>): Promise<unknown> =>
            this.setObjectNotExistsAsync(id, {
                type: 'state',
                common: { name: id, type: 'number', role: 'value', read: true, write: false, ...common },
                native: {},
            });

        await zustand('USED_POWER', { name: 'Von diesem Adapter genutzte Leistung (Schätzung)', unit: 'kW' });
        await zustand('USED_POWER_W', { name: 'Genutzte Leistung für evcc (aux-Zähler)', unit: 'W' });
        await zustand('BUDGET', { name: 'Ausgang des PI-Reglers', unit: 'W' });
        await zustand('STATUS', { name: 'Status der Regelung', type: 'string', role: 'text' });
        await zustand('UEBERSICHT', { name: 'Alle Geräte in Schaltreihenfolge', type: 'string', role: 'html' });
        await zustand('GESPEICHERT', { name: 'Interner Zustand', type: 'string', role: 'json' });

        for (const d of this.config.devices || []) {
            await zustand(d.id + '_ZUSTAND', { name: 'Zustand von ' + d.id, type: 'string', role: 'text' });
        }
        for (const g of this.geraete) {
            await zustand(g.id + '_AUTO', {
                name: 'Automatik für ' + g.id,
                type: 'boolean',
                role: 'switch',
                write: true,
                def: true,
            });
            this.subscribeStates(g.id + '_AUTO');
        }
    }

    private async ladeGespeichert(): Promise<Gespeichert | null> {
        try {
            const state = await this.getStateAsync('GESPEICHERT');
            return state?.val ? (JSON.parse(String(state.val)) as Gespeichert) : null;
        } catch (err) {
            this.log.warn('Gespeicherter Zustand nicht lesbar: ' + String(err));
            return null;
        }
    }

    private async onStateChange(id: string, state: ioBroker.State | null | undefined): Promise<void> {
        if (id === this.config.hauszaehler) {
            if (typeof state?.val === 'number') this.steuerung?.hausverbrauch(state.ts, state.val);
            return;
        }
        // Eingaben des Benutzers bestaetigen
        if (state && !state.ack) await this.setForeignStateAsync(id, state.val, true);
    }

    private async schleife(): Promise<void> {
        if (this.beendet) return;
        try {
            await this.regle();
        } catch (err) {
            this.log.error('Fehler in der Regelung: ' + String(err));
        }
        if (!this.beendet) this.timer = setTimeout(() => this.schleife(), INTERVALL_MS);
    }

    private async regle(): Promise<void> {
        let mess: Messwerte | null = null;
        if (!this.konfigFehler) {
            try {
                mess = parseEvccState(await holeEvccState(this.config.evcc_url));
                if (!mess) this.log.debug('evcc-Daten unvollständig');
            } catch (err) {
                this.log.debug('evcc nicht erreichbar: ' + String(err));
            }
        }

        // Erst nach evcc lesen, damit beides gleich alt ist
        const ablesungen = await this.leseAlle();
        await this.schreibeZustandsspalte(ablesungen);
        const urteil = this.waechter.pruefe(mess, Date.now());
        if (urteil !== 'warten') {
            const status = await this.leseStatus(ablesungen);
            if (this.beendet) return;
            const aktionen = this.steuerung.tick(Date.now(), urteil === 'ok' ? mess : null, status);
            this.meldeLernergebnis(this.steuerung.lernergebnis);
            for (const a of aktionen) {
                if (this.beendet) return; // sonst ginge nach dem Beenden noch etwas an
                // Gemessen wird nur, wenn es der einzige Schaltvorgang ist
                if (this.steuerung.misst === a.id) await this.schalteUndMiss(a);
                else await this.schalte(a);
            }
        }
        // onUnload hat den Endzustand schon geschrieben
        if (!this.beendet) await this.schreibeZustaende();
    }

    /** Liest den Zaehler rund um den Schaltbefehl schnell aus. Klappt das nicht, wird ganz normal geschaltet. */
    private async schalteUndMiss(a: Aktion): Promise<void> {
        const ziel = parseAdresse(this.config.zaehler_adresse || '');
        if (!ziel) return this.schalte(a);

        const zaehler = new Schnellzaehler(ziel, zahl(this.config.zaehler_id, 1));
        this.schnellzaehler = zaehler;
        try {
            await zaehler.start();
            await pause(SCHNELL_VORHER_MS);
        } catch (err) {
            this.log.debug('Zähler nicht direkt lesbar: ' + String(err));
        }
        if (this.beendet) return; // onUnload schaltet aus, was noch an ist
        const befehl = Date.now();
        await this.schalte(a);

        // Im Hintergrund fertig messen, die Regelung laeuft weiter
        void pause(SCHNELL_NACHHER_MS).then(() => {
            zaehler.stopp();
            if (!this.beendet) this.meldeLernergebnis(this.steuerung.schnellmessung(zaehler.werte, befehl));
        });
    }

    private meldeLernergebnis(e: Lernergebnis | null): void {
        if (!e) return;
        this.log.info(`${this.anzeigename(e.id)}: ${e.watt ? `${e.watt} W gemessen` : 'zieht gerade keinen Strom'}`);
    }

    /** Liest alle eingetragenen Geräte, auch die inaktiven für die Zustandsspalte */
    private async leseAlle(): Promise<Record<string, Ablesung>> {
        const ids = (this.config.devices || []).map((d) => d.id);
        return Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await this.leseGeraet(id)] as const)));
    }

    private async leseGeraet(id: string): Promise<Ablesung> {
        try {
            const [state, alive] = await Promise.all([
                this.getForeignStateAsync(id),
                this.getForeignStateAsync(id.substring(0, id.lastIndexOf('.') + 1) + 'alive'),
            ]);
            return { wert: state?.val, alive: alive ? !!alive.val : null, ack: !!state?.ack };
        } catch (err) {
            this.log.debug(`${id} nicht lesbar: ${String(err)}`);
            return { wert: undefined, alive: null, ack: false };
        }
    }

    private async leseStatus(ablesungen: Record<string, Ablesung>): Promise<Record<string, GeraetStatus>> {
        const eintraege = this.geraete.map(async (g) => {
            const { wert, alive, ack } = ablesungen[g.id];
            const auto = await this.getStateAsync(g.id + '_AUTO');
            const status: GeraetStatus = {
                verfuegbar: alive !== false && wert !== undefined && wert !== null,
                auto: !auto || auto.val === null || !!auto.val,
                wert: g.analog ? zahl(wert, 0) : istAn(wert) ? 100 : 0,
                bestaetigt: ack,
            };
            return [g.id, status] as const;
        });
        return Object.fromEntries(await Promise.all(eintraege));
    }

    /** Zustand aller eingetragenen Geräte für der Einstellungsseite */
    private async schreibeZustandsspalte(ablesungen: Record<string, Ablesung>): Promise<void> {
        const zeilen: Uebersichtszeile[] = [];
        for (const d of this.config.devices || []) {
            const { wert, alive } = ablesungen[d.id];
            let text = 'online';
            if (wert === undefined || wert === null) text = 'nicht gefunden';
            else if (alive === false) text = 'OFFLINE';
            else if (alive === null) text = 'unbekannt';
            if (alive !== false && (d.analog ? zahl(wert, 0) > 0 : istAn(wert))) text += ', an';
            const watt = this.steuerung.gemessen(d.id);
            if (watt !== null) text += `, ${watt} W gemessen`;
            await this.schreibeWennNeu(d.id + '_ZUSTAND', text);
            zeilen.push({ name: this.anzeigename(d.id), aktiv: !!d.aktiv, watt: zahl(d.verbrauch, 0), zustand: text });
        }
        await this.schreibeWennNeu('UEBERSICHT', uebersicht(zeilen));
    }

    private async schreibeWennNeu(id: string, text: string): Promise<void> {
        if (this.zustaende[id] === text) return;
        this.zustaende[id] = text;
        await this.setStateAsync(id, text, true);
    }

    private async schalte({ id, wert, grund }: Aktion): Promise<void> {
        const g = this.geraete.find((x) => x.id === id)!;
        const text = g.analog ? `${wert} %` : wert ? 'EIN' : 'AUS';
        const meldung = `${this.testlauf ? '[Testlauf] ' : ''}${this.anzeigename(id)} -> ${text} (${grund})`;
        // Analoge Nachregelung wuerde das Log fluten
        if (g.analog && wert > 0 && !this.testlauf) this.log.debug(meldung);
        else this.log.info(meldung);
        if (this.testlauf) return;

        try {
            await this.setForeignStateAsync(id, g.analog ? wert : wert > 0);
        } catch (err) {
            // Die uebrigen Geraete muessen trotzdem geschaltet werden
            this.log.error(`${this.anzeigename(id)} lässt sich nicht schalten: ${String(err)}`);
            this.steuerung.fehlgeschlagen(Date.now(), id);
        }
    }

    private async schreibeZustaende(): Promise<void> {
        const leistung = this.testlauf ? 0 : Math.round(this.steuerung.gemeldeteLeistung());
        await this.setStateAsync('USED_POWER', Math.round(leistung / 100) / 10, true);
        // Laeuft ab, falls der Adapter abstuerzt: evcc darf dann nicht weiter mit dieser Leistung rechnen
        await this.setStateAsync('USED_POWER_W', { val: leistung, ack: true, expire: 120 });
        await this.setStateAsync('BUDGET', this.steuerung.budget, true);
        await this.schreibeWennNeu('STATUS', this.konfigFehler || this.steuerung.status);
        if (!this.testlauf) await this.setStateAsync('GESPEICHERT', JSON.stringify(this.steuerung.speichern()), true);
    }

    private async onUnload(callback: () => void): Promise<void> {
        this.beendet = true;
        if (this.timer) clearTimeout(this.timer);
        this.schnellzaehler?.stopp();
        try {
            if (this.steuerung && !this.testlauf) {
                // Ohne Regelung darf nichts weiterlaufen, was wir eingeschaltet haben
                const aus = this.steuerung.beende(Date.now(), await this.leseStatus(await this.leseAlle()));
                for (const id of aus) await this.schalte({ id, wert: 0, grund: 'Adapter wird beendet' });
                await this.setStateAsync('GESPEICHERT', JSON.stringify(this.steuerung.speichern()), true);
                await this.setStateAsync('USED_POWER_W', 0, true);
            }
        } catch (err) {
            this.log.error('Fehler beim Beenden: ' + String(err));
        } finally {
            callback();
        }
    }
}

if (require.main !== module) {
    // Export the constructor in compact mode
    module.exports = (options: Partial<utils.AdapterOptions> | undefined) => new AutoStrom(options);
} else {
    // otherwise start the instance directly
    (() => new AutoStrom())();
}
