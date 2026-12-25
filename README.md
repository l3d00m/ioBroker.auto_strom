![Logo](admin/auto_strom.png)

# ioBroker.auto_strom

**Tests:** ![Test and Release](https://github.com/l3d00m/ioBroker.auto_strom/workflows/Test%20and%20Release/badge.svg)

## auto_strom adapter for ioBroker

Nicht als öffentlicher Adapter gedacht, deshalb keinen Support. Sollte besser nirgendwo anders eingebunden werden.

## Was macht der Adapter?

Er schaltet Heizungen und ähnliche Geräte ein, wenn Solarstrom übrig ist. evcc kümmert sich um Autos und Batterie,
dieser Adapter um den Rest:

1. **Batterie unter 90 %:** Alle Heizungen bleiben aus, die Batterie wird zuerst geladen.
2. **Batterie ab 90 %:** Überschüssiger Solarstrom geht in die Heizungen, in der eingestellten Reihenfolge.
3. **Batterie voll (ab 97 %):** Die Wechselrichter drosseln jetzt die Solaranlage. Der Adapter probiert deshalb nach und
   nach Geräte aus. Die Batterie darf dabei etwas leerer werden, so wird auch der sonst verschenkte Strom genutzt.

**Wolken:** Geräte, die nur an oder aus können, laufen kurz aus der Batterie weiter. Erst wenn etwa 0,2 kWh fehlen, geht
das unwichtigste aus. Fällt die Batterie 3 % unter den Startwert, geht alles aus.

**Beispiel:** Die Solaranlage liefert 5000 W, das Haus braucht 1000 W, die Batterie steht bei 93 %. Es sind also 4000 W
übrig. Nach Abzug von 100 W Sicherheitsabstand geht zuerst ein Radiator mit 2000 W an. Den Rest von etwa 1900 W
bekommt eine stufenlos regelbare Heizung.

### Erste Schritte

1. Adresse von evcc eintragen und den Zähler für den Hausverbrauch auswählen. Beides ist Pflicht.
2. Im Reiter "Geräte" ein bis zwei Heizungen aufklappen und auf "Aktiv" setzen. Die Namen kommen aus ioBroker.
3. "Testlauf" eingeschaltet lassen und an einem sonnigen Tag ins Protokoll schauen.
4. Sehen die Einträge sinnvoll aus, "Testlauf" ausschalten. Danach nach und nach weitere Geräte aktivieren.

### Welche Geräte eignen sich?

- **Geeignet:** Zusatzheizungen, Fußbodenheizung, regelbare Heizstäbe
- **Nicht geeignet:** Sauna und Backofen (gehen unbeaufsichtigt an), Kühlgeräte und alles, was immer Strom braucht

Faustregel: Darf das Gerät tagelang aus sein? Und darf es unbeaufsichtigt angehen? Nur bei zweimal Ja aktivieren.
Heizgeräte müssen immer frei stehen und dürfen nicht abgedeckt sein.

### Was passiert, wenn ...

- **... ich ein Gerät selbst einschalte?** Der Adapter lässt es in Ruhe.
- **... ich ein vom Adapter eingeschaltetes Gerät ausschalte?** Es bleibt mindestens 2 Stunden aus.
- **... evcc ausfällt oder der Adapter beendet wird?** Er schaltet alles aus, was er selbst eingeschaltet hat.
- **... ein Aus-Befehl nicht ankommt?** Der Adapter wiederholt ihn, bis das Gerät "aus" meldet. War es beim Beenden nicht
  erreichbar, holt er das nach dem nächsten Start nach.
- **... ich ein Gerät vorübergehend nicht steuern lassen will?** Den Datenpunkt `..._AUTO` ausschalten.

### Datenpunkte

| Datenpunkt     | Bedeutung                                                       |
| -------------- | --------------------------------------------------------------- |
| `STATUS`       | Was der Adapter gerade macht oder worauf er wartet              |
| `UEBERSICHT`   | Alle Geräte in Schaltreihenfolge, wie auf der Einstellungsseite |
| `..._ZUSTAND`  | Ob das Gerät online ist und läuft                               |
| `BUDGET`       | Wie viel Watt die Geräte gerade verbrauchen dürfen              |
| `USED_POWER_W` | Geschätzter Verbrauch der vom Adapter eingeschalteten Geräte    |

### Technik

Ein PI-Regler mit Anti-Windup bestimmt alle 20 s aus Netz- und Batterieleistung das Budget. Einen D-Anteil gibt es
bewusst nicht, weil die Messwerte langsam und verrauscht sind.

Der PI-Regler stellt nur die stufenlosen Geräte. Digitale Geräte schaltet ein Energiekonto: Es sammelt Überschuss und
Fehlbetrag in Wh. Ab +100 Wh geht das nächste Gerät an, wenn mindestens seine halbe Leistung frei ist (mit stufenlosen
Geräten die ganze). Ab −200 Wh geht das unwichtigste aus. Digitale Geräte bleiben mindestens 5 Minuten an oder aus. Kann
die Batterie nicht einspringen und fließen über 500 W aus dem Netz, nimmt der Adapter sofort so viel Leistung weg wie
nötig, das unwichtigste Gerät zuerst. Digitale sind danach 15 Minuten gesperrt.

Stufenlose Geräte mit einem Mindestwert ("Von %") gehen erst etwas darüber an und halten die Mindestzeit ein. Aus heißt
bei ihnen immer 0 %.

**Echte Leistung lernen:** Schaltet der Adapter genau ein digitales Gerät, vergleicht er den Hausverbrauch kurz davor und
danach. Ab drei brauchbaren Messungen rechnet er mit dem mittleren Messwert statt mit der eingestellten Leistung. Er
steht dann beim Gerät unter "Zustand". Zieht ein Gerät gerade nichts (Thermostat aus), bleibt der gelernte Wert unverändert.
Der Zähler sollte mindestens alle 5 Sekunden einen neuen Wert liefern und die geschalteten Geräte mitmessen.

**Genauer messen (freiwillig):** Ein Zähler vom Typ Eastron SDM mit Modbus-TCP-Anschluss lässt sich im Reiter
"Feinabstimmung" eintragen. Der Adapter liest ihn dann rund um das Schalten etwa 15 Sekunden lang direkt aus, alle 0,2
Sekunden, und sucht genau den Sprung des Geräts. Es muss derselbe Zähler sein wie der für den Hausverbrauch. Antwortet er
nicht, gelten die normalen Werte.

### Umstieg auf Version 3.2

- Ohne Zähler für den Hausverbrauch regelt der Adapter nicht.
- Die Reihenfolge der Liste zählt, nicht mehr die Zahl. Bitte einmal prüfen und mit den Pfeilen anpassen.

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
