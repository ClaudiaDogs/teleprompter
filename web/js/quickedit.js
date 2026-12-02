// Modifica veloce di un paragrafo con un tocco lungo sul testo (iPad, secondo schermo, telefono).
// Il riquadro non è modale: il prompter continua a scorrere e chi legge vede ancora il testo.
// Sta dalla parte opposta alla linea guida e sopra la tastiera a schermo.
import { renderLines, fromDOM, pasteRich, bindFormatBar } from './rich.js';

const plain = line => line.map(r => r.t).join('');

export class QuickEdit {
  constructor() {
    const q = id => document.getElementById(id);
    this.el = { dlg: q('qe-dialog'), text: q('qe-text'), before: q('qe-before'), after: q('qe-after'), tools: q('qe-tools') };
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
    visualViewport?.addEventListener('resize', () => this.place());
    visualViewport?.addEventListener('scroll', () => this.place());
  }

  get isOpen() { return this.el.dlg.open; }

  // lines: righe dello script (rich.js); index: paragrafo da modificare; top: riquadro in alto.
  // Restituisce le nuove righe al posto del paragrafo (anche più di una, o nessuna), oppure null.
  open(lines, index, { top = false } = {}) {
    this.finish(false);
    const { dlg, text, before, after } = this.el;
    before.textContent = index > 0 ? plain(lines[index - 1]) : '';
    after.textContent = index < lines.length - 1 ? plain(lines[index + 1]) : '';
    before.hidden = !before.textContent;
    after.hidden = !after.textContent;
    text.replaceChildren(renderLines([lines[index]], { editor: true }));
    text.classList.toggle('empty', !text.textContent.trim());
    dlg.classList.toggle('top', top);
    if (!dlg.open) dlg.show();
    this.place();
    // cursore in fondo al paragrafo (sull'iPad la tastiera compare toccando il riquadro)
    text.focus({ preventScroll: true });
    const sel = getSelection(), r = document.createRange();
    r.selectNodeContents(text);
    r.collapse(false);
    sel.removeAllRanges();
    sel.addRange(r);
    return new Promise(res => { this.resolve = res; });
  }

  finish(save) {
    const res = this.resolve;
    if (!res) return;
    this.resolve = null;
    let out = save ? fromDOM(this.el.text) : null;
    if (out && !out.length) out = [[]]; // paragrafo svuotato: resta una riga vuota
    this.el.text.blur();
    this.el.dlg.close();
    res(out);
  }

  // Con la tastiera a schermo aperta il riquadro in basso le sta sopra.
  place() {
    const { dlg } = this.el;
    if (!dlg.open || dlg.classList.contains('top')) { dlg.style.bottom = ''; return; }
    const vv = visualViewport;
    const covered = vv ? Math.max(0, innerHeight - vv.height - vv.offsetTop) : 0;
    dlg.style.bottom = 12 + covered + 'px';
  }
}
