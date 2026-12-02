import { db } from './db.js';
import { toast, fmtTime, estimateSeconds, countWords, WPM } from './util.js';
import { fromDOM, scriptLines, renderLines, scriptFields, pasteRich, bindFormatBar } from './rich.js';

export class Editor {
  constructor({ onBack, onRead, onSave }) {
    this.onSave = onSave;
    const q = id => document.getElementById(id);
    this.el = { title: q('ed-title'), text: q('ed-text'), min: q('ed-min'), sec: q('ed-sec'),
      stats: q('ed-stats'), saved: q('ed-saved'), tools: q('ed-tools') };
    this.script = null;
    this.isDirty = false;

    const onInput = () => { this.markDirty(); this.updateStats(); };
    for (const k of ['title', 'text', 'min', 'sec']) this.el[k].addEventListener('input', onInput);
    this.el.text.addEventListener('paste', e => { if (pasteRich(e)) onInput(); });

    bindFormatBar(this.el.tools, this.el.text, onInput);

    q('ed-estimate').addEventListener('click', () => {
      const est = estimateSeconds(this.fields().text);
      this.el.min.value = Math.floor(est / 60);
      this.el.sec.value = est % 60;
      onInput();
    });
    q('ed-back').addEventListener('click', async () => {
      await this.flush();
      const s = this.script;
      if (!s.text.trim() && (s.title === 'Nuovo script' || s.title === 'Senza titolo')) await db.del(s.id);
      onBack();
    });
    q('ed-read').addEventListener('click', async () => {
      await this.flush();
      if (!this.script.text.trim()) { toast('Lo script è vuoto'); return; }
      onRead(this.script);
    });
  }

  open(script, { focus = false } = {}) {
    this.script = script;
    this.isDirty = false;
    this.el.title.value = script.title;
    this.el.text.replaceChildren(renderLines(scriptLines(script), { editor: true }));
    const d = script.duration;
    this.el.min.value = d == null ? '' : Math.floor(d / 60);
    this.el.sec.value = d == null ? '' : d % 60;
    this.el.saved.textContent = '';
    this.updateStats();
    this.el.text.scrollTop = 0;
    if (focus) setTimeout(() => this.el.text.focus(), 50);
  }

  // Testo semplice e, se serve, HTML formattato del contenuto dell'editor.
  fields() {
    return scriptFields(fromDOM(this.el.text));
  }

  readDuration() {
    const { min, sec } = this.el;
    if (min.value === '' && sec.value === '') return null;
    const v = (parseInt(min.value, 10) || 0) * 60 + (parseInt(sec.value, 10) || 0);
    return v > 0 ? v : null;
  }

  updateStats() {
    const text = this.fields().text;
    const w = countWords(text);
    const est = estimateSeconds(text);
    this.el.text.classList.toggle('empty', !text.trim());
    this.el.stats.textContent = `${w} parole · stima ${fmtTime(est)} a ${WPM} parole/min`;
    this.el.min.placeholder = Math.floor(est / 60);
    this.el.sec.placeholder = String(est % 60).padStart(2, '0');
  }

  markDirty() {
    this.isDirty = true;
    this.el.saved.textContent = '…';
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), 600);
  }

  async flush() {
    clearTimeout(this.timer);
    if (!this.isDirty || !this.script) return;
    const s = this.script;
    const { text, html } = this.fields();
    s.title = this.el.title.value.trim() || 'Senza titolo';
    s.text = text;
    s.html = html;
    s.duration = this.readDuration();
    s.updatedAt = Date.now();
    s.rev = (s.rev || 0) + 1; // gli autori collegati vedono che il testo è cambiato
    this.isDirty = false;
    await db.put(s);
    this.el.saved.textContent = 'Salvato';
    this.onSave?.(s);
  }
}
