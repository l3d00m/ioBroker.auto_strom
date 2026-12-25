import { expect } from 'chai';
import { Datenwaechter, Messwerte, parseEvccState } from './evcc';
import { PiRegler } from './PiRegler';
import { Aktion, Geraet, GeraetStatus, Gespeichert, Steuerung, SteuerungConfig } from './Steuerung';

const TICK = 20_000;
const START = new Date(2026, 5, 1, 10).getTime();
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
    return {
        id,
        priority,
        verbrauch,
        analog: false,
        min: 0,
        max: 100,
        mindestzeitMs: 120_000,
        maxLaufzeitMs: 0,
        ...extra,
    };
}

/** Haus mit PV, Batterie und Nulleinspeisung. Messwerte kommen einen Takt verspaetet an. */
class Haus {
    jetzt = START;
    pvMoeglich = 5000;
    grundlast = 1000;
    soc = 93;
    maxLaden = 20000;
    /** So viel kann die Batterie liefern, der Rest kommt aus dem Netz */
    maxEntladen = 20000;
    ausfall = false;
    aktionen: Aktion[] = [];
    status: Record<string, GeraetStatus> = {};
    private verzoegert: Messwerte;

    constructor(
        readonly geraete: Geraet[],
        readonly st: Steuerung,
        soc = 93,
    ) {
        this.soc = soc;
        for (const g of geraete) this.status[g.id] = { verfuegbar: true, auto: true, wert: 0 };
        this.verzoegert = this.messe();
    }

    last(): number {
        return this.geraete.reduce((s, g) => s + (g.verbrauch * this.status[g.id].wert) / 100, 0);
    }

    messe(): Messwerte {
        const verbrauch = this.grundlast + this.last();
        // volle Batterie nimmt nichts mehr auf -> PV wird abgeregelt
        const maxLaden = this.soc >= 97 ? 0 : this.maxLaden;
        const pv = Math.min(this.pvMoeglich, verbrauch + maxLaden);
        const batterie = Math.min(verbrauch - pv, this.maxEntladen);
        return { netz: verbrauch - pv - batterie, batterie, pv, soc: this.soc };
    }

    takte(n: number): void {
        for (let i = 0; i < n; i++) {
            this.jetzt += TICK;
            const akt = this.st.tick(this.jetzt, this.ausfall ? null : this.verzoegert, this.status);
            for (const a of akt) {
                this.aktionen.push(a);
                if (!CFG_TESTLAUF.has(this.st)) this.status[a.id].wert = a.wert;
            }
            this.verzoegert = this.messe();
        }
    }
}
const CFG_TESTLAUF = new WeakSet<Steuerung>();

function haus(geraete: Geraet[], soc = 93, cfg: Partial<SteuerungConfig> = {}): Haus {
    const st = new Steuerung(geraete, { ...CFG, ...cfg });
    if (cfg.testlauf) CFG_TESTLAUF.add(st);
    return new Haus(geraete, st, soc);
}

describe('PiRegler', () => {
    it('laeuft bei Begrenzung nicht auf (Anti-Windup)', () => {
        const pi = new PiRegler(0.2, 0.01);
        for (let i = 0; i < 1000; i++) pi.schritt(5000, 20, 0, 1000);
        let u = 1000;
        for (let i = 0; i < 5; i++) u = pi.schritt(-1000, 20, 0, 1000);
        expect(u).to.equal(0);
    });
});

describe('Steuerung', () => {
    const analog = (): Geraet => geraet('a', 5, 6000, { analog: true });

    it('regelt analog auf die Reserve ein, ohne zu schwingen', () => {
        const h = haus([analog()]);
        let maximum = 0;
        for (let i = 0; i < 40; i++) {
            h.takte(1);
            maximum = Math.max(maximum, h.last());
        }
        expect(h.last()).to.be.within(3700, 3960); // 5000 - 1000 - 100 Reserve
        expect(maximum).to.be.below(4300);
        const vorher = h.aktionen.length;
        h.takte(30);
        expect(h.aktionen.length - vorher).to.be.at.most(1);
    });

    it('folgt einem Wolkenzug nach unten', () => {
        const h = haus([analog()]);
        h.takte(40);
        h.pvMoeglich = 2500;
        h.takte(20);
        expect(h.last()).to.be.within(1200, 1460);
    });

    it('schaltet digital nur ein, wenn mindestens die halbe Leistung frei ist', () => {
        const h = haus([geraet('d1', 1, 2000), geraet('d2', 2, 4500)]);
        h.takte(90); // 1900 W uebrig, d2 braucht mindestens 2250 W
        expect(h.aktionen.map((a) => [a.id, a.wert])).to.deep.equal([['d1', 100]]);
    });

    it('laesst ein etwas zu grosses Geraet in langen Bloecken mitlaufen', () => {
        const h = haus([geraet('d1', 1, 2000), geraet('d2', 2, 2500)]);
        h.takte(270); // 1,5 Stunden
        const d2 = h.aktionen.filter((a) => a.id === 'd2').length;
        expect(h.status.d1.wert).to.equal(100);
        expect(h.aktionen.filter((a) => a.id === 'd1').length).to.equal(1);
        expect(d2).to.be.within(3, 8);
    });

    it('bedient Prioritaeten und fuellt den Rest analog', () => {
        const h = haus([analog(), geraet('d1', 1, 2000)]);
        h.takte(60);
        expect(h.status.d1.wert).to.equal(100);
        expect(h.status.a.wert).to.be.within(28, 32);
    });

    it('findet abgeregelte PV bei voller Batterie (analog)', () => {
        const h = haus([analog()], 98);
        h.takte(80);
        expect(h.last()).to.be.within(4000, 4400);
    });

    it('testet digital bei voller Batterie und sperrt nach Fehlversuch', () => {
        const h = haus([geraet('d1', 1, 2000)], 98);
        h.pvMoeglich = 1500; // nur 500 W frei
        h.takte(60);
        const d = h.aktionen.map((a) => a.wert);
        expect(d.slice(0, 2)).to.deep.equal([100, 0]);
        expect(d.length).to.be.at.most(3);
        h.pvMoeglich = 5000;
        h.takte(100);
        expect(h.status.d1.wert).to.equal(100);
    });

    it('bleibt unter dem Start-SoC aus und schaltet mit Hysterese ab', () => {
        const h = haus([analog()], 89);
        h.takte(20);
        expect(h.aktionen).to.deep.equal([]);
        h.soc = 91;
        h.takte(20);
        h.soc = 88;
        h.takte(3);
        expect(h.last()).to.be.above(0);
        h.soc = 86;
        h.takte(3);
        expect(h.last()).to.equal(0);
    });

    it('schaltet bei Sonnenuntergang und Datenausfall aus', () => {
        const h = haus([geraet('d1', 1, 2000)]);
        h.takte(30);
        expect(h.last()).to.equal(2000);
        h.pvMoeglich = 0;
        h.takte(3);
        expect(h.last()).to.equal(0);

        const h2 = haus([geraet('d1', 1, 2000)]);
        h2.takte(30);
        h2.ausfall = true;
        h2.takte(1);
        expect(h2.last()).to.equal(0);
    });

    it('holt das Ausschalten nach, wenn ein Geraet kurz nicht erreichbar war', () => {
        const h = haus([geraet('d1', 1, 2000)]);
        h.takte(30);
        h.status.d1.verfuegbar = false;
        h.ausfall = true;
        h.takte(2);
        expect(h.last()).to.equal(2000);
        h.status.d1.verfuegbar = true;
        h.takte(1);
        expect(h.last()).to.equal(0);
    });

    it('laesst manuell eingeschaltete Geraete in Ruhe und respektiert manuelles Ausschalten', () => {
        const h = haus([geraet('d1', 1, 2000)]);
        h.status.d1.wert = 100;
        h.takte(20);
        h.soc = 50;
        h.takte(5);
        expect(h.aktionen).to.deep.equal([]);

        const h2 = haus([geraet('d1', 1, 2000)]);
        h2.takte(30);
        h2.status.d1.wert = 0;
        h2.takte(60);
        expect(h2.aktionen.length).to.equal(1);
    });

    it('schaltet aus, wenn die Automatik ausgeschaltet wird', () => {
        const h = haus([geraet('d1', 1, 2000)]);
        h.takte(40);
        expect(h.last()).to.equal(2000);
        h.status.d1.auto = false;
        h.takte(1);
        expect(h.last()).to.equal(0);
    });

    it('haelt die Tageslaufzeit ein', () => {
        const h = haus([geraet('d1', 1, 2000, { maxLaufzeitMs: 10 * 60_000 })]);
        h.takte(120);
        expect(h.aktionen.map((a) => a.wert)).to.deep.equal([100, 0]);
    });

    it('uebernimmt eingeschaltete Geraete nach einem Neustart', () => {
        const g = [geraet('d1', 1, 2000)];
        const h = haus(g);
        h.takte(30);
        const neu = new Steuerung(g, CFG, JSON.parse(JSON.stringify(h.st.speichern())) as Gespeichert);
        expect(neu.leistung()).to.equal(2000);
        expect(neu.tick(h.jetzt + TICK, null, h.status)[0].wert).to.equal(0);
    });

    it('rechnet im Testlauf den gedachten Verbrauch mit', () => {
        const h = haus([geraet('d1', 1, 2000), geraet('d2', 2, 4500)], 93, { testlauf: true });
        h.takte(90);
        expect(h.aktionen.map((a) => [a.id, a.wert])).to.deep.equal([['d1', 100]]);
        expect(h.last()).to.equal(0);
    });
});

describe('Energiekonto (digitale Geraete)', () => {
    const werte = (h: Haus): (string | number)[][] => h.aktionen.map((a) => [a.id, a.wert]);

    it('ueberbrueckt Wolken bis 3 Minuten aus der Batterie', () => {
        const h = haus([geraet('d1', 1, 2000)]);
        h.pvMoeglich = 3500;
        h.takte(40);
        for (const takte of [3, 6, 9]) {
            h.pvMoeglich = 1500; // 1500 W fehlen
            h.takte(takte);
            h.pvMoeglich = 3500;
            h.takte(45);
        }
        expect(werte(h)).to.deep.equal([['d1', 100]]);
    });

    it('schaltet bei langer Wolke aus und danach ohne 15 Minuten Sperre wieder ein', () => {
        const h = haus([geraet('d1', 1, 2000)]);
        h.pvMoeglich = 3500;
        h.takte(40);
        h.pvMoeglich = 1500;
        h.takte(30);
        expect(werte(h)).to.deep.equal([
            ['d1', 100],
            ['d1', 0],
        ]);
        h.pvMoeglich = 3500;
        h.takte(20);
        expect(h.last()).to.equal(2000);
    });

    it('schaltet das unwichtigste Geraet zuerst aus', () => {
        const h = haus([geraet('d1', 1, 2000), geraet('d2', 2, 1500)]);
        h.takte(60);
        expect(h.last()).to.equal(3500);
        h.pvMoeglich = 3300;
        h.takte(40);
        expect(h.status.d1.wert).to.equal(100);
        expect(h.status.d2.wert).to.equal(0);
    });

    it('schaltet bei deutlichem Netzbezug sofort aus und wartet dann laenger', () => {
        const h = haus([geraet('d1', 1, 2000)]);
        h.pvMoeglich = 3500;
        h.maxEntladen = 0;
        h.takte(40);
        expect(h.last()).to.equal(2000);
        h.pvMoeglich = 1500;
        h.takte(4);
        expect(h.last()).to.equal(0);
        h.pvMoeglich = 3500;
        h.takte(40);
        expect(h.last()).to.equal(0);
        h.takte(20);
        expect(h.last()).to.equal(2000);
    });

    it('laesst stufenlose Geraete zuerst nachgeben', () => {
        const h = haus([geraet('d1', 1, 2000), geraet('a', 5, 6000, { analog: true })]);
        h.takte(60);
        expect(h.status.a.wert).to.be.above(25);
        h.pvMoeglich = 3300;
        h.takte(60);
        expect(h.status.d1.wert).to.equal(100);
        expect(h.last()).to.be.within(2000, 2250);
    });

    it('gibt einem wichtigeren stufenlosen Geraet Vorrang', () => {
        const h = haus([geraet('a', 1, 3000, { analog: true }), geraet('d1', 2, 2000)]);
        h.takte(90);
        expect(h.last()).to.be.equal(3000);
        h.pvMoeglich = 6500;
        h.takte(60);
        expect(h.last()).to.equal(5000);
        h.pvMoeglich = 4000;
        h.takte(60);
        expect(h.status.d1.wert).to.equal(0);
        expect(h.status.a.wert).to.be.within(90, 98);
    });

    it('nutzt an wechselhaften Tagen fast den ganzen Ueberschuss, auch mit taktender Kuehlung', () => {
        for (const kuehlung of [0, 2000]) {
            const h = haus([geraet('d1', 1, 2000), geraet('d2', 2, 1500), geraet('d3', 3, 1000)]);
            let zufall = 4711;
            const rnd = (): number => (zufall = (zufall * 16807) % 2147483647) / 2147483647;
            let hell = true;
            let rest = 0;
            let frei = 0;
            let genutzt = 0;
            for (let i = 0; i < 1080; i++) {
                if (rest-- <= 0) {
                    hell = !hell;
                    rest = Math.round(hell ? 3 + rnd() * 40 : 2 + rnd() * 14);
                }
                h.grundlast = 1000 + (i % 90 < 30 ? kuehlung : 0);
                h.pvMoeglich = 1000 + (hell ? 6000 : 1800) * Math.sin((Math.PI * i) / 1080);
                h.takte(1);
                frei += Math.max(0, h.pvMoeglich - h.grundlast - CFG.reserve);
                genutzt += h.last();
            }
            expect(genutzt / frei).to.be.within(0.85, 1.2); // ueber 1: etwas kommt aus der Batterie
            expect(h.aktionen.length).to.be.below(45);
        }
    });
});

describe('Gelernte Leistung', () => {
    it('rechnet nach drei Schaltvorgaengen mit der echten Leistung, auch nach einem Neustart', () => {
        const g = [geraet('d1', 1, 2000)];
        const h = haus(g);
        const echt = 1200;
        // Zaehler alle 2 s, das Haus rechnet mit der eingestellten Leistung
        const zaehle = (): void => {
            for (let s = 2; s <= 20; s += 2) {
                h.st.hausverbrauch(h.jetzt + s * 1000, 1000 + (h.status.d1.wert / 100) * echt);
            }
        };
        const ergebnisse: number[] = [];
        for (let i = 0; i < 270; i++) {
            h.pvMoeglich = i % 90 < 45 ? 5000 : 1500;
            zaehle();
            h.takte(1);
            if (h.st.lernergebnis) ergebnisse.push(h.st.lernergebnis.watt);
        }
        expect(ergebnisse.length).to.be.at.least(3);
        expect(h.st.gemessen('d1')).to.equal(echt);
        const neu = new Steuerung(g, CFG, JSON.parse(JSON.stringify(h.st.speichern())) as Gespeichert);
        expect(neu.gemessen('d1')).to.equal(echt);
    });
});

describe('Volle Batterie', () => {
    /** Batterie 50 kWh, deren Ladestand sich aus der Leistung ergibt */
    function simuliere(h: Haus, takte: number): { minSoc: number; verschenkt: number } {
        let minSoc = h.soc;
        let verschenkt = 0;
        for (let i = 0; i < takte; i++) {
            h.takte(1);
            const m = h.messe();
            h.soc = Math.min(100, h.soc - (m.batterie * TICK) / 3600_000 / 500);
            verschenkt += ((h.pvMoeglich - m.pv) * TICK) / 3600_000;
            minSoc = Math.min(minSoc, h.soc);
        }
        return { minSoc, verschenkt };
    }

    it('schaltet an einem Sommertag zuegig zu und verschenkt fast nichts', () => {
        const h = haus([geraet('d1', 1, 2000), geraet('d2', 2, 1500), geraet('d3', 3, 1000)], 100);
        const { minSoc, verschenkt } = simuliere(h, 540); // 3 Stunden, 12 kWh Ueberschuss
        expect(verschenkt).to.be.below(1200);
        expect(minSoc).to.be.above(90);
    });

    it('leert die Batterie bei wenig Sonne nicht unter die Startgrenze', () => {
        const h = haus([geraet('d1', 1, 2000), geraet('d2', 2, 1500)], 100);
        h.pvMoeglich = 1200;
        const { minSoc } = simuliere(h, 1080);
        expect(minSoc).to.be.above(86.5);
    });
});

describe('evcc-Daten', () => {
    it('liest die Werte und lehnt unvollstaendige ab', () => {
        const s = { grid: { power: 10 }, battery: { power: -5, soc: 91 }, pvPower: 700 };
        expect(parseEvccState(s)).to.deep.equal({ netz: 10, batterie: -5, pv: 700, soc: 91 });
        expect(parseEvccState({ ...s, battery: { power: null, soc: 91 } })).to.equal(null);
        expect(parseEvccState(null)).to.equal(null);
    });

    it('erkennt Ausfall und eingefrorene Werte', () => {
        const w = new Datenwaechter();
        const m = { netz: 1, batterie: 2, pv: 3, soc: 4 };
        expect(w.pruefe(null, 0)).to.equal('ausfall');
        expect(w.pruefe(m, 1000)).to.equal('ok');
        expect(w.pruefe(null, 31_000)).to.equal('warten');
        expect(w.pruefe(null, 62_000)).to.equal('ausfall');
        expect(w.pruefe(m, 200_000)).to.equal('ok');
        expect(w.pruefe(m, 302_000)).to.equal('ausfall');
        expect(w.pruefe({ ...m, netz: 9 }, 310_000)).to.equal('ok');
    });
});
