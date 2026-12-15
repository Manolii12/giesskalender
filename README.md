# Gießela

Eine kleine Web-App (PWA), die dich erinnert, wann deine Pflanzen Wasser brauchen. Läuft im Browser auf iPhone und Android, lässt sich auf den Home-Bildschirm legen und funktioniert offline. Alle Daten bleiben auf dem Gerät (IndexedDB).

## Funktionen
- Pflanzen mit Name, Foto, Raum, Gießintervall und Notizen
- „Heute gießen“-Liste, Wasserstand-Balken, Gießen mit einem Tipp (inkl. Rückgängig)
- Anderes Gießdatum nachtragen, „Morgen erinnern“
- Gießprotokoll mit Auswertung („du gießt im Schnitt alle X Tage“) und Vorschlag zum Anpassen
- Winterruhe: Gießintervalle von November bis Februar automatisch verlängern
- Düngeerinnerung pro Pflanze mit eigenem Rhythmus (z. B. alle 28 Tage), eigene Liste „Heute düngen“, optional Winterpause (Termine rutschen auf den 1. März)
- Erinnerungen: echte Push-Benachrichtigungen auch bei geschlossener App (mit Sync-Code), Zahl am App-Symbol, Kalenderexport (.ics) mit Alarm
- Sicherung als JSON exportieren/importieren
- Abgleich zwischen Geräten ohne Konto: Ein Gerät erstellt einen Code, weitere Geräte geben ihn ein und sehen dieselben Pflanzen (über Firebase Firestore)

## Erinnerungen – was wo funktioniert
Damit Erinnerungen auch bei **geschlossener App** kommen, schickt ein geplanter GitHub-Actions-Job ([`reminders.yml`](.github/workflows/reminders.yml), stündlich) eine Web-Push-Nachricht:

- Jedes Gerät mit erlaubten Benachrichtigungen und Sync-Code legt sein Push-Abo, seine Erinnerungszeit und Zeitzone unter `gardens/{CODE}/devices/{id}` ab.
- Der Job ([`scripts/send-reminders.mjs`](scripts/send-reminders.mjs)) liest alle Geräte, prüft mit derselben Logik wie die App (`core.js`), was fällig ist, und schickt ab der Erinnerungszeit höchstens eine Nachricht pro Gerät und Tag. Da der Job stündlich läuft, kommt die Erinnerung innerhalb der Stunde nach der eingestellten Zeit.
- Funktioniert auf Android und auf dem iPhone (ab iOS 16.4, App muss zum Home-Bildschirm hinzugefügt sein).
- Ohne Sync-Code erinnert die App nur, solange sie läuft (Android/Chrome zusätzlich per Hintergrundprüfung). Der Kalenderexport (Einstellungen → „Kalenderdatei laden“) geht immer.

### Push einrichten (einmalig)
1. **Firestore-Regeln** aktualisieren: Inhalt von [`firestore.rules`](firestore.rules) in der Firebase-Konsole unter Firestore → Regeln einfügen → Veröffentlichen (neu ist `devices`).
2. **Dienstkonto:** Firebase-Konsole → Zahnrad → Projekteinstellungen → Dienstkonten → „Neuen privaten Schlüssel generieren“. Den Inhalt der heruntergeladenen JSON-Datei auf GitHub unter Settings → Secrets and variables → Actions → „New repository secret“ als `FIREBASE_SERVICE_ACCOUNT` speichern.
3. **VAPID-Schlüssel:** den privaten Schlüssel als Secret `VAPID_PRIVATE_KEY` speichern. Der öffentliche steht in `app.js` und `reminders.yml`. Neues Schlüsselpaar: `npx web-push generate-vapid-keys` (dann beide Stellen anpassen; Geräte müssen die App einmal öffnen).
4. Unter Actions → „Gieß-Erinnerungen“ → „Run workflow“ einmal von Hand starten und im Protokoll prüfen.

Hinweis: GitHub pausiert geplante Läufe, wenn im Repository 60 Tage lang nichts passiert. Dann unter Actions den Workflow wieder aktivieren.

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
