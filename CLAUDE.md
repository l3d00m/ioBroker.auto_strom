# iobroker.auto_strom

ioBroker-Adapter (TypeScript), der Überschussstrom auf Heizungen verteilt. Er liest alle 20 s `/api/state` von evcc.
Funktionsweise für Anwender: siehe `README.md`.

## Aufbau

| Datei                         | Aufgabe                                                                                 |
| ----------------------------- | --------------------------------------------------------------------------------------- |
| `src/PiRegler.ts`             | PI-Regler mit Anti-Windup                                                               |
| `src/Steuerung.ts`            | Regellogik ohne ioBroker-Abhängigkeit: Budget, Prioritäten, Sperren, Handbetrieb        |
| `src/Leistungslerner.ts`      | Lernt die echte Leistung digitaler Geräte am Hauszähler                                 |
| `src/Schnellzaehler.ts`       | Liest den Hauszähler beim Schalten kurz direkt per Modbus TCP                           |
| `src/anzeige.ts`              | Gerätenamen aus ioBroker                                                                |
| `src/evcc.ts`                 | evcc-Daten lesen und prüfen, Ausfälle und eingefrorene Werte erkennen                   |
| `src/main.ts`                 | Dünne Hülle: Objekte anlegen, Zustände lesen, schalten                                  |
| `src/lib/adapter-config.d.ts` | Typen der Einstellungen                                                                 |
| `src/simulation.test.ts`      | Simuliertes Haus mit Batterie, Messverzug und abgeregelter PV, von beiden Tests genutzt |
| `src/Steuerung.test.ts`       | Regelung in der Simulation: PI-Regler, Energiekonto, volle Batterie                     |
| `src/Robustheit.test.ts`      | Verlorene Befehle, Handeingriffe, Schaltverhalten                                       |
| `test/integration.js`         | Start in einem echten js-controller mit simuliertem evcc                                |
| `admin/jsonConfig.json`       | Einstellungsseite                                                                       |

## Konventionen

- Bezeichner, Kommentare, Logs und Oberfläche auf Deutsch. In Codekommentaren ae/oe/ue, in sichtbaren Texten Umlaute.
- Neue Regellogik gehört in `Steuerung.ts` und bekommt einen Simulationstest. `main.ts` bleibt dünn.
- Vorzeichen wie in evcc: Netz + = Bezug, Batterie + = Entladen. Alles in Watt.
- Texte auf der Einstellungsseite: ein kurzer Satz, ohne Fachbegriffe.
- Einstellungsseite: Geräte als Tabelle, höchstens etwa 6 Spalten. Keine Karten (`accordion`): Dort sind die Pfeile erst nach dem Aufklappen zu sehen.

## Regeln, die nicht brechen dürfen

- Ohne verlässliche evcc-Daten und beim Beenden wird alles ausgeschaltet, was der Adapter eingeschaltet hat.
- Ein Aus-Befehl gilt erst als erledigt, wenn das Gerät ihn bestätigt hat (`ausschalten` in `Steuerung.ts`).
- Nur selbst eingeschaltete Geräte ausschalten. Von Hand Eingeschaltetes gehört dem Benutzer.
- Fehlt `testlauf` in den Einstellungen, gilt Testlauf. Geräte sind ohne `aktiv` inaktiv.
- `USED_POWER_W` läuft nach 120 s ab, damit evcc nach einem Absturz nicht mit alten Werten rechnet.
- Kein D-Anteil: Die Messwerte sind langsam und verrauscht.
- Kp 0,2 / Ki 0,01 wurden simuliert. Ki 0,02 schwingt ab etwa 60 s Messverzug um mehr als 1000 W.

## Prüfen

```bash
npm run check && npm run lint && npm test
npm run build && npm run test:integration   # ca. 40 s
```

Scheitert der Integrationstest mit `iobroker.json: ENOENT`, hat npm die Install-Skripte übersprungen. Dann einmalig:

```bash
cd /tmp/test-iobroker.auto_strom && node node_modules/iobroker.js-controller/iobroker.js setup first
```

## Neue Version

1. Version in `package.json`, `package-lock.json` (zweimal) und `io-package.json` erhöhen, dort auch `news` ergänzen.
2. Alle Prüfungen oben müssen grün sein.
3. Vor dem Commit auf private Daten prüfen: Das Repo ist öffentlich. Keine IPs, Seriennummern oder echten Gerätenamen.
4. Commit im Stil `fix: … (3.0.x)` und direkt auf `main` pushen.
5. Installiert wird mit `iobroker url l3d00m/ioBroker.auto_strom`, nicht als root. `build/` ist nicht im git und entsteht beim
   Installieren über `prepare`. Ein Tarball-Link von GitHub funktioniert deshalb nicht.
