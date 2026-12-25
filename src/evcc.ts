/** Leistungen in W. netz: + Bezug / - Einspeisung, batterie: + Entladen / - Laden (wie in evcc) */
export interface Messwerte {
    netz: number;
    batterie: number;
    pv: number;
    soc: number;
}

interface EvccState {
    grid?: { power?: unknown };
    battery?: { power?: unknown; soc?: unknown };
    pvPower?: unknown;
}

function zahl(wert: unknown): number | null {
    return typeof wert === 'number' && Number.isFinite(wert) ? wert : null;
}

/** Liest die benoetigten Werte aus /api/state. null, sobald ein Wert fehlt - es wird nie mit 0 weitergerechnet. */
export function parseEvccState(antwort: unknown): Messwerte | null {
    const state = antwort as EvccState | null;
    const netz = zahl(state?.grid?.power);
    const batterie = zahl(state?.battery?.power);
    const pv = zahl(state?.pvPower);
    const soc = zahl(state?.battery?.soc);
    if (netz === null || batterie === null || pv === null || soc === null) return null;
    return { netz, batterie, pv, soc };
}

type Leistung = 'netz' | 'batterie' | 'pv';
/** Kleine Leistungen stehen auch bei heilen Zaehlern lange still, z. B. die Batterie bei 0 W */
const EINGEFROREN_AB = 100;

/** Erkennt Ausfaelle und eingefrorene Werte (evcc behaelt bei einem Zaehlerausfall den letzten Wert). */
export class Datenwaechter {
    private schluessel = '';
    private letzteAenderung = 0;
    private readonly einzeln: Partial<Record<Leistung, { wert: number; seit: number }>> = {};
    private letzterEmpfang = -Infinity;

    constructor(
        private readonly maxAusfallMs = 60_000,
        private readonly maxUnveraendertMs = 300_000,
    ) {}

    /** 'ok' = regeln, 'warten' = kurzer Aussetzer, 'ausfall' = Geraete ausschalten */
    pruefe(mess: Messwerte | null, jetzt: number): 'ok' | 'warten' | 'ausfall' {
        if (!mess) return jetzt - this.letzterEmpfang > this.maxAusfallMs ? 'ausfall' : 'warten';
        this.letzterEmpfang = jetzt;
        const neu = JSON.stringify(mess);
        if (neu !== this.schluessel) {
            this.schluessel = neu;
            this.letzteAenderung = jetzt;
        }
        let aelteste = this.letzteAenderung;
        // Faellt nur ein Zaehler aus, aendern sich die anderen weiter. Deshalb jeden einzeln pruefen.
        for (const name of ['netz', 'batterie', 'pv'] as const) {
            const alt = this.einzeln[name];
            if (alt?.wert !== mess[name]) this.einzeln[name] = { wert: mess[name], seit: jetzt };
            else if (Math.abs(alt.wert) >= EINGEFROREN_AB) aelteste = Math.min(aelteste, alt.seit);
        }
        return jetzt - aelteste > this.maxUnveraendertMs ? 'ausfall' : 'ok';
    }
}

export async function holeEvccState(basisUrl: string, timeoutMs = 8000): Promise<unknown> {
    const url = basisUrl.trim().replace(/\/+$/, '') + '/api/state';
    const antwort = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!antwort.ok) throw new Error(`evcc antwortet mit HTTP ${antwort.status}`);
    return antwort.json();
}
