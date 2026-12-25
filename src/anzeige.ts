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
