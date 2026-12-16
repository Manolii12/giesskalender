/*
 * Gießela – tägliche Erinnerung per Web-Push.
 *
 * Läuft stündlich in GitHub Actions (.github/workflows/reminders.yml).
 * Liest alle Geräte mit Push-Abo (gardens/{CODE}/devices/{id}), prüft mit derselben
 * Logik wie die App (core.js), welche Pflanzen fällig sind, und schickt ab der
 * eingestellten Erinnerungszeit höchstens eine Push-Nachricht pro Gerät und Tag.
 *
 * Umgebungsvariablen (GitHub-Secrets):
 *   FIREBASE_SERVICE_ACCOUNT  JSON des Firebase-Dienstkontos
 *   VAPID_PUBLIC_KEY          öffentlicher VAPID-Schlüssel (steht auch in app.js)
 *   VAPID_PRIVATE_KEY         privater VAPID-Schlüssel
 *   DRY_RUN=1                 nur anzeigen, nichts senden
 */
import { createRequire } from 'node:module';
import { initializeApp, cert } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import webpush from 'web-push';

const require = createRequire(import.meta.url);
require('../core.js'); // setzt globalThis.Core
const Core = globalThis.Core;

const DRY_RUN = process.env.DRY_RUN === '1';
const SUBJECT = 'https://github.com/Manolii12/giesskalender';

function need(name) {
  const v = process.env[name];
  if (!v) { console.error(`Fehlt: ${name}`); process.exit(1); }
  return v;
}

/** Datum und Uhrzeit „jetzt“ in der Zeitzone des Geräts, als lokales Date-Objekt. */
function nowIn(tz) {
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-CA', {
        timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
      }).formatToParts(new Date()).map((p) => [p.type, p.value])
    );
    return new Date(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  } catch (e) {
    return nowIn('Europe/Berlin');
  }
}

/** Entscheidet für ein Gerät, ob und was geschickt wird. Rein, damit es testbar ist. */
export function decide(device, plants, now) {
  const settings = {
    winterMode: device.winterMode !== false,
    winterFactor: Number(device.winterFactor) || 1.5,
    fertWinterPause: device.fertWinterPause !== false,
  };
  const today = Core.toDayString(now);
  if (device.lastNotified === today) return { skip: 'heute schon erinnert' };
  const [h, m] = String(device.reminderTime || '08:00').split(':').map(Number);
  const moment = new Date(now);
  moment.setHours(h || 0, m || 0, 0, 0);
  if (now < moment) return { skip: 'noch nicht Erinnerungszeit' };

  const live = plants.filter((p) => p && !p.deleted && p.id && p.name && p.lastWatered);
  const water = live.filter((p) => Core.status(p, settings, now).isDue);
  const fert = live.filter((p) => { const f = Core.fertStatus(p, settings, now); return f && f.isDue; });
  const count = new Set([...water, ...fert].map((p) => p.id)).size;
  if (!count) return { skip: 'nichts fällig' };
  const { title, body } = Core.reminderText(water.map((p) => p.name), fert.map((p) => p.name));
  return { today, payload: { title, body, count } };
}

async function main() {
  let account;
  try {
    account = JSON.parse(need('FIREBASE_SERVICE_ACCOUNT'));
    if (!account.private_key || !account.client_email) throw new Error('kein Dienstkonto');
  } catch (e) {
    console.error('FIREBASE_SERVICE_ACCOUNT enthält nicht die JSON-Datei des Firebase-Dienstkontos ' +
      '(Projekteinstellungen → Dienstkonten → „Neuen privaten Schlüssel generieren“). Den ganzen Dateiinhalt als Secret speichern.');
    process.exit(1);
  }
  webpush.setVapidDetails(SUBJECT, need('VAPID_PUBLIC_KEY'), need('VAPID_PRIVATE_KEY'));
  initializeApp({ credential: cert(account) });
  const fs = getFirestore();

  const devices = await fs.collectionGroup('devices').get();
  const gardens = new Map(); // Code -> Pflanzen (einmal laden)
  let sent = 0;

  for (const doc of devices.docs) {
    const device = doc.data();
    const gardenRef = doc.ref.parent.parent;
    const short = `${gardenRef.id.slice(0, 4)}…/${doc.id.slice(0, 6)}`;
    if (!device.sub || !device.sub.endpoint) continue;

    if (!gardens.has(gardenRef.id)) {
      const snap = await gardenRef.collection('plants').get();
      gardens.set(gardenRef.id, snap.docs.map((d) => d.data()));
    }
    const result = decide(device, gardens.get(gardenRef.id), nowIn(device.tz || 'Europe/Berlin'));
    if (result.skip) { console.log(`${short}: ${result.skip}`); continue; }

    console.log(`${short}: sende „${result.payload.title}“`);
    if (DRY_RUN) continue;
    try {
      await webpush.sendNotification(device.sub, JSON.stringify(result.payload), { TTL: 6 * 3600, urgency: 'high' });
      await doc.ref.update({ lastNotified: result.today });
      sent++;
    } catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) {
        console.log(`${short}: Abo abgelaufen – entfernt`);
        await doc.ref.delete();
      } else {
        console.error(`${short}: Fehler ${e.statusCode || ''} ${e.body || e.message}`);
      }
    }
  }
  console.log(`Fertig: ${devices.size} Geräte, ${sent} Erinnerungen verschickt.`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
