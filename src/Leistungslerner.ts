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

/** Schnelle Messung: so lange nach dem Befehl darf das Geraet reagieren */
const REAKTION_MS = 8000;
/** Verglichen wird kurz vor und kurz nach dem Sprung, dazwischen liegt der Anlauf */
const SPRUNG_VORHER_MS = 1500;
const SPRUNG_ANLAUF_MS = 400;
const SPRUNG_NACHHER_MS = 3400;
/** Groessere Luecken zwischen zwei schnellen Werten machen die Messung unbrauchbar */
const MAX_LUECKE_MS = 1000;
/** So lange muss vor und nach dem Schalten schnell gemessen werden */
export const SCHNELL_VORHER_MS = 2000;
export const SCHNELL_NACHHER_MS = REAKTION_MS + SPRUNG_NACHHER_MS + 500;

export interface Messpunkt {
    ts: number;
    watt: number;
}

export interface Lernergebnis {
    id: string;
    /** Gemessene Leistung in W, 0 = das Geraet zieht gerade nichts */
    watt: number;
}

function anteil(sortiert: number[], p: number): number {
    return sortiert[Math.round((sortiert.length - 1) * p)];
}

/** Mittlerer Wert (von, bis], null bei zu wenigen oder zu unruhigen Werten */
function ruhigerWert(werte: Messpunkt[], von: number, bis: number, nennleistung: number): number | null {
    const w = werte
        .filter((x) => x.ts > von && x.ts <= bis)
        .map((x) => x.watt)
        .sort((a, b) => a - b);
    if (w.length < MIN_WERTE) return null;
    const streuung = anteil(w, 0.9) - anteil(w, 0.1);
    return streuung <= Math.max(100, nennleistung * 0.2) ? anteil(w, 0.5) : null;
}

/** Wie ruhigerWert, aber null, solange die Leistung noch steigt oder faellt (langsamer Anlauf, Einschaltspitze) */
function stabilerWert(werte: Messpunkt[], von: number, bis: number, nennleistung: number): number | null {
    const mitte = (von + bis) / 2;
    const anfang = ruhigerWert(werte, von, mitte, nennleistung);
    const ende = ruhigerWert(werte, mitte, bis, nennleistung);
    if (anfang === null || ende === null || Math.abs(ende - anfang) > Math.max(50, nennleistung * 0.05)) return null;
    return ruhigerWert(werte, von, bis, nennleistung);
}

/**
 * Sucht nach dem Schaltbefehl den einen Sprung in der erwarteten Richtung.
 * 0 = kein Sprung, null = nicht messbar, 'mehrdeutig' = es kam noch ein aehnliches Geraet dazu.
 */
function findeSprung(
    werte: Messpunkt[],
    befehl: number,
    nennleistung: number,
    an: boolean,
): number | null | 'mehrdeutig' {
    const stellen = werte.filter((w) => w.ts > befehl && w.ts <= befehl + REAKTION_MS);
    const spruenge: Messpunkt[] = [];
    for (const { ts } of stellen) {
        const vorher = stabilerWert(werte, ts - SPRUNG_VORHER_MS, ts - 1, nennleistung);
        const nachher = stabilerWert(werte, ts + SPRUNG_ANLAUF_MS, ts + SPRUNG_NACHHER_MS, nennleistung);
        if (vorher !== null && nachher !== null) spruenge.push({ ts, watt: an ? nachher - vorher : vorher - nachher });
    }
    if (!spruenge.length) return null;
    const groesster = spruenge.reduce((a, b) => (b.watt > a.watt ? b : a));
    if (groesster.watt < nennleistung * RUHE_ANTEIL) {
        // "Zieht nichts" gilt nur, wenn die ganze Zeit ueber Ruhe war
        const ruhig = spruenge.every((s) => s.watt > -nennleistung * RUHE_ANTEIL);
        return ruhig && spruenge.length >= stellen.length * 0.9 ? 0 : null;
    }
    const zweiter = spruenge.some(
        (s) => Math.abs(s.ts - groesster.ts) > SPRUNG_VORHER_MS && s.watt >= nennleistung * MIN_ANTEIL,
    );
    return zweiter ? 'mehrdeutig' : groesster.watt;
}

function plausibel(watt: number, nennleistung: number): boolean {
    return watt >= nennleistung * MIN_ANTEIL && watt <= nennleistung * MAX_ANTEIL;
}

/** Lernt die echte Leistung digitaler Geraete aus dem Sprung im Hausverbrauch beim Schalten. */
export class Leistungslerner {
    private werte: Messpunkt[] = [];
    private offen: { ts: number; id: string; nennleistung: number; an: boolean } | null = null;

    constructor(private readonly gelernt: Record<string, number[]> = {}) {}

    messwert(ts: number, watt: number): void {
        this.werte.push({ ts, watt });
        while (this.werte[0].ts < ts - PUFFER_MS) this.werte.shift();
    }

    /** Geraet, dessen Schaltvorgang gerade gemessen wird */
    get misst(): string | null {
        return this.offen?.id ?? null;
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

        const vorher = ruhigerWert(this.werte, o.ts - VORHER_MS, o.ts, o.nennleistung);
        const nachher = ruhigerWert(this.werte, o.ts + ANLAUF_MS, o.ts + NACHHER_MS, o.nennleistung);
        if (vorher === null || nachher === null) return null;

        return this.uebernimm(o.id, o.nennleistung, o.an ? nachher - vorher : vorher - nachher);
    }

    /**
     * Wertet schnelle Messwerte rund um den Schaltbefehl aus. Fehlen welche oder ist kein klarer Sprung zu sehen,
     * bleibt die Messung offen und auswerten() entscheidet spaeter anhand der langsamen Werte.
     */
    auswertenSchnell(werte: Messpunkt[], befehl: number): Lernergebnis | null {
        const o = this.offen;
        if (!o) return null;
        const zeiten = [befehl - SPRUNG_VORHER_MS, ...werte.map((w) => w.ts), befehl + REAKTION_MS + SPRUNG_NACHHER_MS];
        if (zeiten.some((t, i) => i > 0 && t - zeiten[i - 1] > MAX_LUECKE_MS)) return null;

        const watt = findeSprung(werte, befehl, o.nennleistung, o.an);
        if (watt === null || watt === 0) return null;
        this.offen = null;
        return watt === 'mehrdeutig' ? null : this.uebernimm(o.id, o.nennleistung, watt);
    }

    private uebernimm(id: string, nennleistung: number, gemessen: number): Lernergebnis | null {
        const watt = Math.round(gemessen);
        if (Math.abs(watt) < nennleistung * RUHE_ANTEIL) return { id, watt: 0 };
        if (!plausibel(watt, nennleistung)) return null;
        this.gelernt[id] = [...(this.gelernt[id] || []), watt].slice(-BEHALTEN);
        return { id, watt };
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
}
