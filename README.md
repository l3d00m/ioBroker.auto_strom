![Logo](admin/auto_strom.png)

# ioBroker.auto_strom

**Tests:** ![Test and Release](https://github.com/l3d00m/ioBroker.auto_strom/workflows/Test%20and%20Release/badge.svg)

## auto_strom adapter for ioBroker

Nicht als öffentlicher Adapter gedacht, deshalb keinen Support. Sollte besser nirgendwo anders eingebunden werden.

## Funktionsweise (ab 3.0)

evcc regelt Autos und Batterie, dieser Adapter verteilt den Rest auf Heizungen und andere Verbraucher.

- Alle 20 s werden Netz-, PV- und Batterieleistung sowie der Ladestand aus `/api/state` von evcc gelesen.
- Unter dem Start-Ladestand (Standard 90 %) oder ohne PV bleibt alles aus: die Batterie hat Vorrang.
- Darüber bestimmt ein **PI-Regler** mit Anti-Windup, wie viel Watt verbraucht werden dürfen. Das Budget wird nach
  Priorität verteilt, analoge Geräte nehmen den Rest auf. Einen D-Anteil gibt es bewusst nicht (langsame, verrauschte Messwerte).
- Bei voller Batterie und Nulleinspeisung ist PV-Überschuss nicht messbar. Ab 97 % steigert der Regler deshalb den
  Verbrauch, bis die Batterie leicht entlädt (300 W).
- Bei fehlenden oder eingefrorenen Daten und beim Beenden werden alle selbst eingeschalteten Geräte ausgeschaltet.
- Manuell eingeschaltete Geräte werden nicht angefasst. Nach einem manuellen Eingriff pausiert die Automatik 2 h.

### Umstieg von Version 2

- Der Adapter startet im **Testlauf** und schaltet nichts.
- Jedes Gerät muss einmal auf "Aktiv" gesetzt werden. Erzeuger werden nicht mehr geschaltet.
- `null_offset` und Winter-Modus sind entfallen, ebenso die Zustände `verbrauch_aktuell` und `erzeugung_aktuell`.

### Autos vor Heizungen

`auto_strom.0.USED_POWER_W` in evcc als Zähler vom Typ "aux" (selbstregelnder Verbraucher) eintragen. evcc rechnet
diese Leistung dann als verfügbar für Autos, und die Heizungen weichen zurück.

## Entwicklung

| Befehl                         | Zweck                               |
| ------------------------------ | ----------------------------------- |
| `npm run build`                | TypeScript übersetzen               |
| `npm test`                     | Regler-Simulation und Paketprüfung  |
| `npm run test:integration`     | Start in einem echten js-controller |
| `npm run lint` / `npm run fmt` | ESLint und Prettier                 |
| `npm pack`                     | Installierbares Paket bauen         |

## License

MIT License

Copyright (c) 2025 l3 <aksd@kxlion.de>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
