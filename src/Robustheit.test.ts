import { expect } from 'chai';
import { Datenwaechter, Messwerte } from './evcc';
import { Aktion, Geraet, GeraetStatus, Gespeichert, Steuerung, SteuerungConfig } from './Steuerung';

const TICK = 20_000;
const MIN = 3; // Takte pro Minute
const CFG: SteuerungConfig = {
    testlauf: false,
    startSoc: 90,
    testSoc: 97,
    minPv: 500,
    reserve: 100,
    kp: 0.2,
    ki: 0.01,
};

function geraet(id: string, priority: number, verbrauch: number, extra: Partial<Geraet> = {}): Geraet {
    const basis = { analog: false, min: 0, max: 100, mindestzeitMs: 120_000, maxLaufzeitMs: 0 };
    return { id, priority, verbrauch, ...basis, ...extra };
}

/** Haus, in dem Befehle verloren gehen und Geraete runden koennen */
class Haus {
    jetzt = new Date(2026, 5, 1, 10).getTime();
    pv = 5000;
    grundlast = 1000;
    soc = 93;
    maxEntladen = 20_000;
    ausfall = false;
    aktionen: (Aktion & { takt: number })[] = [];
    status: Record<string, GeraetStatus> = {};
    /** Was das Geraet aus dem Befehl macht, null = Befehl geht verloren */
    reagiere: (a: Aktion) => number | null = (a) => a.wert;
    takt = 0;
    private mess: Messwerte;

    constructor(
        readonly geraete: Geraet[],
        public st = new Steuerung(geraete, CFG),
    ) {
        for (const g of geraete) this.status[g.id] = { verfuegbar: true, auto: true, wert: 0, bestaetigt: true };
        this.mess = this.messe();
    }

    last(): number {
        return this.geraete.reduce((s, g) => s + (g.verbrauch * this.status[g.id].wert) / 100, 0);
    }

    private messe(): Messwerte {
        const verbrauch = this.grundlast + this.last();
        const pv = this.soc >= 97 ? Math.min(this.pv, verbrauch) : this.pv;
        const batterie = Math.min(verbrauch - pv, this.maxEntladen);
        return { netz: verbrauch - pv - batterie, batterie, pv, soc: this.soc };
    }

    takte(n: number, vorher: (i: number) => void = () => undefined): void {
        for (let i = 0; i < n; i++) {
            vorher(i);
            this.jetzt += TICK;
            this.takt++;
            for (const a of this.st.tick(this.jetzt, this.ausfall ? null : this.mess, this.status)) {
                this.aktionen.push({ ...a, takt: this.takt });
                const wert = this.reagiere(a);
                if (wert !== null) this.status[a.id].wert = wert;
            }
            this.mess = this.messe();
        }
    }

    neustart(pauseMs: number): void {
        this.jetzt += pauseMs;
        this.st = new Steuerung(this.geraete, CFG, JSON.parse(JSON.stringify(this.st.speichern())) as Gespeichert);
    }
}

describe('Ausschalten', () => {
    function laufend(): Haus {
        const h = new Haus([geraet('d1', 1, 2000)]);
        h.takte(30);
        expect(h.last()).to.equal(2000);
        return h;
    }

    it('wiederholt einen verlorenen Aus-Befehl', () => {
        const h = laufend();
        h.reagiere = () => null;
        h.ausfall = true;
        h.takte(10);
        expect(h.last()).to.equal(2000);
        h.reagiere = (a) => a.wert;
        h.takte(15);
        expect(h.last()).to.equal(0);
    });

    it('laesst ein Geraet in Ruhe, das nach bestaetigtem Aus wieder angeht', () => {
        const h = laufend();
        h.ausfall = true;
        h.takte(2);
        expect(h.last()).to.equal(0);
        h.status.d1.wert = 100;
        const vorher = h.aktionen.length;
        h.takte(60);
        expect(h.aktionen.length).to.equal(vorher);
    });

    it('fasst nicht nach, wenn der Benutzer das Geraet ueber ioBroker wieder einschaltet', () => {
        const h = laufend();
        h.ausfall = true;
        h.takte(1);
        h.status.d1 = { ...h.status.d1, wert: 100, bestaetigt: false };
        const vorher = h.aktionen.length;
        h.takte(60);
        expect(h.aktionen.length).to.equal(vorher);
    });

    it('schaltet nach dem Neustart aus, was beim Beenden nicht erreichbar war', () => {
        const h = laufend();
        h.status.d1.verfuegbar = false;
        expect(h.st.beende(h.jetzt, h.status)).to.deep.equal(['d1']);
        h.neustart(3600_000);
        h.ausfall = true;
        h.takte(5);
        h.status.d1.verfuegbar = true;
        h.takte(5);
        expect(h.last()).to.equal(0);
    });

    it('fasst nach dem Neustart nur kurze Zeit nach, wenn das Geraet beim Beenden erreichbar war', () => {
        for (const [pause, last] of [
            [30_000, 0],
            [3600_000, 2000],
        ]) {
            const h = laufend();
            h.st.beende(h.jetzt, h.status);
            h.neustart(pause);
            h.ausfall = true;
            h.takte(5);
            expect(h.last()).to.equal(last);
        }
    });

    it('schaltet ein Geraet aus, dessen Befehl einen Fehler meldete', () => {
        const h = laufend();
        h.st.fehlgeschlagen(h.jetzt, 'd1');
        h.takte(5);
        expect(h.last()).to.equal(0);
        expect(h.aktionen.length).to.equal(2);
    });
});

describe('Eingriffe von Hand (stufenlos)', () => {
    const heizung = (): Haus => new Haus([geraet('a', 1, 6000, { analog: true })]);

    it('haelt Runden nicht fuer einen Eingriff', () => {
        const h = heizung();
        h.reagiere = (a) => Math.ceil(a.wert / 5) * 5;
        h.takte(60);
        expect(h.last()).to.be.above(3000);
        h.ausfall = true;
        h.takte(1);
        expect(h.last()).to.equal(0);
    });

    it('laesst eine von Hand ausgeschaltete Heizung aus, auch wenn sich das Budget staendig aendert', () => {
        const h = heizung();
        const wechsel = (i: number): void => void (h.pv = i % 2 ? 5000 : 3000);
        h.takte(40, wechsel);
        expect(h.last()).to.be.above(0);
        h.status.a.wert = 0;
        const vorher = h.aktionen.length;
        h.takte(60, wechsel);
        expect(h.aktionen.length).to.equal(vorher);
    });

    it('gibt eine von Hand verstellte Heizung ab', () => {
        const h = heizung();
        h.takte(60);
        h.status.a.wert = 95;
        h.takte(3);
        h.ausfall = true;
        h.takte(3);
        expect(h.status.a.wert).to.equal(95);
    });
});

describe('Schaltverhalten', () => {
    it('laesst ein Geraet an, wenn nur dem wartenden Leistung fehlt', () => {
        const h = new Haus([geraet('d1', 1, 2000), geraet('a', 2, 6000, { analog: true }), geraet('d2', 3, 1000)]);
        h.takte(60 * MIN);
        expect(h.aktionen.filter((a) => a.id === 'd1').map((a) => a.wert)).to.deep.equal([100]);
    });

    it('nimmt bei Netzbezug zuerst die unwichtigere stufenlose Heizung zurueck', () => {
        const h = new Haus([geraet('d1', 1, 1000), geraet('a', 2, 6000, { analog: true })]);
        h.maxEntladen = 0;
        h.pv = 7000;
        h.takte(30 * MIN);
        expect(h.last()).to.be.above(5000);
        h.pv = 3500;
        h.takte(4);
        expect(h.last()).to.be.below(2600);
        h.takte(30 * MIN);
        expect(h.aktionen.filter((a) => a.id === 'd1').map((a) => a.wert)).to.deep.equal([100]);
        expect(h.last()).to.be.within(2100, 2500);
    });

    it('schaltet bei Netzbezug alles Digitale aus, wenn es sonst nicht reicht', () => {
        const h = new Haus([geraet('d1', 1, 2000), geraet('d2', 2, 1500)]);
        h.takte(30 * MIN);
        expect(h.last()).to.equal(3500);
        h.maxEntladen = 0;
        h.pv = 600;
        h.takte(5);
        expect(h.last()).to.equal(0);
    });

    it('schaltet eine Heizung mit Mindestwert nicht staendig an und aus', () => {
        const h = new Haus([geraet('a', 1, 6000, { analog: true, min: 30 })]);
        h.takte(40 * MIN, (i) => void (h.pv = 2900 + (i % 6 < 3 ? 150 : -150)));
        const wechsel = h.aktionen.filter((a, i) => !a.wert !== !(h.aktionen[i - 1]?.wert ?? 0));
        expect(wechsel.length).to.be.below(12);
        for (const a of h.aktionen) expect(a.wert === 0 || a.wert >= 30).to.equal(true);
    });

    it('haelt die Mindestzeit auch ein, wenn die PV-Leistung kurz unter die Grenze faellt', () => {
        const h = new Haus([geraet('d1', 1, 800)]);
        h.grundlast = 100;
        h.takte(90 * MIN, (i) => void (h.pv = i % 18 < 15 ? 3000 : 200));
        expect(h.aktionen.length).to.be.above(1);
        for (const [i, a] of h.aktionen.entries()) {
            if (i && a.wert) expect(a.takt - h.aktionen[i - 1].takt).to.be.at.least(5 * MIN);
        }
        expect(h.aktionen.length).to.be.below(20);
    });

    it('schaltet nicht aus, wenn die PV-Leistung nur kurz knapp unter der Grenze liegt', () => {
        const h = new Haus([geraet('d1', 1, 800)]);
        h.grundlast = 100;
        h.pv = 900;
        h.takte(15 * MIN);
        expect(h.last()).to.equal(800);
        h.takte(60 * MIN, (i) => void (h.pv = i % 15 < 12 ? 1100 : 450));
        expect(h.aktionen.length).to.equal(1);
    });

    it('sucht bei voller Batterie auch dann, wenn das Haus fast nichts braucht', () => {
        const h = new Haus([geraet('d1', 1, 2000)]);
        h.soc = 100;
        h.grundlast = 400;
        h.takte(5 * MIN);
        expect(h.last()).to.equal(2000);
        const nacht = new Haus([geraet('d1', 1, 2000)]);
        nacht.soc = 100;
        nacht.pv = 0;
        nacht.takte(30 * MIN);
        expect(nacht.aktionen).to.deep.equal([]);
    });
});

describe('Meldung an evcc', () => {
    it('zaehlt ein Geraet nicht mit, das beim Messen keinen Strom zog', () => {
        for (const echt of [0, 2000]) {
            const h = new Haus([geraet('d1', 1, 2000)]);
            h.takte(40, () => {
                for (let s = 2; s <= 20; s += 2) {
                    h.st.hausverbrauch(h.jetzt + s * 1000, 1000 + (h.status.d1.wert / 100) * echt);
                }
            });
            expect(h.st.leistung()).to.equal(2000);
            expect(h.st.gemeldeteLeistung()).to.equal(echt);
        }
    });
});

describe('Datenwaechter', () => {
    const pruefe = (mess: (i: number) => Messwerte): string[] => {
        const w = new Datenwaechter();
        return Array.from({ length: 20 }, (_, i) => w.pruefe(mess(i), i * TICK));
    };

    it('erkennt einen einzelnen eingefrorenen Messwert', () => {
        const e = pruefe((i) => ({ netz: i, batterie: -4000, pv: 5000 + i, soc: 93 }));
        expect(e[10]).to.equal('ok');
        expect(e[19]).to.equal('ausfall');
    });

    it('stoert sich nicht an einer ruhenden Batterie', () => {
        const e = pruefe((i) => ({ netz: i, batterie: 0, pv: 5000 + i, soc: 100 }));
        expect(e.every((x) => x === 'ok')).to.equal(true);
    });
});
