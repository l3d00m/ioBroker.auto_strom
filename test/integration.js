const path = require('path');
const http = require('http');
const net = require('net');
const assert = require('assert');
const { tests } = require('@iobroker/testing');

const HEIZUNG = '0_userdata.0.test.Heizung';
const RADIATOR = '0_userdata.0.test.Radiator';
const ZAEHLER = '0_userdata.0.test.Hauszaehler';
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

/** Simuliertes evcc fuer die laufende Suite, `ladung` = Ueberschuss in W */
function starteEvcc(ladung) {
    const server = http.createServer((_req, res) => {
        res.setHeader('Content-Type', 'application/json');
        const batterie = -ladung - Math.random() * 10;
        res.end(JSON.stringify({ grid: { power: 0 }, battery: { power: batterie, soc: 95 }, pvPower: 5000 }));
    });
    before(() => new Promise((r) => server.listen(0, '127.0.0.1', r)));
    after(() => server.close());
    return server;
}

tests.integration(path.join(__dirname, '..'), {
    defineAdditionalTests({ suite }) {
        suite('Regelung mit simuliertem evcc', (getHarness) => {
            const evcc = starteEvcc(4000);

            it('schaltet ein und beim Beenden wieder aus', async function () {
                this.timeout(120_000);
                const harness = getHarness();
                await harness.objects.setObjectAsync(HEIZUNG, {
                    type: 'state',
                    common: { name: 'Heizung', type: 'number', role: 'level', read: true, write: true },
                    native: {},
                });
                await harness.states.setStateAsync(HEIZUNG, { val: 0, ack: true });
                await harness.objects.setObjectAsync(ZAEHLER, {
                    type: 'state',
                    common: { name: 'Zaehler', type: 'number', role: 'value.power', read: true, write: false },
                    native: {},
                });
                await harness.states.setStateAsync(ZAEHLER, { val: 1000, ack: true });
                await harness.changeAdapterConfig('auto_strom', {
                    native: {
                        evcc_url: `http://127.0.0.1:${evcc.address().port}`,
                        hauszaehler: ZAEHLER,
                        testlauf: false,
                        devices: [{ id: HEIZUNG, verbrauch: 3000, analog: true, analog_min: 20, aktiv: true }],
                    },
                });
                await harness.startAdapterAndWait();
                for (let i = 0; i < 80 && !(await harness.states.getStateAsync(HEIZUNG)).val; i++) await pause(1000);
                assert.ok((await harness.states.getStateAsync(HEIZUNG)).val > 0, 'Heizung wurde nicht eingeschaltet');
                await pause(500);
                assert.strictEqual(
                    (await harness.states.getStateAsync(`auto_strom.0.${HEIZUNG}_ZUSTAND`)).val,
                    'unbekannt',
                );
                assert.ok((await harness.states.getStateAsync('auto_strom.0.USED_POWER_W')).val > 0);
                await harness.stopAdapter();
                assert.strictEqual((await harness.states.getStateAsync(HEIZUNG)).val, 0);
                assert.strictEqual((await harness.states.getStateAsync('auto_strom.0.USED_POWER_W')).val, 0);
            });
        });

        suite('Schnelles Messen am Zaehler', (getHarness) => {
            const evcc = starteEvcc(40_000); // damit das Energiekonto schnell voll ist

            it('misst die Leistung beim Einschalten direkt am Zaehler', async function () {
                this.timeout(120_000);
                const harness = getHarness();
                await harness.objects.setObjectAsync(RADIATOR, {
                    type: 'state',
                    common: { name: 'Radiator', type: 'boolean', role: 'switch', read: true, write: true },
                    native: {},
                });
                await harness.states.setStateAsync(RADIATOR, { val: false, ack: true });
                let an = false;
                const modbus = net.createServer((s) => {
                    s.on('error', () => {});
                    s.on('data', (d) => {
                        const b = Buffer.from([d[0], d[1], 0, 0, 0, 7, d[6], 4, 4, 0, 0, 0, 0]);
                        b.writeFloatBE(an ? 16_000 : 1000, 9);
                        s.write(b);
                    });
                });
                await new Promise((r) => modbus.listen(0, '127.0.0.1', r));
                try {
                    await harness.changeAdapterConfig('auto_strom', {
                        native: {
                            evcc_url: `http://127.0.0.1:${evcc.address().port}`,
                            hauszaehler: ZAEHLER,
                            testlauf: false,
                            zaehler_adresse: `127.0.0.1:${modbus.address().port}`,
                            zaehler_id: 2,
                            devices: [{ id: RADIATOR, verbrauch: 20_000, aktiv: true }],
                        },
                    });
                    await harness.startAdapterAndWait();
                    for (let i = 0; i < 600 && !an; i++) {
                        an = (await harness.states.getStateAsync(RADIATOR)).val;
                        await pause(100);
                    }
                    assert.ok(an, 'Radiator wurde nicht eingeschaltet');
                    let gelernt;
                    for (let i = 0; i < 40 && !gelernt; i++) {
                        await pause(1000);
                        const g = await harness.states.getStateAsync('auto_strom.0.GESPEICHERT');
                        gelernt = JSON.parse(g.val).gelernt[RADIATOR];
                    }
                    assert.deepStrictEqual(gelernt, [15_000]);
                    await harness.stopAdapter();
                    assert.strictEqual((await harness.states.getStateAsync(RADIATOR)).val, false);
                } finally {
                    modbus.close();
                }
            });
        });
    },
});
