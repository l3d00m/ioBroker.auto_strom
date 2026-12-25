/** Objekt aus ioBroker, so weit es fuer den Namen gebraucht wird */
export interface Namensquelle {
    type?: string;
    name?: string | Record<string, string | undefined>;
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

/** Datenpunkte, an denen ein Geraet melden kann, ob es erreichbar ist */
export function onlineIds(id: string): string[] {
    const teile = id.split('.');
    // neben dem Datenpunkt (sonoff) oder direkt am Geraet (shelly)
    return [[...teile.slice(0, -1), 'alive'].join('.'), [...teile.slice(0, 3), 'online'].join('.')];
}

/** online = null, wenn das Geraet es nicht meldet */
export function zustandstext(wert: unknown, online: boolean | null, an: boolean): string {
    if (wert === undefined || wert === null) return '🟠 nicht gefunden';
    if (online === false) return '🔴 offline';
    return an ? '🟢 an' : '⚪ aus';
}
