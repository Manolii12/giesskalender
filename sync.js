/*
 * Gießela – Abgleich zwischen Geräten (ohne Konto, mit Sync-Code).
 *
 * Alle Geräte mit demselben Code teilen sich eine Pflanzenliste in Firebase
 * Firestore unter gardens/{CODE}/plants/{id} (Fotos getrennt unter photos/{id}).
 * Die Daten bleiben weiterhin lokal in IndexedDB – die Cloud gleicht nur ab.
 * Bei Konflikten gewinnt die zuletzt geänderte Fassung einer Pflanze (updatedAt).
 *
 * Klassisches Skript; das Firebase-SDK wird erst bei Bedarf per import() geladen,
 * damit die App ohne Sync (und offline) genauso schnell startet wie bisher.
 */
(function (root) {
  'use strict';

  // Öffentliche Web-Konfiguration aus der Firebase-Konsole (ist kein Geheimnis).
  // Solange hier null steht, ist der Abgleich in der App ausgeblendet.
  const FIREBASE_CONFIG = {
    apiKey: 'AIzaSyBddDQAZLHgJ8j3RRGiARC3xpO71b0z4w8',
    authDomain: 'giessela-f97c9.firebaseapp.com',
    projectId: 'giessela-f97c9',
    storageBucket: 'giessela-f97c9.firebasestorage.app',
    messagingSenderId: '726586707326',
    appId: '1:726586707326:web:27f08bfba18fb0236bb72f',
  };
  const SDK = 'https://www.gstatic.com/firebasejs/13.4.0';

  const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // ohne I, O, 0, 1 – 32 Zeichen
  const CODE_LEN = 16; // 80 Bit Zufall
  const PHOTO_MAX = 800; // Kantenlänge der Fotos in der Cloud

  const { db } = root.Core;

  let api = null;        // Brücke zur Oberfläche (app.js)
  let sdk = null;        // geladene Firestore-Funktionen
  let fs = null;         // Firestore-Instanz
  let code = null;
  let unsub = null;
  let status = 'off';    // unconfigured | off | connecting | on | offline | error
  let firstSnapshot = true;
  let lastSync = null;   // Zeitpunkt des letzten Abgleichs mit dem Server
  let startedAt = 0;
  let lastError = null;  // letzte Fehlermeldung, zur Fehlersuche in den Einstellungen sichtbar
  const noteError = (e) => { lastError = String((e && (e.code || e.message)) || e).slice(0, 120); listeners.forEach((fn) => { try { fn(status); } catch (x) {} }); };
  const remote = new Map(); // id -> zuletzt gesehene Cloud-Fassung
  const listeners = new Set();
  let chain = Promise.resolve();
  const queue = (fn) => (chain = chain.then(fn).catch((e) => { console.warn('[sync]', e); }));

  // ---------- Code ----------
  function newCode() {
    const bytes = crypto.getRandomValues(new Uint8Array(CODE_LEN));
    return Array.from(bytes, (b) => ALPHABET[b & 31]).join('');
  }
  function normalizeCode(s) {
    const c = String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (c.length !== CODE_LEN) return null;
    for (const ch of c) if (!ALPHABET.includes(ch)) return null;
    return c;
  }
  const formatCode = (c) => (c ? c.match(/.{1,4}/g).join('-') : '');

  // ---------- Status ----------
  function setStatus(s) {
    if (status === s) return;
    status = s;
    listeners.forEach((fn) => { try { fn(status); } catch (e) {} });
  }

  // ---------- Hilfen ----------
  const rid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
  const blobToDataURL = (b) => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(b); });
  /** data:-URL → Blob ohne fetch() (zuverlässiger in iOS-Web-Apps). */
  function dataURLToBlob(u) {
    const [head, b64] = u.split(',');
    const type = (head.match(/^data:([^;]+)/) || [])[1] || 'image/jpeg';
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type });
  }

  /** Lädt ein Foto über ein <img> – so, wie die App es auch anzeigt. */
  function loadImage(blob) {
    return new Promise((res, rej) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => { res(img); setTimeout(() => URL.revokeObjectURL(url), 0); };
      img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('Bild nicht ladbar')); };
      img.src = url;
    });
  }

  /**
   * Foto verkleinert als data:-URL. Auf iPhones lassen sich in IndexedDB
   * gespeicherte Fotos oft nicht per FileReader/createImageBitmap lesen –
   * deshalb zuerst über <img> + canvas.toDataURL, erst zuletzt FileReader.
   */
  async function shrinkPhoto(blob) {
    const draw = (src, w, h) => {
      const scale = Math.min(1, PHOTO_MAX / Math.max(w, h));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(w * scale));
      canvas.height = Math.max(1, Math.round(h * scale));
      canvas.getContext('2d').drawImage(src, 0, 0, canvas.width, canvas.height);
      const out = canvas.toDataURL('image/jpeg', 0.75);
      if (!out || out.length < 100) throw new Error('leeres Bild');
      return out;
    };
    try { const img = await loadImage(blob); return draw(img, img.naturalWidth, img.naturalHeight); } catch (e) { /* nächster Weg */ }
    try { const bmp = await createImageBitmap(blob); return draw(bmp, bmp.width, bmp.height); } catch (e) { /* nächster Weg */ }
    return blobToDataURL(blob);
  }

  async function fetchPhoto(id, rev) {
    const snap = await sdk.getDoc(photoDoc(id)).catch(() => null);
    const d = snap && snap.exists() ? snap.data() : null;
    if (d && d.rev === rev && typeof d.data === 'string' && d.data.startsWith('data:')) {
      try { return dataURLToBlob(d.data); } catch (e) { noteError('Foto: ' + e.message); }
    }
    return null;
  }

  /** Pflanze für Firestore: ohne Foto-Blob, ohne undefined-Werte. */
  function toRemote(p) {
    const { photo, ...rest } = p;
    const out = JSON.parse(JSON.stringify(rest));
    out.photoRev = photo instanceof Blob ? (p.photoRev || null) : null;
    out.updatedAt = Number(p.updatedAt) || 0;
    return out;
  }

  // ---------- Gespeicherter Zustand ----------
  async function loadMeta() {
    return (await db.get('meta', 'sync')) || { key: 'sync', code: null, pendingDeletes: {} };
  }
  async function saveMeta(patch) {
    const m = await loadMeta();
    await db.put('meta', { ...m, ...patch, key: 'sync' });
  }

  // ---------- Firebase ----------
  async function loadSdk() {
    if (sdk) return sdk;
    if (root.__giessSyncSdk) { sdk = await root.__giessSyncSdk(); return sdk; } // für Tests
    const [appMod, fsMod] = await Promise.all([
      import(`${SDK}/firebase-app.js`),
      import(`${SDK}/firebase-firestore.js`),
    ]);
    const app = appMod.getApps().length ? appMod.getApp() : appMod.initializeApp(FIREBASE_CONFIG);
    sdk = { ...fsMod, firestore: fsMod.getFirestore(app) };
    return sdk;
  }
  const plantsCol = () => sdk.collection(fs, 'gardens', code, 'plants');
  const plantDoc = (id) => sdk.doc(fs, 'gardens', code, 'plants', id);
  const photoDoc = (id) => sdk.doc(fs, 'gardens', code, 'photos', id);
  const deviceDoc = (c, id) => sdk.doc(fs, 'gardens', c, 'devices', id);

  // ---------- Push-Erinnerungen ----------
  // Jedes Gerät mit Push-Abo legt unter gardens/{CODE}/devices/{id} sein Abo und
  // seine Erinnerungszeit ab. Ein geplanter GitHub-Actions-Job (scripts/send-reminders.mjs)
  // liest das und schickt zur Erinnerungszeit eine Push-Nachricht, auch wenn die App zu ist.
  let lastDeviceJson = null;
  async function deviceId() {
    const m = await loadMeta();
    if (m.deviceId) return m.deviceId;
    const id = rid();
    await saveMeta({ deviceId: id });
    return id;
  }
  async function saveDevice(info) {
    if (!code || !GiessSync.configured) return false;
    const json = JSON.stringify([code, info]);
    if (json === lastDeviceJson) return true; // unverändert – nicht jedes Mal schreiben
    await loadSdk();
    fs = sdk.firestore;
    const id = await deviceId();
    // merge: lastNotified schreibt der Server, das soll hier nicht überschrieben werden.
    // Nicht auf die Bestätigung warten: ohne Netz reiht Firestore den Schreibvorgang ein.
    lastDeviceJson = json;
    sdk.setDoc(deviceDoc(code, id), { ...info, updatedAt: Date.now() }, { merge: true })
      .catch((e) => { if (lastDeviceJson === json) lastDeviceJson = null; console.warn('[sync] Gerät nicht gespeichert', e); noteError(e); });
    return true;
  }
  async function removeDevice() {
    if (!code || !sdk) return;
    const m = await loadMeta();
    if (!m.deviceId) return;
    lastDeviceJson = null;
    await sdk.deleteDoc(deviceDoc(code, m.deviceId)).catch((e) => console.warn('[sync] Gerät nicht abgemeldet', e));
  }

  // ---------- Hochladen ----------
  async function upload(p) {
    if (!code || !sdk) return;
    // Ältere Pflanzen haben noch keine Foto-Kennung: einmalig vergeben.
    if (p.photo instanceof Blob && !p.photoRev) {
      p = { ...p, photoRev: rid() };
      await api.saveLocal(p);
    }
    const data = toRemote(p);
    const prev = remote.get(p.id);
    // Schreibvorgänge nicht abwarten: Ohne Netz bestätigt Firestore erst später,
    // reiht sie aber in dieser Reihenfolge ein (Foto vor Pflanze).
    if (data.photoRev && (!prev || prev.photoRev !== data.photoRev)) {
      let photoData = null;
      try { photoData = await shrinkPhoto(p.photo); } catch (e) { console.warn('[sync] Foto nicht lesbar', e); noteError('Foto: ' + (e && e.message || e)); }
      // Klappt das Foto nicht, geht die Pflanze trotzdem raus – nur ohne Bild.
      if (photoData) write(sdk.setDoc(photoDoc(p.id), { rev: data.photoRev, data: photoData }));
      else data.photoRev = null;
    }
    remote.set(p.id, data);
    write(sdk.setDoc(plantDoc(p.id), data));
  }
  const write = (promise) => promise.catch((e) => { console.warn('[sync]', e); noteError(e); setStatus('error'); });

  async function uploadDelete(id, ts) {
    if (!code || !sdk) return;
    const data = { id, deleted: true, updatedAt: ts };
    remote.set(id, data);
    sdk.deleteDoc(photoDoc(id)).catch(() => {});
    write(sdk.setDoc(plantDoc(id), data).then(() => queue(async () => {
      // Erst nach Bestätigung durch den Server vergessen.
      const m = await loadMeta();
      if (m.pendingDeletes && m.pendingDeletes[id] === ts) {
        delete m.pendingDeletes[id];
        await saveMeta({ pendingDeletes: m.pendingDeletes });
      }
    })));
  }

  // ---------- Übernehmen ----------
  async function applyRemote(r) {
    const local = api.get(r.id);
    const localTs = local ? Number(local.updatedAt) || 0 : -1;
    if (r.deleted) {
      if (local && localTs <= r.updatedAt) await api.removeLocal(r.id);
      return;
    }
    if (!r.id || !r.name || !r.lastWatered) return;
    if (local && localTs >= r.updatedAt) {
      // Gleiche Fassung, aber das Foto fehlt hier noch (nachgeliefert oder
      // beim ersten Mal nicht geladen): nur das Foto holen.
      if (localTs === r.updatedAt && r.photoRev && !(local.photo instanceof Blob && local.photoRev === r.photoRev)) {
        const photo = await fetchPhoto(r.id, r.photoRev);
        if (photo) await api.saveLocal({ ...api.get(r.id), photo, photoRev: r.photoRev });
      }
      return;
    }
    const meta = await loadMeta();
    if (meta.pendingDeletes && meta.pendingDeletes[r.id] >= r.updatedAt) return; // hier gelöscht, noch nicht hochgeladen

    let photo = null;
    let photoRev = null;
    if (r.photoRev) {
      if (local && local.photoRev === r.photoRev && local.photo instanceof Blob) {
        photo = local.photo; photoRev = r.photoRev;
      } else {
        photo = await fetchPhoto(r.id, r.photoRev);
        if (photo) photoRev = r.photoRev;
      }
    }
    const { deleted, ...rest } = r;
    await api.saveLocal({ ...rest, photo, photoRev });
  }

  async function reconcile() {
    // Lokale Stände, die neuer sind als die Cloud (z. B. offline geändert), hochladen.
    // Jede Pflanze einzeln absichern, damit ein Fehler nicht den Rest aufhält.
    for (const p of [...api.all()]) {
      const r = remote.get(p.id);
      const newer = !r || (Number(p.updatedAt) || 0) > (Number(r.updatedAt) || 0);
      // Foto ist hier vorhanden, kam aber nie in der Cloud an (z. B. früher nicht lesbar).
      const photoMissing = r && !r.deleted && p.photo instanceof Blob && (Number(p.updatedAt) || 0) >= (Number(r.updatedAt) || 0) && r.photoRev !== p.photoRev;
      if (newer || photoMissing) {
        try { await upload(p); } catch (e) { console.warn('[sync] Hochladen fehlgeschlagen', p.id, e); noteError(e); }
      }
    }
    const m = await loadMeta();
    for (const [id, ts] of Object.entries(m.pendingDeletes || {})) {
      try { await uploadDelete(id, ts); } catch (e) { console.warn('[sync]', e); }
    }
  }

  // ---------- Verbinden ----------
  async function start() {
    if (!FIREBASE_CONFIG && !root.__giessSyncSdk) { setStatus('unconfigured'); return; }
    if (!code) { setStatus('off'); return; }
    setStatus('connecting');
    try {
      await loadSdk();
      fs = sdk.firestore;
    } catch (e) {
      console.warn('[sync] SDK nicht geladen', e);
      setStatus(navigator.onLine === false ? 'offline' : 'error');
      // Später noch einmal versuchen, z. B. wenn das Netz zurück ist.
      root.addEventListener('online', () => { if (code && !unsub) start(); }, { once: true });
      return;
    }
    firstSnapshot = true;
    remote.clear();
    startedAt = Date.now();
    const myCode = code;
    unsub = sdk.onSnapshot(plantsCol(), { includeMetadataChanges: true }, (snap) => {
      if (code !== myCode) return;
      if (!snap.metadata.fromCache) lastSync = new Date();
      setStatus(snap.metadata.fromCache ? 'offline' : 'on');
      if (!snap.metadata.fromCache) listeners.forEach((fn) => { try { fn(status); } catch (e) {} });
      const changes = snap.docChanges().filter((c) => c.type !== 'removed').map((c) => c.doc.data());
      const isFirst = firstSnapshot && !snap.metadata.fromCache;
      if (isFirst) firstSnapshot = false;
      queue(async () => {
        for (const r of changes) {
          if (!r || !r.id) continue;
          remote.set(r.id, r);
          await applyRemote(r);
        }
        if (isFirst) await reconcile();
      });
    }, (err) => {
      console.warn('[sync]', err);
      noteError(err);
      setStatus('error');
    });
  }

  function stop() {
    if (unsub) { unsub(); unsub = null; }
    remote.clear();
  }

  /**
   * Verbindung frisch aufbauen. iOS friert Web-Apps im Hintergrund ein; die
   * Live-Verbindung zu Firestore merkt das oft nicht und bleibt stumm.
   * Deshalb beim Zurückkehren in die App neu verbinden, alles neu lesen und
   * eigene Änderungen erneut abgleichen.
   */
  function restart(force) {
    if (!code || !GiessSync.configured) return;
    if (!force && Date.now() - startedAt < 3000) return;
    stop();
    lastError = null;
    start();
  }

  // ---------- Öffentliche Schnittstelle ----------
  const GiessSync = {
    get configured() { return !!(FIREBASE_CONFIG || root.__giessSyncSdk); },
    get status() { return status; },
    get code() { return code; },
    formatCode,
    normalizeCode,
    onStatus(fn) { listeners.add(fn); return () => listeners.delete(fn); },

    async init(bridge) {
      api = bridge;
      if (!this.configured) { setStatus('unconfigured'); return; }
      code = (await loadMeta()).code || null;
      if (code) start(); else setStatus('off');
      document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') restart(); });
      root.addEventListener('pageshow', (e) => { if (e.persisted) restart(); });
      root.addEventListener('online', () => restart());
    },
    get lastSync() { return lastSync; },
    get lastError() { return lastError; },
    /** Von Hand neu abgleichen. */
    refresh() { restart(true); },
    /** Neuen Code erzeugen – dieses Gerät lädt seine Pflanzen hoch. */
    async create() {
      stop();
      code = newCode();
      await saveMeta({ code, pendingDeletes: {} });
      await start();
      return code;
    },
    /** Mit einem vorhandenen Code verbinden – Pflanzen werden zusammengeführt. */
    async join(input) {
      const c = normalizeCode(input);
      if (!c) throw new Error('code');
      stop();
      code = c;
      await saveMeta({ code, pendingDeletes: {} });
      await start();
      return code;
    },
    /** Dieses Gerät trennen. Die Pflanzen bleiben auf dem Gerät. */
    async leave() {
      await removeDevice();
      stop();
      code = null;
      await saveMeta({ code: null, pendingDeletes: {} });
      setStatus('off');
    },
    /** Push-Abo und Erinnerungseinstellungen dieses Geräts ablegen (für den Push-Server). */
    saveDevice,
    /** Lokale Änderung an einer Pflanze. */
    push(p) {
      if (!code || !sdk || !unsub) return;
      queue(() => upload(p));
    },
    /** Lokales Löschen; wird gemerkt, falls gerade kein Netz da ist. */
    remove(id) {
      if (!code) return;
      const ts = Date.now();
      queue(async () => {
        const m = await loadMeta();
        await saveMeta({ pendingDeletes: { ...(m.pendingDeletes || {}), [id]: ts } });
        if (sdk && unsub) await uploadDelete(id, ts);
      });
    },
    pushAll() {
      if (!code || !sdk || !unsub) return;
      queue(async () => {
        for (const p of [...api.all()]) {
          try { await upload(p); } catch (e) { console.warn('[sync]', e); }
        }
      });
    },
    /** Für Tests: wartet, bis alle anstehenden Abgleiche erledigt sind. */
    idle() { return chain; },
  };

  root.GiessSync = GiessSync;
})(self);
