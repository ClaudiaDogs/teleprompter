// Modifica del testo con un tocco lungo (iPad, secondo schermo, telefono). Si apre a schermo intero
// con tutto lo script, già sul paragrafo toccato: l'anteprima del prompter sparisce finché si modifica,
// lo scorrimento intanto continua (sugli altri dispositivi si vede normalmente).
import { renderLines, fromDOM, pasteRich, bindFormatBar } from './rich.js';

export class QuickEdit {
  constructor() {
    const q = id => document.getElementById(id);
    this.el = { dlg: q('qe-dialog'), text: q('qe-text'), body: q('qe-body'), tools: q('qe-tools') };
    this.resolve = null;
    const { text } = this.el;
    const empty = () => text.classList.toggle('empty', !text.textContent.trim());
    text.addEventListener('input', empty);
    text.addEventListener('paste', e => { if (pasteRich(e)) empty(); });
    bindFormatBar(this.el.tools, text, empty);
    q('qe-save').addEventListener('click', () => this.finish(true));
    q('qe-cancel').addEventListener('click', () => this.finish(false));
    this.el.dlg.addEventListener('keydown', e => {
      e.stopPropagation(); // i tasti non comandano il prompter
      if (e.key === 'Escape') { e.preventDefault(); this.finish(false); }
      else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); this.finish(true); }
    });
    this.el.dlg.addEventListener('cancel', e => { e.preventDefault(); this.finish(false); });
    // i tocchi non arrivano al prompter che sta sotto
    for (const ev of ['pointerdown', 'pointermove', 'pointerup', 'wheel']) this.el.dlg.addEventListener(ev, e => e.stopPropagation());
    visualViewport?.addEventListener('resize', () => this.place());
    visualViewport?.addEventListener('scroll', () => this.place());
  }

  get isOpen() { return this.el.dlg.open; }

  // lines: righe dello script (rich.js); index: paragrafo toccato.
  // Restituisce le righe dello script modificato, oppure null se si annulla.
  open(lines, index) {
    this.finish(false);
    const { dlg, text, body } = this.el;
    text.replaceChildren(renderLines(lines, { editor: true }));
    text.classList.toggle('empty', !text.textContent.trim());
    if (!dlg.open) dlg.show();
    this.place();
    const p = text.children[Math.min(index, text.children.length - 1)];
    // il paragrafo toccato a un terzo dello schermo, con il cursore in fondo e un lampo di colore
    if (p) {
      body.scrollTop = Math.max(0, p.offsetTop - body.clientHeight / 3);
      p.classList.remove('qe-flash');
      void p.offsetWidth;
      p.classList.add('qe-flash');
      setTimeout(() => p.classList.remove('qe-flash'), 1300);
    }
    text.focus({ preventScroll: true });
    const sel = getSelection(), r = document.createRange();
    r.selectNodeContents(p || text);
    r.collapse(false);
    sel.removeAllRanges();
    sel.addRange(r);
    return new Promise(res => { this.resolve = res; });
  }

  finish(save) {
    const res = this.resolve;
    if (!res) return;
    this.resolve = null;
    for (const p of this.el.text.querySelectorAll('.qe-flash')) p.classList.remove('qe-flash');
    const out = save ? fromDOM(this.el.text) : null;
    this.el.text.blur();
    this.el.dlg.close();
    res(out);
  }

  // Con la tastiera a schermo aperta l'editor occupa solo la parte visibile.
  place() {
    const { dlg } = this.el, vv = visualViewport;
    if (!dlg.open || !vv) return;
    dlg.style.top = vv.offsetTop + 'px';
    dlg.style.height = vv.height + 'px';
  }
}
