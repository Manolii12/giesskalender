/* Gießela – Oberfläche */
(function () {
  'use strict';
  const { db, status, fertStatus, toDayString, parseDay, addDays, diffDays, getSettings, saveSettings, effectiveInterval, isWinter } = Core;

  // ---------- Zustand ----------
  const state = {
    plants: [],
    settings: null,
    room: null,          // aktiver Raumfilter
    detailId: null,
    editId: null,
    draftPhoto: undefined, // undefined = unverändert, Blob = neu
  };
  const photoUrls = new Map(); // id -> { blob, url }

  const $ = (sel, el = document) => el.querySelector(sel);
  const listEl = $('#list');

  // ---------- Hilfen ----------
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtLong = new Intl.DateTimeFormat('de-DE', { weekday: 'long', day: 'numeric', month: 'long' });
  const fmtMid = new Intl.DateTimeFormat('de-DE', { weekday: 'short', day: 'numeric', month: 'long' });
  const fmtShort =new Intl.DateTimeFormat('de-DE', { weekday: 'short', day: 'numeric', month: 'short' });
  const fmtDate = new Intl.DateTimeFormat('de-DE', { day: 'numeric', month: 'long', year: 'numeric' });
  const NUM = ['null', 'Eine', 'Zwei', 'Drei', 'Vier', 'Fünf', 'Sechs', 'Sieben', 'Acht', 'Neun', 'Zehn', 'Elf', 'Zwölf'];
  const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
  const today = () => toDayString(new Date());

  function relDay(days) {
    if (days < -1) return `seit ${-days} Tagen fällig`;
    if (days === -1) return 'seit gestern fällig';
    if (days === 0) return 'heute';
    if (days === 1) return 'morgen';
    if (days === 2) return 'übermorgen';
    return `in ${days} Tagen`;
  }
  function agoDay(days) {
    if (days === 0) return 'heute';
    if (days === 1) return 'gestern';
    if (days === 2) return 'vorgestern';
    return `vor ${days} Tagen`;
  }
  function photoUrl(p) {
    if (!(p.photo instanceof Blob)) return null;
    const hit = photoUrls.get(p.id);
    if (hit && hit.blob === p.photo) return hit.url;
    if (hit) URL.revokeObjectURL(hit.url);
    const url = URL.createObjectURL(p.photo);
    photoUrls.set(p.id, { blob: p.photo, url });
    return url;
  }
  const leaf = '<svg><use href="#i-leaf"/></svg>';
  const byId = (id) => state.plants.find((p) => p.id === id);

  // ---------- Toast ----------
  let toastTimer;
  function toast(msg, action) {
    const el = $('#toast');
    el.innerHTML = `<span>${esc(msg)}</span>` + (action ? `<button type="button">${esc(action.label)}</button>` : '');
    if (action) $('button', el).onclick = () => { el.classList.remove('show'); try { el.hidePopover(); } catch (e) {} action.run(); };
    // Popover liegt in der Top-Layer-Ebene und damit auch über offenen Dialogen.
    try { if (!el.matches(':popover-open')) el.showPopover(); } catch (e) { /* ältere Browser */ }
    void el.offsetWidth;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.classList.remove('show');
      setTimeout(() => { try { if (!el.classList.contains('show')) el.hidePopover(); } catch (e) {} }, 260);
    }, action ? 5000 : 2600);
  }

  // ---------- Daten ----------
  async function load() {
    state.settings = await getSettings();
    state.plants = await db.all('plants');
  }
  /** Speichert eine Pflanze. Lokale Änderungen bekommen einen Zeitstempel und gehen an den Abgleich. */
  async function savePlant(p, opts = {}) {
    if (!opts.remote) p = { ...p, updatedAt: Date.now() };
    await db.put('plants', p);
    const i = state.plants.findIndex((x) => x.id === p.id);
    if (i >= 0) state.plants[i] = p; else state.plants.push(p);
    afterChange();
    if (!opts.remote) GiessSync.push(p);
    return p;
  }
  async function removePlant(id, opts = {}) {
    await db.del('plants', id);
    state.plants = state.plants.filter((p) => p.id !== id);
    const hit = photoUrls.get(id);
    if (hit) { URL.revokeObjectURL(hit.url); photoUrls.delete(id); }
    if (state.detailId === id && $('#detail-sheet').open) $('#detail-sheet').close();
    afterChange();
    if (!opts.remote) GiessSync.remove(id);
  }
  function afterChange() {
    render();
    if (state.detailId && $('#detail-sheet').open) renderDetail();
    pingWorker();
  }

  async function water(p, dateStr) {
    const before = structuredClone(p);
    const date = dateStr || today();
    const history = Array.from(new Set([date, ...(p.history || [])])).sort().reverse().slice(0, 120);
    const updated = { ...p, history, lastWatered: history[0], snoozedUntil: null };
    await savePlant(updated);
    toast(`${p.name} gegossen`, { label: 'Rückgängig', run: () => savePlant(before) });
  }
  async function snooze(p) {
    const before = structuredClone(p);
    await savePlant({ ...p, snoozedUntil: toDayString(addDays(new Date(), 1)) });
    toast(`Morgen wieder an ${p.name} erinnern`, { label: 'Rückgängig', run: () => savePlant(before) });
  }

  async function fertilize(p, dateStr) {
    const before = structuredClone(p);
    const date = dateStr || today();
    const fertHistory = Array.from(new Set([date, ...(p.fertHistory || [])])).sort().reverse().slice(0, 60);
    await savePlant({ ...p, fertHistory, fertLast: fertHistory[0], fertSnoozed: null });
    toast(`${p.name} gedüngt`, { label: 'Rückgängig', run: () => savePlant(before) });
  }
  async function snoozeFert(p) {
    const before = structuredClone(p);
    await savePlant({ ...p, fertSnoozed: toDayString(addDays(new Date(), 1)) });
    toast(`Morgen wieder ans Düngen von ${p.name} erinnern`, { label: 'Rückgängig', run: () => savePlant(before) });
  }

  // ---------- Hauptliste ----------
  function render() {
    const s = state.settings;
    const now = new Date();
    const winterOn = s.winterMode && isWinter(now);
    $('#today-label').textContent = winterOn ? `${fmtMid.format(now)} · Winterruhe` : fmtLong.format(now);

    const rooms = [...new Set(state.plants.map((p) => (p.room || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'de'));
    if (state.room && !rooms.includes(state.room)) state.room = null;
    $('#room-filter').innerHTML = rooms.length > 1
      ? [`<button class="chip" data-room="" aria-pressed="${!state.room}">Alle</button>`,
        ...rooms.map((r) => `<button class="chip" data-room="${esc(r)}" aria-pressed="${state.room === r}">${esc(r)}</button>`)].join('')
      : '';
    $('#room-list').innerHTML = rooms.map((r) => `<option value="${esc(r)}">`).join('');

    const items = state.plants
      .filter((p) => !state.room || (p.room || '').trim() === state.room)
      .map((p) => ({ p, st: status(p, s, now) }))
      .sort((a, b) => a.st.daysLeft - b.st.daysLeft || a.p.name.localeCompare(b.p.name, 'de'));

    const due = items.filter((x) => x.st.isDue);
    const later = items.filter((x) => !x.st.isDue);

    const fertItems = state.plants
      .filter((p) => !state.room || (p.room || '').trim() === state.room)
      .map((p) => ({ p, fs: fertStatus(p, s, now) }))
      .filter((x) => x.fs && x.fs.isDue)
      .sort((a, b) => a.fs.daysLeft - b.fs.daysLeft || a.p.name.localeCompare(b.p.name, 'de'));

    // Zusammenfassung
    const allDue = state.plants.filter((p) => status(p, s, now).isDue).length;
    const allFert = state.plants.filter((p) => { const f = fertStatus(p, s, now); return f && f.isDue; }).length;
    const num = (n) => (n <= 12 ? NUM[n] : String(n));
    const summary = $('#summary');
    if (!state.plants.length) summary.textContent = '';
    else if (allDue && allFert) {
      summary.innerHTML = `<em>${num(allDue)} ${allDue === 1 ? 'Pflanze braucht' : 'Pflanzen brauchen'}</em> heute Wasser, ${allFert <= 12 ? NUM[allFert].toLowerCase() : allFert} ${allFert === 1 ? 'braucht' : 'brauchen'} Dünger.`;
    } else if (allFert && !allDue) {
      summary.innerHTML = `<em>${num(allFert)} ${allFert === 1 ? 'Pflanze braucht' : 'Pflanzen brauchen'}</em> heute Dünger.`;
    } else if (allDue) {
      summary.innerHTML = `<em>${num(allDue)} ${allDue === 1 ? 'Pflanze braucht' : 'Pflanzen brauchen'}</em> heute Wasser.`;
    } else {
      const next = items[0] || state.plants.map((p) => ({ p, st: status(p, s, now) })).sort((a, b) => a.st.daysLeft - b.st.daysLeft)[0];
      summary.innerHTML = `Heute ist nichts zu tun. Als Nächstes ist <em>${esc(next.p.name)}</em> ${relDay(next.st.daysLeft)} dran.`;
    }

    if (!state.plants.length) {
      listEl.innerHTML = `
        <div class="empty">
          <svg><use href="#i-leaf"/></svg>
          <h2>Noch ganz leer hier</h2>
          <p>Lege deine erste Pflanze an und sag uns, wie oft sie Wasser möchte. Den Rest merken wir uns.</p>
          <button class="btn accent" data-action="add"><svg><use href="#i-plus"/></svg>Erste Pflanze anlegen</button>
        </div>`;
      return;
    }

    const row = ({ p, st }) => {
      const url = photoUrl(p);
      const meta = st.isDue
        ? `<b>${relDay(st.daysLeft)}</b>${p.room ? ` · ${esc(p.room)}` : ''}`
        : `<b>${relDay(st.daysLeft)}</b> · alle ${st.interval} Tage`;
      return `
        <li class="plant${st.isDue ? ' is-due' : ''}" data-id="${esc(p.id)}">
          <button class="plant-open" data-action="open" aria-label="${esc(p.name)} öffnen">
            ${url ? `<img class="thumb" src="${url}" alt="">` : `<span class="thumb">${leaf}</span>`}
            <span class="plant-main">
              <span class="plant-name">${esc(p.name)}</span>
              <span class="plant-meta">${meta}</span>
              <span class="level" aria-hidden="true"><i style="width:${Math.round(st.level * 100)}%"></i></span>
            </span>
          </button>
          <button class="water-btn" data-action="water" aria-label="${esc(p.name)} als gegossen markieren"><svg><use href="#i-drop"/></svg></button>
        </li>`;
    };

    const fertRow = ({ p, fs }) => {
      const url = photoUrl(p);
      const elapsed = diffDays(parseDay(p.fertLast), now);
      const level = Math.max(0, Math.min(1, 1 - elapsed / fs.interval));
      return `
        <li class="plant is-due fert" data-id="${esc(p.id)}">
          <button class="plant-open" data-action="open" aria-label="${esc(p.name)} öffnen">
            ${url ? `<img class="thumb" src="${url}" alt="">` : `<span class="thumb">${leaf}</span>`}
            <span class="plant-main">
              <span class="plant-name">${esc(p.name)}</span>
              <span class="plant-meta"><b>${relDay(fs.daysLeft)}</b>${p.room ? ` · ${esc(p.room)}` : ''}</span>
              <span class="level" aria-hidden="true"><i style="width:${Math.round(level * 100)}%"></i></span>
            </span>
          </button>
          <button class="water-btn fert-btn" data-action="fert" aria-label="${esc(p.name)} als gedüngt markieren"><svg><use href="#i-sprout"/></svg></button>
        </li>`;
    };

    let html = '';
    if (due.length) {
      html += `<h2 class="section-label"><span>Heute gießen</span><span>${due.length}</span></h2><ul class="plants due">${due.map(row).join('')}</ul>`;
    }
    if (fertItems.length) {
      html += `<h2 class="section-label"><span>Heute düngen</span><span>${fertItems.length}</span></h2><ul class="plants due">${fertItems.map(fertRow).join('')}</ul>`;
    }
    if (later.length) {
      html += `<h2 class="section-label"><span>${due.length ? 'Danach' : 'Als Nächstes'}</span></h2><ul class="plants">${later.map(row).join('')}</ul>`;
    }
    listEl.innerHTML = html;
  }

  listEl.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;
    if (action === 'add') return openEdit(null);
    const p = byId(btn.closest('[data-id]')?.dataset.id);
    if (!p) return;
    if (action === 'open') openDetail(p.id);
    if (action === 'water') {
      btn.classList.add('done');
      btn.innerHTML = '<svg><use href="#i-check"/></svg>';
      if (navigator.vibrate) navigator.vibrate(12);
      setTimeout(() => water(p), 420);
    }
    if (action === 'fert') {
      btn.classList.add('done');
      btn.innerHTML = '<svg><use href="#i-check"/></svg>';
      if (navigator.vibrate) navigator.vibrate(12);
      setTimeout(() => fertilize(p), 420);
    }
  });

  $('#room-filter').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    state.room = chip.dataset.room || null;
    render();
  });

  // ---------- Sheets ----------
  function openSheet(el) {
    if (!el.open) el.showModal();
    el.scrollTop = 0;
  }
  document.querySelectorAll('dialog.sheet').forEach((d) => {
    d.addEventListener('click', (e) => {
      if (e.target.closest('[data-close]')) return d.close();
      if (e.target === d) {
        const r = d.getBoundingClientRect();
        const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
        if (!inside) d.close();
      }
    });
  });

  // ---------- Detail ----------
  function openDetail(id) {
    state.detailId = id;
    renderDetail();
    openSheet($('#detail-sheet'));
  }

  function insight(p, st) {
    const h = (p.history || []).slice(0, 8).map(parseDay);
    if (h.length < 4) return '';
    const gaps = [];
    for (let i = 0; i < h.length - 1; i++) gaps.push(diffDays(h[i + 1], h[i]));
    const avg = Math.round(gaps.reduce((a, b) => a + b, 0) / gaps.length);
    if (Math.abs(avg - st.interval) < 2 || avg < 1) return `<p class="history-insight">Du gießt im Schnitt alle ${avg} Tage – passt zum Plan.</p>`;
    // Im Winter ist st.interval bereits verlängert – Grundintervall entsprechend zurückrechnen.
    const base = Math.max(1, Math.round(avg * Number(p.interval) / st.interval));
    return `<p class="history-insight">Du gießt im Schnitt alle ${avg} Tage, geplant sind ${st.interval}.
      <button class="btn small ghost" data-detail="adopt" data-days="${base}" style="margin-top:8px">Rhythmus übernehmen</button></p>`;
  }

  function fertBlock(p) {
    const fs = fertStatus(p, state.settings);
    if (!fs) {
      return `<button class="fert-add" data-detail="fert-on"><svg><use href="#i-sprout"/></svg><span><strong>Düngeerinnerung einrichten</strong><small>${p.fertEnabled ? 'Zuletzt eingestellt – wieder aktivieren' : 'Eigener Rhythmus, z. B. alle 4 Wochen'}</small></span></button>`;
    }
    const when = fs.paused
      ? `Winterpause – wieder ab ${fmtShort.format(fs.due)}`
      : fs.daysLeft < 0 ? `überfällig seit ${fs.daysLeft === -1 ? 'gestern' : `${-fs.daysLeft} Tagen`}`
      : `${relDay(fs.daysLeft)} · ${fmtShort.format(fs.due)}`;
    const last = agoDay(diffDays(parseDay(p.fertLast), new Date()));
    return `
      <section class="fert-card${fs.isDue ? ' is-due' : ''}">
        <div class="fert-head">
          <span class="fert-icon"><svg><use href="#i-sprout"/></svg></span>
          <div>
            <strong>Düngen</strong>
            <small>${when}</small>
            <small>Zuletzt ${last} · alle ${fs.interval} Tage</small>
          </div>
        </div>
        <div class="fert-actions">
          <button class="btn small ${fs.isDue ? 'moss' : ''}" data-detail="fert"><svg><use href="#i-sprout"/></svg>Heute gedüngt</button>
          <button class="btn small" data-detail="fert-other">Anderer Tag</button>
          ${fs.isDue ? '<button class="btn small" data-detail="fert-snooze">Morgen</button>' : ''}
        </div>
        <div class="other-date" id="fert-other-date">
          <input type="date" id="fert-date-input" max="${today()}" value="${toDayString(addDays(new Date(), -1))}" aria-label="Düngedatum">
          <button class="btn primary" data-detail="fert-date">Eintragen</button>
        </div>
      </section>`;
  }

  function renderDetail() {
    const p = byId(state.detailId);
    const el = $('#detail-sheet');
    if (!p) { el.close(); return; }
    const s = state.settings;
    const st = status(p, s);
    const url = photoUrl(p);
    const base = Number(p.interval);
    const winterNote = st.interval !== base ? `<small>sonst ${base}</small>` : '<small>&nbsp;</small>';
    const last = diffDays(parseDay(p.lastWatered), new Date());
    const history = (p.history || []).slice(0, 10);

    el.innerHTML = `
      <div class="sheet-head">
        <span></span>
        <button type="button" class="icon-btn" data-close aria-label="Schließen"><svg><use href="#i-close"/></svg></button>
      </div>
      <div class="detail-photo" ${url ? `style="background-image:url('${url}')"` : ''}>${url ? '' : leaf}</div>
      <div class="detail-head">
        <div>
          <h2 id="detail-name">${esc(p.name)}</h2>
          ${p.room ? `<p>${esc(p.room)}</p>` : ''}
        </div>
      </div>
      <dl class="facts">
        <div><dt>Nächstes Mal</dt><dd>${st.daysLeft < 0 ? 'überfällig' : relDay(st.daysLeft)}<small>${st.daysLeft < -1 ? `seit ${-st.daysLeft} Tagen` : st.daysLeft === -1 ? 'seit gestern' : fmtShort.format(st.due)}</small></dd></div>
        <div><dt>Zuletzt</dt><dd>${agoDay(last)}<small>${fmtShort.format(parseDay(p.lastWatered))}</small></dd></div>
        <div><dt>Rhythmus</dt><dd>${st.interval} Tage${winterNote}</dd></div>
      </dl>
      <div class="detail-actions">
        <button class="btn ${st.isDue ? 'accent' : 'primary'} wide" data-detail="water"><svg><use href="#i-drop"/></svg>Heute gegossen</button>
        <button class="btn" data-detail="other"><svg><use href="#i-calendar"/></svg>Anderer Tag</button>
        <button class="btn" data-detail="snooze" ${st.isDue ? '' : 'disabled'}><svg><use href="#i-clock"/></svg>Morgen erinnern</button>
        <div class="other-date" id="other-date">
          <input type="date" id="other-date-input" max="${today()}" value="${toDayString(addDays(new Date(), -1))}" aria-label="Gießdatum">
          <button class="btn primary" data-detail="water-other">Eintragen</button>
        </div>
      </div>
      ${fertBlock(p)}
      ${p.notes ? `<p class="notes">${esc(p.notes)}</p>` : ''}
      <section class="history">
        <h3>Gießprotokoll</h3>
        ${insight(p, st)}
        ${history.length
          ? `<ol>${history.map((d, i) => {
              const gap = history[i + 1] ? diffDays(parseDay(history[i + 1]), parseDay(d)) : null;
              return `<li><span>${fmtDate.format(parseDay(d))}</span><span>${gap ? `nach ${gap} ${gap === 1 ? 'Tag' : 'Tagen'}` : ''}</span></li>`;
            }).join('')}</ol>`
          : '<p class="none">Noch keine Einträge.</p>'}
      </section>
      <div class="detail-foot">
        <button class="btn danger small" data-detail="delete">Löschen</button>
        <div class="btn-row">
          <button class="btn small" data-detail="ics"><svg><use href="#i-calendar"/></svg>In Kalender</button>
          <button class="btn small" data-detail="edit">Bearbeiten</button>
        </div>
      </div>`;
  }

  let confirming = false;
  /** Zeigt auf dem Button ein Häkchen, schließt dann das Blatt und trägt das Gießen ein. */
  async function confirmWatered(btn, commit, label = 'Gegossen') {
    if (confirming) return;
    confirming = true;
    btn.classList.add('confirmed');
    btn.innerHTML = `<svg><use href="#i-check"/></svg>${label}`;
    if (navigator.vibrate) navigator.vibrate(15);
    await new Promise((r) => setTimeout(r, 750));
    $('#detail-sheet').close();
    confirming = false;
    await commit();
  }

  $('#detail-sheet').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-detail]');
    if (!btn) return;
    const p = byId(state.detailId);
    if (!p) return;
    switch (btn.dataset.detail) {
      case 'water': await confirmWatered(btn, () => water(p)); break;
      case 'snooze': await snooze(p); break;
      case 'other': $('#other-date').classList.toggle('open'); break;
      case 'water-other': {
        const v = $('#other-date-input').value;
        if (v && v <= today()) await confirmWatered(btn, () => water(p, v));
        break;
      }
      case 'fert': await confirmWatered(btn, () => fertilize(p), 'Gedüngt'); break;
      case 'fert-snooze': await snoozeFert(p); break;
      case 'fert-other': $('#fert-other-date').classList.toggle('open'); break;
      case 'fert-date': {
        const v = $('#fert-date-input').value;
        if (v && v <= today()) await confirmWatered(btn, () => fertilize(p, v), 'Gedüngt');
        break;
      }
      case 'fert-on': $('#detail-sheet').close(); openEdit(p.id, { fert: true }); break;
      case 'adopt': await savePlant({ ...p, interval: Number(btn.dataset.days) }); toast('Intervall angepasst'); break;
      case 'edit': $('#detail-sheet').close(); openEdit(p.id); break;
      case 'ics': downloadICS([p]); break;
      case 'delete':
        if (confirm(`${p.name} wirklich löschen? Das Gießprotokoll geht dabei verloren.`)) {
          $('#detail-sheet').close();
          await removePlant(p.id);
          toast(`${p.name} gelöscht`);
        }
        break;
    }
  });

  // ---------- Bearbeiten ----------
  const form = $('#edit-form');
  const intervalInput = $('#f-interval');

  function syncPresets() {
    const v = Number(intervalInput.value);
    document.querySelectorAll('#presets button').forEach((b) => b.setAttribute('aria-pressed', String(Number(b.dataset.days) === v)));
  }
  function setPhotoPreview(blobOrNull) {
    const prev = $('#photo-preview');
    if (prev.dataset.url) URL.revokeObjectURL(prev.dataset.url);
    if (blobOrNull) {
      const url = URL.createObjectURL(blobOrNull);
      prev.dataset.url = url;
      prev.style.backgroundImage = `url('${url}')`;
      $('#photo-pick').classList.add('has-photo');
      $('#photo-hint-text').textContent = 'Foto ändern';
    } else {
      delete prev.dataset.url;
      prev.style.backgroundImage = '';
      $('#photo-pick').classList.remove('has-photo');
      $('#photo-hint-text').textContent = 'Foto hinzufügen';
    }
  }

  const fertInput = $('#f-fint');
  function syncFertPresets() {
    const v = Number(fertInput.value);
    document.querySelectorAll('#fpresets button').forEach((b) => b.setAttribute('aria-pressed', String(Number(b.dataset.fdays) === v)));
  }
  $('#f-fert').addEventListener('change', (e) => { $('#fert-fields').hidden = !e.target.checked; });
  fertInput.addEventListener('input', syncFertPresets);

  function openEdit(id, opts = {}) {
    const p = id ? byId(id) : null;
    state.editId = id;
    state.draftPhoto = undefined;
    form.reset();
    $('#edit-title').textContent = p ? 'Pflanze bearbeiten' : 'Neue Pflanze';
    $('#f-name').value = p?.name || '';
    $('#f-room').value = p?.room || state.room || '';
    intervalInput.value = p?.interval || 7;
    $('#f-last').value = p?.lastWatered || today();
    $('#f-last').max = today();
    $('#f-winter').checked = p ? p.winterRest !== false : true;
    $('#f-notes').value = p?.notes || '';
    $('#f-fert').checked = !!(opts.fert || p?.fertEnabled);
    $('#fert-fields').hidden = !$('#f-fert').checked;
    fertInput.value = p?.fertInterval || 28;
    $('#f-flast').value = p?.fertLast || today();
    $('#f-flast').max = today();
    syncFertPresets();
    setPhotoPreview(p?.photo instanceof Blob ? p.photo : null);
    syncPresets();
    openSheet($('#edit-sheet'));
  }

  form.addEventListener('click', (e) => {
    const step = e.target.closest('[data-step]');
    if (step) {
      intervalInput.value = Math.min(90, Math.max(1, (Number(intervalInput.value) || 7) + Number(step.dataset.step)));
      syncPresets();
    }
    const preset = e.target.closest('[data-days]');
    if (preset) { intervalInput.value = preset.dataset.days; syncPresets(); }
    const fstep = e.target.closest('[data-fstep]');
    if (fstep) {
      fertInput.value = Math.min(365, Math.max(1, (Number(fertInput.value) || 28) + Number(fstep.dataset.fstep)));
      syncFertPresets();
    }
    const fpreset = e.target.closest('[data-fdays]');
    if (fpreset) { fertInput.value = fpreset.dataset.fdays; syncFertPresets(); }
  });
  intervalInput.addEventListener('input', syncPresets);

  $('#photo-input').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    try {
      state.draftPhoto = await resizeImage(file, 1100);
      setPhotoPreview(state.draftPhoto);
    } catch (err) {
      toast('Das Bild konnte nicht geladen werden');
    }
    e.target.value = '';
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = $('#f-name').value.trim();
    if (!name) { $('#f-name').focus(); return; }
    const existing = state.editId ? byId(state.editId) : null;
    const last = $('#f-last').value && $('#f-last').value <= today() ? $('#f-last').value : today();
    const interval = Math.min(90, Math.max(1, Math.round(Number(intervalInput.value) || 7)));
    const history = existing?.history ? [...existing.history] : [];
    if (!history.includes(last)) history.push(last);
    history.sort().reverse();

    const fertOn = $('#f-fert').checked;
    const fLast = $('#f-flast').value && $('#f-flast').value <= today() ? $('#f-flast').value : today();
    const fert = fertOn
      ? {
          fertEnabled: true,
          fertInterval: Math.min(365, Math.max(1, Math.round(Number(fertInput.value) || 28))),
          fertLast: fLast,
          fertHistory: Array.from(new Set([fLast, ...(existing?.fertHistory || [])])).sort().reverse().slice(0, 60),
          fertSnoozed: fLast === existing?.fertLast ? existing?.fertSnoozed || null : null,
        }
      : { fertEnabled: false };

    const plant = {
      id: existing?.id || uid(),
      createdAt: existing?.createdAt || new Date().toISOString(),
      ...existing,
      name,
      room: $('#f-room').value.trim(),
      interval,
      lastWatered: last >= (history[0] || last) ? last : history[0],
      history: existing ? history : [last],
      winterRest: $('#f-winter').checked,
      notes: $('#f-notes').value.trim(),
      ...fert,
      photo: state.draftPhoto !== undefined ? state.draftPhoto : (existing?.photo || null),
      photoRev: state.draftPhoto !== undefined ? (state.draftPhoto ? uid() : null) : (existing?.photoRev || null),
    };
    // Wenn das Datum bewusst geändert wurde, gilt es als letzter Gießtag.
    if (existing && $('#f-last').value !== existing.lastWatered) plant.lastWatered = last;
    await savePlant(plant);
    $('#edit-sheet').close();
    toast(existing ? 'Gespeichert' : `${name} ist eingezogen`);
    if (existing) openDetail(plant.id);
  });

  async function resizeImage(file, max) {
    const src = URL.createObjectURL(file);
    try {
      const img = await new Promise((res, rej) => {
        const i = new Image();
        i.onload = () => res(i);
        i.onerror = rej;
        i.src = src;
      });
      const scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
      const w = Math.round(img.naturalWidth * scale);
      const h = Math.round(img.naturalHeight * scale);
      const canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      canvas.getContext('2d').drawImage(img, 0, 0, w, h);
      return await new Promise((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error('toBlob'))), 'image/jpeg', 0.84));
    } finally {
      URL.revokeObjectURL(src);
    }
  }

  // ---------- Kalender (.ics) ----------
  function icsEscape(s) {
    return String(s).replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/[,;]/g, (c) => '\\' + c);
  }
  function icsFold(line) {
    // Zeilen > 75 Oktette falten (vereinfachte Zeichenzählung)
    const out = [];
    while (line.length > 70) { out.push(line.slice(0, 70)); line = ' ' + line.slice(70); }
    out.push(line);
    return out.join('\r\n');
  }
  function downloadICS(plants) {
    if (!plants.length) { toast('Noch keine Pflanzen angelegt'); return; }
    const s = state.settings;
    const [hh, mm] = (s.reminderTime || '08:00').split(':');
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
    const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Giesskalender//DE', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', 'X-WR-CALNAME:Gießela'];
    const endMin = Number(mm) + 15;
    const end = `${String(Number(hh) + Math.floor(endMin / 60)).padStart(2, '0')}${String(endMin % 60).padStart(2, '0')}`;
    const event = (uid, start, interval, summary, p) => {
      const d = toDayString(start).replace(/-/g, '');
      lines.push(
        'BEGIN:VEVENT',
        `UID:${uid}@giesskalender`,
        `DTSTAMP:${stamp}`,
        `DTSTART:${d}T${hh}${mm}00`,
        `DTEND:${d}T${end}00`,
        `RRULE:FREQ=DAILY;INTERVAL=${interval}`,
        icsFold(`SUMMARY:${icsEscape(summary)}`),
        icsFold(`DESCRIPTION:${icsEscape(`Alle ${interval} Tage${p.room ? ` · ${p.room}` : ''}. Wenn sich der Rhythmus ändert, die Datei einfach neu laden.`)}`),
        'TRANSP:TRANSPARENT',
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        icsFold(`DESCRIPTION:${icsEscape(summary)}`),
        'TRIGGER:PT0M',
        'END:VALARM',
        'END:VEVENT'
      );
    };
    for (const p of plants) {
      const st = status(p, s);
      event(p.id, st.daysLeft < 0 ? new Date() : st.due, st.interval, `${p.name} gießen`, p);
      const fs = fertStatus(p, s);
      if (fs) event(`${p.id}-duenger`, fs.daysLeft < 0 ? new Date() : fs.due, fs.interval, `${p.name} düngen`, p);
    }
    lines.push('END:VCALENDAR');
    const blob = new Blob([lines.join('\r\n') + '\r\n'], { type: 'text/calendar;charset=utf-8' });
    const name = plants.length === 1 ? `${plants[0].name.replace(/[^\p{L}\p{N}]+/gu, '-')}-giessen.ics` : 'giessela.ics';
    saveBlob(blob, name);
  }

  function saveBlob(blob, filename) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
  }

  // ---------- Sicherung ----------
  const blobToDataURL = (b) => new Promise((res) => { const r = new FileReader(); r.onload = () => res(r.result); r.readAsDataURL(b); });
  const dataURLToBlob = async (u) => (await fetch(u)).blob();

  async function exportBackup() {
    const plants = await Promise.all(state.plants.map(async (p) => ({ ...p, photo: p.photo instanceof Blob ? await blobToDataURL(p.photo) : null })));
    const data = { app: 'giesskalender', version: 1, exportedAt: new Date().toISOString(), settings: { ...state.settings, lastNotified: null }, plants };
    saveBlob(new Blob([JSON.stringify(data)], { type: 'application/json' }), `giessela-${today()}.json`);
  }

  async function importBackup(file) {
    try {
      const data = JSON.parse(await file.text());
      if (data.app !== 'giesskalender' || !Array.isArray(data.plants)) throw new Error('format');
      if (!confirm(`${data.plants.length} Pflanzen aus der Sicherung übernehmen? Pflanzen mit gleicher Kennung werden überschrieben.`)) return;
      const now = Date.now();
      for (const raw of data.plants) {
        const photo = typeof raw.photo === 'string' && raw.photo.startsWith('data:') ? await dataURLToBlob(raw.photo) : null;
        const p = { ...raw, photo, photoRev: photo ? (raw.photoRev || uid()) : null, updatedAt: now };
        if (!p.id || !p.name || !p.lastWatered) continue;
        await db.put('plants', p);
      }
      if (data.settings) { state.settings = { ...state.settings, ...data.settings, lastNotified: state.settings.lastNotified }; await saveSettings(state.settings); }
      await load();
      afterChange();
      fillSettings();
      GiessSync.pushAll();
      toast('Sicherung geladen');
    } catch (err) {
      toast('Diese Datei ist keine gültige Sicherung');
    }
  }

  // ---------- Geräte verbinden ----------
  const SYNC_TEXT = {
    unconfigured: '',
    off: 'Verbinde dein Handy, Tablet oder ein zweites Handy: Alle Geräte mit demselben Code sehen dieselben Pflanzen und Gießeinträge. Ein Konto brauchst du nicht.',
    connecting: 'Verbinde …',
    on: 'Verbunden – Änderungen erscheinen automatisch auf deinen anderen Geräten.',
    offline: 'Gerade offline – Änderungen werden abgeglichen, sobald wieder Internet da ist.',
    error: 'Abgleich gerade nicht möglich. Prüfe die Internetverbindung, sonst später noch einmal versuchen.',
  };
  function renderSync() {
    const st = GiessSync.status;
    const group = $('#sync-group');
    group.hidden = st === 'unconfigured';
    if (group.hidden) return;
    const linked = !!GiessSync.code;
    const last = GiessSync.lastSync;
    $('#sync-text').textContent = (SYNC_TEXT[st] || '') +
      (linked && st === 'on' && last ? ` Zuletzt abgeglichen um ${last.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })} Uhr.` : '') +
      (linked && GiessSync.lastError ? ` (Fehler: ${GiessSync.lastError})` : '');
    $('#sync-off').hidden = linked;
    $('#sync-on').hidden = !linked;
    $('#sync-code').textContent = GiessSync.formatCode(GiessSync.code);
    $('#data-text').textContent = linked
      ? 'Deine Pflanzen liegen auf diesem Gerät und werden über deinen Code abgeglichen. Eine Sicherung schadet trotzdem nicht.'
      : 'Alles bleibt auf diesem Gerät. Mit einer Sicherung kannst du deine Pflanzen auf ein anderes Gerät mitnehmen.';
  }
  GiessSync.onStatus(renderSync);

  $('#sync-new').addEventListener('click', async () => {
    if (!confirm('Einen neuen Code erstellen? Die Pflanzen von diesem Gerät werden dann in deinem geschützten Bereich gespeichert, und weitere Geräte können sich mit dem Code verbinden.')) return;
    await GiessSync.create();
    renderSync();
    notifState();
    toast('Code erstellt – jetzt auf dem anderen Gerät eingeben');
  });
  $('#sync-join-open').addEventListener('click', () => {
    $('#sync-join').classList.toggle('open');
    if ($('#sync-join').classList.contains('open')) $('#sync-code-input').focus();
  });
  $('#sync-join-btn').addEventListener('click', async () => {
    const input = $('#sync-code-input').value;
    if (!GiessSync.normalizeCode(input)) { toast('Der Code hat 16 Zeichen, z. B. ABCD-EFGH-JKLM-NPQR'); return; }
    if (state.plants.length && !confirm('Mit diesem Code verbinden? Die Pflanzen von diesem Gerät werden mit denen der anderen Geräte zusammengeführt.')) return;
    await GiessSync.join(input);
    $('#sync-code-input').value = '';
    $('#sync-join').classList.remove('open');
    renderSync();
    toast('Verbunden');
  });
  $('#sync-share').addEventListener('click', async () => {
    const text = GiessSync.formatCode(GiessSync.code);
    try {
      if (navigator.share) { await navigator.share({ title: 'Gießela-Code', text }); return; }
    } catch (e) { if (e && e.name === 'AbortError') return; }
    try { await navigator.clipboard.writeText(text); toast('Code kopiert'); } catch (e) { toast(text); }
  });
  $('#sync-refresh').addEventListener('click', () => { GiessSync.refresh(); toast('Wird abgeglichen …'); });
  $('#sync-leave').addEventListener('click', async () => {
    if (!confirm('Dieses Gerät trennen? Die Pflanzen bleiben hier gespeichert, werden aber nicht mehr abgeglichen. Mit dem Code kannst du dich jederzeit wieder verbinden.')) return;
    await GiessSync.leave();
    pushActive = false;
    renderSync();
    notifState();
    toast('Getrennt');
  });

  // ---------- Benachrichtigungen ----------
  const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1 && !/Android/.test(navigator.userAgent));
  // Neuere iOS-Versionen melden Home-Bildschirm-Apps nicht immer als „standalone“.
  // Benachrichtigungen gibt es auf dem iPhone aber nur dort – das zählt also auch.
  const isStandalone = ['standalone', 'fullscreen', 'minimal-ui'].some((m) => matchMedia(`(display-mode: ${m})`).matches) ||
    navigator.standalone === true || (isIOS && 'Notification' in window);
  let swReg = null;

  async function setupWorker() {
    if (!('serviceWorker' in navigator)) return;
    try {
      swReg = await navigator.serviceWorker.register('sw.js');
      await navigator.serviceWorker.ready;
      await registerPeriodic();
      pingWorker();
      syncPush();
    } catch (e) { /* lokal ohne HTTPS o. ä. */ }
  }
  async function registerPeriodic() {
    try {
      if (!swReg || !('periodicSync' in swReg)) return false;
      const perm = await navigator.permissions.query({ name: 'periodic-background-sync' });
      if (perm.state !== 'granted') return false;
      await swReg.periodicSync.register('giess-check', { minInterval: 4 * 60 * 60 * 1000 });
      return true;
    } catch (e) { return false; }
  }
  // Öffentlicher VAPID-Schlüssel für Web-Push (der private liegt als Secret in GitHub).
  const VAPID_PUBLIC_KEY = 'BAPKqApFtRqU3RVi6TgIoQqI5WjC4_uVjXpre4hVhNxG2ZVVZZgNgPWuritaJV4YPhrwg-ly003sTFB9fclCSL8';
  let pushActive = false;
  let pushProblem = ''; // Grund, warum Push gerade nicht geht – steht in den Einstellungen
  function b64urlToBytes(s) {
    const b = atob((s + '='.repeat((4 - (s.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(b, (c) => c.charCodeAt(0));
  }
  /**
   * Echte Push-Erinnerungen: Abo anlegen und mit Erinnerungszeit im Abgleich ablegen.
   * Ein geplanter Job schickt dann zur Erinnerungszeit eine Push-Nachricht,
   * auch wenn die App geschlossen ist. Braucht einen Sync-Code.
   */
  async function syncPush() {
    try {
      pushProblem = '';
      if (!swReg) { pushProblem = 'Service Worker nicht bereit'; return (pushActive = false); }
      if (!swReg.pushManager) { pushProblem = isIOS && !isStandalone ? 'nur in der App vom Home-Bildschirm' : 'Push wird hier nicht unterstützt'; return (pushActive = false); }
      if (!('Notification' in window) || Notification.permission !== 'granted') return (pushActive = false);
      if (!GiessSync.configured || !GiessSync.code) return (pushActive = false);
      let sub = await swReg.pushManager.getSubscription();
      if (!sub) {
        sub = await swReg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64urlToBytes(VAPID_PUBLIC_KEY) });
      }
      const s = state.settings;
      pushActive = await GiessSync.saveDevice({
        sub: JSON.parse(JSON.stringify(sub)),
        reminderTime: s.reminderTime || '08:00',
        tz: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/Berlin',
        winterMode: !!s.winterMode,
        winterFactor: Number(s.winterFactor) || 1.5,
        fertWinterPause: s.fertWinterPause !== false,
      });
    } catch (e) {
      console.warn('[push]', e);
      pushProblem = String((e && (e.name || e.message)) || e).slice(0, 80);
      pushActive = false;
    }
    return pushActive;
  }
  GiessSync.onStatus((st) => { if (st === 'on') syncPush(); });

  function pingWorker(force) {
    // Badge sofort setzen; Benachrichtigung nur, wenn die App gerade nicht sichtbar ist.
    if (!swReg) { Core.checkAndNotify(null); return; }
    if (document.visibilityState === 'visible' && !force) { Core.checkAndNotify(null); return; }
    const sw = swReg.active || navigator.serviceWorker.controller;
    if (sw) sw.postMessage({ type: 'check', force: !!force });
  }

  async function notifState() {
    const el = $('#notif-status');
    const btn = $('#notif-btn');
    $('#install-hint').hidden = !(isIOS && !isStandalone);
    btn.disabled = false;
    if (!('Notification' in window) || !('serviceWorker' in navigator)) {
      el.textContent = isIOS && !isStandalone ? 'Erst zum Home-Bildschirm hinzufügen' : 'Werden von diesem Browser nicht unterstützt';
      btn.hidden = true;
      return;
    }
    btn.hidden = false;
    const perm = Notification.permission;
    if (perm === 'granted') {
      // Nicht ewig warten, falls das Abo hängt (z. B. kein Netz).
      const push = await Promise.race([syncPush(), new Promise((r) => setTimeout(() => r(false), 5000))]);
      const periodic = !push && swReg && 'periodicSync' in swReg && (await registerPeriodic());
      el.textContent = push
        ? 'Aktiv – Erinnerungen kommen auch, wenn die App geschlossen ist.'
        : periodic
          ? 'Aktiv – das Handy prüft auch im Hintergrund.'
          : GiessSync.configured && !GiessSync.code
            ? 'Aktiv, solange die App geöffnet ist. Damit Erinnerungen auch bei geschlossener App kommen, unten unter „Auf mehreren Geräten“ einen Code erstellen.'
            : 'Aktiv, solange die App im Hintergrund geöffnet ist. Das App-Symbol zeigt fällige Pflanzen als Zahl.' +
              (pushProblem ? ` (Push: ${pushProblem})` : (GiessSync.code ? ' (Push: keine Antwort)' : ''));
      btn.textContent = 'Testen';
    } else if (perm === 'denied') {
      el.textContent = 'Blockiert – lässt sich in den Systemeinstellungen ändern.';
      btn.textContent = 'Blockiert';
      btn.disabled = true;
    } else {
      el.textContent = 'Noch nicht erlaubt';
      btn.textContent = 'Erlauben';
    }
  }

  $('#notif-btn').addEventListener('click', async () => {
    if (Notification.permission === 'granted') {
      if (!swReg) return;
      const dueCount = await Core.checkAndNotify(swReg, { force: true });
      if (!dueCount) {
        await swReg.showNotification('So sieht eine Erinnerung aus', { body: 'Gerade ist keine Pflanze fällig.', icon: 'icons/icon-192.png', badge: 'icons/badge-96.png', tag: 'giess-test' });
      }
      return;
    }
    const res = await Notification.requestPermission();
    if (res === 'granted') { toast('Erinnerungen sind an'); await syncPush(); }
    notifState();
  });

  // ---------- Einstellungen ----------
  function fillSettings() {
    const s = state.settings;
    $('#s-time').value = s.reminderTime;
    $('#s-winter').checked = !!s.winterMode;
    $('#s-fwinter').checked = s.fertWinterPause !== false;
    $('#s-factor').value = String(s.winterFactor);
    $('#s-factor').closest('.row').style.display = s.winterMode ? '' : 'none';
  }
  async function updateSetting(patch) {
    state.settings = { ...state.settings, ...patch };
    await saveSettings(state.settings);
    fillSettings();
    afterChange();
    syncPush();
  }

  $('#open-settings').addEventListener('click', () => { fillSettings(); notifState(); renderSync(); openSheet($('#settings-sheet')); });
  $('#s-time').addEventListener('change', (e) => e.target.value && updateSetting({ reminderTime: e.target.value, lastNotified: null }));
  $('#s-winter').addEventListener('change', (e) => updateSetting({ winterMode: e.target.checked }));
  $('#s-fwinter').addEventListener('change', (e) => updateSetting({ fertWinterPause: e.target.checked }));
  $('#s-factor').addEventListener('change', (e) => updateSetting({ winterFactor: Number(e.target.value) }));
  $('#ics-btn').addEventListener('click', () => downloadICS(state.plants));
  $('#export-btn').addEventListener('click', exportBackup);
  $('#import-input').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) importBackup(f); e.target.value = ''; });
  $('#add-plant').addEventListener('click', () => openEdit(null));

  // ---------- Start ----------
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') render();
    pingWorker();
  });
  // Mitternacht & Erinnerungszeit abdecken, solange die App offen ist
  setInterval(() => { render(); pingWorker(); }, 10 * 60 * 1000);

  load().then(() => {
    render();
    setupWorker();
    GiessSync.init({
      all: () => state.plants,
      get: (id) => byId(id),
      saveLocal: (p) => savePlant(p, { remote: true }),
      removeLocal: (id) => removePlant(id, { remote: true }),
    });
  });
})();
