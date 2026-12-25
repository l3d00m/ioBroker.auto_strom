import { expect } from 'chai';
import { geraetename, uebersicht } from './anzeige';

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

    it('zeigt alle Geraete in der Uebersicht und entschaerft HTML', () => {
        const text = uebersicht([
            { name: 'A', aktiv: true, watt: 1000, zustand: 'online, an' },
            { name: '<b>B', aktiv: false, watt: 500, zustand: 'OFFLINE' },
        ]);
        expect(text.match(/<tr/g)?.length).to.equal(3);
        expect(text).to.contain('✔ aktiv').and.to.contain('&#60;b&#62;B').and.not.to.contain('<b>');
        expect(uebersicht([])).to.contain('Noch keine');
    });
});
