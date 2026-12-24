import * as utils from '@iobroker/adapter-core';
import { Datenwaechter, holeEvccState, Messwerte, parseEvccState } from './evcc';
import { Geraet, GeraetStatus, Gespeichert, Steuerung } from './Steuerung';

const INTERVALL_MS = 20_000; // evcc misst selbst nur alle paar Sekunden neu
const FREIGABE_MAX_MS = 12 * 3600_000;
const MIN_MINDESTZEIT_S = 120;

function zahl(wert: unknown, standard: number): number {
    const n = parseFloat(String(wert));
    return Number.isFinite(n) ? n : standard;
}

function istAn(wert: unknown): boolean {
    return wert === true || wert === 1 || wert === '1' || wert === 'true' || wert === 'ON';
}

class AutoStrom extends utils.Adapter {
    private geraete: Geraet[] = [];
    private steuerung!: Steuerung;
    private readonly waechter = new Datenwaechter();
    private timer: ReturnType<typeof setTimeout> | undefined;
    private beendet = false;
    private testlauf = true;
    private letzterStatus = '';
    private letzteGeraeteliste = '';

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
        if (!this.config.evcc_url) {
            this.log.error('Keine evcc-Adresse eingestellt, Regelung inaktiv');
        }
        await this.schleife();
    }

    private leseGeraete(): Geraet[] {
        const geraete: Geraet[] = [];
        for (const d of this.config.devices || []) {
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
                priority: zahl(d.priority, 1000),
                verbrauch,
                analog: !!d.analog,
                min: d.analog ? zahl(d.analog_min, 0) : 0,
                max: d.analog ? zahl(d.analog_max, 100) : 100,
                mindestzeitMs: Math.max(zahl(d.delay, 0), MIN_MINDESTZEIT_S) * 1000,
                maxLaufzeitMs: zahl(d.max_laufzeit, 0) * 60_000,
                freigabeNoetig: !!d.freigabe,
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
        await zustand('GERAETE', { name: 'Zustand der aktiven Geräte', type: 'string', role: 'text' });
        await zustand('GESPEICHERT', { name: 'Interner Zustand', type: 'string', role: 'json' });

        for (const g of this.geraete) {
            await zustand(g.id + '_AUTO', {
                name: 'Automatik für ' + g.id,
                type: 'boolean',
                role: 'switch',
                write: true,
                def: true,
            });
            this.subscribeStates(g.id + '_AUTO');
            if (g.freigabeNoetig) {
                await zustand(g.id + '_FREIGABE', {
                    name: 'Freigabe für ' + g.id + ' (gilt einmalig, max. 12 h)',
                    type: 'boolean',
                    role: 'switch',
                    write: true,
                    def: false,
                });
                this.subscribeStates(g.id + '_FREIGABE');
            }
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
        if (!this.config.evcc_url) return;
        let mess: Messwerte | null = null;
        try {
            mess = parseEvccState(await holeEvccState(this.config.evcc_url));
            if (!mess) this.log.debug('evcc-Daten unvollständig');
        } catch (err) {
            this.log.debug('evcc nicht erreichbar: ' + String(err));
        }

        const urteil = this.waechter.pruefe(mess, Date.now());
        if (urteil !== 'warten') {
            const status = await this.leseStatus();
            if (this.beendet) return;
            const aktionen = this.steuerung.tick(Date.now(), urteil === 'ok' ? mess : null, status);
            for (const a of aktionen) await this.schalte(a.id, a.wert, a.grund);
            await this.schreibeGeraeteliste(status);
        }
        await this.schreibeZustaende();
    }

    private async leseStatus(): Promise<Record<string, GeraetStatus>> {
        const ergebnis: Record<string, GeraetStatus> = {};
        for (const g of this.geraete) {
            let wert: ioBroker.StateValue | undefined;
            let erreichbar = true;
            try {
                wert = (await this.getForeignStateAsync(g.id))?.val;
                const alive = await this.getForeignStateAsync(g.id.substring(0, g.id.lastIndexOf('.') + 1) + 'alive');
                // Nicht jedes Geraet hat einen alive-Zustand
                erreichbar = !alive || !!alive.val;
            } catch (err) {
                this.log.debug(`${g.id} nicht lesbar: ${String(err)}`);
            }
            const auto = await this.getStateAsync(g.id + '_AUTO');
            const freigabe = g.freigabeNoetig ? await this.getStateAsync(g.id + '_FREIGABE') : null;
            ergebnis[g.id] = {
                verfuegbar: erreichbar && wert !== undefined && wert !== null,
                auto: !auto || auto.val === null || !!auto.val,
                freigabe: !!freigabe?.val && Date.now() - freigabe.lc < FREIGABE_MAX_MS,
                wert: g.analog ? zahl(wert, 0) : istAn(wert) ? 100 : 0,
            };
        }
        return ergebnis;
    }

    /** Kurze Übersicht für die Einstellungsseite */
    private async schreibeGeraeteliste(status: Record<string, GeraetStatus>): Promise<void> {
        const eigene = this.steuerung.speichern().eigene;
        const liste = this.geraete.map((g) => {
            const st = status[g.id];
            let text = 'online';
            if (!st.verfuegbar) text = 'OFFLINE';
            else if (!eigene[g.id] && st.wert > (g.analog ? g.min : 0)) text = 'online, von Hand an';
            return `${g.id.replace(/^[^.]+\.\d+\./, '')}: ${text}`;
        });
        const neu = liste.join(' | ') || 'keine aktiven Geräte';
        if (neu === this.letzteGeraeteliste) return;
        this.letzteGeraeteliste = neu;
        await this.setStateAsync('GERAETE', neu, true);
    }

    private async schalte(id: string, wert: number, grund: string): Promise<void> {
        const g = this.geraete.find((x) => x.id === id)!;
        const text = g.analog ? `${wert} %` : wert ? 'EIN' : 'AUS';
        const meldung = `${this.testlauf ? '[Testlauf] ' : ''}${id} -> ${text} (${grund})`;
        // Analoge Nachregelung wuerde das Log fluten
        if (g.analog && wert > 0 && !this.testlauf) this.log.debug(meldung);
        else this.log.info(meldung);
        if (this.testlauf) return;

        await this.setForeignStateAsync(id, g.analog ? Math.max(wert, g.min) : wert > 0);
        if (g.freigabeNoetig && wert === 0) await this.setStateAsync(id + '_FREIGABE', false, true);
    }

    private async schreibeZustaende(): Promise<void> {
        const leistung = this.testlauf ? 0 : Math.round(this.steuerung.leistung());
        await this.setStateAsync('USED_POWER', Math.round(leistung / 100) / 10, true);
        // Laeuft ab, falls der Adapter abstuerzt: evcc darf dann nicht weiter mit dieser Leistung rechnen
        await this.setStateAsync('USED_POWER_W', { val: leistung, ack: true, expire: 120 });
        await this.setStateAsync('BUDGET', this.steuerung.budget, true);
        if (this.steuerung.status !== this.letzterStatus) {
            this.letzterStatus = this.steuerung.status;
            await this.setStateAsync('STATUS', this.letzterStatus, true);
        }
        if (!this.testlauf) await this.setStateAsync('GESPEICHERT', JSON.stringify(this.steuerung.speichern()), true);
    }

    private async onUnload(callback: () => void): Promise<void> {
        this.beendet = true;
        if (this.timer) clearTimeout(this.timer);
        try {
            if (this.steuerung && !this.testlauf) {
                // Ohne Regelung darf nichts weiterlaufen, was wir eingeschaltet haben
                const gespeichert = this.steuerung.speichern();
                for (const id of Object.keys(gespeichert.eigene)) {
                    if (this.geraete.some((g) => g.id === id)) await this.schalte(id, 0, 'Adapter wird beendet');
                }
                gespeichert.eigene = {};
                await this.setStateAsync('GESPEICHERT', JSON.stringify(gespeichert), true);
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
