const path = require('path');
const http = require('http');
const assert = require('assert');
const { tests } = require('@iobroker/testing');

const HEIZUNG = '0_userdata.0.test.Heizung';
const ZAEHLER = '0_userdata.0.test.Hauszaehler';
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

tests.integration(path.join(__dirname, '..'), {
    defineAdditionalTests({ suite }) {
        suite('Regelung mit simuliertem evcc', (getHarness) => {
            let server;
            before(async () => {
                server = http.createServer((_req, res) => {
                    res.setHeader('Content-Type', 'application/json');
                    const batterie = -4000 - Math.random() * 10;
                    res.end(
                        JSON.stringify({ grid: { power: 0 }, battery: { power: batterie, soc: 95 }, pvPower: 5000 }),
                    );
                });
                await new Promise((r) => server.listen(0, '127.0.0.1', r));
            });
            after(() => server.close());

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
                        evcc_url: `http://127.0.0.1:${server.address().port}`,
                        hauszaehler: ZAEHLER,
                        testlauf: false,
                        devices: [{ id: HEIZUNG, verbrauch: 3000, analog: true, aktiv: true }],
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
    },
});
