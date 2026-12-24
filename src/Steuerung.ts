import { Messwerte } from './evcc';
import { PiRegler } from './PiRegler';

export interface Geraet {
    id: string;
    /** Niedrige Nummer = wird zuerst ein- und zuletzt ausgeschaltet */
    priority: number;
    /** Leistung bei 100 % in W */
    verbrauch: number;
    analog: boolean;
    /** Regelgrenzen in Prozent (nur analog) */
    min: number;
    max: number;
    /** Mindestzeit zwischen zwei Schaltvorgaengen */
    mindestzeitMs: number;
    /** 0 = unbegrenzt */
    maxLaufzeitMs: number;
    freigabeNoetig: boolean;
}

/** Aktueller Zustand aus ioBroker. wert: 0-100 %, digitale Geraete 0 oder 100 */
export interface GeraetStatus {
    verfuegbar: boolean;
    auto: boolean;
    freigabe: boolean;
    wert: number;
}

export interface Aktion {
    id: string;
    wert: number;
    grund: string;
}

export interface SteuerungConfig {
    testlauf: boolean;
    /** Ab diesem Batteriestand duerfen Geraete laufen */
    startSoc: number;
    /** Ab diesem Batteriestand wird nach abgeregelter PV-Leistung gesucht */
    testSoc: number;
    /** Unter dieser PV-Leistung bleibt alles aus */
    minPv: number;
    /** So viel Leistung soll weiter in Batterie/Netz fliessen */
    reserve: number;
    kp: number;
    ki: number;
}

interface Eigenes {
    wert: number;
    /** Zeitpunkt des letzten Stellbefehls */
    gesetzt: number;
    /** Eingeschaltet seit */
    seit: number;
}

export interface Gespeichert {
    eigene: Record<string, Eigenes>;
    sperren: Record<string, number>;
    laufzeit: Record<string, number>;
    tag: string;
}

const SOC_HYSTERESE = 3;
/** Nach dem Schalten warten, bis alle Messwerte (auch ueber die Logger) nachgezogen haben */
const EINSCHWINGZEIT = 45_000;
/** Zulaessige Batterie-Entladung bei der Suche nach abgeregelter PV-Leistung */
const SUCHLEISTUNG = 300;
/** Sperre nach dem Abschalten wegen Leistungsmangel */
const MANGELSPERRE = 15 * 60_000;
/** So lange nach einem manuellen Eingriff nicht mehr anfassen */
const MANUELL_PAUSE = 2 * 3600_000;
/** Stellbefehle brauchen etwas, bis das Geraet sie bestaetigt */
const BESTAETIGUNG = 30_000;

export class Steuerung {
    private readonly pi: PiRegler;
    private readonly geraete: Geraet[];
    private eigene: Record<string, Eigenes> = {};
    private sperren: Record<string, number> = {};
    private laufzeit: Record<string, number> = {};
    private tag = '';
    private letzterTick: number | null = null;
    private letzterSchaltvorgang = -Infinity;
    private socFrei = false;
    status = 'Start';
    budget = 0;

    constructor(
        geraete: Geraet[],
        private readonly cfg: SteuerungConfig,
        gespeichert?: Gespeichert | null,
    ) {
        this.geraete = geraete.slice().sort((a, b) => a.priority - b.priority);
        this.pi = new PiRegler(cfg.kp, cfg.ki);
        if (gespeichert) {
            this.eigene = gespeichert.eigene || {};
            this.sperren = gespeichert.sperren || {};
            this.laufzeit = gespeichert.laufzeit || {};
            this.tag = gespeichert.tag || '';
            this.pi.reset(this.leistung());
        }
    }

    speichern(): Gespeichert {
        return { eigene: this.eigene, sperren: this.sperren, laufzeit: this.laufzeit, tag: this.tag };
    }

    /** Summe der von uns eingeschalteten Leistung (Nennwerte) in W */
    leistung(): number {
        return this.geraete.reduce((sum, g) => sum + (g.verbrauch * (this.eigene[g.id]?.wert ?? 0)) / 100, 0);
    }

    /** Ein Regelschritt. mess = null bedeutet: keine verlaesslichen Daten. */
    tick(jetzt: number, mess: Messwerte | null, status: Record<string, GeraetStatus>): Aktion[] {
        const dtMs = this.letzterTick === null ? 0 : Math.min(Math.max(jetzt - this.letzterTick, 0), 60_000);
        this.letzterTick = jetzt;
        this.zaehleLaufzeit(jetzt, dtMs);
        if (!this.cfg.testlauf) this.erkenneManuell(jetzt, status);

        const sperrgrund = this.sperrgrund(mess);
        if (sperrgrund || !mess) return this.allesAus(jetzt, status, sperrgrund);

        const aktionen: Aktion[] = [];
        for (const g of this.geraete) {
            const grund = this.eigene[g.id] && this.ausGrund(g, status[g.id]);
            if (grund) this.setze(jetzt, g, 0, grund, status, aktionen);
        }
        if (aktionen.length) this.letzterSchaltvorgang = jetzt;

        if (jetzt - this.letzterSchaltvorgang < EINSCHWINGZEIT) {
            this.status = 'Warte auf neue Messwerte nach Schaltvorgang';
            return aktionen;
        }

        const ist = this.leistung();
        // > 0: es ist noch Leistung frei, < 0: es wird zu viel verbraucht
        let abweichung = -mess.netz - mess.batterie - this.cfg.reserve;
        // Im Testlauf sind die Geraete nur gedacht, ihr Verbrauch fehlt also in den Messwerten
        if (this.cfg.testlauf) abweichung -= ist;

        // Volle Batterie: die Wechselrichter regeln PV ab, der Ueberschuss ist nicht messbar. Deshalb den Verbrauch
        // langsam steigern, bis die Batterie leicht entlaedt. Im Testlauf nicht moeglich (keine Reaktion messbar).
        const suche = !this.cfg.testlauf && mess.soc >= this.cfg.testSoc;
        if (suche) abweichung += this.cfg.reserve + SUCHLEISTUNG;

        const maxLeistung = this.geraete
            .filter((g) => this.eigene[g.id] || this.darfEin(jetzt, g, status[g.id]))
            .reduce((sum, g) => sum + (g.verbrauch * g.max) / 100, 0);
        const min = Math.max(0, ist + Math.min(abweichung, 0));
        const max = Math.max(min, Math.min(maxLeistung, suche ? Infinity : ist + Math.max(abweichung, 0)));
        this.budget = Math.round(this.pi.schritt(abweichung, dtMs / 1000, min, max));
        this.status = suche ? 'Regelt (sucht abgeregelte PV-Leistung)' : 'Regelt';

        this.verteile(jetzt, this.budget, status, aktionen);
        return aktionen;
    }

    /** Verteilt das Budget nach Prioritaet; analoge Geraete nehmen den Rest auf. */
    private verteile(jetzt: number, budget: number, status: Record<string, GeraetStatus>, aktionen: Aktion[]): void {
        let rest = budget;
        for (const g of this.geraete) {
            const eigen = this.eigene[g.id];
            const st = status[g.id];
            if (!eigen && !this.darfEin(jetzt, g, st)) continue;
            if (eigen && !st?.verfuegbar) {
                rest -= (g.verbrauch * eigen.wert) / 100;
                continue;
            }

            let ziel: number;
            if (g.analog) {
                ziel = Math.min(g.max, Math.floor((Math.max(rest, 0) * 100) / g.verbrauch));
                if (ziel < Math.max(g.min, 1)) ziel = 0;
                // Kleinstaenderungen nicht senden
                if (eigen && ziel > 0 && ziel !== g.max && Math.abs(ziel - eigen.wert) < 2) ziel = eigen.wert;
            } else if (eigen) {
                const hysterese = g.verbrauch * 0.1 + 50;
                const halten = rest >= g.verbrauch - hysterese || jetzt - eigen.seit < g.mindestzeitMs;
                ziel = halten ? 100 : 0;
            } else {
                ziel = rest >= g.verbrauch ? 100 : 0;
            }

            rest -= (g.verbrauch * ziel) / 100;
            if (ziel === (eigen?.wert ?? 0)) continue;
            if (!g.analog) {
                this.letzterSchaltvorgang = jetzt;
                if (ziel === 0) this.sperren[g.id] = jetzt + Math.max(MANGELSPERRE, g.mindestzeitMs);
            }
            this.setze(jetzt, g, ziel, ziel ? `Budget ${budget} W` : 'zu wenig Leistung', status, aktionen);
        }
    }

    private setze(
        jetzt: number,
        g: Geraet,
        wert: number,
        grund: string,
        status: Record<string, GeraetStatus>,
        aktionen: Aktion[],
    ): void {
        // Nicht erreichbar: Besitz behalten und spaeter erneut versuchen
        if (!status[g.id]?.verfuegbar) return;
        if (wert === 0) delete this.eigene[g.id];
        else this.eigene[g.id] = { wert, gesetzt: jetzt, seit: this.eigene[g.id]?.seit ?? jetzt };
        aktionen.push({ id: g.id, wert, grund });
    }

    private sperrgrund(mess: Messwerte | null): string {
        if (!mess) return 'Keine aktuellen evcc-Daten';
        this.socFrei = mess.soc >= this.cfg.startSoc - (this.socFrei ? SOC_HYSTERESE : 0);
        if (!this.socFrei) return `Batterie ${mess.soc} % unter Startwert ${this.cfg.startSoc} %`;
        if (mess.pv < this.cfg.minPv) return `PV-Leistung unter ${this.cfg.minPv} W`;
        return '';
    }

    private allesAus(jetzt: number, status: Record<string, GeraetStatus>, grund: string): Aktion[] {
        const aktionen: Aktion[] = [];
        for (const g of this.geraete) {
            if (this.eigene[g.id]) this.setze(jetzt, g, 0, grund, status, aktionen);
        }
        this.pi.reset(this.leistung());
        this.budget = 0;
        this.status = grund;
        return aktionen;
    }

    private ausGrund(g: Geraet, st: GeraetStatus | undefined): string {
        if (st && !st.auto) return 'Automatik ausgeschaltet';
        if (st && g.freigabeNoetig && !st.freigabe) return 'Freigabe entzogen';
        if (g.maxLaufzeitMs > 0 && (this.laufzeit[g.id] || 0) >= g.maxLaufzeitMs) return 'Tageslaufzeit erreicht';
        return '';
    }

    private darfEin(jetzt: number, g: Geraet, st: GeraetStatus | undefined): boolean {
        if (!st || !st.verfuegbar || this.ausGrund(g, st)) return false;
        if ((this.sperren[g.id] || 0) > jetzt) return false;
        // Laeuft bereits, aber nicht durch uns: gehoert dem Benutzer
        return this.cfg.testlauf || st.wert <= (g.analog ? g.min : 0);
    }

    private erkenneManuell(jetzt: number, status: Record<string, GeraetStatus>): void {
        for (const g of this.geraete) {
            const eigen = this.eigene[g.id];
            const st = status[g.id];
            if (!eigen || !st?.verfuegbar || jetzt - eigen.gesetzt < BESTAETIGUNG) continue;
            if (Math.abs(st.wert - eigen.wert) > 1) {
                delete this.eigene[g.id];
                this.sperren[g.id] = jetzt + MANUELL_PAUSE;
            }
        }
    }

    private zaehleLaufzeit(jetzt: number, dtMs: number): void {
        const tag = new Date(jetzt).toDateString();
        if (tag !== this.tag) {
            this.tag = tag;
            this.laufzeit = {};
        }
        for (const id of Object.keys(this.eigene)) this.laufzeit[id] = (this.laufzeit[id] || 0) + dtMs;
    }
}
