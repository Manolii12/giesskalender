# Gießela

Eine kleine Web-App (PWA), die dich erinnert, wann deine Pflanzen Wasser brauchen. Läuft im Browser auf iPhone und Android, lässt sich auf den Home-Bildschirm legen und funktioniert offline. Alle Daten bleiben auf dem Gerät (IndexedDB).

## Funktionen
- Pflanzen mit Name, Foto, Raum, Gießintervall und Notizen
- „Heute gießen“-Liste, Wasserstand-Balken, Gießen mit einem Tipp (inkl. Rückgängig)
- Anderes Gießdatum nachtragen, „Morgen erinnern“
- Gießprotokoll mit Auswertung („du gießt im Schnitt alle X Tage“) und Vorschlag zum Anpassen
- Winterruhe: Gießintervalle von November bis Februar automatisch verlängern
- Düngeerinnerung pro Pflanze mit eigenem Rhythmus (z. B. alle 28 Tage), eigene Liste „Heute düngen“, optional Winterpause (Termine rutschen auf den 1. März)
- Erinnerungen: Benachrichtigungen + Zahl am App-Symbol, regelmäßige Hintergrundprüfung (Android/Chrome), Kalenderexport (.ics) mit Alarm
- Sicherung als JSON exportieren/importieren
- Abgleich zwischen Geräten ohne Konto: Ein Gerät erstellt einen Code, weitere Geräte geben ihn ein und sehen dieselben Pflanzen (über Firebase Firestore)

## Erinnerungen – was wo funktioniert
Ohne eigenen Server kann eine Web-App nicht zuverlässig im Hintergrund wecken.
- **Android (Chrome, installiert):** prüft periodisch im Hintergrund und benachrichtigt.
- **iPhone:** Benachrichtigungen nur bei installierter App; im Hintergrund pausiert iOS die App. Zuverlässig ist dort der **Kalenderexport** (Einstellungen → „Kalenderdatei laden“).

## Abgleich zwischen Geräten einrichten (einmalig)
Der Abgleich nutzt den kostenlosen Spark-Tarif von Firebase. Solange in `sync.js` keine Konfiguration steht, ist der Bereich in den Einstellungen ausgeblendet.

1. Auf <https://console.firebase.google.com> mit einem Google-Konto anmelden → **Projekt erstellen** (Name z. B. `giessela`, Google Analytics kann aus bleiben).
2. Im Projekt links **Build → Firestore Database → Datenbank erstellen**: Standort `europe-west3 (Frankfurt)`, **Produktionsmodus**.
3. Reiter **Regeln**: Inhalt von [`firestore.rules`](firestore.rules) einfügen → **Veröffentlichen**.
4. Zahnrad → **Projekteinstellungen → Allgemein → Meine Apps → Web (`</>`)**, Spitzname `Gießela`, Hosting nicht anhaken → **App registrieren**.
5. Das angezeigte `firebaseConfig`-Objekt in `sync.js` bei `FIREBASE_CONFIG` eintragen (diese Werte sind öffentlich und kein Geheimnis) und `VERSION` in `sw.js` hochzählen.

So funktioniert es: Die Pflanzen bleiben lokal in IndexedDB; Geräte mit demselben Code gleichen über `gardens/{CODE}/plants` ab, Fotos verkleinert unter `gardens/{CODE}/photos`. Bei gleichzeitigen Änderungen an derselben Pflanze gewinnt die zuletzt gespeicherte Fassung. Einstellungen (Uhrzeit, Winterruhe) bleiben pro Gerät.

## Veröffentlichen über GitHub Pages
1. Repository auf GitHub anlegen und diesen Ordner pushen.
2. Repository → Settings → Pages → „Deploy from a branch“ → `main` / `(root)`.
3. Nach ca. einer Minute ist die App unter `https://<name>.github.io/<repo>/` erreichbar.

Bei Änderungen an Dateien `VERSION` in `sw.js` hochzählen, damit installierte Apps den neuen Stand laden.

## Lokal testen
```bash
python3 -m http.server 8765
```
