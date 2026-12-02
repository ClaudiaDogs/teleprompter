import { Library } from './library.js';
import { Editor } from './editor.js';
import { Prompter } from './prompter.js';
import { RemoteView } from './remote.js';
import { AuthorView } from './author.js';
import { QuickEdit } from './quickedit.js';
import { merge3 } from './merge.js';
import { scriptLines, scriptFields } from './rich.js';
import { LinkHost, LinkClient, clientCreds, saveClientCreds } from './link.js';
import { db } from './db.js';
import { settings, DEFAULTS } from './settings.js';
import { h, toast } from './util.js';

const views = {
  library: document.getElementById('view-library'),
  editor: document.getElementById('view-editor'),
  prompter: document.getElementById('view-prompter'),
  remote: document.getElementById('view-remote'),
  author: document.getElementById('view-author'),
};
let current = 'library';
let reloadPending = false;
const RESUME_KEY = 'tp.resume';
let swReg = null;
function checkForUpdate() { swReg?.update().catch(() => {}); }

function show(name) {
  for (const [k, el] of Object.entries(views)) el.hidden = k !== name;
  current = name;
}

function backToLibrary() {
  show('library');
  if (reloadPending) { location.reload(); return; }
  library.refresh();
}

async function openPrompter(script) {
  if (current === 'editor') await editor.flush();
  show('prompter');
  prompter.open(script);
  if (host.clients.size) sendScript();
}

const prompter = new Prompter({
  onClose: () => {
    if (clientRole === 'display') stopClient();
    backToLibrary();
  },
  // tocco lungo sul testo: sull'iPad la modifica si applica qui, sul secondo schermo va all'iPad
  onLongPress: i => {
    if (clientRole === 'display') { if (follow.script) quickEdit(follow.script, i, sendEdit); }
    else if (prompter.isOpen && !prompter.follower) quickEdit(prompter.script, i, arg => applyEdit(arg));
  },
});
const editor = new Editor({ onBack: backToLibrary, onRead: openPrompter, onSave: s => notifyEditors(s) });
const library = new Library({
  onEdit: (s, opts) => { show('editor'); editor.open(s, opts); },
  onRead: openPrompter,
  onChange: scripts => host.send({ t: 'library', items: libraryItems(scripts) }, ['remote', 'author']),
});

// =====================================================================
// iPad prompter: accetta telecomandi e secondi schermi
// =====================================================================

const hostUIs = new Set();

const host = new LinkHost({
  onHello: (conn, isNew) => {
    if (conn.role !== 'display') conn.send({ t: 'library', items: libraryItems(library.scripts) });
    // impostazioni a tutti: anche il telefono mostra il testo esattamente come il prompter
    conn.send({ t: 'settings', s: settings.get() });
    // il testo va anche al telecomando, che lo mostra in anteprima mentre scorre
    if (prompter.isOpen && !prompter.follower) sendScript(conn);
    conn.send({ t: 'status', ...prompter.status() });
    if (isNew) toast(conn.role === 'display' ? 'Secondo schermo collegato' : 'Telecomando collegato');
  },
  onMessage: (msg, conn) => handleRemoteCommand(msg, conn),
  onChange: () => { hostUIs.forEach(f => f()); updateTicker(); },
});

function libraryItems(scripts) {
  return scripts.map(s => ({ id: s.id, title: s.title }));
}

function scriptMsg(s, ack) {
  remember(s);
  return { t: 'script', id: s.id, rev: s.rev || 0, title: s.title, text: s.text, html: s.html || null, ...(ack ? { ack } : {}) };
}

function sendScript(conn, ack) {
  const msg = scriptMsg(prompter.script, ack);
  conn ? conn.send(msg) : host.send(msg);
}

// ---------- modifiche al testo (autore, tocco lungo) ----------
// Tutte passano da applyEdit sull'iPad, una alla volta. Ogni versione ha un numero (`rev`); chi
// modifica dice da quale versione è partito e, se nel frattempo ne è arrivata un'altra, le due
// modifiche si fondono riga per riga (merge.js).

const history = new Map(); // id → Map(rev → righe), ultime versioni mandate o salvate
function remember(s) {
  let m = history.get(s.id);
  if (!m) history.set(s.id, m = new Map());
  const rev = s.rev || 0;
  if (m.has(rev)) return;
  m.set(rev, scriptLines(s));
  if (m.size > 20) m.delete(m.keys().next().value);
}

let editQueue = Promise.resolve();
function applyEdit(arg, conn) {
  editQueue = editQueue.then(() => doEdit(arg, conn)).catch(err => console.warn('Modifica:', err));
  return editQueue;
}

async function doEdit(arg, conn) {
  if (!arg || typeof arg.id !== 'string' || typeof arg.text !== 'string' || arg.text.length > 2e6) return;
  const html = typeof arg.html === 'string' ? arg.html : null;
  const ack = typeof arg.nonce === 'string' ? arg.nonce.slice(0, 64) : undefined;
  // l'editor dell'iPad ha aperto lo stesso script: prima si salva quello che c'è scritto lì
  const inEditor = current === 'editor' && editor.script?.id === arg.id;
  if (inEditor) await editor.flush();
  const open = prompter.isOpen && !prompter.follower && prompter.script?.id === arg.id;
  const s = open ? prompter.script : inEditor ? editor.script : await db.get(arg.id);
  if (!s) return;
  remember(s);
  const cur = s.rev || 0;
  let lines = scriptLines({ text: arg.text, html });
  if (arg.baseRev !== cur) {
    const base = history.get(s.id)?.get(arg.baseRev);
    if (base) lines = merge3(base, lines, scriptLines(s)); // senza la base vince l'ultima arrivata
  }
  const f = scriptFields(lines);
  const title = typeof arg.title === 'string' ? arg.title.trim().slice(0, 200) || 'Senza titolo' : s.title;
  const same = f.text === s.text && (f.html || null) === (s.html || null) && title === s.title;
  if (!same) {
    Object.assign(s, { text: f.text, html: f.html, title, rev: cur + 1, updatedAt: Date.now() });
    await db.put(s);
    if (open) prompter.replaceText(s);
    if (inEditor && !editor.isDirty) editor.open(s);
    library.refresh();
  }
  // a tutti se è lo script in lettura, altrimenti a chi lo sta modificando (con la conferma per chi l'ha mandato)
  if (open) sendScript(null, ack);
  else {
    const msg = scriptMsg(s, ack);
    for (const c of host.clients.values()) if (c.editing === s.id || c === conn) c.send(msg);
  }
}

// Salvato dall'editor dell'iPad: lo ricevono gli autori che lo stanno modificando.
function notifyEditors(s) {
  const msg = scriptMsg(s);
  for (const c of host.clients.values()) if (c.editing === s.id) c.send(msg);
}

// Tocco lungo: riquadro con il paragrafo, poi lo script intero con il paragrafo cambiato.
const quickEditor = new QuickEdit();
async function quickEdit(script, index, send) {
  const lines = scriptLines(script);
  if (index < 0 || index >= lines.length) return;
  // il riquadro va dalla parte opposta alla linea guida, così chi legge continua a vedere il testo
  const c = prompter.cfg(), guide = c.flipV ? 100 - c.guidePos : c.guidePos;
  const res = await quickEditor.open(lines, index, { top: clientRole !== 'remote' && guide > 50 });
  if (!res || JSON.stringify(res) === JSON.stringify([lines[index]])) return;
  const all = [...lines.slice(0, index), ...res, ...lines.slice(index + 1)];
  send({ id: script.id, baseRev: script.rev || 0, nonce: Math.random().toString(36).slice(2), title: script.title, ...scriptFields(all) });
}

// Telefono e secondo schermo: la modifica si rimanda finché l'iPad non conferma (i messaggi possono perdersi).
let pendingEdit = null;
function sendEdit(arg) {
  pendingEdit = { arg, at: Date.now(), tries: 1 };
  if (!client?.send({ t: 'cmd', c: 'edit', arg })) toast('Non collegato: modifica non inviata');
}
function editAcked(m) {
  if (pendingEdit && m.t === 'script' && m.ack === pendingEdit.arg.nonce) { pendingEdit = null; toast('Modifica salvata sull\'iPad'); }
}

async function handleRemoteCommand(msg, conn) {
  if (msg?.t !== 'cmd' || clientRole) return;
  if (msg.c === 'edit') { applyEdit(msg.arg, conn); return; }
  if (msg.c === 'getScript') {
    if (typeof msg.arg !== 'string' || !conn) return;
    const s = prompter.isOpen && !prompter.follower && prompter.script?.id === msg.arg ? prompter.script : await db.get(msg.arg);
    if (!s) return;
    conn.editing = s.id;
    conn.send(scriptMsg(s));
    return;
  }
  if (msg.c === 'open') {
    if (typeof msg.arg !== 'string') return;
    const s = await db.get(msg.arg);
    if (!s) return;
    if (prompter.isOpen) prompter.close();
    openPrompter(s);
    return;
  }
  // impostazioni del prompter cambiate dal telefono: solo chiavi note e del tipo giusto
  if (msg.c === 'settings' && msg.arg && typeof msg.arg === 'object') {
    const patch = {};
    for (const [k, v] of Object.entries(msg.arg)) {
      if (k in DEFAULTS && typeof v === typeof DEFAULTS[k] && (typeof v !== 'number' || Number.isFinite(v))) patch[k] = v;
    }
    if (Object.keys(patch).length) settings.set(patch);
    return;
  }
  if (msg.c === 'resetSettings') { settings.reset(); toast('Impostazioni ripristinate dal telefono'); return; }
  if (!prompter.isOpen || prompter.follower) return;
  if (msg.c === 'duration') { prompter.setScriptDuration(typeof msg.arg === 'number' ? msg.arg : null); return; }
  if (msg.c === 'close') { prompter.close(); return; }
  prompter.command(msg.c, typeof msg.arg === 'number' ? msg.arg : undefined);
  host.send({ t: 'status', ...prompter.status() }); // conferma immediata al telefono
}

// Stato verso i collegati: 10 volte al secondo se c'è un secondo schermo, altrimenti 5 (il telefono
// mostra il testo che scorre). Tra un aggiornamento e l'altro proseguono da soli con la velocità ricevuta.
let ticker = 0, tick = 0;
function updateTicker() {
  const need = host.clients.size > 0;
  if (need && !ticker) {
    ticker = setInterval(() => {
      if (host.has('display') || tick % 2 === 0) host.send({ t: 'status', ...prompter.status() });
      // ogni 2 s anche le impostazioni: chi ha perso un messaggio si rimette in pari da solo
      if (tick % 20 === 0) host.send({ t: 'settings', s: settings.get() });
      tick++;
    }, 100);
  } else if (!need && ticker) {
    clearInterval(ticker);
    ticker = 0;
  }
}

let settingsTimer;
settings.subscribe(() => {
  if (!host.clients.size) return;
  clearTimeout(settingsTimer);
  settingsTimer = setTimeout(() => host.send({ t: 'settings', s: settings.get() }), 80);
});

// Riquadro del collegamento (nel pannello impostazioni e nella finestra Collegamento).
function hostBox(root) {
  root.classList.add('host-box');
  const row = h('label', 'host-toggle');
  const tog = h('input', 'switch');
  tog.type = 'checkbox';
  row.append(h('span', null, 'Attiva telecomando e secondo schermo'), tog);
  const state = h('div', 'host-state');
  const creds = h('div', 'host-creds');
  const code = h('strong'), pin = h('strong');
  const c1 = h('div'), c2 = h('div');
  c1.append(h('span', 'muted', 'Codice'), code);
  c2.append(h('span', 'muted', 'PIN'), pin);
  creds.append(c1, c2);
  const acts = h('div', 'host-acts');
  const newPin = h('button', 'btn small', 'Nuovo PIN');
  const share = h('button', 'btn small', 'Invia link all\'iPhone');
  newPin.type = share.type = 'button';
  acts.append(share, newPin);
  const note = h('p', 'muted small', 'Funziona con iPhone e Android, anche su reti diverse (per esempio iPad in Wi-Fi e telefono in 4G): serve solo internet. Sul telefono apri il link, oppure apri il sito, tocca «Collegamento» e scrivi codice e PIN. Tieni aperta questa app sull\'iPad.');
  root.append(row, state, creds, acts, note);

  tog.addEventListener('change', () => host.setEnabled(tog.checked));
  newPin.addEventListener('click', () => { host.newPin(); toast('Nuovo PIN: chi era collegato deve ricollegarsi'); });
  share.addEventListener('click', async () => {
    const url = host.joinUrl();
    try {
      if (navigator.share) await navigator.share({ title: 'Telecomando prompter', text: `PIN ${host.pin}`, url });
      else { await navigator.clipboard.writeText(url); toast('Link copiato'); }
    } catch { /* condivisione annullata */ }
  });

  const update = () => {
    tog.checked = host.enabled;
    creds.hidden = acts.hidden = note.hidden = !host.enabled;
    code.textContent = host.code.replace(/(\d{3})(\d{3})/, '$1 $2');
    pin.textContent = host.pin;
    const { remote, display, author } = host.counts();
    const who = [remote && `${remote} telecomand${remote === 1 ? 'o' : 'i'}`, display && `${display} scherm${display === 1 ? 'o' : 'i'}`,
      author && `${author} autor${author === 1 ? 'e' : 'i'}`].filter(Boolean).join(', ');
    const old = host.outdated();
    state.textContent = !host.enabled ? '' : host.state === 'online' ? 'Pronto' + (who ? ' · collegati: ' + who : ' · nessuno collegato')
      + (old ? ` · ${old === 1 ? 'un dispositivo ha' : old + ' dispositivi hanno'} una versione diversa: chiudi e riapri l'app su ${old === 1 ? 'quel dispositivo' : 'quei dispositivi'}` : '')
      : host.state === 'starting' ? 'Avvio…' : host.error;
    state.dataset.state = host.state;
  };
  hostUIs.add(update);
  update();
  return update;
}

prompter.addPanelSection({
  title: 'Telecomando e secondo schermo',
  items: [{ type: 'custom', label: '', render: row => { const box = h('div'); row.append(box); const up = hostBox(box); return () => up(); } }],
});

// indicatore nella barra dei comandi e sul pulsante della libreria
hostUIs.add(() => {
  const { remote, display, author } = host.counts();
  const n = remote + display + author;
  const op = document.getElementById('op-link');
  op.hidden = !n;
  op.textContent = n ? `● ${n} collegat${n === 1 ? 'o' : 'i'}` : '';
  document.getElementById('lib-link').classList.toggle('linked', host.enabled && host.state === 'online');
});
hostBox(document.getElementById('host-box-lib'));

// =====================================================================
// iPhone telecomando / secondo schermo
// =====================================================================

let client = null;
let clientRole = null;
const remoteView = new RemoteView({
  onExit: () => { stopClient(); backToLibrary(); },
  onLongPress: i => { if (remoteView.script) quickEdit(remoteView.script, i, sendEdit); },
});
const authorView = new AuthorView({ onExit: () => { stopClient(); backToLibrary(); } });

const follow = { script: null, settings: null, status: null };

function openFollower(script) {
  follow.script = script;
  show('prompter');
  prompter.open(script || { id: '', title: '', text: '' }, {
    follow: {
      settings: follow.settings, status: follow.status, hostW: follow.status?.stageW || 0, hostH: follow.status?.stageH || 0, at: performance.now(),
    },
  });
  views.prompter.classList.toggle('waiting', !script);
}

function displayMessage(m) {
  if (m.t === 'script') {
    const script = { id: m.id, rev: m.rev || 0, title: m.title, text: m.text, html: m.html || null, duration: null };
    // stesso script modificato: si ridisegna sul posto, senza ripartire
    if (follow.script?.id === m.id && prompter.isOpen && prompter.follower) { follow.script = script; prompter.replaceText(script); }
    else openFollower(script);
  }
  else if (m.t === 'settings') { follow.settings = m.s; prompter.updateFollow({ settings: m.s }); }
  else if (m.t === 'status') {
    follow.status = m;
    if (!m.open && follow.script) openFollower(null);
    else prompter.updateFollow({ status: m });
  }
}

function setWaitMessage(state, msg) {
  document.getElementById('follow-wait-msg').textContent =
    (state === 'connected' ? 'Collegato. Apri uno script sull\'iPad.' : msg) + (versionNote ? ' ' + versionNote : '');
}

function startClient(role, creds) {
  const code = (creds?.code ?? document.getElementById('cl-code').value).replace(/\D/g, '');
  const pin = (creds?.pin ?? document.getElementById('cl-pin').value).replace(/\D/g, '');
  if (code.length !== 6 || pin.length !== 4) { toast('Servono il codice di 6 cifre e il PIN di 4'); return; }
  saveClientCreds({ code, pin });
  linkDialog.close();
  stopClient();
  clientRole = role;
  client = new LinkClient({
    code, pin, role,
    onMessage: m => {
      editAcked(m);
      if (role === 'remote') remoteView.onMessage(m);
      else if (role === 'author') authorView.onMessage(m);
      else displayMessage(m);
    },
    onState: (st, msg) => {
      if (role === 'remote') remoteView.setState(st, msg);
      else if (role === 'author') authorView.setState(st, msg);
      else setWaitMessage(st, msg);
    },
    onVersion: hostV => versionWarning(hostV),
  });
  pendingEdit = null;
  if (role === 'remote') { show('remote'); remoteView.open(client); }
  else if (role === 'author') { show('author'); authorView.open(client); }
  else { follow.settings = follow.status = null; openFollower(null); }
  client.start();
}

// iPad e questo dispositivo con versioni diverse: si dice quale aggiornare invece di fallire in silenzio.
let versionNote = '';
function versionWarning(hostV) {
  const mine = self.APP_VERSION;
  if (hostV === mine) { versionNote = ''; return; }
  const ipadOlder = !hostV || hostV.localeCompare(mine, undefined, { numeric: true }) < 0;
  versionNote = `Versioni diverse: iPad ${hostV || 'vecchia'}, questo dispositivo ${mine}. `
    + (ipadOlder ? 'Aggiorna l\'iPad: chiudi lo script e torna alla libreria, oppure chiudi e riapri l\'app.'
      : 'Questo dispositivo si sta aggiornando…');
  toast(versionNote, 7000);
  if (role() === 'remote') remoteView.flash(versionNote, 7000);
  if (role() === 'author') authorView.flash(versionNote, 7000);
  checkForUpdate();
}
const role = () => clientRole;

function stopClient() {
  client?.stop();
  client = null;
  if (clientRole === 'remote') remoteView.close();
  if (clientRole === 'author') authorView.close();
  pendingEdit = null;
  if (quickEditor.isOpen) quickEditor.finish(false);
  clientRole = null;
  views.prompter.classList.remove('waiting');
}

// =====================================================================
// Finestra Collegamento
// =====================================================================

const linkDialog = document.getElementById('link-dialog');
function openLinkDialog(code) {
  const saved = clientCreds();
  document.getElementById('cl-code').value = code || saved.code || '';
  document.getElementById('cl-pin').value = code && code !== saved.code ? '' : saved.pin || '';
  linkDialog.showModal();
}
document.getElementById('lib-link').addEventListener('click', () => openLinkDialog());
document.getElementById('link-close').addEventListener('click', () => linkDialog.close());
document.getElementById('cl-remote').addEventListener('click', () => startClient('remote'));
document.getElementById('cl-display').addEventListener('click', () => startClient('display'));
document.getElementById('cl-author').addEventListener('click', () => startClient('author'));

// link inviato dall'iPad: …/#collega=123456 (anche se la pagina era già aperta)
function checkJoinLink() {
  const join = location.hash.match(/collega=(\d{6})/);
  if (!join) return;
  history.replaceState(null, '', location.pathname + location.search);
  if (!linkDialog.open) openLinkDialog(join[1]);
}
checkJoinLink();
addEventListener('hashchange', checkJoinLink);

// I server pubblici non garantiscono la consegna: se manca qualcosa che si riceve una volta sola
// (impostazioni, testo dello script), lo si richiede all'iPad salutandolo di nuovo.
setInterval(() => {
  if (!client || client.state !== 'connected') return;
  const stale = (sc, st) => st?.open && (sc?.id !== st.scriptId || (sc.rev || 0) < (st.rev || 0));
  const missing = clientRole === 'remote' ? !remoteView.hostSettings || stale(remoteView.script, remoteView.status)
    : clientRole === 'author' ? authorView.missing()
      : !follow.settings || stale(follow.script, follow.status);
  if (missing) client.hello();
  // modifica dal tocco lungo senza conferma: si rimanda (rimandarla è innocuo), al massimo 5 volte
  if (pendingEdit && Date.now() - pendingEdit.at > 2500) {
    if (pendingEdit.tries >= 5) { pendingEdit = null; toast('L\'iPad non ha confermato la modifica', 4000); }
    else { pendingEdit.tries++; pendingEdit.at = Date.now(); client.send({ t: 'cmd', c: 'edit', arg: pendingEdit.arg }); }
  }
}, 2000);

// pagina chiusa o ricaricata: l'iPad toglie subito questo dispositivo dai collegati
addEventListener('pagehide', () => client?.stop());

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  host.wake();
  client?.wake();
  checkForUpdate();
});

// =====================================================================

library.refresh();
host.start();
// dopo un aggiornamento il telefono o il secondo schermo riprendono da soli il collegamento
const resumeRole = sessionStorage.getItem(RESUME_KEY);
if (resumeRole) {
  sessionStorage.removeItem(RESUME_KEY);
  const c = clientCreds();
  if (c.code && c.pin) startClient(resumeRole, c);
}
document.getElementById('app-version').textContent = 'Versione ' + (self.APP_VERSION || '');

// Chiede al browser di non cancellare i dati salvati.
navigator.storage?.persist?.().catch(() => {});

// Niente zoom con due dita su iPad.
document.addEventListener('gesturestart', e => e.preventDefault());

// Funzionamento offline e aggiornamenti. Si cercano versioni nuove all'avvio, ogni volta che l'app torna
// in primo piano e ogni 15 minuti. Telefono e secondo schermo si aggiornano subito e si ricollegano;
// l'iPad aspetta che si chiuda lo script, per non ricaricare durante la lettura.
function applyUpdate() {
  if (clientRole) { try { sessionStorage.setItem(RESUME_KEY, clientRole); } catch {} }
  location.reload();
}

if ('serviceWorker' in navigator && (location.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(location.hostname))) {
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('sw.js').then(r => { swReg = r; }).catch(err => console.warn('Service worker:', err));
  setInterval(checkForUpdate, 15 * 60 * 1000);
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController) return;
    if (clientRole || current === 'library') applyUpdate();
    else {
      reloadPending = true;
      toast('Nuova versione pronta: si applica quando torni alla libreria', 5000);
    }
  });
}
