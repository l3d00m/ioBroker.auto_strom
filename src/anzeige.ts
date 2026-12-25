/** Objekt aus ioBroker, so weit es fuer den Namen gebraucht wird */
export interface Namensquelle {
    type?: string;
    name?: string | Record<string, string | undefined>;
}

export interface Uebersichtszeile {
    name: string;
    aktiv: boolean;
    watt: number;
    zustand: string;
}

/** Anhaengsel, die den Datenpunkt beschreiben und nicht das Geraet */
const ANHAENGSEL = /(^|[\s_-]+)(power|dimmer|autostrom|switch|schalter|state)$/i;

function kuerze(name: Namensquelle['name']): string {
    let text = (typeof name === 'object' ? name.de || name.en : name) || '';
    while (ANHAENGSEL.test(text)) text = text.replace(ANHAENGSEL, '');
    return text.replace(/[_\s]+/g, ' ').trim();
}

/**
 * Lesbarer Name aus den Objekten, die es in ioBroker schon gibt.
 * @param objekte der Datenpunkt selbst, danach die Ebenen darueber
 */
export function geraetename(id: string, objekte: (Namensquelle | null | undefined)[]): string {
    const geraet = objekte.slice(1).find((o) => o?.type === 'device');
    return kuerze(objekte[0]?.name) || kuerze(geraet?.name) || id;
}

function html(text: string): string {
    return text.replace(/[&<>"]/g, (z) => `&#${z.charCodeAt(0)};`);
}

/** Alle Geraete in Schaltreihenfolge als Tabelle fuer die Einstellungsseite */
export function uebersicht(zeilen: Uebersichtszeile[]): string {
    if (!zeilen.length) return 'Noch keine Geräte eingetragen.';
    const zelle = 'style="padding:4px 16px 4px 0;text-align:left"';
    const inhalt = zeilen.map((z, i) => {
        const spalten = [`${i + 1}.`, html(z.name), z.aktiv ? '✔ aktiv' : '–', `${z.watt} W`, html(z.zustand)];
        const stil = z.aktiv ? 'font-weight:bold' : 'opacity:0.7';
        return `<tr style="${stil}">${spalten.map((s) => `<td ${zelle}>${s}</td>`).join('')}</tr>`;
    });
    const kopf = ['', 'Gerät', 'Automatik', 'Leistung', 'Zustand'].map((s) => `<th ${zelle}>${s}</th>`).join('');
    return `<table style="border-collapse:collapse"><tr>${kopf}</tr>${inhalt.join('')}</table>`;
}
