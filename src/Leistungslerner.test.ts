import { expect } from 'chai';
import { Leistungslerner, Messpunkt, SCHNELL_NACHHER_MS, SCHNELL_VORHER_MS } from './Leistungslerner';

const S = 1000;

/** Zaehler, der alle 2 s einen Wert liefert */
class Zaehler {
    t = 1_000_000;
    haus = 1000;
    constructor(readonly l: Leistungslerner) {}

    laufe(sekunden: number, wert: (s: number) => number = () => this.haus): void {
        for (let s = 0; s < sekunden; s += 2) {
            this.t += 2 * S;
            this.l.messwert(this.t, wert(s) + (s % 4 ? 15 : -15));
        }
    }

    /** Schaltet ein Geraet mit 1000 W Nennleistung, das tatsaechlich `echt` W zieht */
    schalte(an: boolean, echt: number): ReturnType<Leistungslerner['auswerten']> {
        this.laufe(30);
        this.l.geschaltet(this.t, 'd', 1000, an);
        this.haus += an ? echt : -echt;
        this.laufe(40);
        return this.l.auswerten(this.t);
    }
}

describe('Leistungslerner', () => {
    it('lernt aus Ein- und Ausschalten und nutzt den Wert ab drei Messungen', () => {
        const z = new Zaehler(new Leistungslerner());
        expect(z.schalte(true, 800)?.watt).to.be.within(780, 820);
        z.schalte(false, 800);
        expect(z.l.watt('d', 1000)).to.equal(1000);
        z.schalte(true, 800);
        expect(z.l.watt('d', 1000)).to.be.within(780, 820);
    });

    it('lernt nichts, wenn das Geraet gerade nichts zieht', () => {
        const z = new Zaehler(new Leistungslerner());
        for (let i = 0; i < 4; i++) expect(z.schalte(i % 2 === 0, 0)).to.deep.equal({ id: 'd', watt: 0 });
        expect(z.l.watt('d', 1000)).to.equal(1000);
    });

    it('verwirft unruhige Messungen und unplausible Werte', () => {
        const z = new Zaehler(new Leistungslerner());
        z.laufe(30);
        z.l.geschaltet(z.t, 'd', 1000, true);
        z.laufe(40, (s) => (s < 20 ? 2000 : 4500)); // jemand schaltet den Herd ein
        expect(z.l.auswerten(z.t)).to.equal(null);
        expect(z.schalte(true, 6000)).to.equal(null);
    });

    it('verwirft die Messung, wenn gleichzeitig etwas anderes geschaltet wurde', () => {
        const z = new Zaehler(new Leistungslerner());
        z.laufe(30);
        z.l.geschaltet(z.t, 'd', 1000, true);
        z.l.verwerfen();
        z.haus += 800;
        z.laufe(40);
        expect(z.l.auswerten(z.t)).to.equal(null);
    });

    it('ein Ausreisser aendert den gelernten Wert kaum', () => {
        const z = new Zaehler(new Leistungslerner());
        for (const w of [800, 800, 800, 800, 1500]) {
            z.schalte(true, w);
            z.haus = 1000;
        }
        expect(z.l.watt('d', 1000)).to.be.within(780, 820);
    });

    it('uebersteht einen Neustart und ignoriert Gelerntes, wenn die Einstellung nicht mehr passt', () => {
        const z = new Zaehler(new Leistungslerner());
        for (let i = 0; i < 3; i++) z.schalte(i % 2 === 0, 800);
        const neu = new Leistungslerner(JSON.parse(JSON.stringify(z.l.speichern())) as Record<string, number[]>);
        expect(neu.watt('d', 1000)).to.be.within(780, 820);
        expect(neu.watt('d', 5000)).to.equal(5000);
    });

    it('lernt nichts ohne Zaehlerwerte', () => {
        const l = new Leistungslerner();
        l.geschaltet(100_000, 'd', 1000, true);
        expect(l.auswerten(140_000)).to.equal(null);
    });
});

describe('Leistungslerner mit schnellem Zaehler', () => {
    const befehl = 1_000_000;

    /** Alle 200 ms ein Wert, t = Sekunden seit dem Schaltbefehl */
    function werte(watt: (t: number) => number): Messpunkt[] {
        const w: Messpunkt[] = [];
        for (let ms = -SCHNELL_VORHER_MS; ms <= SCHNELL_NACHHER_MS; ms += 200) {
            w.push({ ts: befehl + ms, watt: watt(ms / S) + (ms % 400 ? 15 : -15) });
        }
        return w;
    }

    function miss(watt: (t: number) => number, an = true): number | null {
        const l = new Leistungslerner();
        l.geschaltet(befehl, 'd', 1000, an);
        return l.auswertenSchnell(werte(watt), befehl)?.watt ?? null;
    }

    it('findet den Sprung, auch verzoegert, mit Anlaufspitze oder beim Ausschalten', () => {
        expect(miss((t) => (t > 0.3 ? 1800 : 1000))).to.be.within(770, 830);
        expect(miss((t) => (t > 6 ? 1800 : 1000))).to.be.within(770, 830);
        expect(miss((t) => (t > 1 ? (t < 1.3 ? 5000 : 1800) : 1000))).to.be.within(770, 830);
        expect(miss((t) => (t > 0.3 ? 1000 : 1800), false)).to.be.within(770, 830);
    });

    it('laesst sich von einem spaeteren kleinen oder ausgehenden Geraet nicht stoeren', () => {
        expect(miss((t) => 1000 + (t > 0.5 ? 800 : 0) + (t > 5 ? 150 : 0))).to.be.within(770, 830);
        expect(miss((t) => 2000 + (t > 0.5 ? 800 : 0) - (t > 5 ? 900 : 0))).to.be.within(770, 830);
    });

    it('verwirft zwei aehnliche Spruenge und Dauerunruhe', () => {
        expect(miss((t) => 1000 + (t > 0.5 ? 800 : 0) + (t > 5 ? 900 : 0))).to.equal(null);
        expect(miss((t) => (Math.floor(t) % 2 ? 1000 : 3000))).to.equal(null);
    });

    it('lernt bei langsamem Anlauf oder abklingender Spitze keinen falschen Wert', () => {
        for (const dauer of [2, 5, 10]) {
            const rampe = miss((t) => 1000 + 800 * Math.min(Math.max(t / dauer, 0), 1));
            if (rampe !== null) expect(rampe, `Anlauf ${dauer} s`).to.be.within(700, 900);
            const spitze = miss((t) => (t > 0 ? 1800 + 1000 * Math.max(1 - t / dauer, 0) : 1000));
            if (spitze !== null) expect(spitze, `Spitze ${dauer} s`).to.be.within(700, 900);
        }
    });

    it('ueberlaesst unklare Faelle den langsamen Werten, aehnliche Spruenge aber nicht', () => {
        const offen = (watt: (t: number) => number): string | null => {
            const l = new Leistungslerner();
            l.geschaltet(befehl, 'd', 1000, true);
            expect(l.auswertenSchnell(werte(watt), befehl)).to.equal(null);
            return l.misst;
        };
        expect(offen((t) => 1000 + 800 * Math.min(Math.max(t / 5, 0), 1))).to.equal('d');
        expect(offen(() => 1000)).to.equal('d');
        expect(offen((t) => 1000 + (t > 0.5 ? 800 : 0) + (t > 5 ? 900 : 0))).to.equal(null);
    });

    it('nimmt bei fehlenden schnellen Werten die langsamen', () => {
        const z = new Zaehler(new Leistungslerner());
        z.laufe(30);
        z.l.geschaltet(z.t, 'd', 1000, true);
        expect(z.l.auswertenSchnell([], z.t)).to.equal(null);
        z.haus += 800;
        z.laufe(40);
        expect(z.l.auswerten(z.t)?.watt).to.be.within(780, 820);
    });

    it('misst jeden Schaltvorgang nur einmal', () => {
        const l = new Leistungslerner();
        l.geschaltet(befehl, 'd', 1000, true);
        expect(
            l.auswertenSchnell(
                werte((t) => (t > 0 ? 1800 : 1000)),
                befehl,
            ),
        ).to.not.equal(null);
        expect(l.misst).to.equal(null);
        expect(l.auswerten(befehl + 60 * S)).to.equal(null);
    });
});
