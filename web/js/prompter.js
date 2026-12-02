// Il prompter: scorrimento, linea guida, timer, conto alla rovescia, comandi.
//
// Coordinate: tutto ciò che vede chi legge (testo, guida, timer, countdown) sta dentro #mirror ed è
// disegnato dritto; il ribaltamento è un scale(-1) applicato a #mirror. `offset` sono i pixel di testo
// già passati sotto la linea guida: 0 = prima riga sulla guida, maxOffset = ultima riga sulla guida.
import { settings } from './settings.js';
import { db } from './db.js';
import { h, clamp, toast, fmtTime, estimateSeconds, WPM, onLongPress, paragraphAt } from './util.js';
import { buildPanel } from './panel.js';
import { VoiceListener, WORD_RE, norm, findMatch, voiceSupported } from './voice.js';
import { settingsSchema } from './settings-schema.js';
import { scriptLines, renderLines } from './rich.js';

const BAR_HIDE_MS = 2500;
const DRAG_THRESHOLD = 8;
const FLIP_KEY = 'tp.displayFlip'; // ribaltamento proprio del secondo schermo

function displayFlip() {
  try {
    const f = JSON.parse(localStorage.getItem(FLIP_KEY) || '{}');
    return { flipH: !!f.flipH, flipV: !!f.flipV };
  } catch { return { flipH: false, flipV: false }; }
}

// Dove sta l'indice i di una lista di parole dopo una modifica: prefisso e suffisso comuni restano
// al loro posto, dentro la zona cambiata si va in proporzione.
function wordMapper(oldW, newW) {
  let p = 0;
  while (p < oldW.length && p < newW.length && oldW[p] === newW[p]) p++;
  let q = 0;
  while (q < oldW.length - p && q < newW.length - p && oldW[oldW.length - 1 - q] === newW[newW.length - 1 - q]) q++;
  const oldMid = oldW.length - p - q, newMid = newW.length - p - q;
  return i => {
    if (i < p) return i;
    if (i >= oldW.length - q) return i + newW.length - oldW.length;
    return p + (oldMid ? Math.floor(((i - p) * newMid) / oldMid) : 0);
  };
}

export class Prompter {
  constructor({ onClose, onLongPress }) {
    this.onClose = onClose;
    this.onLongPress = onLongPress; // tocco lungo su un paragrafo: (indice) → modifica
    const q = id => document.getElementById(id);
    this.el = {
      view: q('view-prompter'), stage: q('stage'), mirror: q('mirror'), viewport: q('viewport'),
      clip: q('clip'), text: q('text'), guide: q('guide'), timer: q('timer'), countdown: q('countdown'),
      bar: q('opbar'), play: q('op-play'), speed: q('op-speed'), time: q('op-time'), progress: q('op-progress'),
      flipH: q('op-flipH'), flipV: q('op-flipV'), settingsBtn: q('op-settings'), fullscreen: q('op-fullscreen'),
      panel: q('panel'), panelBody: q('panel-body'),
    };
    this.isOpen = false;
    this.phase = 'paused'; // 'paused' | 'countdown' | 'playing'
    this.offset = 0;
    this.maxOffset = 0;
    this.linePx = 1;
    this.padTop = 0;
    this.elapsed = 0;       // secondi di lettura (esclusi pause e conto alla rovescia)
    this.countLeft = 0;
    this.runDuration = 60;  // durata obiettivo di questa lettura (modalità durata)
    this.ptr = null;
    this.dragging = false;
    this.anim = null;
    this.seeking = false;
    this.panelOpen = false;
    this.last = 0;
    this.shown = {};
    this.statusSubs = new Set();
    this.lastStatus = 0;
    this.follower = null;   // secondo schermo: segue un iPad invece di scorrere da solo
    this.cfgCache = null;
    this.extraPanel = [];
    // modalità voce
    this.words = [];          // parole dello script: {n: normalizzata, node, start, end}
    this.wordY = new Map();   // posizione verticale (cima della riga) delle parole già misurate
    this.voiceIndex = -1;     // ultima parola agganciata
    this.voiceDirty = false;  // il testo è stato spostato a mano: riagganciare dalla nuova posizione
    this.voiceState = 'off';
    this.lastHeard = '';
    this.voice = new VoiceListener({
      onWords: w => this.heard(w),
      onState: st => { this.voiceState = st; this.render(true); },
    });

    this.loop = this.loop.bind(this);
    this.onKey = this.onKey.bind(this);
    this.bindStage();
    this.bindBar();
    this.refreshPanel = () => {};
    settings.subscribe(() => { if (this.isOpen && !this.follower) { this.applyStyle(); this.refreshPanel(); this.syncVoice(); } });
    new ResizeObserver(() => {
      if (this.isOpen) { this.layout(); this.render(true); }
    }).observe(this.el.clip);
    // secondo schermo: la scena ha le misure dell'iPad, cambia solo l'ingrandimento
    new ResizeObserver(() => { if (this.isOpen && this.follower) this.applyStyle(); }).observe(this.el.stage);
    document.addEventListener('visibilitychange', () => {
      if (this.isOpen && document.visibilityState === 'visible') this.lockScreen();
    });
  }

  // ---------- apertura e chiusura ----------

  // Sezioni del pannello aggiunte da fuori (per esempio il collegamento con iPhone e secondo schermo).
  addPanelSection(section) { this.extraPanel.push(section); }

  open(script, { follow = null } = {}) {
    if (!this.panelBuilt) {
      this.panelBuilt = true;
      this.refreshPanel = buildPanel(this.el.panelBody, [...this.panelSchema(), ...this.extraPanel], settings);
    }
    this.follower = follow;
    this.cfgCache = null;
    this.el.view.classList.toggle('follower', !!follow);
    this.script = script;
    this.renderScript(script);
    this.isOpen = true;
    this.phase = 'paused';
    this.offset = 0;
    this.maxOffset = 0;
    this.elapsed = 0;
    this.anim = null;
    this.runDuration = this.scriptDuration();
    this.shown = {};
    this.setPanel(false);
    this.applyStyle();
    this.refreshPanel();
    this.updatePlayButton();
    this.updateFullscreenButton();
    this.showBar();
    requestAnimationFrame(() => this.updateBarScrollHint());
    document.addEventListener('keydown', this.onKey);
    this.lockScreen();
    this.last = performance.now();
    cancelAnimationFrame(this.raf);
    this.raf = requestAnimationFrame(this.loop);
  }

  close() {
    this.pause();
    this.isOpen = false;
    this.follower = null;
    this.cfgCache = null;
    this.emitStatus();
    cancelAnimationFrame(this.raf);
    clearTimeout(this.barTimer);
    document.removeEventListener('keydown', this.onKey);
    if (Prompter.fsElement()) (document.exitFullscreen || document.webkitExitFullscreen)?.call(document)?.catch?.(() => {});
    this.releaseScreen();
    this.onClose();
  }

  // Testo formattato (grassetti, evidenziazioni…): una parola può stare a cavallo di più nodi
  // di testo, quindi per ogni parola si tiene il nodo e la posizione di inizio e di fine.
  renderScript(script) {
    this.el.text.replaceChildren(renderLines(scriptLines(script)));
    this.words = [];
    for (const p of this.el.text.children) {
      const nodes = [];
      let str = '';
      const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) { nodes.push({ n, at: str.length }); str += n.nodeValue; }
      const locate = idx => {
        let k = nodes.length - 1;
        while (k > 0 && nodes[k].at > idx) k--;
        return [nodes[k].n, idx - nodes[k].at];
      };
      for (const m of str.matchAll(WORD_RE)) {
        const [node, start] = locate(m.index);
        const [endNode, last] = locate(m.index + m[0].length - 1);
        this.words.push({ n: norm(m[0]), node, start, endNode, end: last + 1 });
      }
    }
    this.wordY.clear();
    this.voiceIndex = -1;
    this.voiceDirty = false;
  }

  // Testo dello script cambiato (modifica dall'autore, dal tocco lungo…) mentre è aperto: si ridisegna
  // tenendo il punto di lettura sulla stessa parola, senza fermare lo scorrimento.
  replaceText(script) {
    if (!this.isOpen || this.script?.id !== script.id) return false;
    const oldWords = this.words.map(w => w.n);
    let anchor = -1, delta = 0;
    if (this.words.length) {
      anchor = this.wordIndexAt(this.offset);
      delta = anchor >= 0 ? this.offset - this.wordTop(anchor) : this.offset;
    }
    const { voiceIndex, voiceDirty } = this;
    this.script = script;
    this.renderScript(script);
    this.layout();
    const map = wordMapper(oldWords, this.words.map(w => w.n));
    const last = this.words.length - 1;
    if (anchor >= 0 && last >= 0) {
      this.anim = null;
      this.offset = clamp(this.wordTop(clamp(map(anchor), 0, last)) + delta, 0, this.maxOffset);
    }
    this.voiceIndex = voiceIndex >= 0 ? Math.min(map(voiceIndex), last) : -1;
    this.voiceDirty = voiceDirty;
    if (this.follower) this.follower.status = null; // si riparte dalla prossima posizione dell'iPad
    this.render(true);
    this.emitStatus();
    return true;
  }

  // Ultima parola la cui riga sta sopra (o sulla) posizione y del testo.
  wordIndexAt(y) {
    let lo = 0, hi = this.words.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.wordTop(mid) <= y + 1) lo = mid + 1; else hi = mid;
    }
    return lo - 1;
  }

  // Paragrafo che sta sotto la linea guida.
  paragraphAtGuide() {
    const ps = this.el.text.children, y = this.offset + this.linePx / 2;
    let lo = 0, hi = ps.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ps[mid].offsetTop <= y) lo = mid + 1; else hi = mid;
    }
    return Math.max(0, lo - 1);
  }

  scriptDuration() {
    return this.script.duration || estimateSeconds(this.script.text) || 60;
  }

  // ---------- aspetto e misure ----------

  // Impostazioni in uso: le proprie oppure, sul secondo schermo, quelle dell'iPad tranne il
  // ribaltamento, che ogni secondo schermo sceglie per sé (FLIP_KEY). Il secondo schermo impagina con le misure in pixel dell'iPad e poi
  // ingrandisce tutta la scena (fitHost): righe, a capo e posizioni sono identici all'iPad.
  cfg() {
    const f = this.follower;
    if (!f) return settings.get();
    return this.cfgCache ??= { ...(f.settings || settings.get()), ...displayFlip() };
  }

  // Scena del secondo schermo: grande come lo schermo dell'iPad, poi scalata per stare
  // in questo schermo (con bande nere se le proporzioni sono diverse).
  fitHost(fx, fy) {
    const f = this.follower, m = this.el.mirror.style;
    if (!f || !(f.hostW > 0 && f.hostH > 0)) {
      Object.assign(m, { left: '', top: '', width: '', height: '', right: '', bottom: '' });
      m.transform = `scale(${fx}, ${fy})`;
      return;
    }
    const W = this.el.stage.clientWidth, H = this.el.stage.clientHeight;
    const k = Math.min(W / f.hostW, H / f.hostH) || 1;
    Object.assign(m, {
      left: (W - f.hostW) / 2 + 'px', top: (H - f.hostH) / 2 + 'px', right: 'auto', bottom: 'auto',
      width: f.hostW + 'px', height: f.hostH + 'px',
    });
    m.transform = `scale(${k * fx}, ${k * fy})`;
  }

  // Secondo schermo: nuove impostazioni o nuova posizione dall'iPad.
  updateFollow({ settings: hs, status } = {}) {
    const f = this.follower;
    if (!f) return;
    let restyle = false;
    if (hs) { f.settings = hs; restyle = true; }
    if (status) {
      f.status = status;
      f.at = performance.now();
      if (status.stageW && (status.stageW !== f.hostW || status.stageH !== f.hostH)) {
        f.hostW = status.stageW;
        f.hostH = status.stageH;
        restyle = true;
      }
    }
    if (restyle && this.isOpen) { this.cfgCache = null; this.applyStyle(); }
  }

  followStep(dt) {
    const f = this.follower, st = f.status;
    if (!st) return;
    const age = (performance.now() - f.at) / 1000;
    const playing = st.phase === 'playing';
    const v = playing ? st.velocity * this.maxOffset : 0;
    const target = clamp(st.progress * this.maxOffset + v * age, 0, this.maxOffset);
    const diff = target - this.offset;
    // salti grandi (ricomincia, avanti, barra) subito; il resto con avanzamento continuo e piccola correzione
    this.offset = Math.abs(diff) > this.linePx * 4 ? target : clamp(this.offset + v * dt + diff * Math.min(1, dt * 4), 0, this.maxOffset);
    this.phase = st.phase;
    this.elapsed = st.elapsed + (playing ? age : 0);
    this.countLeft = st.countLeft - (st.phase === 'countdown' ? age : 0);
  }

  applyStyle() {
    const s = this.cfg(), e = this.el;
    this.fitHost(s.flipH ? -1 : 1, s.flipV ? -1 : 1);
    e.countdown.style.fontSize = Math.min(e.mirror.offsetWidth, e.mirror.offsetHeight) * 0.42 + 'px';
    Object.assign(e.viewport.style, {
      left: s.marginLeft + '%', right: s.marginRight + '%', top: s.marginTop + '%', bottom: s.marginBottom + '%',
    });
    const arrowPx = Math.round(s.fontSize * 0.45);
    const arrows = s.guideVisible && s.guideStyle === 'arrows';
    Object.assign(e.text.style, {
      fontSize: s.fontSize + 'px', fontFamily: s.fontFamily, fontWeight: s.bold ? '700' : '400',
      lineHeight: String(s.lineHeight), color: s.textColor, textAlign: s.align,
      padding: arrows ? `0 ${arrowPx * 1.1 + 12}px` : '0',
    });
    e.guide.hidden = !s.guideVisible;
    e.guide.dataset.style = s.guideStyle;
    e.guide.style.top = s.guidePos + '%';
    e.guide.style.opacity = s.guideOpacity;
    e.guide.style.setProperty('--gc', s.guideColor);
    e.guide.style.setProperty('--band', s.fontSize * s.lineHeight + 'px');
    e.guide.style.setProperty('--arrow', arrowPx + 'px');
    e.timer.hidden = !s.timerVisible;
    Object.assign(e.timer.style, {
      left: s.timerX + '%', top: s.timerY + '%', fontSize: s.timerSize + 'px', opacity: s.timerOpacity,
    });
    e.panel.dataset.side = s.panelSide;
    e.flipH.classList.toggle('on', s.flipH);
    e.flipV.classList.toggle('on', s.flipV);
    this.layout();
    this.render(true);
  }

  // Ricalcola le misure mantenendo il punto di lettura (in percentuale).
  layout() {
    const s = this.cfg();
    const vpH = this.el.clip.clientHeight;
    const progress = this.maxOffset > 0 ? this.offset / this.maxOffset : 0;
    this.linePx = s.fontSize * s.lineHeight;
    this.padTop = (s.guidePos / 100) * vpH - this.linePx / 2;
    this.maxOffset = Math.max(0, this.el.text.offsetHeight - this.linePx);
    this.offset = clamp(progress * this.maxOffset, 0, this.maxOffset);
    if (this.anim) this.anim.to = clamp(this.anim.to, 0, this.maxOffset);
    this.wordY.clear();
  }

  // ---------- modalità voce ----------

  // Cima della riga che contiene la parola i, in pixel dall'inizio del testo.
  wordTop(i) {
    let y = this.wordY.get(i);
    if (y !== undefined) return y;
    const w = this.words[i];
    const r = document.createRange();
    r.setStart(w.node, w.start);
    r.setEnd(w.endNode, w.end);
    const rect = r.getBoundingClientRect(), tr = this.el.text.getBoundingClientRect();
    // il testo può essere ribaltato in verticale: si misura dal lato giusto
    y = this.cfg().flipV ? tr.bottom - rect.bottom : rect.top - tr.top;
    y = Math.floor((y + 1) / this.linePx) * this.linePx;
    this.wordY.set(i, y);
    return y;
  }

  // Ultima parola che sta sopra il punto di lettura attuale (dopo un trascinamento o un salto).
  reanchor() {
    this.voiceDirty = false;
    this.lastHeard = '';
    let lo = 0, hi = this.words.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.wordTop(mid) < this.offset - this.linePx / 2) lo = mid + 1; else hi = mid;
    }
    this.voiceIndex = lo - 1;
  }

  heard(spoken) {
    if (this.phase !== 'playing' || this.dragging || !this.words.length) return;
    const key = spoken.join(' ');
    if (key === this.lastHeard) return; // stesse parole: niente di nuovo
    this.lastHeard = key;
    if (this.voiceDirty) this.reanchor();
    const j = findMatch(this.words, spoken, this.voiceIndex);
    if (j > this.voiceIndex) this.voiceIndex = j;
  }

  syncVoice() {
    const on = this.isOpen && !this.follower && this.phase === 'playing' && this.cfg().scrollMode === 'voice';
    if (on) {
      if (!voiceSupported()) {
        toast('Questo browser non riconosce la voce: usa Safari su iPad/iPhone o Chrome', 4500);
        this.pause();
        return;
      }
      if (this.voiceDirty) this.reanchor();
      if (!this.voice.active) this.lastHeard = '';
      this.voice.start(this.cfg().voiceLang);
    } else if (this.voice.active) {
      this.voice.stop();
    }
  }

  voiceLabel() {
    return {
      listening: 'voce ● in ascolto', restarting: 'voce ● in ascolto', off: 'voce',
      denied: 'voce: microfono negato', network: 'voce: serve internet', language: 'voce: lingua non disponibile',
      unsupported: 'voce: non disponibile',
    }[this.voiceState] || 'voce';
  }

  speedLabel() {
    const s = this.cfg();
    if (s.scrollMode === 'voice') return this.voiceLabel();
    return s.scrollMode === 'duration' ? 'durata ' + fmtTime(this.runDuration) : s.speed + ' righe/min';
  }

  // ---------- ciclo di animazione ----------

  loop(now) {
    if (!this.isOpen) return;
    this.raf = requestAnimationFrame(this.loop);
    const dt = clamp((now - this.last) / 1000, 0, 0.1);
    this.last = now;

    if (this.follower) { this.followStep(dt); this.render(); return; }

    if (this.phase === 'countdown') {
      this.countLeft -= dt;
      if (this.countLeft <= 0) this.setPhase('playing');
    } else if (this.phase === 'playing') {
      this.elapsed += dt;
    }

    if (this.anim) {
      const t = clamp((now - this.anim.t0) / this.anim.dur, 0, 1);
      const k = 1 - Math.pow(1 - t, 3);
      this.offset = this.anim.from + (this.anim.to - this.anim.from) * k;
      if (t >= 1) this.anim = null;
    } else if (this.phase === 'playing' && !this.dragging && this.cfg().scrollMode === 'voice') {
      // la riga dell'ultima parola agganciata va verso la linea guida, solo in avanti
      if (this.voiceDirty) this.reanchor();
      if (this.voiceIndex >= 0) {
        const target = Math.min(this.wordTop(this.voiceIndex), this.maxOffset);
        if (target > this.offset) this.offset += (target - this.offset) * Math.min(1, dt * 4);
        if (this.voiceIndex >= this.words.length - 1 && this.offset >= target - 1) {
          this.setPhase('paused');
          toast('Fine dello script');
        }
      }
    } else if (this.phase === 'playing' && !this.dragging) {
      this.offset += this.pxPerSec() * dt;
      if (this.offset >= this.maxOffset) {
        this.offset = this.maxOffset;
        this.setPhase('paused');
        toast('Fine dello script');
      }
    }
    this.render();
    if (now - this.lastStatus > 50) { this.lastStatus = now; this.emitStatus(); }
  }

  pxPerSec() {
    const s = this.cfg();
    if (s.scrollMode === 'voice') return 0;
    if (s.scrollMode === 'duration') {
      const left = Math.max(0.5, this.runDuration - this.elapsed);
      return Math.max(0, this.maxOffset - this.offset) / left;
    }
    return (s.speed / 60) * this.linePx;
  }

  remaining() {
    const f = this.follower;
    if (f) {
      if (!f.status) return 0;
      return f.status.remaining - (f.status.phase === 'playing' ? (performance.now() - f.at) / 1000 : 0);
    }
    const s = this.cfg();
    if (s.scrollMode === 'duration') return this.runDuration - this.elapsed;
    if (s.scrollMode === 'voice') return ((this.words.length - 1 - Math.max(0, this.voiceIndex)) / WPM) * 60;
    const v = (s.speed / 60) * this.linePx;
    return v > 0 ? Math.max(0, this.maxOffset - this.offset) / v : 0;
  }

  render(force = false) {
    const e = this.el, s = this.cfg(), sh = this.shown;
    const dpr = window.devicePixelRatio || 1;
    const y = Math.round((this.padTop - this.offset) * dpr) / dpr;
    if (force || y !== sh.y) { sh.y = y; e.text.style.transform = `translate3d(0,${y}px,0)`; }

    // timer
    const rem = this.remaining();
    const el = fmtTime(this.elapsed);
    const re = '−' + fmtTime(Math.max(0, rem), Math.ceil);
    const txt = s.timerMode === 'elapsed' ? el : s.timerMode === 'remaining' ? re : `${el}  ${re}`;
    const warn = rem <= 10 && (this.elapsed > 0 || this.phase !== 'paused');
    if (force || txt !== sh.timer || warn !== sh.warn) {
      sh.timer = txt; sh.warn = warn;
      e.timer.textContent = txt;
      e.timer.classList.toggle('warn', warn);
      e.time.textContent = `${el} / ${re}`;
      e.time.classList.toggle('warn', warn);
    }

    // conto alla rovescia
    const cd = this.phase === 'countdown' ? Math.max(1, Math.ceil(this.countLeft)) : 0;
    if (force || cd !== sh.cd) {
      sh.cd = cd;
      e.countdown.hidden = !cd;
      e.countdown.textContent = cd || '';
    }

    // velocità e avanzamento per l'operatore
    const sp = this.speedLabel();
    if (force || sp !== sh.sp) { sh.sp = sp; e.speed.textContent = sp; }
    if (!this.seeking) {
      const p = this.maxOffset > 0 ? Math.round((this.offset / this.maxOffset) * 1000) : 0;
      if (force || p !== sh.p) { sh.p = p; e.progress.value = p; }
    }
  }

  // ---------- comandi ----------

  command(name, arg) {
    const s = this.cfg();
    if (this.follower) {
      // il secondo schermo segue l'iPad in tutto: qui solo schermo intero, chiusura e il suo ribaltamento
      if (name === 'fullscreen') this.toggleFullscreen();
      else if (name === 'close') { this.close(); return; }
      else if (name === 'flipH' || name === 'flipV') {
        const f = displayFlip();
        f[name] = !f[name];
        try { localStorage.setItem(FLIP_KEY, JSON.stringify(f)); } catch {}
        this.cfgCache = null;
        this.applyStyle();
      }
      this.showBar();
      return;
    }
    switch (name) {
      case 'fontSmaller': this.adjustFont(-1); break;
      case 'fontBigger': this.adjustFont(+1); break;
      case 'fullscreen': this.toggleFullscreen(); break;
      case 'toggle': this.toggle(); break;
      case 'play': if (this.phase === 'paused') this.play(); break;
      case 'pause': this.pause(); break;
      case 'faster': this.adjustSpeed(+1); break;
      case 'slower': this.adjustSpeed(-1); break;
      case 'back': this.jump(-1); break;
      case 'forward': this.jump(+1); break;
      case 'restart': this.restart(); break;
      case 'flipH': settings.set({ flipH: !s.flipH }); break;
      case 'flipV': settings.set({ flipV: !s.flipV }); break;
      case 'settings': this.setPanel(!this.panelOpen); break;
      case 'seek': this.seek(arg); break;
      case 'close': if (this.panelOpen) this.setPanel(false); else this.close(); return;
    }
    this.showBar();
  }

  toggle() { this.phase === 'paused' ? this.play() : this.pause(); }

  play() {
    if (this.maxOffset > 0 && this.offset >= this.maxOffset - 0.5) {
      this.offset = 0;
      this.elapsed = 0;
      this.runDuration = this.scriptDuration();
    }
    const s = this.cfg();
    if (s.countdown > 0 && (this.elapsed === 0 || s.countdownOnResume)) {
      this.countLeft = s.countdown;
      this.setPhase('countdown');
    } else {
      this.setPhase('playing');
    }
    this.lockScreen();
  }

  pause() { if (this.phase !== 'paused') this.setPhase('paused'); }

  setPhase(p) {
    this.phase = p;
    this.syncVoice();
    this.updatePlayButton();
    this.render(true);
    this.showBar();
    this.emitStatus();
  }

  restart() {
    this.pause();
    this.anim = null;
    this.offset = 0;
    this.elapsed = 0;
    this.voiceIndex = -1;
    this.voiceDirty = false;
    this.lastHeard = '';
    this.runDuration = this.scriptDuration();
    this.render(true);
    this.emitStatus();
    toast('Dall\'inizio');
  }

  jump(dir) {
    const s = this.cfg();
    const from = this.offset;
    const base = this.anim ? this.anim.to : this.offset;
    const to = clamp(base + dir * s.jumpLines * this.linePx, 0, this.maxOffset);
    this.anim = { from, to, t0: performance.now(), dur: 220 };
    this.voiceDirty = true;
  }

  seek(frac) {
    this.anim = null;
    this.offset = clamp(frac, 0, 1) * this.maxOffset;
    this.voiceDirty = true;
    this.render(true);
    this.emitStatus();
  }

  adjustSpeed(dir) {
    const s = this.cfg();
    if (s.scrollMode === 'voice') {
      toast('In modalità voce il testo segue chi parla');
      return;
    }
    if (s.scrollMode === 'duration') {
      // In modalità durata, + e − accorciano o allungano la lettura in corso di 5 s (non si salva).
      this.runDuration = Math.max(Math.ceil(this.elapsed) + 5, this.runDuration - dir * 5);
      toast('Durata ' + fmtTime(this.runDuration));
    } else {
      const step = Math.max(1, Math.round(s.speed * 0.08));
      const v = clamp(s.speed + dir * step, 1, 200);
      settings.set({ speed: v });
      toast(v + ' righe/min');
    }
    this.render(true);
  }

  adjustFont(dir) {
    const s = this.cfg();
    const step = Math.max(2, Math.round(s.fontSize * 0.08));
    const v = clamp(Math.round(s.fontSize + dir * step), 16, 220);
    settings.set({ fontSize: v });
    toast('Testo ' + v + ' px');
  }

  // ---------- schermo intero ----------

  static fsElement() { return document.fullscreenElement || document.webkitFullscreenElement || null; }
  static fsSupported() {
    const el = document.documentElement;
    return !!(el.requestFullscreen || el.webkitRequestFullscreen) && (document.fullscreenEnabled ?? document.webkitFullscreenEnabled ?? true);
  }
  static standalone() { return matchMedia('(display-mode: standalone), (display-mode: fullscreen)').matches || navigator.standalone === true; }

  async toggleFullscreen() {
    const d = document, el = d.documentElement;
    if (Prompter.fsElement()) {
      await (d.exitFullscreen || d.webkitExitFullscreen)?.call(d)?.catch?.(() => {});
      return;
    }
    if (Prompter.fsSupported()) {
      try { await (el.requestFullscreen || el.webkitRequestFullscreen).call(el, { navigationUI: 'hide' }); return; }
      catch { /* rifiutato: si spiega l'alternativa */ }
    }
    toast(Prompter.standalone()
      ? 'L\'app è già a tutto schermo: la barra sparisce da sola durante lo scorrimento'
      : 'Questo browser non permette lo schermo intero. Aggiungi l\'app alla schermata Home (Condividi › Aggiungi alla schermata Home): si apre a tutto schermo.', 6000);
  }

  updateFullscreenButton() {
    const fs = !!Prompter.fsElement();
    this.el.fullscreen.classList.toggle('on', fs);
    this.el.fullscreen.setAttribute('aria-label', fs ? 'Esci dallo schermo intero' : 'Schermo intero');
    // nell'app installata senza schermo intero del browser il tasto non serve
    this.el.fullscreen.hidden = !fs && !Prompter.fsSupported() && Prompter.standalone();
  }

  // Sfumatura ai lati della barra quando ci sono altri tasti da scorrere.
  updateBarScrollHint() {
    const r = this.el.bar.querySelector('.op-row');
    this.el.bar.classList.toggle('more-left', r.scrollLeft > 2);
    this.el.bar.classList.toggle('more-right', r.scrollLeft + r.clientWidth < r.scrollWidth - 2);
  }

  updatePlayButton() {
    const playing = this.phase !== 'paused';
    this.el.play.classList.toggle('playing', playing);
    this.el.play.setAttribute('aria-label', playing ? 'Pausa' : 'Play');
  }

  // ---------- barra, pannello, tastiera ----------

  showBar() {
    const bar = this.el.bar;
    bar.classList.remove('hidden');
    clearTimeout(this.barTimer);
    if (this.phase !== 'paused' && !this.panelOpen && !this.seeking) {
      this.barTimer = setTimeout(() => bar.classList.add('hidden'), BAR_HIDE_MS);
    }
  }

  setPanel(open) {
    this.panelOpen = open;
    this.el.panel.hidden = !open;
    this.el.settingsBtn.classList.toggle('on', open);
    if (open) {
      this.el.panel.style.bottom = this.el.bar.offsetHeight + 'px';
      this.refreshPanel();
    }
    this.showBar();
  }

  bindBar() {
    const e = this.el;
    e.bar.addEventListener('click', ev => {
      const b = ev.target.closest('[data-cmd]');
      if (!b) return;
      this.command(b.dataset.cmd);
      b.blur();
    });
    e.progress.addEventListener('input', () => {
      this.seeking = true;
      this.seek(e.progress.value / 1000);
      this.showBar();
    });
    e.progress.addEventListener('change', () => { this.seeking = false; this.showBar(); });
    const row = e.bar.querySelector('.op-row');
    row.addEventListener('scroll', () => { this.updateBarScrollHint(); this.showBar(); }, { passive: true });
    new ResizeObserver(() => this.updateBarScrollHint()).observe(row);
    for (const ev of ['fullscreenchange', 'webkitfullscreenchange']) {
      document.addEventListener(ev, () => this.updateFullscreenButton());
    }
    document.getElementById('panel-close').addEventListener('click', () => this.setPanel(false));
    document.getElementById('panel-reset').addEventListener('click', () => {
      if (confirm('Ripristinare tutte le impostazioni predefinite?')) { settings.reset(); toast('Impostazioni ripristinate'); }
    });
  }

  onKey(e) {
    if (e.target.closest?.('input:not([type=range]):not([type=checkbox]), textarea, select, [contenteditable]')) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const map = {
      ' ': 'toggle', Enter: 'toggle', ArrowUp: 'faster', ArrowDown: 'slower',
      ArrowLeft: 'back', PageUp: 'back', ArrowRight: 'forward', PageDown: 'forward',
      r: 'restart', R: 'restart', h: 'flipH', H: 'flipH', v: 'flipV', V: 'flipV', Escape: 'close',
      '+': 'fontBigger', '=': 'fontBigger', '-': 'fontSmaller', f: 'fullscreen', F: 'fullscreen',
    };
    // con lo schermo intero attivo Esc lo chiude già il browser
    if (e.key === 'Escape' && Prompter.fsElement()) return;
    const c = map[e.key];
    if (!c) return;
    e.preventDefault();
    if (e.repeat && !['faster', 'slower', 'back', 'forward'].includes(c)) return;
    this.command(c);
  }

  // ---------- tocco e trascinamento ----------

  bindStage() {
    const st = this.el.stage;
    // tocco lungo sul testo: modifica del paragrafo, lo scorrimento continua
    onLongPress(st, (x, y) => {
      if (!this.isOpen || (this.ptr && this.ptr.moved)) return;
      if (this.ptr) this.ptr.long = true;
      const i = paragraphAt(this.el.text, y);
      if (i >= 0) this.onLongPress?.(i);
    });
    st.addEventListener('pointerdown', e => {
      if (e.button > 0 || this.ptr) return;
      if (this.follower) { this.showBar(); return; }
      const handle = e.target.closest('[data-drag]');
      this.ptr = { id: e.pointerId, x: e.clientX, y: e.clientY, kind: handle ? handle.dataset.drag : 'text',
        moved: !!handle, start: this.offset };
      try { st.setPointerCapture(e.pointerId); } catch { /* puntatore già rilasciato */ }
    });
    st.addEventListener('pointermove', e => {
      const p = this.ptr;
      if (!p || p.id !== e.pointerId) { if (e.pointerType === 'mouse') this.showBar(); return; }
      if (p.long) return;
      const s = this.cfg();
      if (p.kind === 'text') {
        if (!p.moved) {
          if (Math.abs(e.clientY - p.y) < DRAG_THRESHOLD && Math.abs(e.clientX - p.x) < DRAG_THRESHOLD) return;
          Object.assign(p, { moved: true, y: e.clientY, start: this.offset });
          this.dragging = true;
          this.anim = null;
          return;
        }
        // il testo segue il dito anche a schermo ribaltato
        const dy = e.clientY - p.y;
        this.offset = clamp(p.start - dy * (s.flipV ? -1 : 1), 0, this.maxOffset);
        this.render();
      } else if (p.kind === 'guide') {
        const r = this.el.viewport.getBoundingClientRect();
        let f = (e.clientY - r.top) / r.height;
        if (s.flipV) f = 1 - f;
        settings.set({ guidePos: Math.round(clamp(f * 100, 3, 97) * 2) / 2 });
      } else if (p.kind === 'timer') {
        const r = st.getBoundingClientRect();
        let fx = (e.clientX - r.left) / r.width, fy = (e.clientY - r.top) / r.height;
        if (s.flipH) fx = 1 - fx;
        if (s.flipV) fy = 1 - fy;
        settings.set({ timerX: Math.round(clamp(fx * 100, 2, 98)), timerY: Math.round(clamp(fy * 100, 2, 98)) });
      }
    });
    const end = e => {
      const p = this.ptr;
      if (!p || p.id !== e.pointerId) return;
      this.ptr = null;
      if (this.dragging) this.voiceDirty = true;
      this.dragging = false;
      if (!p.moved && !p.long && e.type === 'pointerup') this.toggle();
    };
    st.addEventListener('pointerup', end);
    st.addEventListener('pointercancel', end);
    // rotellina del mouse (computer)
    st.addEventListener('wheel', e => {
      e.preventDefault();
      if (this.follower) return;
      this.anim = null;
      const dir = this.cfg().flipV ? -1 : 1;
      this.offset = clamp(this.offset + e.deltaY * dir, 0, this.maxOffset);
      this.voiceDirty = true;
      this.render();
    }, { passive: false });
  }

  // ---------- pannello impostazioni ----------

  panelSchema() {
    return settingsSchema({
      duration: {
        get: () => (this.script ? { duration: this.script.duration, estimate: estimateSeconds(this.script.text) } : null),
        save: v => this.setScriptDuration(v),
      },
    });
  }

  // Durata salvata con lo script (null = stima a 150 parole/min). Usata dal pannello e dal telecomando.
  async setScriptDuration(v) {
    if (!this.script || this.follower) return;
    this.script.duration = Number.isFinite(v) && v > 0 ? Math.round(v) : null;
    this.script.updatedAt = Date.now();
    this.runDuration = this.scriptDuration();
    this.render(true);
    this.refreshPanel();
    this.emitStatus();
    await db.put(this.script);
  }

  // ---------- schermo sempre acceso ----------

  async lockScreen() {
    if (!('wakeLock' in navigator) || this.wake || document.visibilityState !== 'visible') return;
    try {
      this.wake = await navigator.wakeLock.request('screen');
      this.wake.addEventListener('release', () => { this.wake = null; });
    } catch { /* non disponibile: tenere il blocco automatico su «Mai» */ }
  }

  releaseScreen() {
    this.wake?.release().catch(() => {});
    this.wake = null;
  }

  // ---------- stato per telecomando e secondo schermo ----------

  onStatus(fn) { this.statusSubs.add(fn); return () => this.statusSubs.delete(fn); }

  status() {
    if (!this.isOpen || this.follower) return { open: false };
    const s = this.cfg();
    const moving = this.phase === 'playing' && !this.dragging && !this.anim && this.maxOffset > 0;
    return {
      open: true, scriptId: this.script.id, rev: this.script.rev || 0, para: this.paragraphAtGuide(),
      title: this.script.title, phase: this.phase,
      progress: this.maxOffset > 0 ? this.offset / this.maxOffset : 0,
      velocity: moving ? this.pxPerSec() / this.maxOffset : 0, // frazione di script al secondo
      elapsed: this.elapsed, remaining: this.remaining(), countLeft: this.countLeft,
      speedLabel: this.speedLabel(),
      flipH: s.flipH, flipV: s.flipV, stageW: this.el.stage.clientWidth, stageH: this.el.stage.clientHeight, guidePos: s.guidePos,
      duration: this.script.duration ?? null, estimate: estimateSeconds(this.script.text),
    };
  }

  emitStatus() {
    if (!this.statusSubs.size) return;
    const st = this.status();
    this.statusSubs.forEach(f => f(st));
  }
}
