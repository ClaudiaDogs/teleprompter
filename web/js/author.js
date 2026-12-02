// L'autore: un dispositivo collegato all'iPad che vede solo il testo completo dello script e lo
// modifica in tempo reale, senza la vista da prompter. Le modifiche vanno all'iPad, che le fonde con
// quelle arrivate da altri (merge.js) e le rimanda a tutti con una revisione nuova (`rev`).
//
// base: la versione da cui parte il testo sullo schermo (senza le modifiche non ancora inviate).
// sent: l'ultima modifica inviata e non ancora confermata dall'iPad (`ack` con lo stesso nonce).
import { renderLines, fromDOM, scriptLines, scriptFields, pasteRich, bindFormatBar } from './rich.js';
import { h, uid } from './util.js';

const SEND_DELAY = 500;    // ms dopo l'ultima battuta
const RESEND_MS = 3000;    // senza conferma si rimanda
const IDLE_MS = 1500;      // gli aggiornamenti da fuori entrano quando non si scrive da un po'

export class AuthorView {
  constructor({ onExit }) {
    this.onExit = onExit;
    const q = id => document.getElementById(id);
    this.el = {
      title: q('au-title'), state: q('au-state'), msg: q('au-msg'), library: q('au-library'), list: q('au-list'),
      main: q('au-main'), text: q('au-text'), scroll: q('au-scroll'), mark: q('au-mark'), follow: q('au-follow'),
      saved: q('au-saved'), tools: q('au-tools'), reading: q('au-reading'),
    };
    this.reset();

    const e = this.el;
    const onInput = () => this.changed();
    e.text.addEventListener('input', onInput);
    e.text.addEventListener('paste', ev => { if (pasteRich(ev)) onInput(); });
    e.title.addEventListener('input', onInput);
    bindFormatBar(e.tools, e.text, onInput);
    // toccando il testo si smette di seguire la lettura (si sta scrivendo)
    e.text.addEventListener('pointerdown', () => { e.follow.checked = false; });
    e.follow.addEventListener('change', () => this.updateMark(true));
    q('au-exit').addEventListener('click', () => { this.flush(); this.onExit(); });
    q('au-scripts').addEventListener('click', () => { this.flush(); this.showList = true; this.render(); });
    e.list.addEventListener('click', ev => {
      const li = ev.target.closest('[data-id]');
      if (li) this.choose(li.dataset.id);
    });
    new ResizeObserver(() => this.updateMark()).observe(e.text);
  }

  reset() {
    this.client = null;
    this.items = [];
    this.status = { open: false };
    this.script = null;   // {id, title, rev} sullo schermo
    this.base = null;     // {rev, title, text, html}
    this.latest = null;   // ultimo script ricevuto per questo id
    this.sent = null;
    this.dirty = false;
    this.lastInput = 0;
    this.requested = null;
    this.followOpen = true; // si apre da solo lo script in lettura sull'iPad
    this.showList = false;
    this.gotLibrary = false;
  }

  open(client) {
    this.reset();
    this.client = client;
    this.el.text.replaceChildren();
    this.el.title.value = '';
    this.el.follow.checked = true;
    this.setState('connecting', 'collegamento in corso…');
    this.render();
    clearInterval(this.timer);
    this.timer = setInterval(() => this.tick(), 500);
  }

  close() {
    this.flush();
    clearInterval(this.timer);
    this.client = null;
  }

  send(c, arg) {
    if (!this.client?.send({ t: 'cmd', c, arg })) { this.flash('Non collegato'); return false; }
    return true;
  }

  flash(text, ms = 1500) {
    this.el.msg.textContent = text;
    clearTimeout(this.flashTimer);
    this.flashTimer = setTimeout(() => this.setState(this.state, this.stateMsg), ms);
  }

  setState(state, msg = '') {
    this.state = state;
    this.stateMsg = msg;
    const labels = { connected: 'collegato', connecting: 'in collegamento', error: 'non collegato' };
    this.el.state.textContent = labels[state] || state;
    this.el.state.dataset.state = state;
    this.el.msg.textContent = state === 'connected' ? '' : msg;
  }

  // Qualcosa che si riceve una volta sola è andato perso: l'app risaluta l'iPad.
  missing() { return !this.gotLibrary; }

  // ---------- messaggi dall'iPad ----------

  onMessage(m) {
    if (m.t === 'library') { this.items = m.items || []; this.gotLibrary = true; this.render(); }
    else if (m.t === 'status') this.onStatus(m);
    else if (m.t === 'script') this.onScript(m);
  }

  onStatus(m) {
    const old = this.status;
    this.status = m;
    const busy = this.dirty || this.sent;
    // l'iPad ha aperto un altro script: lo si segue, se non si sta scrivendo su un altro
    if (m.open && this.followOpen && !busy && this.script?.id !== m.scriptId && this.requested !== m.scriptId) {
      this.request(m.scriptId);
    }
    if (m.open !== old.open || m.scriptId !== old.scriptId) this.render();
    this.updateMark();
  }

  onScript(m) {
    const mine = this.script?.id === m.id;
    if (!mine) {
      const wanted = m.id === this.requested || (!this.script && !this.showList)
        || (this.followOpen && !this.dirty && !this.sent && m.id === this.status.scriptId);
      if (!wanted) return;
      this.load(m);
      return;
    }
    if (this.requested === m.id) this.requested = null;
    if (this.latest && (m.rev || 0) < (this.latest.rev || 0)) return; // messaggio vecchio arrivato tardi
    this.latest = m;
    if (this.sent && m.ack === this.sent.nonce) {
      // l'iPad ha preso la modifica; se non c'era altro, lo schermo è già uguale
      if (m.text === this.sent.text && (m.html || null) === (this.sent.html || null) && m.title === this.sent.title) {
        this.base = { rev: m.rev || 0, title: m.title, text: m.text, html: m.html || null };
      }
      this.sent = null;
      this.el.saved.textContent = 'Salvato sull\'iPad';
    }
    this.tick();
  }

  // ---------- script sullo schermo ----------

  request(id) {
    this.requested = id;
    this.send('getScript', id);
    this.requestedAt = performance.now();
  }

  choose(id) {
    this.showList = false;
    this.followOpen = id === this.status.scriptId;
    if (this.script?.id === id) { this.render(); return; }
    this.request(id);
    this.render();
  }

  load(m) {
    this.requested = null;
    this.script = { id: m.id };
    this.base = { rev: m.rev || 0, title: m.title, text: m.text, html: m.html || null };
    this.latest = m;
    this.sent = null;
    this.dirty = false;
    this.showList = false;
    this.el.title.value = m.title || '';
    this.el.text.replaceChildren(renderLines(scriptLines(m), { editor: true }));
    this.el.saved.textContent = '';
    this.el.scroll.scrollTop = 0;
    this.render();
    this.updateMark(true);
  }

  fields() {
    return { ...scriptFields(fromDOM(this.el.text)), title: this.el.title.value.trim() || 'Senza titolo' };
  }

  changed() {
    if (!this.script) return;
    this.dirty = true;
    this.lastInput = performance.now();
    this.el.saved.textContent = '…';
    clearTimeout(this.sendTimer);
    this.sendTimer = setTimeout(() => this.flush(), SEND_DELAY);
    this.updateMark();
  }

  // Manda le modifiche fatte (se ce ne sono).
  flush() {
    clearTimeout(this.sendTimer);
    if (!this.dirty || !this.script) return;
    const f = this.fields();
    this.sent = { ...f, nonce: uid(), baseRev: this.base.rev, at: performance.now() };
    this.dirty = false;
    this.post();
  }

  post() {
    const s = this.sent;
    s.at = performance.now();
    this.send('edit', { id: this.script.id, baseRev: s.baseRev, nonce: s.nonce, title: s.title, text: s.text, html: s.html });
  }

  tick() {
    if (!this.script) {
      if (this.requested && performance.now() - this.requestedAt > RESEND_MS) this.request(this.requested);
      return;
    }
    const now = performance.now();
    if (this.sent && now - this.sent.at > RESEND_MS) this.post(); // conferma persa: si rimanda (è innocuo)
    // aggiornamenti arrivati da altri: entrano quando non si sta scrivendo
    const l = this.latest;
    if (l && !this.dirty && !this.sent && now - this.lastInput > IDLE_MS && (l.rev || 0) !== this.base.rev) this.applyIncoming(l);
    // lo script in lettura è cambiato sull'iPad ma il messaggio si è perso
    const st = this.status;
    if (st.open && st.scriptId === this.script.id && (st.rev || 0) > (l?.rev || 0) && !this.requested) this.request(this.script.id);
  }

  // Testo nuovo dall'iPad: si ridisegna tenendo il cursore nello stesso paragrafo e posizione.
  applyIncoming(m) {
    const e = this.el;
    const cur = this.fields();
    this.base = { rev: m.rev || 0, title: m.title, text: m.text, html: m.html || null };
    if (document.activeElement !== e.title && m.title !== e.title.value) e.title.value = m.title || '';
    if (cur.text === m.text && (cur.html || null) === (m.html || null)) return;
    const caret = this.caret();
    const top = e.scroll.scrollTop;
    e.text.replaceChildren(renderLines(scriptLines(m), { editor: true }));
    e.scroll.scrollTop = top;
    if (caret) this.setCaret(caret);
    this.updateMark();
  }

  caret() {
    const sel = getSelection(), root = this.el.text;
    if (!sel.rangeCount || !root.contains(sel.anchorNode)) return null;
    let p = sel.anchorNode;
    while (p && p.parentNode !== root) p = p.parentNode;
    if (!p) return null;
    const r = document.createRange();
    r.setStart(p, 0);
    r.setEnd(sel.anchorNode, sel.anchorOffset);
    return { line: [...root.children].indexOf(p), ch: r.toString().length };
  }

  setCaret({ line, ch }) {
    const root = this.el.text, ps = root.children;
    if (!ps.length) return;
    const p = ps[Math.min(line, ps.length - 1)];
    const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
    let node = null, left = ch;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      node = n;
      if (left <= n.nodeValue.length) break;
      left -= n.nodeValue.length;
    }
    const r = document.createRange();
    if (node) r.setStart(node, Math.min(left, node.nodeValue.length)); else r.setStart(p, 0);
    r.collapse(true);
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
  }

  // ---------- dove si legge ----------

  // Barra rossa accanto al paragrafo sotto la linea guida dell'iPad; con «Segui la lettura» il testo
  // scorre da solo per tenerlo in vista.
  updateMark(force = false) {
    const e = this.el, st = this.status;
    const on = !!this.script && st.open && st.scriptId === this.script.id && !this.showList;
    e.mark.hidden = !on;
    e.reading.hidden = !on;
    if (!on) return;
    const p = e.text.children[Math.min(st.para || 0, e.text.children.length - 1)];
    if (!p) { e.mark.hidden = true; return; }
    const top = e.text.offsetTop + p.offsetTop, ht = Math.max(p.offsetHeight, 8);
    if (force || top !== this.markTop || ht !== this.markH) {
      this.markTop = top;
      this.markH = ht;
      e.mark.style.top = top + 'px';
      e.mark.style.height = ht + 'px';
      if (e.follow.checked) e.scroll.scrollTo({ top: Math.max(0, top - e.scroll.clientHeight / 3), behavior: force ? 'auto' : 'smooth' });
    }
  }

  // ---------- disegno ----------

  render() {
    const e = this.el, st = this.status;
    const list = this.showList || !this.script;
    e.library.hidden = !list;
    e.main.hidden = list;
    e.title.hidden = list;
    if (list) {
      const waiting = this.requested ? 'Arriva il testo…' : this.state === 'connected' ? 'Nessuno script sull\'iPad.' : 'In attesa dell\'iPad…';
      e.list.replaceChildren(...(this.items.length
        ? this.items.map(it => {
          const li = h('li', it.id === this.script?.id ? 'on' : null, it.title);
          if (st.open && it.id === st.scriptId) li.append(h('span', 'au-reading', '● in lettura'));
          li.dataset.id = it.id;
          return li;
        })
        : [h('li', 'empty', waiting)]));
      return;
    }
    this.updateMark(true);
  }
}
