import { Messwerte } from './evcc';
import { Leistungslerner, Lernergebnis, Messpunkt } from './Leistungslerner';
import { PiRegler } from './PiRegler';

export interface Geraet {
    id: string;
    /** Platz in der Liste: niedrige Nummer = wird zuerst ein- und zuletzt ausgeschaltet */
    priority: number;
    /** Eingestellte Leistung bei 100 % in W */
    verbrauch: number;
    analog: boolean;
    /** Regelgrenzen in Prozent (nur analog) */
    min: number;
    max: number;
    /** Mindestzeit zwischen zwei Schaltvorgaengen */
    mindestzeitMs: number;
    /** 0 = unbegrenzt */
    maxLaufzeitMs: number;
}

/** Aktueller Zustand aus ioBroker. wert: 0-100 %, digitale Geraete 0 oder 100 */
export interface GeraetStatus {
    verfuegbar: boolean;
    auto: boolean;
    wert: number;
    /** false = nur geschrieben, das Geraet hat den Wert noch nicht selbst gemeldet */
    bestaetigt?: boolean;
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
    /** Das Geraet hat sich seit dem Einschalten selbst als an gemeldet */
    lief?: boolean;
    /** Erster Wert, den das Geraet nach dem Stellbefehl gemeldet hat. Viele runden. */
    gemeldet?: number;
}

/** Aus-Befehl, den das Geraet noch nicht bestaetigt hat */
interface Ausschalten {
    gesetzt: number;
    versuche: number;
    /** War beim Beenden nicht erreichbar */
    offline?: boolean;
}

export interface Gespeichert {
    eigene: Record<string, Eigenes>;
    sperren: Record<string, number>;
    ausschalten?: Record<string, Ausschalten>;
    laufzeit: Record<string, number>;
    tag: string;
    /** Gemessene Leistungen digitaler Geraete in W */
    gelernt?: Record<string, number[]>;
}

const SOC_HYSTERESE = 3;
/** Nach dem Schalten warten, bis alle Messwerte (auch ueber die Logger) nachgezogen haben */
const EINSCHWINGZEIT = 45_000;
/** Zulaessige Batterie-Entladung bei der Suche nach abgeregelter PV-Leistung */
const SUCHLEISTUNG = 300;
/** Energiekonto digitaler Geraete: so viel Ueberschuss (Wh) muss sich vor dem Einschalten ansammeln ... */
const KONTO_EIN = 100;
/** ... und so viel (Wh) darf fehlen, bevor eins ausgeht. Kurze Wolken ueberbrueckt so die Batterie. */
const KONTO_AUS = 200;
/** Digitale Geraete bleiben mindestens so lange an bzw. aus */
const MINDESTZEIT_DIGITAL = 5 * 60_000;
/** Kann die Batterie nicht ueberbruecken, gehen digitale Geraete bei so viel Netzbezug (W) aus ... */
const NETZBEZUG_MAX = 500;
/** ... wenn er so viele Messungen hintereinander ansteht, und bleiben gesperrt */
const NETZBEZUG_MESSUNGEN = 2;
const NETZBEZUG_SPERRE = 15 * 60_000;
/** So lange nach einem manuellen Eingriff nicht mehr anfassen */
const MANUELL_PAUSE = 2 * 3600_000;
/** Stellbefehle brauchen etwas, bis das Geraet sie bestaetigt */
const BESTAETIGUNG = 30_000;
/** Unbestaetigte Aus-Befehle werden wiederholt, erst schnell, dann hoechstens so selten */
const WIEDERHOLUNG_MAX = 5 * 60_000;
/** Manche Geraete bestaetigen nie. Nach so langer Zeit gilt "aus" trotzdem als erledigt. */
const AUS_ERLEDIGT = 10 * 60_000;
/** Laesst sich ein Geraet nicht schalten, so lange nicht wieder versuchen */
const FEHLER_PAUSE = 15 * 60_000;
/** Abweichung in Prozentpunkten, ab der ein stufenloses Geraet als von Hand verstellt gilt */
const TOLERANZ = 2;
/** Bei voller Batterie ist die PV auf den Hausverbrauch gedrosselt, dann genuegt so viel PV-Leistung */
const MIN_PV_VOLL = 100;
/** So lange darf die PV-Leistung knapp unter der Grenze liegen, unter der Haelfte ist sofort Schluss */
const PV_NACHLAUF = 5 * 60_000;
/** Stufenlose Geraete mit Mindestwert gehen erst so viele Prozentpunkte darueber an */
const MIN_ABSTAND = 5;

export class Steuerung {
    private readonly pi: PiRegler;
    private readonly lerner: Leistungslerner;
    private readonly geraete: Geraet[];
    private eigene: Record<string, Eigenes> = {};
    private sperren: Record<string, number> = {};
    private ausschalten: Record<string, Ausschalten> = {};
    /** Eingeschaltet, zog beim Messen aber keinen Strom (Thermostat aus) */
    private readonly ohneLast = new Set<string>();
    private laufzeit: Record<string, number> = {};
    private tag = '';
    private letzterTick: number | null = null;
    private letzterSchaltvorgang = -Infinity;
    private socFrei = false;
    private pvFrei = false;
    private pvUnterSeit: number | null = null;
    /** Angesammelter Ueberschuss (+) oder Fehlbetrag (-) in Wh */
    private konto = 0;
    private netzbezugMessungen = 0;
    private ersterSchritt = true;
    status = 'Start';
    budget = 0;
    /** Ergebnis der letzten Leistungsmessung, nur in dem Schritt gesetzt, in dem sie fertig wurde */
    lernergebnis: Lernergebnis | null = null;

    constructor(
        geraete: Geraet[],
        private readonly cfg: SteuerungConfig,
        gespeichert?: Gespeichert | null,
    ) {
        this.geraete = geraete.slice().sort((a, b) => a.priority - b.priority);
        this.pi = new PiRegler(cfg.kp, cfg.ki);
        this.lerner = new Leistungslerner(gespeichert?.gelernt);
        if (gespeichert) {
            this.eigene = gespeichert.eigene || {};
            this.sperren = gespeichert.sperren || {};
            this.ausschalten = gespeichert.ausschalten || {};
            this.laufzeit = gespeichert.laufzeit || {};
            this.tag = gespeichert.tag || '';
            this.pi.reset(this.leistung());
        }
    }

    speichern(): Gespeichert {
        return {
            eigene: this.eigene,
            sperren: this.sperren,
            ausschalten: this.ausschalten,
            laufzeit: this.laufzeit,
            tag: this.tag,
            gelernt: this.lerner.speichern(),
        };
    }

    /** Neuer Wert des Hauszaehlers in W */
    hausverbrauch(ts: number, watt: number): void {
        this.lerner.messwert(ts, watt);
    }

    /** Geraet, dessen Schaltvorgang gerade gemessen wird */
    get misst(): string | null {
        return this.lerner.misst;
    }

    /** Schnelle Messwerte rund um den Schaltbefehl auswerten */
    schnellmessung(werte: Messpunkt[], befehl: number): Lernergebnis | null {
        return this.lerner.auswertenSchnell(werte, befehl);
    }

    /** Gelernte Leistung eines digitalen Geraets, null = noch nicht bekannt */
    gemessen(id: string): number | null {
        const g = this.geraete.find((x) => x.id === id);
        return g && !g.analog ? this.lerner.gemessen(id, g.verbrauch) : null;
    }

    /** Leistung bei 100 % in W: gelernt, sonst eingestellt */
    private watt(g: Geraet): number {
        return g.analog ? g.verbrauch : this.lerner.watt(g.id, g.verbrauch);
    }

    /** Summe der von uns eingeschalteten Leistung in W */
    leistung(): number {
        return this.geraete.reduce((sum, g) => sum + (this.watt(g) * (this.eigene[g.id]?.wert ?? 0)) / 100, 0);
    }

    /** Wie leistung(), aber ohne Geraete, die beim Messen keinen Strom zogen */
    gemeldeteLeistung(): number {
        const ohne = this.geraete.filter((g) => this.ohneLast.has(g.id));
        return ohne.reduce((sum, g) => sum - (this.watt(g) * (this.eigene[g.id]?.wert ?? 0)) / 100, this.leistung());
    }

    /**
     * Gibt beim Beenden alle Geraete ab und liefert die, die jetzt auszuschalten sind. Sie bleiben vorgemerkt,
     * damit der naechste Start nachfasst, falls ein Befehl nicht ankam.
     */
    beende(jetzt: number, status: Record<string, GeraetStatus>): string[] {
        for (const id of Object.keys(this.eigene)) {
            this.ausschalten[id] = { gesetzt: jetzt, versuche: 1, offline: !status[id]?.verfuegbar };
        }
        this.eigene = {};
        return this.geraete.map((g) => g.id).filter((id) => this.ausschalten[id] && status[id]?.wert !== 0);
    }

    /** Ein Stellbefehl liess sich nicht senden: Zustand unklar, also ausschalten */
    fehlgeschlagen(jetzt: number, id: string): void {
        delete this.eigene[id];
        this.ausschalten[id] ??= { gesetzt: jetzt, versuche: 1 };
        this.sperren[id] = Math.max(this.sperren[id] || 0, jetzt + FEHLER_PAUSE);
    }

    /** Ein Regelschritt. mess = null bedeutet: keine verlaesslichen Daten. */
    tick(jetzt: number, mess: Messwerte | null, status: Record<string, GeraetStatus>): Aktion[] {
        this.lernergebnis = this.lerner.auswerten(jetzt);
        const gelernt = this.lernergebnis;
        if (gelernt?.watt === 0 && this.eigene[gelernt.id]) this.ohneLast.add(gelernt.id);
        const aktionen = this.regle(jetzt, mess, status);
        if (aktionen.length && !this.cfg.testlauf) {
            // Nur ein einzelner Schaltvorgang laesst sich im Hausverbrauch eindeutig zuordnen
            const g = aktionen.length === 1 && this.geraete.find((x) => x.id === aktionen[0].id);
            if (g && !g.analog) this.lerner.geschaltet(jetzt, g.id, g.verbrauch, aktionen[0].wert > 0);
            else this.lerner.verwerfen();
        }
        return aktionen;
    }

    private regle(jetzt: number, mess: Messwerte | null, status: Record<string, GeraetStatus>): Aktion[] {
        const dtMs = this.letzterTick === null ? 0 : Math.min(Math.max(jetzt - this.letzterTick, 0), 60_000);
        this.letzterTick = jetzt;
        this.zaehleLaufzeit(jetzt, dtMs);
        const aktionen: Aktion[] = [];
        if (!this.cfg.testlauf) {
            this.erkenneManuell(jetzt, status);
            this.fasseNach(jetzt, status, aktionen);
        }
        const nachgefasst = aktionen.length;

        const sperrgrund = this.sperrgrund(jetzt, mess);
        if (sperrgrund || !mess) {
            this.allesAus(jetzt, status, sperrgrund, aktionen);
            return aktionen;
        }

        const eingeschwungen = jetzt - this.letzterSchaltvorgang >= EINSCHWINGZEIT;
        this.netzbezugMessungen = eingeschwungen && mess.netz > NETZBEZUG_MAX ? this.netzbezugMessungen + 1 : 0;

        for (const g of this.geraete) {
            const grund = this.eigene[g.id] && this.ausGrund(g, status[g.id]);
            if (grund) this.setze(jetzt, g, 0, grund, status, aktionen);
        }
        // Stufenlose Geraete allein regelt der PI-Regler herunter
        const digitalAn = this.geraete.some((g) => !g.analog && this.eigene[g.id] && status[g.id]?.verfuegbar);
        if (this.netzbezugMessungen >= NETZBEZUG_MESSUNGEN && digitalAn) {
            this.baueNetzbezugAb(jetzt, mess.netz + this.cfg.reserve, status, aktionen);
        }
        if (aktionen.length > nachgefasst) this.letzterSchaltvorgang = jetzt;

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
            .reduce((sum, g) => sum + (this.watt(g) * g.max) / 100, 0);
        const min = Math.max(0, ist + Math.min(abweichung, 0));
        const max = Math.max(min, Math.min(maxLeistung, suche ? Infinity : ist + Math.max(abweichung, 0)));
        this.budget = Math.round(this.pi.schritt(abweichung, dtMs / 1000, min, max));
        this.status = suche ? 'Regelt (sucht abgeregelte PV-Leistung)' : 'Regelt';

        this.schalteDigital(jetzt, abweichung, suche, dtMs, status, aktionen);
        this.verteileAnalog(jetzt, this.budget, status, aktionen);
        return aktionen;
    }

    /** Nimmt sofort so viel Leistung weg wie noetig, das unwichtigste Geraet zuerst */
    private baueNetzbezugAb(
        jetzt: number,
        zuViel: number,
        status: Record<string, GeraetStatus>,
        aktionen: Aktion[],
    ): void {
        let rest = zuViel;
        for (const g of this.geraete.slice().reverse()) {
            const eigen = this.eigene[g.id];
            if (rest <= 0) break;
            if (!eigen || !status[g.id]?.verfuegbar) continue;
            const ist = (this.watt(g) * eigen.wert) / 100;
            let ziel = g.analog ? Math.floor((Math.max(ist - rest, 0) * 100) / this.watt(g)) : 0;
            if (ziel < Math.max(g.min, 1)) ziel = 0;
            rest -= ist - (this.watt(g) * ziel) / 100;
            if (!g.analog) this.sperren[g.id] = jetzt + NETZBEZUG_SPERRE;
            this.setze(jetzt, g, ziel, 'zu viel Netzbezug', status, aktionen);
        }
        this.pi.reset(this.leistung());
        this.netzbezugMessungen = 0;
    }

    /**
     * Schaltet hoechstens ein digitales Geraet pro Schritt. Ueberschuss und Fehlbetrag werden als Energie gesammelt,
     * damit kurze Wolken oder ein anspringender Kompressor nicht gleich zum Schalten fuehren.
     */
    private schalteDigital(
        jetzt: number,
        abweichung: number,
        suche: boolean,
        dtMs: number,
        status: Record<string, GeraetStatus>,
        aktionen: Aktion[],
    ): void {
        const digitale = this.geraete.filter((g) => !g.analog);
        const letztes = digitale.filter((g) => this.eigene[g.id] && status[g.id]?.verfuegbar).pop();
        const offene = digitale.filter((g) => !this.eigene[g.id] && this.darfEin(jetzt, g, status[g.id]));

        const hatAnalog = this.geraete.some((g) => g.analog && this.nutzbar(jetzt, g, status));
        const frei = (g: Geraet): number => {
            const wert = this.freiFuer(jetzt, g, abweichung, status);
            // Volle Batterie: der Ueberschuss ist nicht messbar, also ausprobieren
            return suche && wert >= 0 ? Math.max(wert, this.watt(g)) : wert;
        };
        // Ohne stufenlose Geraete reicht die halbe Leistung, die Batterie gleicht aus
        const reicht = (g: Geraet): boolean => frei(g) >= this.watt(g) * (hatAnalog ? 1 : 0.5);
        const naechstes = offene.find(reicht);

        const mangel = letztes ? Math.max(this.freiFuer(jetzt, letztes, abweichung, status), -this.watt(letztes)) : 0;
        const kandidat = naechstes ?? offene[0];
        // Ein Fehlbetrag zaehlt immer zuerst. Altes Guthaben verzoegert das Ausschalten nicht.
        let leistung = mangel < 0 || !kandidat ? mangel : frei(kandidat);
        // Einen alten Fehlbetrag gleicht aus, was den laufenden Geraeten uebrig bleibt
        if (mangel >= 0 && this.konto < 0) leistung = Math.max(leistung, mangel);
        if (mangel < 0) this.konto = Math.min(this.konto, 0);
        // Fehlt nur dem wartenden Geraet Leistung, darf das kein laufendes ausschalten
        const unten = mangel < 0 ? -KONTO_AUS : Math.min(this.konto, 0);
        this.konto += (leistung * dtMs) / 3600_000;
        this.konto = Math.min(Math.max(this.konto, unten), KONTO_EIN);

        if (naechstes && this.konto >= KONTO_EIN) {
            this.setze(jetzt, naechstes, 100, 'genug Ueberschuss', status, aktionen);
        } else if (letztes && this.konto <= -KONTO_AUS) {
            const mindestzeit = this.mindestzeit(letztes);
            if (jetzt - this.eigene[letztes.id].seit < mindestzeit) return;
            this.sperren[letztes.id] = jetzt + mindestzeit;
            this.setze(jetzt, letztes, 0, 'zu wenig Leistung', status, aktionen);
        } else {
            return;
        }
        this.konto = 0;
        this.letzterSchaltvorgang = jetzt;
    }

    /** Leistung fuer ein Geraet: unwichtigere stufenlose geben nach, wichtigere bekommen ihren Teil zuerst. */
    private freiFuer(jetzt: number, g: Geraet, abweichung: number, status: Record<string, GeraetStatus>): number {
        const platz = this.geraete.indexOf(g);
        return this.geraete.reduce((frei, a, i) => {
            if (!a.analog || !this.nutzbar(jetzt, a, status)) return frei;
            const wert = this.eigene[a.id]?.wert ?? 0;
            return frei + (this.watt(a) * (i > platz ? wert : wert - a.max)) / 100;
        }, abweichung);
    }

    private nutzbar(jetzt: number, g: Geraet, status: Record<string, GeraetStatus>): boolean {
        const st = status[g.id];
        return this.eigene[g.id] ? !!st?.verfuegbar : this.darfEin(jetzt, g, st);
    }

    /** Stufenlose Geraete bekommen nach Prioritaet, was die digitalen vom Budget uebrig lassen. */
    private verteileAnalog(
        jetzt: number,
        budget: number,
        status: Record<string, GeraetStatus>,
        aktionen: Aktion[],
    ): void {
        // Digitale und nicht erreichbare Geraete laufen unveraendert weiter
        const fest = this.geraete.filter((g) => !g.analog || !status[g.id]?.verfuegbar);
        let rest = fest.reduce((r, g) => r - (this.watt(g) * (this.eigene[g.id]?.wert ?? 0)) / 100, budget);
        for (const g of this.geraete) {
            const eigen = this.eigene[g.id];
            if (!g.analog || !this.nutzbar(jetzt, g, status)) continue;

            let ziel = Math.min(g.max, Math.floor((Math.max(rest, 0) * 100) / this.watt(g)));
            if (ziel < Math.max(g.min, 1)) ziel = 0;
            if (g.min > 1) {
                // Nicht um den Mindestwert herum staendig an- und ausgehen
                if (!eigen && ziel < Math.min(g.min + MIN_ABSTAND, g.max)) ziel = 0;
                if (eigen && !ziel && jetzt - eigen.seit < g.mindestzeitMs) ziel = g.min;
                if (eigen && !ziel) this.sperren[g.id] = jetzt + g.mindestzeitMs;
            }
            // Kleinstaenderungen nicht senden
            if (eigen && ziel > 0 && ziel !== g.max && Math.abs(ziel - eigen.wert) < 2) ziel = eigen.wert;

            rest -= (this.watt(g) * ziel) / 100;
            if (ziel === (eigen?.wert ?? 0)) continue;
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
        const alt = this.eigene[g.id];
        this.ohneLast.delete(g.id);
        if (wert === 0) {
            delete this.eigene[g.id];
            if (!this.cfg.testlauf) this.ausschalten[g.id] = { gesetzt: jetzt, versuche: 1 };
        } else this.eigene[g.id] = { wert, gesetzt: jetzt, seit: alt?.seit ?? jetzt, lief: alt?.lief };
        aktionen.push({ id: g.id, wert, grund });
    }

    private mindestzeit(g: Geraet): number {
        return Math.max(MINDESTZEIT_DIGITAL, g.mindestzeitMs);
    }

    private sperrgrund(jetzt: number, mess: Messwerte | null): string {
        if (!mess) return 'Keine aktuellen evcc-Daten';
        this.socFrei = mess.soc >= this.cfg.startSoc - (this.socFrei ? SOC_HYSTERESE : 0);
        if (!this.socFrei) return `Batterie ${mess.soc} % unter Startwert ${this.cfg.startSoc} %`;

        const voll = !this.cfg.testlauf && mess.soc >= this.cfg.testSoc;
        const minPv = voll ? Math.min(this.cfg.minPv, MIN_PV_VOLL) : this.cfg.minPv;
        if (mess.pv >= minPv) {
            this.pvFrei = true;
            this.pvUnterSeit = null;
            return '';
        }
        this.pvUnterSeit ??= jetzt;
        if (mess.pv < minPv / 2 || jetzt - this.pvUnterSeit >= PV_NACHLAUF) this.pvFrei = false;
        return this.pvFrei ? '' : `PV-Leistung unter ${minPv} W`;
    }

    private allesAus(jetzt: number, status: Record<string, GeraetStatus>, grund: string, aktionen: Aktion[]): void {
        for (const g of this.geraete) {
            if (!this.eigene[g.id]) continue;
            this.setze(jetzt, g, 0, grund, status, aktionen);
            if (!g.analog) this.sperren[g.id] = Math.max(this.sperren[g.id] || 0, jetzt + this.mindestzeit(g));
        }
        this.pi.reset(this.leistung());
        this.budget = 0;
        this.konto = 0;
        this.netzbezugMessungen = 0;
        this.status = grund;
    }

    private ausGrund(g: Geraet, st: GeraetStatus | undefined): string {
        if (st && !st.auto) return 'Automatik ausgeschaltet';
        if (g.maxLaufzeitMs > 0 && (this.laufzeit[g.id] || 0) >= g.maxLaufzeitMs) return 'Tageslaufzeit erreicht';
        return '';
    }

    private darfEin(jetzt: number, g: Geraet, st: GeraetStatus | undefined): boolean {
        if (!st || !st.verfuegbar || this.ausGrund(g, st)) return false;
        if ((this.sperren[g.id] || 0) > jetzt || this.ausschalten[g.id]) return false;
        // Laeuft bereits, aber nicht durch uns: gehoert dem Benutzer
        return this.cfg.testlauf || st.wert <= 0;
    }

    private erkenneManuell(jetzt: number, status: Record<string, GeraetStatus>): void {
        for (const g of this.geraete) {
            const eigen = this.eigene[g.id];
            const st = status[g.id];
            if (!eigen || !st?.verfuegbar) continue;
            const bestaetigt = st.bestaetigt !== false;
            if (st.wert > 0 && bestaetigt) {
                eigen.lief = true;
                eigen.gemeldet ??= st.wert;
            }
            // Lief es schon oder hat jemand anders 0 geschrieben, ist "aus" sofort eindeutig
            const sicherAus = st.wert <= 0 && (eigen.lief || !bestaetigt);
            if (!sicherAus && jetzt - eigen.gesetzt < BESTAETIGUNG) continue;
            const passt = (wert: number): boolean => st.wert > 0 && Math.abs(st.wert - wert) <= TOLERANZ;
            if (passt(eigen.wert) || passt(eigen.gemeldet ?? eigen.wert)) continue;
            delete this.eigene[g.id];
            this.sperren[g.id] = jetzt + MANUELL_PAUSE;
        }
    }

    /** Wiederholt Aus-Befehle, bis das Geraet wirklich aus ist */
    private fasseNach(jetzt: number, status: Record<string, GeraetStatus>, aktionen: Aktion[]): void {
        for (const [id, aus] of Object.entries(this.ausschalten)) {
            const st = status[id];
            const alter = jetzt - aus.gesetzt;
            // Nach langer Pause des Adapters gehoert ein laufendes Geraet dem Benutzer
            const veraltet = this.ersterSchritt && !aus.offline && alter > AUS_ERLEDIGT;
            if (veraltet || !this.geraete.some((g) => g.id === id)) {
                delete this.ausschalten[id];
            } else if (!st?.verfuegbar) {
                aus.gesetzt = jetzt; // Zeit zaehlt erst, wenn es wieder erreichbar ist
            } else if (st.wert <= 0) {
                if (st.bestaetigt !== false || alter > AUS_ERLEDIGT) delete this.ausschalten[id];
            } else if (st.bestaetigt === false) {
                delete this.ausschalten[id]; // jemand anders hat es wieder eingeschaltet
            } else if (alter >= Math.min(BESTAETIGUNG * 2 ** (aus.versuche - 1), WIEDERHOLUNG_MAX)) {
                this.ausschalten[id] = { gesetzt: jetzt, versuche: aus.versuche + 1 };
                aktionen.push({ id, wert: 0, grund: 'ist noch an, neuer Versuch' });
            }
        }
        this.ersterSchritt = false;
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
