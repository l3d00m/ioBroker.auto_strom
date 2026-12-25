import { expect } from 'chai';
import { geraetename, onlineIds, zustandstext } from './anzeige';

describe('Anzeige', () => {
    it('kuerzt den Namen des Datenpunkts', () => {
        for (const [name, erwartet] of [
            ['Radiator_01 POWER', 'Radiator 01'],
            ['Heizung_Flur-Dimmer', 'Heizung Flur'],
            ['Heizung_Bad_analog  Dimmer', 'Heizung Bad analog'],
            ['Boden1-Autostrom', 'Boden1'],
            ['Powerstation', 'Powerstation'],
        ]) {
            expect(geraetename('x.0.y', [{ name }])).to.equal(erwartet);
        }
    });

    it('nimmt den Namen des Geraets, wenn der Datenpunkt nichts aussagt, sonst die ID', () => {
        const ebenen = [{ name: { de: 'Schalter', en: 'Switch' } }, { type: 'channel', name: 'Relay0' }];
        expect(geraetename('x.0.y', [...ebenen, { type: 'device', name: 'Heizstab' }])).to.equal('Heizstab');
        expect(geraetename('x.0.y', [...ebenen, null])).to.equal('x.0.y');
        expect(geraetename('x.0.y', [undefined])).to.equal('x.0.y');
    });

    it('kennt die Online-Meldung neben dem Datenpunkt und am Geraet', () => {
        expect(onlineIds('a.0.geraet.kanal.Switch')).to.deep.equal(['a.0.geraet.kanal.alive', 'a.0.geraet.online']);
    });

    it('beschreibt den Zustand', () => {
        expect(zustandstext(true, true, true)).to.equal('🟢 an');
        expect(zustandstext(false, null, false)).to.equal('⚪ aus');
        expect(zustandstext(true, false, true)).to.equal('🔴 offline');
        expect(zustandstext(null, null, false)).to.equal('🟠 nicht gefunden');
    });
});
