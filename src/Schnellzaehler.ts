import { Socket } from 'net';
import { Messpunkt } from './Leistungslerner';

const TAKT_MS = 200;
const TIMEOUT_MS = 1000;
/** Gesamtwirkleistung in W als Float32 (Eastron SDM) */
const REGISTER_LEISTUNG = 52;

/** Zerlegt "adresse" oder "adresse:port", null = ungueltig */
export function parseAdresse(text: string): { host: string; port: number } | null {
    const m = /^([^\s:/]+)(?::(\d{1,5}))?$/.exec(text.trim());
    const port = Number(m?.[2] ?? 502);
    return m && port > 0 && port < 65536 ? { host: m[1], port } : null;
}

/** Liest den Hauszaehler fuer kurze Zeit direkt per Modbus TCP, viel schneller als ueber ioBroker. */
export class Schnellzaehler {
    readonly werte: Messpunkt[] = [];
    private readonly socket = new Socket();
    private timer: ReturnType<typeof setTimeout> | undefined;
    private puffer = Buffer.alloc(0);
    private nummer = 0;
    private gestoppt = false;

    constructor(
        private readonly ziel: { host: string; port: number },
        private readonly geraeteId: number,
    ) {}

    /** Verbindet und liest dann im Hintergrund weiter bis stopp(). Wirft, wenn keine Verbindung zustande kommt. */
    start(): Promise<void> {
        return new Promise((resolve, reject) => {
            const zuSpaet = setTimeout(() => this.socket.destroy(new Error('Zeitüberschreitung')), TIMEOUT_MS);
            this.socket.on('error', reject); // nach dem Verbinden wirkungslos, es fehlen dann nur Werte
            this.socket.on('close', () => {
                clearTimeout(zuSpaet);
                this.stopp();
                reject(new Error('Verbindung geschlossen'));
            });
            this.socket.on('data', (d) => this.empfange(d));
            this.socket.connect(this.ziel.port, this.ziel.host, () => {
                clearTimeout(zuSpaet);
                this.frage();
                resolve();
            });
        });
    }

    stopp(): void {
        this.gestoppt = true;
        clearTimeout(this.timer);
        this.socket.destroy();
    }

    private frage(): void {
        if (this.gestoppt) return;
        const b = Buffer.alloc(12);
        this.nummer = (this.nummer + 1) & 0xffff;
        b.writeUInt16BE(this.nummer, 0);
        b.writeUInt16BE(6, 4);
        b.writeUInt8(this.geraeteId, 6);
        b.writeUInt8(4, 7);
        b.writeUInt16BE(REGISTER_LEISTUNG, 8);
        b.writeUInt16BE(2, 10);
        this.socket.write(b);
        // Ohne Antwort abbrechen, der Lerner nimmt dann die Werte aus ioBroker
        this.timer = setTimeout(() => this.stopp(), TIMEOUT_MS);
    }

    private empfange(daten: Buffer): void {
        this.puffer = Buffer.concat([this.puffer, daten]);
        while (this.puffer.length >= 6) {
            const laenge = 6 + this.puffer.readUInt16BE(4);
            if (this.puffer.length < laenge) return;
            const antwort = this.puffer.subarray(0, laenge);
            this.puffer = this.puffer.subarray(laenge);
            if (antwort.readUInt16BE(0) !== this.nummer) continue;

            clearTimeout(this.timer);
            const gueltig = laenge === 13 && antwort[6] === this.geraeteId && antwort[7] === 4 && antwort[8] === 4;
            const watt = gueltig ? antwort.readFloatBE(9) : NaN;
            if (!Number.isFinite(watt)) return this.stopp();
            this.werte.push({ ts: Date.now(), watt });
            this.timer = setTimeout(() => this.frage(), TAKT_MS);
        }
    }
}
