import { expect } from 'chai';
import { AddressInfo, createServer, Server } from 'net';
import { parseAdresse, Schnellzaehler } from './Schnellzaehler';

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('Schnellzaehler', () => {
    let server: Server | undefined;
    afterEach(() => server?.close());

    async function starte(antwort: (anfrage: Buffer) => Buffer | null): Promise<Schnellzaehler> {
        server = createServer((s) => {
            s.on('error', () => undefined);
            s.on('data', (d) => {
                const a = antwort(d);
                if (!a) return;
                // Zerteilt senden: TCP garantiert keine ganzen Antworten
                s.write(a.subarray(0, 5));
                setTimeout(() => s.write(a.subarray(5)), 5);
            });
        });
        await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
        return new Schnellzaehler({ host: '127.0.0.1', port: (server.address() as AddressInfo).port }, 2);
    }

    function leistung(anfrage: Buffer, watt: number): Buffer {
        const b = Buffer.alloc(13);
        anfrage.copy(b, 0, 0, 2);
        b.writeUInt16BE(7, 4);
        b.set([2, 4, 4], 6);
        b.writeFloatBE(watt, 9);
        return b;
    }

    it('liest mehrere Werte pro Sekunde', async () => {
        const anfragen: Buffer[] = [];
        const z = await starte((d) => {
            anfragen.push(d);
            return leistung(d, 1234.5);
        });
        await z.start();
        await pause(700);
        z.stopp();
        expect(z.werte.length).to.be.within(2, 4);
        expect(z.werte[0].watt).to.equal(1234.5);
        expect([...anfragen[0].subarray(4)]).to.deep.equal([0, 6, 2, 4, 0, 52, 0, 2]);
    });

    it('hoert bei einer Fehlerantwort auf', async () => {
        const z = await starte((d) => Buffer.from([d[0], d[1], 0, 0, 0, 3, 2, 0x84, 2]));
        await z.start();
        await pause(300);
        expect(z.werte).to.deep.equal([]);
    });

    it('meldet, wenn keine Verbindung moeglich ist', async () => {
        const z = await starte(() => null);
        await new Promise((r) => server!.close(r));
        let fehler = '';
        await z.start().catch((e: Error) => (fehler = e.message));
        expect(fehler).to.not.equal('');
    });

    it('versteht Adressen mit und ohne Port', () => {
        expect(parseAdresse('zaehler.local')).to.deep.equal({ host: 'zaehler.local', port: 502 });
        expect(parseAdresse(' zaehler:1502 ')).to.deep.equal({ host: 'zaehler', port: 1502 });
        for (const falsch of ['', 'http://zaehler', 'zaehler:0', 'zaehler:99999']) {
            expect(parseAdresse(falsch)).to.equal(null);
        }
    });
});
