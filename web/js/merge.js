// Fusione a tre vie di due modifiche allo stesso script, riga per riga (righe di rich.js).
//
// base: la versione da cui è partito chi manda la modifica; mine: la sua versione; theirs: la
// versione attuale sull'iPad (che può contenere modifiche arrivate nel frattempo da altri).
// Le modifiche che toccano righe diverse entrano tutte e due; se si sovrappongono vince `mine`,
// cioè l'ultima arrivata. Rimandare la stessa modifica due volte dà lo stesso risultato.

const key = line => JSON.stringify(line);

// Zone cambiate fra base e other: [{start, end, lines}] in coordinate di base (end escluso).
function hunks(base, other) {
  const a = base.map(key), b = other.map(key);
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let q = 0;
  while (q < a.length - p && q < b.length - p && a[a.length - 1 - q] === b[b.length - 1 - q]) q++;
  const n = a.length - p - q, m = b.length - p - q;
  if (!n && !m) return [];
  // testi molto lunghi e tutti diversi: una zona sola invece della tabella completa
  if (n * m > 4e6 || !n || !m) return [{ start: p, end: p + n, lines: other.slice(p, p + m) }];

  // sottosequenza comune più lunga fra le parti centrali
  const W = m + 1, L = new Int32Array((n + 1) * W);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      L[i * W + j] = a[p + i] === b[p + j] ? L[(i + 1) * W + j + 1] + 1 : Math.max(L[(i + 1) * W + j], L[i * W + j + 1]);
    }
  }
  const out = [];
  let i = 0, j = 0, cur = null;
  const flush = () => { if (cur) { out.push(cur); cur = null; } };
  while (i < n || j < m) {
    if (i < n && j < m && a[p + i] === b[p + j]) { flush(); i++; j++; continue; }
    cur ||= { start: p + i, end: p + i, lines: [] };
    if (j < m && (i >= n || L[i * W + j + 1] >= L[(i + 1) * W + j])) { cur.lines.push(other[p + j]); j++; }
    else { cur.end = p + i + 1; i++; }
  }
  flush();
  return out;
}

const overlap = (x, y) => x.start < y.end && y.start < x.end;

export function merge3(base, mine, theirs) {
  const hm = hunks(base, mine).map(x => ({ ...x, mine: true }));
  const ht = hunks(base, theirs).filter(t => !hm.some(m => overlap(m, t)
    || (m.start === m.end && t.start === t.end && m.start === t.start && key(m.lines) === key(t.lines))));
  // a parità di inizio: prima le zone di theirs, poi le mie; prima gli inserimenti
  const all = [...ht, ...hm].sort((x, y) => x.start - y.start || (x.end - x.start) - (y.end - y.start) || (x.mine ? 1 : 0) - (y.mine ? 1 : 0));
  const res = [];
  let at = 0;
  for (const hk of all) {
    if (hk.start < at) continue; // non dovrebbe succedere: zone già scartate
    res.push(...base.slice(at, hk.start), ...hk.lines);
    at = hk.end;
  }
  res.push(...base.slice(at));
  return res;
}
