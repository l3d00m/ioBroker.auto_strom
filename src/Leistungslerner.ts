/** Zeitfenster um den Schaltvorgang, in denen der Hausverbrauch verglichen wird */
const VORHER_MS = 15_000;
const ANLAUF_MS = 10_000;
const NACHHER_MS = 30_000;
const PUFFER_MS = 120_000;
const MIN_WERTE = 3;
/** So viele Messungen werden behalten, ab so vielen zaehlt der gelernte Wert */
const BEHALTEN = 5;
const AB_MESSUNGEN = 3;
/** Plausibler Bereich im Verhaeltnis zur eingestellten Leistung */
const MIN_ANTEIL = 0.25;
const MAX_ANTEIL = 2;
/** Darunter zieht das Geraet gerade nichts, z. B. weil sein Thermostat aus ist */
const RUHE_ANTEIL = 0.1;

export interface Lernergebnis {
    id: string;
    /** Gemessene Leistung in W, 0 = das Geraet zieht gerade nichts */
    watt: number;
}

function anteil(sortiert: number[], p: number): number {
    return sortiert[Math.round((sortiert.length - 1) * p)];
}

function plausibel(watt: number, nennleistung: number): boolean {
    return watt >= nennleistung * MIN_ANTEIL && watt <= nennleistung * MAX_ANTEIL;
}

/** Lernt die echte Leistung digitaler Geraete aus dem Sprung im Hausverbrauch beim Schalten. */
export class Leistungslerner {
    private werte: { ts: number; watt: number }[] = [];
    private offen: { ts: number; id: string; nennleistung: number; an: boolean } | null = null;

    constructor(private readonly gelernt: Record<string, number[]> = {}) {}

    messwert(ts: number, watt: number): void {
        this.werte.push({ ts, watt });
        while (this.werte[0].ts < ts - PUFFER_MS) this.werte.shift();
    }

    geschaltet(jetzt: number, id: string, nennleistung: number, an: boolean): void {
        this.offen = { ts: jetzt, id, nennleistung, an };
    }

    /** Aufrufen, wenn sich gleichzeitig etwas anderes geaendert hat */
    verwerfen(): void {
        this.offen = null;
    }

    /** null = noch nicht fertig oder Messung nicht brauchbar */
    auswerten(jetzt: number): Lernergebnis | null {
        const o = this.offen;
        if (!o || jetzt < o.ts + NACHHER_MS) return null;
        this.offen = null;

        const vorher = this.ruhigerWert(o.ts - VORHER_MS, o.ts, o.nennleistung);
        const nachher = this.ruhigerWert(o.ts + ANLAUF_MS, o.ts + NACHHER_MS, o.nennleistung);
        if (vorher === null || nachher === null) return null;

        const watt = Math.round(o.an ? nachher - vorher : vorher - nachher);
        if (Math.abs(watt) < o.nennleistung * RUHE_ANTEIL) return { id: o.id, watt: 0 };
        if (!plausibel(watt, o.nennleistung)) return null;
        this.gelernt[o.id] = [...(this.gelernt[o.id] || []), watt].slice(-BEHALTEN);
        return { id: o.id, watt };
    }

    /** Gelernte Leistung oder null, solange zu wenige passende Messungen vorliegen */
    gemessen(id: string, nennleistung: number): number | null {
        const werte = (this.gelernt[id] || []).filter((w) => plausibel(w, nennleistung)).sort((a, b) => a - b);
        return werte.length >= AB_MESSUNGEN ? anteil(werte, 0.5) : null;
    }

    watt(id: string, nennleistung: number): number {
        return this.gemessen(id, nennleistung) ?? nennleistung;
    }

    speichern(): Record<string, number[]> {
        return this.gelernt;
    }

    /** Mittlerer Wert im Zeitfenster, null bei zu wenigen oder zu unruhigen Werten */
    private ruhigerWert(von: number, bis: number, nennleistung: number): number | null {
        const w = this.werte
            .filter((x) => x.ts > von && x.ts <= bis)
            .map((x) => x.watt)
            .sort((a, b) => a - b);
        if (w.length < MIN_WERTE) return null;
        const streuung = anteil(w, 0.9) - anteil(w, 0.1);
        return streuung <= Math.max(100, nennleistung * 0.2) ? anteil(w, 0.5) : null;
    }
}
