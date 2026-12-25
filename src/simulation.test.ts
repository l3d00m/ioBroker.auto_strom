// Gemeinsame Simulation fuer die Tests der Regelung, enthaelt selbst keine Tests
import { Messwerte } from './evcc';
import { Aktion, Geraet, GeraetStatus, Gespeichert, Steuerung, SteuerungConfig } from './Steuerung';

export const TICK = 20_000;
export const MIN = 3; // Takte pro Minute
export const CFG: SteuerungConfig = {
    testlauf: false,
    startSoc: 90,
    testSoc: 97,
    minPv: 500,
    reserve: 100,
    kp: 0.2,
    ki: 0.01,
};

export function geraet(id: string, priority: number, verbrauch: number, extra: Partial<Geraet> = {}): Geraet {
    const basis = { analog: false, min: 0, max: 100, mindestzeitMs: 120_000, maxLaufzeitMs: 0 };
    return { id, priority, verbrauch, ...basis, ...extra };
}

/** Haus, in dem Befehle verloren gehen und Geraete runden koennen */
export class Haus {
    jetzt = new Date(2026, 5, 1, 10).getTime();
    pvMoeglich = 5000;
    grundlast = 1000;
    maxEntladen = 20_000;
    ausfall = false;
    aktionen: (Aktion & { takt: number })[] = [];
    status: Record<string, GeraetStatus> = {};
    /** Was das Geraet aus dem Befehl macht, null = Befehl geht verloren */
    reagiere: (a: Aktion) => number | null = (a) => a.wert;
    takt = 0;
    st: Steuerung;
    private mess: Messwerte;

    constructor(
        readonly geraete: Geraet[],
        public soc = 93,
        private readonly cfg: Partial<SteuerungConfig> = {},
    ) {
        this.st = this.starte();
        // Im Testlauf sind die Befehle nur gedacht
        if (cfg.testlauf) this.reagiere = () => null;
        for (const g of geraete) this.status[g.id] = { verfuegbar: true, auto: true, wert: 0, bestaetigt: true };
        this.mess = this.messe();
    }

    private starte(gespeichert?: Gespeichert): Steuerung {
        return new Steuerung(this.geraete, { ...CFG, ...this.cfg }, gespeichert);
    }

    last(): number {
        return this.geraete.reduce((s, g) => s + (g.verbrauch * this.status[g.id].wert) / 100, 0);
    }

    messe(): Messwerte {
        const verbrauch = this.grundlast + this.last();
        const pv = this.soc >= 97 ? Math.min(this.pvMoeglich, verbrauch) : this.pvMoeglich;
        const batterie = Math.min(verbrauch - pv, this.maxEntladen);
        return { netz: verbrauch - pv - batterie, batterie, pv, soc: this.soc };
    }

    takte(n: number, vorher: (i: number) => void = () => undefined): void {
        for (let i = 0; i < n; i++) {
            vorher(i);
            this.jetzt += TICK;
            this.takt++;
            for (const a of this.st.tick(this.jetzt, this.ausfall ? null : this.mess, this.status)) {
                this.aktionen.push({ ...a, takt: this.takt });
                const wert = this.reagiere(a);
                if (wert !== null) this.status[a.id].wert = wert;
            }
            this.mess = this.messe();
        }
    }

    /** Hauszaehler im naechsten Takt, alle 2 s ein Wert. echt = Leistung von d1 */
    zaehle(echt: number): void {
        for (let s = 2; s <= 20; s += 2) {
            this.st.hausverbrauch(this.jetzt + s * 1000, 1000 + (this.status.d1.wert / 100) * echt);
        }
    }

    neustart(pauseMs: number): void {
        this.jetzt += pauseMs;
        this.st = this.starte(JSON.parse(JSON.stringify(this.st.speichern())) as Gespeichert);
    }
}
