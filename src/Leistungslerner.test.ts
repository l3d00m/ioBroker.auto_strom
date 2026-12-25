import { expect } from 'chai';
import { Leistungslerner } from './Leistungslerner';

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
