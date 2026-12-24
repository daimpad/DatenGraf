'use strict';

// ── Constants ────────────────────────────────────────────────────────────────
const REL_COLORS_HEX = {
  'übergibt':    '#6c8ebf',
  'nutzt':       '#5fa878',
  'erstellt':    '#c4a23a',
  'empfängt':    '#bf6c6c',
  'verarbeitet': '#9b72b8'
};

const FREQ_VIS = {
  'sofort':        { width: 5, lineStyle: 'solid',  opacity: 0.9 },
  'stündlich':     { width: 4, lineStyle: 'solid',  opacity: 0.85 },
  'täglich':       { width: 3, lineStyle: 'solid',  opacity: 0.8 },
  'wöchentlich':   { width: 2.5, lineStyle: 'solid',  opacity: 0.75 },
  'monatlich':     { width: 2, lineStyle: 'dashed', opacity: 0.7 },
  'quartalsweise': { width: 1.5, lineStyle: 'dashed', opacity: 0.65 },
  'halbjährlich':  { width: 1.5, lineStyle: 'dotted', opacity: 0.6 },
  'jährlich':      { width: 1, lineStyle: 'dotted', opacity: 0.55 },
  'bei Bedarf':    { width: 1, lineStyle: 'dotted', opacity: 0.5 },
  'unregelmäßig':  { width: 1, lineStyle: 'dotted', opacity: 0.5 },
};

const SCHUTZ_OPTS    = ['DSGVO-relevant', 'Intern', 'Öffentlich'];
const ERFASSUNG_OPTS = ['Manuell', 'Automatisiert'];
const ROLLEN_OPTS    = ['Datenproduzent', 'Datenkonsument', 'Gatekeeper', 'Datenverwalter', 'Datenverarbeiter', 'Datenersteller', 'Datennutzer'];
const BEZIEHUNG_OPTS = ['übergibt', 'nutzt', 'erstellt', 'empfängt', 'verarbeitet'];
const LS_KEY         = 'datengraf_data';

// animate: 'end' rechnet das Layout in einem Zug und animiert nur das Ergebnis.
// Mit der schrittweisen Standard-Animation lief CoSE über eigene Timer weiter,
// wenn währenddessen neu gezeichnet wurde (jeder Filterwechsel, jedes Laden):
// Der Timer griff auf die verworfene Instanz zu („reading 'notify'“), und ihre
// Listener am Fenster blieben hängen – gemessen 16 → 149 nach 20 Wechseln.
// Die längste Blockade steigt dadurch kaum (200 Knoten: 156 → 175 ms).
const COSE_OPTS = {
  name: 'cose', animate: 'end',
  idealEdgeLength: 120, nodeOverlap: 20, refresh: 20,
  fit: true, padding: 30, randomize: false,
  componentSpacing: 120, nodeRepulsion: 450000,
  edgeElasticity: 100, nestingFactor: 5, gravity: 80,
  numIter: 1000, initialTemp: 200, coolingFactor: 0.95, minTemp: 1.0
};

// ── State ────────────────────────────────────────────────────────────────────
let allData      = [];
let filteredData = [];
let networkChart = null;
let pendingFileText = null;
let lastBriefing = null; // { findings, vs } — cached from last showAnalyseBriefing() call
let frequencyVisMode = false;
let edgeLabelsVisible = true;
let activeRelFilter  = null;
let cachedTopoRisks  = null;
const undoStack      = [];
let listSort         = { col: '', dir: 1 };
let activeFilters = {
  relation: new Set(), schutz: new Set(), erfassung: new Set(),
  organization: 'all', department: 'all', frequency: 'all', format: 'all',
  search: ''
};

// ── CSV ───────────────────────────────────────────────────────────────────────
// Deutsche Excel-Versionen exportieren standardmäßig mit Semikolon, manche Werkzeuge
// mit Tabulator. Das Trennzeichen wird deshalb aus der Kopfzeile abgeleitet, statt
// Komma vorauszusetzen — sonst landet die ganze Zeile in einer einzigen Spalte.
function detectDelimiter(csv) {
  const counts = { ',': 0, ';': 0, '\t': 0 };
  let inQuotes = false;
  for (let i = 0; i < csv.length; i++) {
    const c = csv[i];
    if (c === '"') { inQuotes = !inQuotes; continue; }
    if (inQuotes) continue;                      // Trennzeichen im Wert zählen nicht
    if (c === '\n' || c === '\r') break;         // nur die Kopfzeile entscheidet
    if (c in counts) counts[c]++;
  }
  return [',', ';', '\t'].reduce((best, d) => counts[d] > counts[best] ? d : best, ',');
}

function parseCSV(csv) {
  const rows = [];
  const DELIM = detectDelimiter(csv);
  let i = 0;
  const n = csv.length;
  while (i < n) {
    const fields = [];
    while (true) {
      let field = '';
      if (i < n && csv[i] === '"') {
        i++;
        while (i < n) {
          if (csv[i] === '"') {
            if (i + 1 < n && csv[i + 1] === '"') { field += '"'; i += 2; }
            else { i++; break; }
          } else { field += csv[i++]; }
        }
      } else {
        while (i < n && csv[i] !== DELIM && csv[i] !== '\n' && csv[i] !== '\r') field += csv[i++];
        field = field.trim();
      }
      fields.push(field);
      if (i < n && csv[i] === DELIM) { i++; continue; }
      if (i < n && csv[i] === '\r') i++;
      if (i < n && csv[i] === '\n') i++;
      break;
    }
    if (fields.some(f => f !== '')) rows.push(fields);
  }
  if (rows.length < 2) return [];
  const headers = rows[0].map(h => h.trim());
  return rows.slice(1).map(fields => {
    const obj = {};
    headers.forEach((h, j) => { obj[h] = fields[j] ?? ''; });
    return obj;
  });
}

// ── Normalisierungsprüfung ────────────────────────────────────────────────────
// Tippfehler und uneinheitliche Schreibweisen wirken sich direkt auf die Analyse
// aus: Ein zweimal geschriebener Akteur wird zu zwei Knoten, eine abweichend
// geschriebene Organisation zu einer eigenen Farbe. Deshalb vor dem Import prüfen.
const VOCAB_FIELDS = {
  Beziehung:     BEZIEHUNG_OPTS,
  Schutzbedarf:  SCHUTZ_OPTS,
  Erfassungsart: ERFASSUNG_OPTS,
  QuelleRolle:   ROLLEN_OPTS
};
const NAME_FIELDS = ['Quelle', 'Ziel'];
const ORG_FIELDS  = ['QuelleOrganisation', 'ZielOrganisation'];

// Vergleichsschlüssel: ignoriert Groß-/Kleinschreibung, Mehrfach-Leerzeichen,
// Satzzeichen am Ende und Umlaut-Umschreibungen (ue/ae/oe/ss).
function normKey(v) {
  return String(v ?? '').toLowerCase().trim()
    .replace(/\s+/g, ' ')
    .replace(/[.,;:!?]+$/, '')
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss');
}

function analyzeNormalization(rows) {
  const vocab = [];
  Object.entries(VOCAB_FIELDS).forEach(([field, opts]) => {
    const canonical = new Map(opts.map(o => [normKey(o), o]));
    const seen = new Map();
    rows.forEach(r => {
      const v = String(r[field] ?? '').trim();
      if (v) seen.set(v, (seen.get(v) || 0) + 1);
    });
    seen.forEach((count, raw) => {
      const hit = canonical.get(normKey(raw));
      if (hit && hit !== raw)      vocab.push({ field, raw, suggestion: hit, count });
      else if (!hit)               vocab.push({ field, raw, suggestion: null, count });
    });
  });

  // Bei gleicher Häufigkeit entscheidet die sauberere Schreibweise:
  // großgeschrieben, mit deutschen Umlauten statt Umschrift, ohne Satzzeichen
  // am Ende und ohne doppelte Leerzeichen.
  const variantScore = v =>
    (/^[A-ZÄÖÜ]/.test(v)   ? 2 : 0) +
    (/[äöüßÄÖÜ]/.test(v)   ? 1 : 0) +
    (/[.,;:!?]$/.test(v)   ? 0 : 2) +
    (/\s{2,}/.test(v)      ? 0 : 1);

  // Freitextfelder: Schreibweisen, die auf denselben Schlüssel fallen
  const variantGroups = fields => {
    const groups = new Map();
    rows.forEach(r => fields.forEach(f => {
      const v = String(r[f] ?? '').trim();
      if (!v) return;
      const k = normKey(v);
      if (!groups.has(k)) groups.set(k, new Map());
      const m = groups.get(k);
      m.set(v, (m.get(v) || 0) + 1);
    }));
    return [...groups.values()]
      .filter(m => m.size > 1)
      .map(m => {
        const variants = [...m.entries()]
          .map(([value, count]) => ({ value, count }))
          .sort((a, b) => b.count - a.count
                       || variantScore(b.value) - variantScore(a.value)
                       || a.value.localeCompare(b.value));
        return { canonical: variants[0].value, variants };
      });
  };

  return { vocab, actors: variantGroups(NAME_FIELDS), orgs: variantGroups(ORG_FIELDS) };
}

function normalizationIssueCount(f) {
  return f.vocab.length + f.actors.length + f.orgs.length;
}

// Wendet nur eindeutige Vorschläge an. Unbekannte Vokabularwerte bleiben
// unangetastet — dort lässt sich nicht raten, was gemeint war.
function applyNormalization(rows, findings) {
  const vocabMap = new Map();
  findings.vocab.forEach(v => { if (v.suggestion) vocabMap.set(v.field + '\u0000' + v.raw, v.suggestion); });
  const nameMap = new Map(), orgMap = new Map();
  findings.actors.forEach(g => g.variants.forEach(v => nameMap.set(v.value, g.canonical)));
  findings.orgs.forEach(g => g.variants.forEach(v => orgMap.set(v.value, g.canonical)));

  return rows.map(r => {
    const out = { ...r };
    Object.keys(VOCAB_FIELDS).forEach(f => {
      const s = vocabMap.get(f + '\u0000' + String(out[f] ?? '').trim());
      if (s) out[f] = s;
    });
    NAME_FIELDS.forEach(f => { const c = nameMap.get(String(out[f] ?? '').trim()); if (c) out[f] = c; });
    ORG_FIELDS.forEach(f  => { const c = orgMap.get(String(out[f] ?? '').trim());  if (c) out[f] = c; });
    return out;
  });
}

// Ein Import ohne einzige verwertbare Zeile ist fast immer ein Formatproblem
// (falsches Trennzeichen, verschobene Spalten). Dann lieber abweisen als
// den bestehenden Datensatz durch Unbrauchbares ersetzen.
function usableRowCount(rows) {
  return rows.filter(r => r.Quelle && r.Ziel && r.Beziehung).length;
}

function toCSV(data) {
  const headers = ['Quelle','QuelleAbteilung','QuelleBereich','QuelleOrganisation','QuelleRolle',
    'Beziehung','Ziel','ZielOrganisation','Datentyp','Häufigkeit','Format','Schutzbedarf','Erfassungsart','Anmerkungen','Ansprechpartner'];
  const escape = v => {
    if (v == null || v === '') return '';
    const s = String(v);
    if (s.includes(',') || s.includes('"') || s.includes('\n')) {
      return `"${s.replace(/"/g, '""')}"`;
    }
    return s;
  };
  return [headers.join(','), ...data.map(r => headers.map(h => escape(r[h])).join(','))].join('\n');
}

// ── Filters ──────────────────────────────────────────────────────────────────
function applyFilters() {
  filteredData = allData.filter(row => {
    if (activeFilters.relation.size   > 0 && !activeFilters.relation.has(row.Beziehung))           return false;
    if (activeFilters.schutz.size     > 0 && !activeFilters.schutz.has(row.Schutzbedarf))           return false;
    if (activeFilters.erfassung.size  > 0 && !activeFilters.erfassung.has(row.Erfassungsart))       return false;
    // Eine Zeile gehört zur Organisation, wenn Quelle ODER Ziel ihr zugeordnet ist
    if (activeFilters.organization !== 'all' &&
        row.QuelleOrganisation !== activeFilters.organization &&
        row.ZielOrganisation   !== activeFilters.organization) return false;
    if (activeFilters.department   !== 'all' && row.QuelleAbteilung    !== activeFilters.department)    return false;
    if (activeFilters.frequency    !== 'all' && row.Häufigkeit         !== activeFilters.frequency)     return false;
    if (activeFilters.format       !== 'all' && row.Format             !== activeFilters.format)        return false;
    if (activeFilters.search) {
      const q = activeFilters.search.toLowerCase();
      if (!(row.Quelle || '').toLowerCase().includes(q) && !(row.Ziel || '').toLowerCase().includes(q)) return false;
    }
    return true;
  });
  updateFilterBanner();
  renderAll();
  try {
    localStorage.setItem(LS_FILTERS_KEY, JSON.stringify({
      relation: [...activeFilters.relation],
      schutz: [...activeFilters.schutz],
      erfassung: [...activeFilters.erfassung],
      organization: activeFilters.organization,
      department: activeFilters.department,
      frequency: activeFilters.frequency,
      format: activeFilters.format,
      search: activeFilters.search
    }));
  } catch { /* ignore quota errors */ }
}

function updateFilterBanner() {
  const banner = document.getElementById('active-filter-banner');
  if (!banner || !allData.length) { if (banner) banner.classList.add('hidden'); return; }
  const count = activeFilters.relation.size + activeFilters.schutz.size + activeFilters.erfassung.size +
    (activeFilters.organization !== 'all' ? 1 : 0) + (activeFilters.department !== 'all' ? 1 : 0) +
    (activeFilters.frequency !== 'all' ? 1 : 0) + (activeFilters.format !== 'all' ? 1 : 0) +
    (activeFilters.search ? 1 : 0);
  if (count === 0) {
    banner.classList.add('hidden');
  } else {
    const hidden = allData.length - filteredData.length;
    document.getElementById('filter-banner-text').textContent =
      `${count} Filter aktiv – ${filteredData.length} von ${allData.length} Einträgen sichtbar${hidden > 0 ? ` (${hidden} ausgeblendet)` : ''}`;
    banner.classList.remove('hidden');
  }
}

function clearFilters() {
  activeFilters = { relation: new Set(), schutz: new Set(), erfassung: new Set(),
    organization: 'all', department: 'all', frequency: 'all', format: 'all', search: '' };
  document.querySelectorAll('.chip').forEach(c => c.classList.remove('active'));
  document.getElementById('filter-organization').value = 'all';
  document.getElementById('filter-department').value   = 'all';
  document.getElementById('filter-frequency').value    = 'all';
  document.getElementById('filter-format').value       = 'all';
  document.getElementById('filter-search').value       = '';
  try { localStorage.removeItem(LS_FILTERS_KEY); } catch { /* ignore */ }
  applyFilters();
}

function restoreFilters() {
  try {
    const raw = localStorage.getItem(LS_FILTERS_KEY);
    if (!raw) return;
    const f = JSON.parse(raw);
    if (!f) return;
    if (Array.isArray(f.relation))   activeFilters.relation   = new Set(f.relation);
    if (Array.isArray(f.schutz))     activeFilters.schutz     = new Set(f.schutz);
    if (Array.isArray(f.erfassung))  activeFilters.erfassung  = new Set(f.erfassung);
    if (f.organization) activeFilters.organization = f.organization;
    if (f.department)   activeFilters.department   = f.department;
    if (f.frequency)    activeFilters.frequency    = f.frequency;
    if (f.format)       activeFilters.format       = f.format;
    if (f.search)       activeFilters.search       = f.search;
    // sync UI chips
    document.querySelectorAll('.chip').forEach(c => {
      const key = c.dataset.filter, val = c.dataset.value;
      if (key && val && activeFilters[key] instanceof Set) {
        c.classList.toggle('active', activeFilters[key].has(val));
      }
    });
    const selectors = ['organization','department','frequency','format'];
    selectors.forEach(k => {
      const el = document.getElementById('filter-' + k);
      if (!el) return;
      // only restore if the value exists as an option; otherwise fall back to 'all'
      const valid = [...el.options].some(o => o.value === activeFilters[k]);
      el.value = valid ? activeFilters[k] : 'all';
      if (!valid) activeFilters[k] = 'all';
    });
    const searchEl = document.getElementById('filter-search');
    if (searchEl) searchEl.value = activeFilters.search;
  } catch { /* ignore */ }
}

// ── Sidebar filter UI ─────────────────────────────────────────────────────────
function buildSidebarFilters() {
  buildChipGroup('filter-chips-relation',  [...new Set(allData.map(r => r.Beziehung).filter(Boolean))],    'relation');
  buildChipGroup('filter-chips-schutz',    [...new Set(allData.map(r => r.Schutzbedarf).filter(Boolean))], 'schutz');
  buildChipGroup('filter-chips-erfassung', [...new Set(allData.map(r => r.Erfassungsart).filter(Boolean))],'erfassung');
  updateSelectFilter('filter-organization', [...new Set(
    [...allData.map(r => r.QuelleOrganisation), ...allData.map(r => r.ZielOrganisation)].filter(Boolean)
  )]);
  updateSelectFilter('filter-department',   [...new Set(allData.map(r => r.QuelleAbteilung).filter(Boolean))]);
  updateSelectFilter('filter-frequency',    [...new Set(allData.map(r => r.Häufigkeit).filter(Boolean))]);
  updateSelectFilter('filter-format',       [...new Set(allData.map(r => r.Format).filter(Boolean))]);
}

function buildChipGroup(containerId, values, filterKey) {
  const container = document.getElementById(containerId);
  container.innerHTML = '';
  values.forEach(val => {
    const chip = document.createElement('button');
    chip.className = 'chip' + (activeFilters[filterKey].has(val) ? ' active' : '');
    chip.textContent = val;
    chip.addEventListener('click', () => {
      if (activeFilters[filterKey].has(val)) { activeFilters[filterKey].delete(val); chip.classList.remove('active'); }
      else                                   { activeFilters[filterKey].add(val);    chip.classList.add('active'); }
      applyFilters();
    });
    container.appendChild(chip);
  });
}

function updateSelectFilter(id, options) {
  const sel = document.getElementById(id);
  const cur = sel.value;
  while (sel.options.length > 1) sel.options.remove(1);
  options.forEach(opt => {
    const o = document.createElement('option');
    o.value = opt; o.textContent = opt;
    sel.appendChild(o);
  });
  if ([...options, 'all'].includes(cur)) sel.value = cur;
}

// ── Render dispatcher ─────────────────────────────────────────────────────────
function updateViewSwitcher() {
  document.getElementById('view-switcher').classList.toggle('hidden', allData.length === 0);
  // Wer schon Daten geladen hat, braucht die Einladung zum Rundgang nicht mehr vor Augen
  if (allData.length) document.getElementById('tour-invite').classList.add('hidden');
}

function renderAll() {
  updateViewSwitcher();
  renderList(filteredData);
  renderNetwork(filteredData);
  renderInsights(filteredData);
}

// ── List view ─────────────────────────────────────────────────────────────────
function renderList(data) {
  const statsEl   = document.getElementById('list-stats');
  const contentEl = document.getElementById('list-content');

  if (!data.length) {
    statsEl.innerHTML   = '';
    contentEl.innerHTML = '<div class="empty-state"><div class="empty-icon"><i class="fas fa-inbox fa-2x"></i></div><p>Keine Daten vorhanden. CSV importieren oder Datenfluss erfassen.</p></div>';
    return;
  }

  const nodes = new Set([...data.map(r => r.Quelle), ...data.map(r => r.Ziel)].filter(Boolean));
  statsEl.innerHTML = `
    <span class="stat-pill"><i class="fas fa-circle-nodes"></i> ${nodes.size} Akteure</span>
    <span class="stat-pill"><i class="fas fa-link"></i> ${data.length} Datenflüsse</span>
    <span class="stat-pill"><i class="fas fa-shield-halved"></i> ${data.filter(r => r.Schutzbedarf === 'DSGVO-relevant').length} DSGVO</span>
    <span class="stat-pill"><i class="fas fa-robot"></i> ${data.filter(r => r.Erfassungsart === 'Automatisiert').length} automatisiert</span>
  `;

  contentEl.innerHTML = '';
  const sorted = listSort.col
    ? [...data].sort((a, b) => {
        const av = (a[listSort.col] || '').toLowerCase();
        const bv = (b[listSort.col] || '').toLowerCase();
        return av < bv ? -listSort.dir : av > bv ? listSort.dir : 0;
      })
    : data;
  sorted.forEach((row) => {
    if (!row.Quelle || !row.Ziel) return;
    const idx = data.indexOf(row);

    const schutzClass = row.Schutzbedarf === 'DSGVO-relevant' ? 'badge-dsgvo'
                      : row.Schutzbedarf === 'Intern'         ? 'badge-intern'
                      : row.Schutzbedarf === 'Öffentlich'     ? 'badge-oeffentlich' : '';
    const erfClass    = row.Erfassungsart === 'Manuell'       ? 'badge-manuell'
                      : row.Erfassungsart === 'Automatisiert' ? 'badge-automatisiert' : '';

    const card = document.createElement('div');
    card.className = 'rel-card';
    card.style.borderLeftColor = REL_COLORS_HEX[row.Beziehung] || '#ccc';
    card.innerHTML = `
      <div class="rel-node">${esc(row.Quelle)}</div>
      <div class="rel-type">${esc(row.Beziehung)}</div>
      <div class="rel-arrow">→</div>
      <div class="rel-node">${esc(row.Ziel)}</div>
      ${row.Datentyp   ? `<span class="badge badge-data">${esc(row.Datentyp)}</span>`           : ''}
      ${row.Häufigkeit ? `<span class="badge badge-freq">${esc(row.Häufigkeit)}</span>`          : ''}
      ${row.Format     ? `<span class="badge badge-format">${esc(row.Format)}</span>`            : ''}
      ${schutzClass    ? `<span class="badge ${schutzClass}">${esc(row.Schutzbedarf)}</span>`   : ''}
      ${erfClass       ? `<span class="badge ${erfClass}">${esc(row.Erfassungsart)}</span>`     : ''}
      ${row.Ansprechpartner ? `<span class="badge badge-owner"><i class="fas fa-user" style="font-size:9px"></i> ${esc(row.Ansprechpartner)}</span>` : ''}
      <div class="rel-card-actions" style="margin-left:auto;display:flex;gap:6px">
        <button class="btn btn-secondary btn-sm" data-dupe="${idx}" title="Duplizieren"><i class="fas fa-copy"></i></button>
        <button class="btn btn-secondary btn-sm" data-edit="${idx}" title="Bearbeiten"><i class="fas fa-pen"></i></button>
        <button class="btn btn-secondary btn-sm" data-del="${idx}"  title="Löschen">✕</button>
      </div>
    `;
    contentEl.appendChild(card);
  });

  contentEl.querySelectorAll('[data-dupe]').forEach(btn => {
    btn.addEventListener('click', () => {
      const row = filteredData[parseInt(btn.dataset.dupe)];
      openWizard({ ...row });
    });
  });

  contentEl.querySelectorAll('[data-edit]').forEach(btn => {
    btn.addEventListener('click', () => {
      const row = filteredData[parseInt(btn.dataset.edit)];
      const idx = allData.indexOf(row);
      openWizard({ ...row }, idx);
    });
  });

  contentEl.querySelectorAll('[data-del]').forEach(btn => {
    btn.addEventListener('click', () => {
      const row = filteredData[parseInt(btn.dataset.del)];
      const idx = allData.indexOf(row);
      if (idx !== -1) { pushUndo(); allData.splice(idx, 1); }
      buildSidebarFilters();
      applyFilters();
      markBriefingStale();
    });
  });
}

function esc(str) {
  if (!str) return '';
  return str.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

// ── Snapshots ─────────────────────────────────────────────────────────────────
const LS_SNAP_PREFIX   = 'datengraf_snap_';
const LS_BASELINE_KEY  = 'datengraf_baseline';
const LS_API_KEY       = 'datengraf_api_key';
const LS_FILTERS_KEY   = 'datengraf_filters';

function listSnapshots() {
  return Object.keys(localStorage)
    .filter(k => k.startsWith(LS_SNAP_PREFIX))
    .map(k => {
      try {
        const parsed = JSON.parse(localStorage.getItem(k));
        if (Array.isArray(parsed)) {
          return { key: k, name: k.slice(LS_SNAP_PREFIX.length), data: parsed, savedAt: 0 };
        }
        return { key: k, name: parsed.name || k.slice(LS_SNAP_PREFIX.length), data: parsed.data || [], savedAt: parsed.savedAt || 0 };
      } catch { return null; }
    })
    .filter(Boolean)
    .sort((a, b) => b.savedAt - a.savedAt);
}

function formatSnapAge(savedAt) {
  if (!savedAt) return '';
  const days = Math.floor((Date.now() - savedAt) / 86400000);
  if (days === 0) return 'heute';
  if (days === 1) return 'gestern';
  if (days < 7)  return `vor ${days} Tagen`;
  return new Date(savedAt).toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

function getBaselineSnapshot() {
  const snaps = listSnapshots();
  if (!snaps.length) return null;
  const key = localStorage.getItem(LS_BASELINE_KEY);
  if (key) {
    const found = snaps.find(s => s.key === key);
    if (found) return found;
    localStorage.removeItem(LS_BASELINE_KEY); // stale key – clean up
  }
  return snaps[0];
}

function computeTopologyRisks(data) {
  const outDeg = {}, adj = {};
  data.forEach(r => {
    if (!r.Quelle || !r.Ziel) return;
    outDeg[r.Quelle] = (outDeg[r.Quelle] || 0) + 1;
    if (!adj[r.Quelle]) adj[r.Quelle] = {};
    adj[r.Quelle][r.Ziel] = 1;
  });
  const nodes = [...new Set([...Object.keys(outDeg), ...data.map(r => r.Ziel).filter(Boolean)])];
  const avgOut  = Object.values(outDeg).reduce((a, b) => a + b, 0) / (Object.keys(outDeg).length || 1);
  const hubs    = new Set(Object.keys(outDeg).filter(n => outDeg[n] >= Math.max(4, avgOut * 2)));
  const bc      = betweennessCentrality(nodes, adj);
  const avgBC   = Object.values(bc).reduce((a, b) => a + b, 0) / (nodes.length || 1);
  const gatekeepers = new Set(Object.keys(bc).filter(n => bc[n] > avgBC * 3 && bc[n] > 0 && !hubs.has(n)));
  return { hubs, gatekeepers };
}

function diffSnapshots(prev, curr) {
  const key  = r => `${r.Quelle}|||${r.Ziel}|||${r.Datentyp}`;
  const prevMap = new Map(prev.map(r => [key(r), r]));
  const currMap = new Map(curr.map(r => [key(r), r]));
  const added   = curr.filter(r => !prevMap.has(key(r)));
  const removed = prev.filter(r => !currMap.has(key(r)));
  const schutzChanged = curr.filter(r => { const p = prevMap.get(key(r)); return p && p.Schutzbedarf !== r.Schutzbedarf; });
  return { added, removed, schutzChanged };
}

// ── Analyse-Briefing ──────────────────────────────────────────────────────────
function runAnalysis(data) {
  if (!data.length) return [];
  const findings = [];

  const outDeg = {}, inDeg = {}, adj = {};
  data.forEach(r => {
    if (!r.Quelle || !r.Ziel) return;
    outDeg[r.Quelle] = (outDeg[r.Quelle] || 0) + 1;
    inDeg[r.Ziel]    = (inDeg[r.Ziel]    || 0) + 1;
    if (!adj[r.Quelle]) adj[r.Quelle] = {};
    adj[r.Quelle][r.Ziel] = 1;
  });
  const nodes = [...new Set([...Object.keys(outDeg), ...Object.keys(inDeg)])];

  // Hub: out-degree > max(4, 2× Durchschnitt)
  const avgOut = Object.values(outDeg).reduce((a, b) => a + b, 0) / (Object.keys(outDeg).length || 1);
  const hubThreshold = Math.max(4, avgOut * 2);
  const hubs = Object.entries(outDeg).filter(([, d]) => d >= hubThreshold).sort((a, b) => b[1] - a[1]);
  if (hubs.length) {
    const [name, deg] = hubs[0];
    findings.push({
      type: 'hub', severity: 'high', icon: 'fa-arrows-to-dot',
      title: `Zentraler Hub: ${name}`,
      text: `${deg} ausgehende Verbindungen – bei Ausfall sind sofort ${deg} nachgelagerte Systeme betroffen.`,
      explain: 'Ein Hub bündelt deutlich mehr ausgehende Verbindungen als der Durchschnitt. Er bildet das Zentrum eines Hub-and-Spoke-Musters und ist ein Single Point of Failure: Fällt er aus oder wird er überlastet, verlieren alle nachgelagerten Systeme ihren Datenzugang gleichzeitig.',
      recommendation: 'Prüfe ob kritische Flüsse redundant ausgelegt werden können. Direkte Verbindungen zwischen Quelle und Ziel reduzieren die Hub-Abhängigkeit.',
      nodes: hubs.map(([n]) => n),
      rows: [],
      action: { label: 'Im Netzwerk zeigen', type: 'highlight', nodeId: name }
    });
  }

  // Gatekeeper: Betweenness deutlich über Durchschnitt
  const bc = betweennessCentrality(nodes, adj);
  const avgBC = Object.values(bc).reduce((a, b) => a + b, 0) / (nodes.length || 1);
  const gatekeepers = Object.entries(bc)
    .filter(([n, v]) => v > avgBC * 3 && v > 0 && !hubs.some(([h]) => h === n))
    .sort((a, b) => b[1] - a[1]);
  if (gatekeepers.length) {
    const [name] = gatekeepers[0];
    findings.push({
      type: 'gatekeeper', severity: 'high', icon: 'fa-code-branch',
      title: `Flaschenhals: ${name}`,
      text: `Liegt auf vielen kürzesten Wegen zwischen anderen Stellen – fällt sie aus, stockt, was von ihr abhängt.`,
      explain: 'Ein Gatekeeper hat eine hohe Betweenness Centrality: Er liegt auf auffällig vielen kürzesten Pfaden zwischen anderen Knoten (gemeldet ab mehr als dem Dreifachen des Durchschnitts). Er ist kein offensichtlicher Hub, aber ein möglicher Engpass – fällt er aus, müssen viele indirekte Kommunikationswege, die auf den ersten Blick unabhängig wirken, auf Umwege ausweichen oder stocken.',
      recommendation: 'Prüfe ob der Gatekeeper Zuständigkeiten abgeben kann. Direkte Verbindungen zwischen häufig kommunizierenden Knoten verringern die Betweenness.',
      nodes: gatekeepers.map(([n]) => n),
      rows: [],
      action: { label: 'Im Netzwerk zeigen', type: 'highlight', nodeId: name }
    });
  }

  // DSGVO-Flüsse ohne Ansprechpartner
  const dsgvoNoOwner = data.filter(r => r.Schutzbedarf === 'DSGVO-relevant' && !r.Ansprechpartner);
  if (dsgvoNoOwner.length) {
    findings.push({
      type: 'dsgvo_no_owner', severity: 'high', icon: 'fa-user-shield',
      title: `${dsgvoNoOwner.length} DSGVO-Fluss${dsgvoNoOwner.length !== 1 ? 'e' : ''} ohne Ansprechpartner`,
      text: `DSGVO-relevante Datenflüsse benötigen eine verantwortliche Person – Compliance-Lücke.`,
      explain: 'Nach Art. 30 DSGVO müssen Verarbeitungstätigkeiten dokumentiert und einer verantwortlichen Person zugeordnet sein. Fehlt der Ansprechpartner, ist die Nachweispflicht gegenüber Aufsichtsbehörden nicht erfüllt.',
      recommendation: 'Trage für jeden DSGVO-relevanten Fluss einen Ansprechpartner ein. Nutze den Filter „DSGVO-relevant" in der Sidebar um gezielt zu suchen.',
      nodes: [],
      rows: dsgvoNoOwner.slice(0, 5).map(r => `${r.Quelle} → ${r.Ziel}`),
      action: { label: 'Filter: DSGVO-relevant', type: 'filter-schutz', value: 'DSGVO-relevant' }
    });
  }

  // Fehlender Schutzbedarf
  const missingSchutz = data.filter(r => !r.Schutzbedarf);
  if (missingSchutz.length) {
    findings.push({
      type: 'missing_schutz', severity: 'medium', icon: 'fa-shield-halved',
      title: `${missingSchutz.length} Fluss${missingSchutz.length !== 1 ? 'e' : ''} ohne Schutzklasse`,
      text: `Ohne Schutzbedarf-Einstufung sind DSGVO-relevante Flüsse nicht identifizierbar.`,
      explain: 'Die Schutzklasse (DSGVO-relevant / Intern / Öffentlich) ist die Grundlage für alle Compliance-Auswertungen. Ohne sie können weder der Vollständigkeits-Score noch die DSGVO-Lücken korrekt berechnet werden.',
      recommendation: 'Bearbeite die betroffenen Einträge im Wizard und vergib jedem Fluss eine Schutzklasse. Nutze die Listenansicht um schnell alle unkategorisierten Einträge zu finden.',
      nodes: [],
      rows: missingSchutz.slice(0, 5).map(r => `${r.Quelle} → ${r.Ziel}`),
      action: { label: 'Insights ansehen', type: 'tab', tab: 'insights' }
    });
  }

  // Keine Org-Daten – Hierarchie-Ansicht nicht nutzbar
  const withOrg = data.filter(r => r.QuelleOrganisation).length;
  if (withOrg === 0) {
    findings.push({
      type: 'no_org', severity: 'low', icon: 'fa-building',
      title: 'Keine Organisations-Daten',
      text: `Füge „QuelleOrganisation" und „QuelleBereich" hinzu um Org-Farben und Hierarchie-Ansicht zu nutzen.`,
      explain: 'Organisations-Metadaten schalten zwei Netzwerk-Features frei: Org-Farben (Knoten werden nach Zugehörigkeit eingefärbt) und Hierarchie-Ansicht (Org als übergeordnete Compound-Nodes). Beide Features helfen dabei, organisations-übergreifende Datenflüsse sofort zu erkennen.',
      recommendation: 'Ergänze das Feld „QuelleOrganisation" beim CSV-Import oder direkt im Wizard. Auch ein nachträgliches Bearbeiten bestehender Einträge ist möglich.',
      nodes: [],
      rows: [],
      action: null
    });
  }

  // Fehlende Datentypen (>30%)
  const missingType = data.filter(r => !r.Datentyp).length;
  if (missingType > data.length * 0.3) {
    const missingTypeRows = data.filter(r => !r.Datentyp);
    findings.push({
      type: 'missing_datentyp', severity: 'low', icon: 'fa-tag',
      title: `${missingType} Fluss${missingType !== 1 ? 'e' : ''} ohne Datentyp`,
      text: `Ohne Datentypangabe lassen sich Datensilos und Redundanzen schwerer erkennen.`,
      explain: 'Der Datentyp beschreibt, welche Art von Informationen fließt (z. B. Bestellungen, Kundendaten, Berichte). Ohne ihn können Redundanzen (gleiche Daten auf verschiedenen Wegen) und Silos (Daten die nur an einem Ort ankommen) nicht automatisch erkannt werden.',
      recommendation: 'Ergänze den Datentyp in den betroffenen Einträgen. Nutze den Wizard oder bearbeite die CSV direkt.',
      nodes: [],
      rows: missingTypeRows.slice(0, 5).map(r => `${r.Quelle} → ${r.Ziel}`),
      action: { label: 'Listenansicht', type: 'tab', tab: 'list' }
    });
  }

  // Isolierte Teilgraphen: zusammenhangslose Cluster = Datensilos
  const allNodes = new Set([...Object.keys(outDeg), ...Object.keys(inDeg)]);
  if (allNodes.size >= 3) {
    // BFS über undirektiertes Adjazenz-Build
    const undirAdj = {};
    allNodes.forEach(n => { undirAdj[n] = new Set(); });
    data.forEach(r => {
      if (!r.Quelle || !r.Ziel || r.Quelle === r.Ziel) return;
      undirAdj[r.Quelle].add(r.Ziel);
      undirAdj[r.Ziel].add(r.Quelle);
    });
    const visited = new Set();
    const components = [];
    allNodes.forEach(start => {
      if (visited.has(start)) return;
      const comp = [];
      const queue = [start];
      let head = 0;
      while (head < queue.length) {
        const n = queue[head++];
        if (visited.has(n)) continue;
        visited.add(n);
        comp.push(n);
        (undirAdj[n] || new Set()).forEach(nb => { if (!visited.has(nb)) queue.push(nb); });
      }
      components.push(comp);
    });
    if (components.length > 1) {
      components.sort((a, b) => b.length - a.length);
      const isolated = components.slice(1); // alle außer dem größten
      const isolatedNodes = isolated.flatMap(c => c).slice(0, 8);
      const clusterCount = isolated.length;
      findings.push({
        type: 'isolated', severity: 'medium', icon: 'fa-circle-dot',
        title: `${clusterCount} isolierter Teilgraph${clusterCount !== 1 ? 'en' : ''} (Datensilo${clusterCount !== 1 ? 's' : ''})`,
        text: `${clusterCount === 1 ? 'Ein Cluster' : `${clusterCount} Cluster`} mit ${isolated.reduce((s, c) => s + c.length, 0)} Knoten ${clusterCount === 1 ? 'ist' : 'sind'} nicht mit dem Hauptnetzwerk verbunden.`,
        explain: 'Das Netzwerk zerfällt in mehrere voneinander getrennte Teilgraphen. Das Hauptnetzwerk (größter Cluster) und die isolierten Cluster tauschen keinerlei Daten aus. Das kann auf Datensilos, fehlende Verbindungen oder separate Teilorganisationen hindeuten.',
        recommendation: 'Prüfe ob zwischen den isolierten Clustern und dem Hauptnetzwerk Verbindungen fehlen oder ob die Trennung gewollt ist. Falls es sich um Tippfehler in Knotennamen handelt, korrigiere die betroffenen Einträge.',
        nodes: isolatedNodes,
        rows: [],
        action: { label: 'Netzwerk ansehen', type: 'tab', tab: 'network' }
      });
    }
  }

  // Snapshot-Diff gegen Vergleichsbasis
  const baseline = getBaselineSnapshot();
  if (baseline) {
    const diff = diffSnapshots(baseline.data, data);
    const parts = [];
    if (diff.added.length)         parts.push(`+${diff.added.length} neu`);
    if (diff.removed.length)       parts.push(`−${diff.removed.length} entfernt`);
    if (diff.schutzChanged.length) parts.push(`${diff.schutzChanged.length} Schutzklasse${diff.schutzChanged.length !== 1 ? 'n' : ''} geändert`);
    const age = baseline.savedAt ? ` (${formatSnapAge(baseline.savedAt)})` : '';
    if (parts.length) {
      const addedRows  = diff.added.slice(0, 5).map(r  => `+ ${r.Quelle} → ${r.Ziel}`);
      const removedRows = diff.removed.slice(0, 5).map(r => `− ${r.Quelle} → ${r.Ziel}`);
      findings.push({
        type: 'diff_changes',
        severity: diff.removed.length > 0 || diff.schutzChanged.length > 0 ? 'medium' : 'low',
        icon: 'fa-clock-rotate-left',
        title: `Änderungen seit „${baseline.name}"${age}`,
        text: parts.join(' · '),
        explain: `Dieser Vergleich zeigt die Differenz zwischen dem aktuellen Stand und dem Snapshot „${baseline.name}"${age}. Neue Flüsse können auf Erweiterungen hinweisen, entfernte auf Umstrukturierungen oder Fehler.`,
        recommendation: 'Prüfe die neuen und entfernten Flüsse auf Richtigkeit. Erstelle einen neuen Snapshot um den aktuellen Stand als neue Vergleichsbasis zu setzen.',
        nodes: [],
        rows: [...addedRows, ...removedRows],
        action: { label: 'Listenansicht', type: 'tab', tab: 'list' }
      });
    }

    // Neue Hubs oder Gatekeeper seit Vergleichsbasis
    const prevRisks = computeTopologyRisks(baseline.data);
    const currHubNames = hubs.map(([n]) => n);
    const currGKNames  = gatekeepers.map(([n]) => n);
    const newRisks = [
      ...currHubNames.filter(n => !prevRisks.hubs.has(n)),
      ...currGKNames.filter(n  => !prevRisks.gatekeepers.has(n) && !prevRisks.hubs.has(n))
    ];
    if (newRisks.length) {
      findings.push({
        type: 'diff_topology', severity: 'medium', icon: 'fa-diagram-project',
        title: `${newRisks.length} neuer Risikoknoten seit „${baseline.name}"${age}`,
        text: newRisks.join(', '),
        explain: `Seit dem Snapshot „${baseline.name}"${age} haben sich neue topologische Risiken entwickelt: Knoten, die jetzt als Hub oder Gatekeeper eingestuft werden, es vorher aber nicht waren.`,
        recommendation: 'Untersuche die neuen Risikoknoten im Netzwerk. Prüfe ob die erhöhte Zentralität durch neue Flüsse entstanden ist und ob diese gewollt sind.',
        nodes: newRisks,
        rows: [],
        action: newRisks.length === 1
          ? { label: 'Im Netzwerk zeigen', type: 'highlight', nodeId: newRisks[0] }
          : { label: 'Netzwerk ansehen', type: 'tab', tab: 'network' }
      });
    }
  }

  const sevOrder = { high: 0, medium: 1, low: 2 };
  return findings.sort((a, b) => sevOrder[a.severity] - sevOrder[b.severity]).slice(0, 5);
}

function calcVollstaendigkeit(data) {
  if (!data.length) return { score: 0, gaps: [], categories: [] };
  const n = data.length;
  const dsgvo = data.filter(r => r.Schutzbedarf === 'DSGVO-relevant');
  // `ok` zählt erfüllte Zeilen innerhalb der Bezugsmenge `total`. Für die meisten
  // Kategorien ist das der ganze Datensatz; beim Ansprechpartner sind es nur die
  // DSGVO-relevanten Zeilen. Score und Prozentwert rechnen mit dem Anteil ok/total,
  // `missing` nennt die tatsächliche Zahl fehlender Einträge in dieser Bezugsmenge.
  const checks = [
    { label: 'Schutzklasse',            weight: 25, ok: data.filter(r => r.Schutzbedarf).length,       total: n },
    { label: 'Datentyp',               weight: 20, ok: data.filter(r => r.Datentyp).length,           total: n },
    { label: 'Ansprechpartner (DSGVO)', weight: 25, ok: dsgvo.filter(r => r.Ansprechpartner).length,  total: dsgvo.length },
    { label: 'Erfassungsart',           weight: 15, ok: data.filter(r => r.Erfassungsart).length,      total: n },
    { label: 'Organisation',           weight: 15, ok: data.filter(r => r.QuelleOrganisation).length, total: n },
  ];
  // Ohne DSGVO-Zeilen gibt es beim Ansprechpartner nichts zu erfüllen: volle Punktzahl.
  const share = c => c.total === 0 ? 1 : c.ok / c.total;
  const score = Math.round(checks.reduce((s, c) => s + share(c) * c.weight, 0));
  const categories = checks.map(c => ({
    label:   c.label,
    weight:  c.weight,
    pct:     Math.round(share(c) * 100),
    missing: c.total - c.ok,
    total:   c.total,
    contrib: Math.round(share(c) * c.weight)
  }));
  const gaps = categories.filter(c => c.missing > 0).sort((a, b) => b.missing - a.missing);
  return { score, gaps, categories };
}

function generateNarrative(data, findings, vs) {
  if (!data.length) return '';
  const outDeg = {};
  data.forEach(r => { if (r.Quelle) outDeg[r.Quelle] = (outDeg[r.Quelle] || 0) + 1; });
  const maxOut  = Math.max(...Object.values(outDeg), 0);
  const nodes   = new Set([...data.map(r => r.Quelle), ...data.map(r => r.Ziel)].filter(Boolean));
  const dsgvoN  = data.filter(r => r.Schutzbedarf === 'DSGVO-relevant').length;

  const hub   = findings.find(f => f.type === 'hub');
  const gate  = findings.find(f => f.type === 'gatekeeper');
  const dsgvo = findings.find(f => f.type === 'dsgvo_no_owner');
  const diff  = findings.find(f => f.type === 'diff_changes');

  const parts = [];

  if (hub) {
    const name = hub.title.replace('Zentraler Hub: ', '');
    parts.push(`Das Netzwerk (${nodes.size} Akteure, ${data.length} Flüsse) zeigt ein Hub-and-Spoke-Muster: ${name} bündelt ${maxOut} ausgehende Verbindungen und ist damit kritischer Single Point of Failure.`);
  } else if (maxOut <= 2) {
    parts.push(`Das Netzwerk (${nodes.size} Akteure, ${data.length} Flüsse) ist dezentral verteilt – kein einzelner Akteur dominiert den Informationsfluss.`);
  } else {
    parts.push(`Das Netzwerk umfasst ${nodes.size} Akteure und ${data.length} Datenflüsse.`);
  }

  if (gate && (!hub || hub.title.indexOf(gate.title.replace('Flaschenhals: ', '')) === -1)) {
    const name = gate.title.replace('Flaschenhals: ', '');
    parts.push(`${name} fungiert als Gatekeeper – Ausfall oder Überlastung blockiert den gesamten Informationsfluss.`);
  }

  if (dsgvo) {
    const missing = data.filter(r => r.Schutzbedarf === 'DSGVO-relevant' && !r.Ansprechpartner).length;
    parts.push(`Compliance-Lücke: Von ${dsgvoN} DSGVO-relevanten Flüssen haben ${missing} keinen Ansprechpartner (Art. 30 DSGVO).`);
  }

  const scoreLabel = vs.score >= 80 ? 'gut' : vs.score >= 60 ? 'ausbaufähig' : 'lückenhaft';
  parts.push(`Datenvollständigkeit: ${vs.score} % (${scoreLabel}).`);

  if (diff) parts.push(`Seit letztem Snapshot: ${diff.text}.`);

  return parts.join(' ');
}

async function generateNarrativeLLM(data, findings, vs) {
  const apiKey = localStorage.getItem(LS_API_KEY);
  if (!apiKey) return null;

  const outDeg = {};
  data.forEach(r => { if (r.Quelle) outDeg[r.Quelle] = (outDeg[r.Quelle] || 0) + 1; });
  const topHubs = Object.entries(outDeg).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([n, d]) => `${n} (Out: ${d})`);
  const context = {
    nodeCount:        [...new Set([...data.map(r => r.Quelle), ...data.map(r => r.Ziel)].filter(Boolean))].length,
    edgeCount:        data.length,
    dsgvoCount:       data.filter(r => r.Schutzbedarf === 'DSGVO-relevant').length,
    topHubs,
    findingTypes:     findings.map(f => f.type),
    completenessScore: vs.score,
    completenessGaps: vs.gaps.map(g => g.label)
  };

  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true'
      },
      body: JSON.stringify({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 400,
        messages: [{
          role: 'user',
          content: `Du analysierst ein Datenflussnetzwerk einer Organisation. Kennzahlen:\n${JSON.stringify(context, null, 2)}\n\nSchreibe eine präzise Analyse in 3–4 deutschen Sätzen: Netzwerktopologie und wichtigste Risiken, Compliance-Status, konkrete Handlungsempfehlung. Nur Fließtext, kein Markdown, keine Aufzählung.`
        }]
      })
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error?.message || `HTTP ${res.status}`);
    }
    const json = await res.json();
    return json.content?.[0]?.text?.trim() || null;
  } catch (err) {
    console.warn('LLM-Narrativ:', err.message);
    updateKeyStatus(err.message.includes('401') || err.message.toLowerCase().includes('auth') ? 'error' : null);
    return null;
  }
}

function showAnalyseBriefing() {
  const findings = runAnalysis(allData);
  const panel    = document.getElementById('analyse-briefing');
  const container = document.getElementById('briefing-findings');
  if (!allData.length) { panel.classList.add('hidden'); lastBriefing = null; return; }

  const vs        = calcVollstaendigkeit(allData);
  lastBriefing = { findings, vs };
  const narrative = generateNarrative(allData, findings, vs);
  const scoreColor = vs.score >= 80 ? 'var(--ink-success)' : vs.score >= 60 ? 'var(--ink-warn)' : 'var(--ink-danger)';

  const sevIcon  = { high: 'fa-circle-exclamation', medium: 'fa-triangle-exclamation', low: 'fa-circle-info' };
  const sevClass = { high: 'finding-high', medium: 'finding-medium', low: 'finding-low' };

  const filterCount = activeFilters.relation.size + activeFilters.schutz.size + activeFilters.erfassung.size +
    (activeFilters.organization !== 'all' ? 1 : 0) + (activeFilters.department !== 'all' ? 1 : 0) +
    (activeFilters.frequency !== 'all' ? 1 : 0) + (activeFilters.format !== 'all' ? 1 : 0) +
    (activeFilters.search ? 1 : 0);
  const filterNote = filterCount > 0
    ? `<p class="briefing-filter-note"><i class="fas fa-filter"></i> Analyse basiert auf allen ${allData.length} Datenflüssen – aktive Filter gelten nur für die Ansichten.</p>`
    : '';

  const scoreCatsHTML = vs.categories.map(c => {
    const catColor = c.pct >= 80 ? 'var(--ink-success)' : c.pct >= 50 ? 'var(--ink-warn)' : 'var(--ink-danger)';
    return `<div class="score-cat-row">
      <span class="score-cat-label">${esc(c.label)}</span>
      <div class="score-cat-bar"><div class="score-cat-fill" style="width:${c.pct}%;background:${catColor}"></div></div>
      <span class="score-cat-pct" style="color:${catColor}">${c.pct} %</span>
      ${c.missing > 0 ? `<span class="score-cat-missing">${c.missing} von ${c.total} fehlend</span>` : '<span class="score-cat-ok"><i class="fas fa-check"></i></span>'}
    </div>`;
  }).join('');

  const narrativeHTML = narrative ? `
    <div class="briefing-narrative">
      ${filterNote}
      <p class="briefing-narrative-text">${esc(narrative)}</p>
      <button class="briefing-score-toggle" aria-expanded="false">
        <span class="briefing-score-label">Vollständigkeit</span>
        <div class="briefing-score-bar"><div class="briefing-score-fill" style="width:${vs.score}%;background:${scoreColor}"></div></div>
        <span class="briefing-score-pct" style="color:${scoreColor}">${vs.score} %</span>
        <i class="fas fa-chevron-down briefing-score-chevron"></i>
      </button>
      <div class="briefing-score-detail hidden">${scoreCatsHTML}</div>
    </div>` : '';

  container.innerHTML = narrativeHTML + (findings.length ? findings.map((f, i) => {
    const nodesHTML = f.nodes?.length ? `<div class="finding-detail-nodes">
      ${f.nodes.map(n => `<button class="finding-node-chip" data-nodeid="${esc(n)}">${esc(n)}</button>`).join('')}
    </div>` : '';
    const extraRows = (f.rows?.length > 5 ? f.rows.length - 5 : 0);
    const rowsHTML = f.rows?.length ? `<ul class="finding-detail-rows">
      ${f.rows.slice(0, 5).map(r => `<li>${esc(r)}</li>`).join('')}
      ${extraRows > 0 ? `<li class="finding-rows-more">… und ${extraRows} weitere</li>` : ''}
    </ul>` : '';
    return `
    <div class="briefing-finding ${sevClass[f.severity]}" data-finding="${i}">
      <button class="finding-header" data-finding="${i}" aria-expanded="false">
        <div class="finding-icon-wrap">
          <i class="fas ${f.icon}"></i>
          <i class="fas ${sevIcon[f.severity]} finding-sev-dot"></i>
        </div>
        <div class="finding-body">
          <div class="finding-title">${esc(f.title)}</div>
          <div class="finding-text">${esc(f.text)}</div>
        </div>
        <i class="fas fa-chevron-down finding-chevron"></i>
      </button>
      <div class="finding-detail hidden">
        ${f.explain ? `<p class="finding-explain">${esc(f.explain)}</p>` : ''}
        ${nodesHTML}
        ${rowsHTML}
        ${f.recommendation ? `<p class="finding-recommendation"><i class="fas fa-lightbulb"></i> ${esc(f.recommendation)}</p>` : ''}
        ${f.action ? `<button class="btn btn-secondary btn-sm finding-action" data-finding="${i}">${esc(f.action.label)} <i class="fas fa-arrow-right" style="font-size:9px"></i></button>` : ''}
      </div>
    </div>`;
  }).join('') : '');

  panel.classList.remove('hidden');

  // Kick off LLM narrative if API key is set (async, updates in-place)
  if (narrative && localStorage.getItem(LS_API_KEY)) {
    const narrativeEl = container.querySelector('.briefing-narrative-text');
    if (narrativeEl) {
      narrativeEl.classList.add('briefing-narrative-loading');
      generateNarrativeLLM(allData, findings, vs).then(text => {
        if (!narrativeEl.isConnected) return;
        narrativeEl.classList.remove('briefing-narrative-loading');
        if (text) narrativeEl.textContent = text;
      });
    }
  }

  // Score-Toggle
  const scoreToggle = container.querySelector('.briefing-score-toggle');
  const scoreDetail = container.querySelector('.briefing-score-detail');
  if (scoreToggle && scoreDetail) {
    scoreToggle.addEventListener('click', () => {
      const open = !scoreDetail.classList.contains('hidden');
      scoreDetail.classList.toggle('hidden', open);
      scoreToggle.setAttribute('aria-expanded', String(!open));
      scoreToggle.querySelector('.briefing-score-chevron').style.transform = open ? '' : 'rotate(180deg)';
    });
  }

  // Finding-Header Toggle
  container.querySelectorAll('.finding-header').forEach(btn => {
    btn.addEventListener('click', () => {
      const card   = btn.closest('.briefing-finding');
      const detail = card.querySelector('.finding-detail');
      const open   = !detail.classList.contains('hidden');
      detail.classList.toggle('hidden', open);
      btn.setAttribute('aria-expanded', String(!open));
      btn.querySelector('.finding-chevron').style.transform = open ? '' : 'rotate(180deg)';
    });
  });

  // Node-Chip → Highlight im Netzwerk
  const highlightNode = nodeId => {
    switchTab('network');
    setTimeout(() => {
      if (!networkChart) return;
      const node = networkChart.$id(nodeId);
      if (!node.length) return;
      const edges = node.connectedEdges(), nbrs = edges.connectedNodes();
      networkChart.elements().removeClass('highlighted faded');
      networkChart.elements().difference(node.union(edges).union(nbrs)).addClass('faded');
      node.union(edges).union(nbrs).addClass('highlighted');
      networkChart.animate({ fit: { eles: node.union(nbrs), padding: 80 }, duration: 400 });
      showNodeDetail(nodeId, filteredData.length ? filteredData : allData);
    }, 200);
  };
  container.querySelectorAll('.finding-node-chip').forEach(chip => {
    chip.addEventListener('click', e => { e.stopPropagation(); highlightNode(chip.dataset.nodeid); });
  });

  // Finding-Action Button
  container.querySelectorAll('.finding-action').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation();
      const f = findings[parseInt(btn.dataset.finding)];
      if (!f?.action) return;
      const { type, tab, nodeId, value } = f.action;
      if (type === 'tab') { switchTab(tab); }
      if (type === 'highlight') { highlightNode(nodeId); }
      if (type === 'filter-schutz') {
        activeFilters.schutz.clear();
        activeFilters.schutz.add(value);
        buildSidebarFilters();
        applyFilters();
        if (document.getElementById('sidebar').classList.contains('collapsed')) toggleSidebar();
      }
    });
  });
}

// ── Network view ─────────────────────────────────────────────────────────────
// cy.svg() stammt aus der Erweiterung cytoscape-svg und muss registriert werden.
if (typeof cytoscape !== 'undefined' && typeof cytoscapeSvg !== 'undefined') {
  cytoscape.use(cytoscapeSvg);
}

function isDarkTheme() {
  return document.documentElement.getAttribute('data-theme') === 'dark';
}

// Cytoscape-Styles sind kein CSS – theme-abhängige Werte hier explizit setzen.
function buildCyStyle() {
  const dark = isDarkTheme();
  const parentInk  = dark ? '#c4a6ff' : '#420093';
  const parentLine = dark ? 'rgba(196,166,255,0.35)' : 'rgba(66,0,147,0.25)';
  const edgeLabelBg = dark ? '#241f38' : '#f5f3fb';
  const edgeLabelInk = dark ? '#ece9f5' : '#1e1b2e';
  const nodeRing = dark ? 'rgba(255,255,255,0.28)' : 'rgba(255,255,255,0.4)';
  return CY_STYLE.map(rule => {
    if (rule.selector === 'edge') {
      return { ...rule, style: { ...rule.style, 'text-background-color': edgeLabelBg, color: edgeLabelInk } };
    }
    if (rule.selector === 'node') {
      return { ...rule, style: { ...rule.style, 'border-color': nodeRing } };
    }
    if (rule.selector === ':parent') {
      return { ...rule, style: { ...rule.style, color: parentInk, 'border-color': parentLine,
        'background-color': dark ? '#c4a6ff' : '#420093', 'background-opacity': dark ? 0.06 : 0.04 } };
    }
    return rule;
  });
}

const CY_STYLE = [
  {
    selector: 'node',
    style: {
      label: 'data(id)', 'text-valign': 'center', 'text-halign': 'center',
      'background-color': 'data(orgColor)', color: '#fff',
      'font-size': '11px', 'font-family': 'Inter, sans-serif',
      'text-outline-width': 1.5, 'text-outline-color': 'data(orgOutlineColor)',
      width: 'data(size)', height: 'data(size)',
      'text-wrap': 'wrap', 'text-max-width': '80px',
      'border-width': 2, 'border-color': 'rgba(255,255,255,0.4)',
    }
  },
  {
    selector: 'edge',
    style: {
      width: 2, 'line-color': 'data(color)',
      'target-arrow-color': 'data(color)', 'target-arrow-shape': 'triangle',
      'curve-style': 'bezier', opacity: 0.7,
      label: 'data(type)', 'font-size': '9px', 'font-family': 'Inter, sans-serif',
      'text-rotation': 'autorotate',
      'text-background-color': '#f5f3fb', 'text-background-opacity': 0.9, 'text-background-padding': '3px',
      'text-background-shape': 'roundrectangle'
    }
  },
  { selector: '[nodeType="hub"]',        style: { 'border-color': '#d4820a', 'border-width': 3 } },
  { selector: '[nodeType="gatekeeper"]', style: { 'border-color': '#c0392b', 'border-width': 3 } },
  { selector: '.highlighted', style: { 'background-color': '#420093', 'line-color': '#420093', 'target-arrow-color': '#420093', opacity: 1, 'z-index': 999, 'border-color': '#fff', 'border-width': 2 } },
  { selector: '.faded',       style: { opacity: 0.12, 'z-index': 0 } },
  { selector: '.path-node',   style: { 'background-color': '#2e9e60', 'border-color': '#fff', 'border-width': 3, opacity: 1, 'z-index': 999, color: '#fff', 'text-outline-color': '#1a6640' } },
  { selector: '.path-edge',   style: { 'line-color': '#2e9e60', 'target-arrow-color': '#2e9e60', width: 4, opacity: 1, 'z-index': 998 } },
  { selector: ':parent',      style: { 'background-color': '#420093', 'background-opacity': 0.04, 'border-color': 'rgba(66,0,147,0.25)', 'border-width': 1, 'padding': '18px', label: 'data(label)', 'text-valign': 'top', 'text-halign': 'center', color: '#420093', 'font-size': '11px', 'font-weight': 600, 'text-outline-width': 0 } },
];

function prepareElements(data, useHierarchy = false) {
  const { hubs, gatekeepers } = cachedTopoRisks || computeTopologyRisks(data);
  const nodes = new Map();
  const edges = [];

  data.forEach(row => {
    if (!row.Quelle || !row.Ziel || !row.Beziehung) return;
    if (!nodes.has(row.Quelle)) {
      nodes.set(row.Quelle, { dept: row.QuelleAbteilung || '', org: row.QuelleOrganisation || '',
                              bereich: row.QuelleBereich || '', orgFromSource: !!row.QuelleOrganisation, out: 0, inn: 0 });
    } else {
      const n = nodes.get(row.Quelle);
      // Die Quellzeile ist die maßgebliche Erfassung eines Akteurs: sie überschreibt
      // eine Organisation, die nur als ZielOrganisation nebenbei notiert wurde.
      if (row.QuelleOrganisation && (!n.org || !n.orgFromSource)) {
        n.org = row.QuelleOrganisation;
        n.orgFromSource = true;
      }
      if (!n.dept    && row.QuelleAbteilung) n.dept    = row.QuelleAbteilung;
      if (!n.bereich && row.QuelleBereich)   n.bereich = row.QuelleBereich;
    }
    nodes.get(row.Quelle).out++;
    // Reine Empfänger tragen ihre Organisation ausschließlich über ZielOrganisation.
    if (!nodes.has(row.Ziel)) {
      nodes.set(row.Ziel, { dept: '', org: row.ZielOrganisation || '', bereich: '', orgFromSource: false, out: 0, inn: 0 });
    } else {
      const t = nodes.get(row.Ziel);
      if (!t.org && row.ZielOrganisation) t.org = row.ZielOrganisation;
    }
    nodes.get(row.Ziel).inn++;
    edges.push(row);
  });

  const elements = [];

  if (useHierarchy) {
    const bereiche = new Map();
    nodes.forEach(n => { if (n.bereich) bereiche.set(n.bereich, `_p_${n.bereich}`); });
    bereiche.forEach((id, bereich) => {
      elements.push({ data: { id, label: bereich, isParent: true } });
    });
    nodes.forEach((n, id) => {
      const nodeType = hubs.has(id) ? 'hub' : gatekeepers.has(id) ? 'gatekeeper' : 'normal';
      const nodeData = { id, dept: n.dept, org: n.org, bereich: n.bereich, orgColor: '#7a6fa8', orgOutlineColor: '#5c5080', size: 22 + Math.min(28, (n.out + n.inn) * 3), nodeType };
      if (n.bereich && bereiche.has(n.bereich)) nodeData.parent = bereiche.get(n.bereich);
      elements.push({ data: nodeData });
    });
  } else {
    nodes.forEach((n, id) => {
      const nodeType = hubs.has(id) ? 'hub' : gatekeepers.has(id) ? 'gatekeeper' : 'normal';
      elements.push({ data: { id, dept: n.dept, org: n.org, bereich: n.bereich, orgColor: '#7a6fa8', orgOutlineColor: '#5c5080', size: 22 + Math.min(28, (n.out + n.inn) * 3), nodeType } });
    });
  }

  edges.forEach((row, i) => {
    elements.push({ data: { id: `e${i}`, source: row.Quelle, target: row.Ziel, type: row.Beziehung, color: REL_COLORS_HEX[row.Beziehung] || '#999', haeufigkeit: row.Häufigkeit || '' } });
  });
  return elements;
}

function renderNetwork(data) {
  const container = document.getElementById('network-container');
  container.innerHTML = '';
  document.getElementById('cy-tooltip').classList.add('hidden');
  activeRelFilter = null;
  document.getElementById('network-node-search').value = '';
  document.getElementById('org-legend').classList.add('hidden');
  document.getElementById('rel-legend').classList.add('hidden');
  document.getElementById('topo-legend').classList.add('hidden');
  document.getElementById('hier-legend').classList.toggle('hidden', !orgHierarchyMode);
  if (!data.length) {
    cachedTopoRisks = null;
    updateNetworkStats([]);
    document.getElementById('pathfinder-bar').classList.add('hidden');
    document.getElementById('pathfinder-result').textContent = '';
    document.getElementById('pathfinder-result').className = 'pathfinder-result';
    networkChart = null;
    const emptyMsg = allData.length > 0
      ? `<div class="empty-state"><div class="empty-icon"><i class="fas fa-filter fa-2x"></i></div><p>Alle Einträge sind ausgefiltert. <button class="btn btn-secondary btn-sm" onclick="clearFilters()">Filter zurücksetzen</button></p></div>`
      : `<div class="empty-state"><div class="empty-icon"><i class="fas fa-circle-nodes fa-2x"></i></div><p>Noch keine Daten geladen.</p><button class="btn btn-primary btn-sm" onclick="openWizard()">Ersten Datenfluss erfassen</button></div>`;
    container.innerHTML = emptyMsg;
    return;
  }

  if (typeof cytoscape === 'undefined') {
    cachedTopoRisks = null;
    networkChart = null;
    updateNetworkStats([]);
    document.getElementById('pathfinder-bar').classList.add('hidden');
    container.innerHTML = `<div class="empty-state"><div class="empty-icon"><i class="fas fa-triangle-exclamation fa-2x"></i></div>
      <p><strong>Netzwerkkarte nicht verfügbar.</strong><br>Die Grafik-Bibliothek konnte nicht geladen werden – vermutlich blockiert das Netzwerk den Zugriff auf das CDN.<br>Listenansicht, Insights und Analyse-Briefing funktionieren weiterhin.</p></div>`;
    return;
  }

  cachedTopoRisks = computeTopologyRisks(data);
  networkChart = cytoscape({ container, elements: prepareElements(data, orgHierarchyMode), style: buildCyStyle(), layout: COSE_OPTS });
  // Läuft das Layout auf einem verdeckten Tab, passt es den Ausschnitt an einen
  // 0×0-Container an und animiert dorthin – das überschrieb das fit() aus
  // switchTab(), wenn direkt nach dem Laden auf die Karte gewechselt wurde.
  networkChart.one('layoutstop', () => {
    if (container.offsetWidth && container.offsetHeight) networkChart.fit(undefined, COSE_OPTS.padding);
  });
  if (colorByOrg) applyOrgColors();
  if (frequencyVisMode) applyFrequencyVis();
  if (!edgeLabelsVisible) networkChart.edges().style({ label: '' });
  renderRelLegend(data);
  renderTopoLegend(data);
  updateNetworkStats(data);

  networkChart.on('tap', 'node', evt => {
    const node  = evt.target;
    // Compound-Nodes (Bereich-Container) haben keine Datenflussdaten — Kinder hervorheben
    if (node.isParent()) {
      const children = node.descendants();
      const childEdges = children.connectedEdges();
      const childNbrs  = childEdges.connectedNodes();
      networkChart.elements().removeClass('highlighted faded');
      networkChart.elements().difference(node.union(children).union(childEdges).union(childNbrs)).addClass('faded');
      node.union(children).union(childEdges).union(childNbrs).addClass('highlighted');
      document.getElementById('node-detail').classList.add('hidden');
      return;
    }
    const edges = node.connectedEdges();
    const nbrs  = edges.connectedNodes();
    networkChart.elements().removeClass('highlighted faded');
    networkChart.elements().difference(node.union(edges).union(nbrs)).addClass('faded');
    node.union(edges).union(nbrs).addClass('highlighted');
    showNodeDetail(node.id(), data);
  });
  networkChart.on('tap', evt => {
    if (evt.target === networkChart) {
      networkChart.elements().removeClass('highlighted faded');
      document.getElementById('node-detail').classList.add('hidden');
      clearNetworkSearch();
    }
  });
  networkChart.on('dblclick', 'node', evt => {
    const node = evt.target;
    if (node.isParent()) return;
    const nodeId = node.id();
    const idx = allData.findIndex(r => r.Quelle === nodeId);
    if (idx !== -1) {
      openWizard({ ...allData[idx] }, idx);
    } else {
      openWizard({ Quelle: nodeId });
    }
  });

  const cyTooltip = document.getElementById('cy-tooltip');
  const cyContainer = document.getElementById('network-container');
  networkChart.on('mouseover', 'node', evt => {
    const node = evt.target;
    if (node.isParent()) return;
    const d = node.data();
    const lines = [d.org, d.dept, d.bereich].filter(Boolean);
    if (!lines.length) return;
    const pos  = node.renderedPosition();
    const rect = cyContainer.getBoundingClientRect();
    cyTooltip.textContent = lines.join(' · ');
    cyTooltip.style.left = (rect.left + pos.x + 14) + 'px';
    cyTooltip.style.top  = (rect.top  + pos.y - 36) + 'px';
    cyTooltip.classList.remove('hidden');
  });
  networkChart.on('mouseout', 'node', () => {
    cyTooltip.classList.add('hidden');
  });
  networkChart.on('pan zoom', () => {
    cyTooltip.classList.add('hidden');
  });
}

function showNodeDetail(nodeId, data) {
  const outFlows = data.filter(r => r.Quelle === nodeId);
  const inFlows  = data.filter(r => r.Ziel   === nodeId);
  const { hubs, gatekeepers } = cachedTopoRisks || computeTopologyRisks(data);
  const roleHtml = hubs.has(nodeId)
    ? `<span class="nd-badge nd-badge-hub"><i class="fas fa-circle-radiation" style="font-size:9px"></i> Hub</span>`
    : gatekeepers.has(nodeId)
    ? `<span class="nd-badge nd-badge-gatekeeper"><i class="fas fa-code-branch" style="font-size:9px"></i> Gatekeeper</span>`
    : '';

  document.getElementById('nd-name').textContent = nodeId;
  document.getElementById('nd-metrics').innerHTML =
    `<span class="nd-badge"><i class="fas fa-arrow-up-from-bracket" style="font-size:9px"></i> ${outFlows.length} ausgehend</span>` +
    `<span class="nd-badge"><i class="fas fa-arrow-down-to-bracket" style="font-size:9px"></i> ${inFlows.length} eingehend</span>` +
    roleHtml;

  const flowHtml = (flows, dir) => flows.map(r => `
    <div class="nd-flow">
      <span class="nd-flow-dir">${dir}</span>
      <span class="nd-flow-node">${esc(dir === '→' ? r.Ziel : r.Quelle)}</span>
      ${r.Beziehung ? `<span class="nd-flow-rel">${esc(r.Beziehung)}</span>` : ''}
      ${r.Datentyp  ? `<span class="nd-flow-type">${esc(r.Datentyp)}</span>`  : ''}
    </div>`).join('');

  document.getElementById('nd-flows').innerHTML =
    (outFlows.length ? `<div class="nd-section-label">Ausgehend</div>${flowHtml(outFlows, '→')}` : '') +
    (inFlows.length  ? `<div class="nd-section-label">Eingehend</div>${flowHtml(inFlows,  '←')}` : '');

  document.getElementById('node-detail').classList.remove('hidden');
}

// ── Insights ──────────────────────────────────────────────────────────────────
function renderInsights(data) {
  const grid = document.getElementById('insights-grid');
  if (!data.length) {
    grid.innerHTML = '<div class="empty-state" style="grid-column:1/-1"><div class="empty-icon"><i class="fas fa-chart-bar fa-2x"></i></div><p>Keine Daten für Analyse vorhanden.</p></div>';
    return;
  }

  const outDeg = {}, inDeg = {}, nodes = new Set(), adj = {};
  data.forEach(row => {
    if (!row.Quelle || !row.Ziel) return;
    nodes.add(row.Quelle); nodes.add(row.Ziel);
    outDeg[row.Quelle] = (outDeg[row.Quelle] || 0) + 1;
    inDeg[row.Ziel]    = (inDeg[row.Ziel]    || 0) + 1;
    if (!adj[row.Quelle]) adj[row.Quelle] = {};
    adj[row.Quelle][row.Ziel] = 1;
  });

  const nodeArr     = [...nodes];
  const bc          = betweennessCentrality(nodeArr, adj);
  const clusters    = labelPropagation(nodeArr, adj);
  const producers   = nodeArr.map(n => ({ name: n, val: outDeg[n] || 0 })).sort((a,b) => b.val - a.val).slice(0, 7);
  const consumers   = nodeArr.map(n => ({ name: n, val: inDeg[n]  || 0 })).sort((a,b) => b.val - a.val).slice(0, 7);
  const bottlenecks = nodeArr.map(n => ({ name: n, val: Math.round(bc[n] || 0) })).sort((a,b) => b.val - a.val).slice(0, 7);

  grid.innerHTML = `
    ${insightCard('<i class="fas fa-upload"></i>', 'Top Datenproduzenten',     'Höchster Ausgangsgrad (Out-Degree)',          rankListHTML(producers,   producers[0]?.val   || 1))}
    ${insightCard('<i class="fas fa-download"></i>', 'Top Datensammler',          'Höchster Eingangsgrad (In-Degree)',           rankListHTML(consumers,   consumers[0]?.val   || 1))}
    ${insightCard('<i class="fas fa-code-branch"></i>', 'Flaschenhälse / Gatekeeper','Betweenness Centrality',                      rankListHTML(bottlenecks, bottlenecks[0]?.val || 1))}
    ${insightCard('<i class="fas fa-layer-group"></i>', 'Datensilos / Cluster',      'Label-Propagation Community Detection',       clustersHTML(clusters))}
    ${insightCard('<i class="fas fa-shield-halved"></i>', 'Schutzbedarf-Verteilung',   'Anzahl Datenflüsse je Schutzstufe',           pieHTML(data, 'Schutzbedarf',  SCHUTZ_OPTS))}
    ${insightCard('<i class="fas fa-gear"></i>', 'Erfassungsart-Verteilung',  'Manuelle vs. automatisierte Flüsse',          pieHTML(data, 'Erfassungsart', ERFASSUNG_OPTS))}
  `;
}

function insightCard(icon, title, subtitle, body) {
  return `<div class="insight-card">
    <div class="insight-card-header">
      <span class="insight-card-icon">${icon}</span>
      <div>
        <div>${title}</div>
        <div style="font-size:10px;font-weight:400;color:var(--c-muted)">${subtitle}</div>
      </div>
    </div>
    <div class="insight-card-body">${body}</div>
  </div>`;
}

function rankListHTML(items, maxVal) {
  if (!items.length) return '<p class="insight-empty">Keine Daten</p>';
  return `<ul class="rank-list">${items.map((item, i) => `
    <li class="rank-item">
      <span class="rank-pos">${i + 1}</span>
      <span class="rank-name" title="${esc(item.name)}">${esc(item.name)}</span>
      <div class="rank-bar-wrap"><div class="rank-bar" style="width:${Math.round((item.val / maxVal) * 100)}%"></div></div>
      <span class="rank-value">${item.val}</span>
    </li>`).join('')}</ul>`;
}

function clustersHTML(clusters) {
  if (!clusters.length) return '<p class="insight-empty">Keine Cluster erkannt</p>';
  const COLORS = ['#4285F4','#34A853','#FBBC05','#EA4335','#8F44AD','#00ACC1','#FF7043'];
  return `<div class="cluster-list">${clusters.slice(0, 6).map((c, i) => `
    <div class="cluster-item">
      <div class="cluster-title" style="color:${COLORS[i % COLORS.length]}">Cluster ${i + 1} (${c.length} Akteure)</div>
      <div class="cluster-nodes">${c.slice(0, 5).map(n => esc(n)).join(', ')}${c.length > 5 ? ` +${c.length - 5} weitere` : ''}</div>
    </div>`).join('')}</div>`;
}

function pieHTML(data, field, opts) {
  const counts = Object.fromEntries(opts.map(o => [o, 0]));
  data.forEach(r => { if (r[field] && counts[r[field]] !== undefined) counts[r[field]]++; });
  const total  = data.length || 1;
  const COLORS = { 'DSGVO-relevant': '#EA4335', 'Intern': '#e67e22', 'Öffentlich': '#34A853', 'Manuell': '#8F44AD', 'Automatisiert': '#4285F4' };
  return `<ul class="rank-list">${opts.map(opt => `
    <li class="rank-item">
      <span class="rank-pos" style="background:${COLORS[opt]||'#ccc'};color:#fff;font-size:9px">${counts[opt]}</span>
      <span class="rank-name">${esc(opt)}</span>
      <div class="rank-bar-wrap"><div class="rank-bar" style="width:${Math.round((counts[opt]/total)*100)}%;background:${COLORS[opt]||'#999'}"></div></div>
      <span class="rank-value">${Math.round((counts[opt]/total)*100)}%</span>
    </li>`).join('')}</ul>`;
}

// ── Graph algorithms ──────────────────────────────────────────────────────────
function betweennessCentrality(nodes, adj) {
  const bc = Object.fromEntries(nodes.map(n => [n, 0]));
  nodes.forEach(s => {
    const stack = [], pred = {}, sigma = {}, dist = {}, delta = {};
    nodes.forEach(n => { pred[n] = []; sigma[n] = 0; dist[n] = -1; delta[n] = 0; });
    sigma[s] = 1; dist[s] = 0;
    const queue = [s];
    while (queue.length) {
      const v = queue.shift();
      stack.push(v);
      Object.keys(adj[v] || {}).forEach(w => {
        if (dist[w] < 0) { queue.push(w); dist[w] = dist[v] + 1; }
        if (dist[w] === dist[v] + 1) { sigma[w] += sigma[v]; pred[w].push(v); }
      });
    }
    while (stack.length) {
      const w = stack.pop();
      pred[w].forEach(v => { if (sigma[w] > 0) delta[v] += (sigma[v] / sigma[w]) * (1 + delta[w]); });
      if (w !== s) bc[w] += delta[w];
    }
  });
  return bc;
}

function labelPropagation(nodes, adj) {
  if (!nodes.length) return [];
  const labels = Object.fromEntries(nodes.map((n, i) => [n, i]));
  const uAdj   = Object.fromEntries(nodes.map(n => [n, new Set()]));
  nodes.forEach(n => Object.keys(adj[n] || {}).forEach(m => { uAdj[n].add(m); if (uAdj[m]) uAdj[m].add(n); }));

  for (let iter = 0; iter < 10; iter++) {
    let changed = false;
    [...nodes].sort(() => Math.random() - .5).forEach(n => {
      const nbrs = [...uAdj[n]];
      if (!nbrs.length) return;
      const freq = {};
      nbrs.forEach(m => { freq[labels[m]] = (freq[labels[m]] || 0) + 1; });
      const maxFreq    = Math.max(...Object.values(freq));
      const candidates = Object.keys(freq).filter(k => freq[k] === maxFreq);
      const best       = parseInt(candidates[Math.floor(Math.random() * candidates.length)]);
      if (labels[n] !== best) { labels[n] = best; changed = true; }
    });
    if (!changed) break;
  }

  const groups = {};
  nodes.forEach(n => { const l = labels[n]; if (!groups[l]) groups[l] = []; groups[l].push(n); });
  return Object.values(groups).sort((a, b) => b.length - a.length);
}

// ── Wizard ────────────────────────────────────────────────────────────────────
const WIZARD_STEPS = [
  {
    label: 'Quelle',
    hint: 'Schritt 1 von 4',
    render: () => `
      <div class="form-row"><label>Name des Akteurs *</label><input type="text" name="Quelle" placeholder="z. B. Fachbereich 432" required></div>
      <div class="form-row-cols">
        <div class="form-row"><label>Abteilung</label><input type="text" name="QuelleAbteilung" placeholder="z. B. Controlling"></div>
        <div class="form-row"><label>Organisation</label><input type="text" name="QuelleOrganisation" placeholder="z. B. Behörde 3"></div>
      </div>
      <div class="form-row"><label>Bereich</label><input type="text" name="QuelleBereich" placeholder="z. B. GB 4 Betrieb"></div>
      <div class="form-row"><label>Rolle</label>
        <select name="QuelleRolle">${ROLLEN_OPTS.map(r => `<option>${r}</option>`).join('')}</select>
      </div>`
  },
  {
    label: 'Ziel',
    hint: 'Schritt 2 von 4',
    render: () => `
      <div class="form-row-cols">
        <div class="form-row"><label>Name des Ziel-Akteurs *</label><input type="text" name="Ziel" placeholder="z. B. Dezernat 10" required></div>
        <div class="form-row"><label>Organisation des Ziels</label><input type="text" name="ZielOrganisation" placeholder="nur falls abweichend"></div>
      </div>
      <div class="form-row"><label>Art der Beziehung *</label>
        <select name="Beziehung">${BEZIEHUNG_OPTS.map(b => `<option>${b}</option>`).join('')}</select>
      </div>
      <div class="form-row"><label>Datentyp</label><input type="text" name="Datentyp" placeholder="z. B. Finanzmittel"></div>
      <div class="form-row"><label>Anmerkungen</label><textarea name="Anmerkungen" placeholder="Optionale Anmerkungen…"></textarea></div>
      <div class="form-row"><label>Ansprechpartner</label><input type="text" name="Ansprechpartner" placeholder="z. B. Max Mustermann"></div>`
  },
  {
    label: 'Format & Häufigkeit',
    hint: 'Schritt 3 von 4',
    render: () => `
      <div class="form-row"><label>Format</label><input type="text" name="Format" placeholder="z. B. Excel, PDF, WFS"></div>
      <div class="form-row"><label>Häufigkeit</label>
        <select name="Häufigkeit">
          <option value="">– wählen –</option>
          ${['täglich','wöchentlich','monatlich','quartalsweise','halbjährlich','jährlich','regelmäßig','unregelmäßig','auf Anfrage','bei Bedarf','immer'].map(f => `<option>${f}</option>`).join('')}
        </select>
      </div>`
  },
  {
    label: 'Schutz & Erfassung',
    hint: 'Schritt 4 von 4',
    render: () => `
      <div class="form-row">
        <label>Schutzbedarf</label>
        <div class="radio-group">
          ${[
            { val: 'DSGVO-relevant', icon: 'fa-shield-halved', desc: 'Personenbezogene oder besonders schützenswerte Daten (Art. 9 DSGVO)' },
            { val: 'Intern',         icon: 'fa-lock',          desc: 'Daten für den internen Gebrauch, nicht öffentlich zugänglich' },
            { val: 'Öffentlich',     icon: 'fa-globe',         desc: 'Daten, die ohne Einschränkung veröffentlicht werden können' }
          ].map((o, idx) => `
            <label class="radio-option">
              <input type="radio" name="Schutzbedarf" value="${o.val}"${idx === 0 ? ' required' : ''}>
              <div><div class="radio-option-label"><i class="fas ${o.icon}"></i> ${o.val}</div><div class="radio-option-desc">${o.desc}</div></div>
            </label>`).join('')}
        </div>
      </div>
      <div class="form-row" style="margin-top:14px">
        <label>Erfassungsart</label>
        <div class="radio-group">
          ${[
            { val: 'Manuell',       icon: 'fa-hand',  desc: 'Daten werden durch menschliches Eingreifen erfasst oder übertragen' },
            { val: 'Automatisiert', icon: 'fa-robot', desc: 'Daten fließen automatisch über Schnittstellen oder Batch-Prozesse' }
          ].map((o, idx) => `
            <label class="radio-option">
              <input type="radio" name="Erfassungsart" value="${o.val}"${idx === 0 ? ' required' : ''}>
              <div><div class="radio-option-label"><i class="fas ${o.icon}"></i> ${o.val}</div><div class="radio-option-desc">${o.desc}</div></div>
            </label>`).join('')}
        </div>
      </div>`
  }
];

let wizardStep = 0;
let wizardData  = {};
let editIndex   = -1;
let wizardDuplicateConfirmed = false;
let colorByOrg = false;
let orgHierarchyMode = false;

const ORG_PALETTE = [
  { bg: '#420093', outline: '#2d0066' },
  { bg: '#2e9e60', outline: '#1a6640' },
  { bg: '#d4820a', outline: '#a05f07' },
  { bg: '#2980b9', outline: '#1c5e8c' },
  { bg: '#c0392b', outline: '#8c2920' },
  { bg: '#8e44ad', outline: '#5e2d75' },
  { bg: '#16a085', outline: '#0d6b58' },
  { bg: '#d35400', outline: '#922800' },
  { bg: '#555b6e', outline: '#323740' },
  { bg: '#1a6640', outline: '#0d3d22' },
];

function findDuplicate(data, candidate, skipIndex = -1) {
  return data.findIndex((row, i) =>
    i !== skipIndex &&
    row.Quelle    === candidate.Quelle &&
    row.Ziel      === candidate.Ziel   &&
    row.Datentyp  === candidate.Datentyp
  );
}

function openWizard(prefill = {}, editIdx = -1) {
  editIndex  = editIdx;
  wizardStep = 0;
  wizardData = { ...prefill };
  document.getElementById('wizard-title').textContent = editIdx >= 0 ? 'Datenfluss bearbeiten' : 'Neuen Datenfluss erfassen';
  document.getElementById('wizard-backdrop').classList.remove('hidden');
  renderWizardStep();
}

function closeWizard() {
  document.getElementById('wizard-backdrop').classList.add('hidden');
  document.getElementById('wizard-dup-warning').classList.add('hidden');
  wizardData = {};
  editIndex  = -1;
  wizardDuplicateConfirmed = false;
}

function renderWizardStep() {
  const step  = WIZARD_STEPS[wizardStep];
  const indEl = document.getElementById('step-indicators');

  indEl.innerHTML = WIZARD_STEPS.map((s, i) => {
    const cls  = i < wizardStep ? 'done' : i === wizardStep ? 'active' : '';
    const line = i < WIZARD_STEPS.length - 1 ? `<div class="step-line ${i < wizardStep ? 'done' : ''}"></div>` : '';
    return `<div class="step-indicator">
      <div class="step-dot ${cls}">${i < wizardStep ? '✓' : i + 1}</div>
      <span class="step-label ${i === wizardStep ? 'active' : ''}">${s.label}</span>
    </div>${line}`;
  }).join('');

  document.getElementById('wizard-body').innerHTML = `<form id="wizard-form">${step.render()}</form>`;

  const form = document.getElementById('wizard-form');
  Object.entries(wizardData).forEach(([k, v]) => {
    const el = form.querySelector(`[name="${k}"]`);
    if (!el) return;
    if (el.type === 'radio') {
      const radio = form.querySelector(`[name="${k}"][value="${v}"]`);
      if (radio) { radio.checked = true; radio.closest('.radio-option')?.classList.add('selected'); }
    } else { el.value = v; }
  });

  form.querySelectorAll('.radio-option input[type="radio"]').forEach(radio => {
    radio.addEventListener('change', () => {
      form.querySelectorAll(`.radio-option input[name="${radio.name}"]`).forEach(r => r.closest('.radio-option').classList.remove('selected'));
      radio.closest('.radio-option').classList.add('selected');
    });
  });

  document.getElementById('wizard-hint').textContent  = step.hint;
  document.getElementById('wizard-back').style.display = wizardStep === 0 ? 'none' : '';
  const isLast = wizardStep === WIZARD_STEPS.length - 1;
  document.getElementById('wizard-next').innerHTML = isLast
    ? `<i class="fas fa-check"></i> ${editIndex >= 0 ? 'Aktualisieren' : 'Speichern'}`
    : 'Weiter <i class="fas fa-arrow-right"></i>';
}

function collectWizardStep() {
  const form = document.getElementById('wizard-form');
  if (!form.reportValidity()) return false;
  new FormData(form).forEach((v, k) => { wizardData[k] = v; });
  return true;
}

document.getElementById('wizard-next').addEventListener('click', () => {
  if (!collectWizardStep()) return;
  if (wizardStep < WIZARD_STEPS.length - 1) {
    // Selbstreferenz-Prüfung: Quelle darf nicht gleich Ziel sein
    if (wizardStep === 1 && wizardData.Quelle && wizardData.Ziel && wizardData.Quelle === wizardData.Ziel) {
      document.getElementById('wizard-dup-text').textContent =
        'Quelle und Ziel dürfen nicht identisch sein.';
      document.getElementById('wizard-dup-warning').classList.remove('hidden');
      return;
    }
    // Early dup-check after step 1 (Ziel, Datentyp collected) – warn before user fills steps 2–3
    if (wizardStep === 1 && wizardData.Quelle && wizardData.Ziel && !wizardDuplicateConfirmed) {
      const dupIdx = findDuplicate(allData, wizardData, editIndex);
      if (dupIdx !== -1) {
        const dup = allData[dupIdx];
        document.getElementById('wizard-dup-text').textContent =
          `${dup.Quelle} → ${dup.Ziel} (${dup.Datentyp})`;
        document.getElementById('wizard-dup-warning').classList.remove('hidden');
        wizardDuplicateConfirmed = true;
        return;
      }
    }
    wizardStep++;
    wizardDuplicateConfirmed = false;
    document.getElementById('wizard-dup-warning').classList.add('hidden');
    renderWizardStep();
  } else {
    const dupIdx = findDuplicate(allData, wizardData, editIndex);
    if (dupIdx !== -1 && !wizardDuplicateConfirmed) {
      const dup = allData[dupIdx];
      document.getElementById('wizard-dup-text').textContent =
        `${dup.Quelle} → ${dup.Ziel} (${dup.Datentyp})`;
      document.getElementById('wizard-dup-warning').classList.remove('hidden');
      document.getElementById('wizard-next').innerHTML = '<i class="fas fa-triangle-exclamation"></i> Trotzdem speichern';
      wizardDuplicateConfirmed = true;
      return;
    }
    pushUndo();
    if (editIndex >= 0) {
      allData[editIndex] = { ...wizardData };
      setStatus(`Datenfluss von „${wizardData.Quelle}" zu „${wizardData.Ziel}" aktualisiert.`, 'success');
      editIndex = -1;
    } else {
      allData.push({ ...wizardData });
      setStatus(`Datenfluss von „${wizardData.Quelle}" zu „${wizardData.Ziel}" gespeichert.`, 'success');
    }
    wizardDuplicateConfirmed = false;
    buildSidebarFilters();
    applyFilters();
    markBriefingStale();
    closeWizard();
  }
});

document.getElementById('wizard-back').addEventListener('click', () => {
  if (wizardStep === 0) return;
  collectWizardStep();
  wizardStep--;
  wizardDuplicateConfirmed = false;
  document.getElementById('wizard-dup-warning').classList.add('hidden');
  renderWizardStep();
});
document.getElementById('wizard-cancel').addEventListener('click', closeWizard);
document.getElementById('wizard-backdrop').addEventListener('click', e => { if (e.target === e.currentTarget) closeWizard(); });
document.getElementById('open-wizard-btn').addEventListener('click', () => openWizard());

// ── Import panel ──────────────────────────────────────────────────────────────
const importToggle = document.getElementById('import-toggle');
const importBody   = document.getElementById('import-body');
const importLabel  = document.getElementById('import-toggle-label');

importToggle.addEventListener('click', () => {
  const open = importBody.classList.toggle('open');
  importToggle.classList.toggle('open', open);
  importLabel.textContent = open ? '▲ schließen' : '▼ öffnen';
});

importBody.classList.add('open');
importToggle.classList.add('open');
importLabel.textContent = '▲ schließen';

document.querySelectorAll('.import-method-tab').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.import-method-tab').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.import-section').forEach(s => s.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById('import-' + btn.dataset.import).classList.add('active');
  });
});

document.getElementById('csv-input').addEventListener('input', e => {
  showCSVPreview(e.target.value.trim());
});

function getCSVText() {
  const active = document.querySelector('.import-method-tab.active')?.dataset.import;
  if (active === 'paste') return Promise.resolve(document.getElementById('csv-input').value.trim());
  if (active === 'url') {
    const url = document.getElementById('csv-url').value.trim();
    if (!url) return Promise.reject(new Error('Bitte eine URL eingeben.'));
    setStatus('Lade…', 'loading');
    return fetch(url).then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.text(); });
  }
  if (active === 'file') {
    if (!pendingFileText) return Promise.reject(new Error('Bitte zuerst eine Datei auswählen.'));
    return Promise.resolve(pendingFileText);
  }
  return Promise.reject(new Error('Unbekannter Import-Modus.'));
}

document.getElementById('btn-visualize').addEventListener('click', () => {
  getCSVText().then(text => {
    if (!text) { setStatus('Keine Daten.', 'error'); return; }
    const parsed = parseCSV(text);
    if (parsed.length && !usableRowCount(parsed)) {
      setStatus('Keine verwertbaren Zeilen — es fehlen die Pflichtspalten Quelle, Beziehung und Ziel. Bitte Kopfzeile und Trennzeichen prüfen.', 'error');
      return;
    }
    if (allData.length) pushUndo();
    allData = parsed;
    buildSidebarFilters();
    restoreFilters();
    applyFilters();
    showAnalyseBriefing();
    setStatus(`${allData.length} Zeilen geladen.`, 'success');
  }).catch(e => setStatus(e.message, 'error'));
});

document.getElementById('btn-append').addEventListener('click', () => {
  getCSVText().then(text => {
    if (!text) { setStatus('Keine Daten.', 'error'); return; }
    const newRows = parseCSV(text);
    if (newRows.length && !usableRowCount(newRows)) {
      setStatus('Keine verwertbaren Zeilen — es fehlen die Pflichtspalten Quelle, Beziehung und Ziel. Bitte Kopfzeile und Trennzeichen prüfen.', 'error');
      return;
    }
    pushUndo();
    allData = [...allData, ...newRows];
    buildSidebarFilters();
    restoreFilters();
    applyFilters();
    showAnalyseBriefing();
    setStatus(`${newRows.length} Zeilen hinzugefügt (gesamt: ${allData.length}).`, 'success');
  }).catch(e => setStatus(e.message, 'error'));
});

document.getElementById('btn-url-load').addEventListener('click', () => document.getElementById('btn-visualize').click());

const fileInput = document.getElementById('csv-file');
const dropZone  = document.getElementById('drop-zone');

fileInput.addEventListener('change', () => loadFile(fileInput.files[0]));
dropZone.addEventListener('dragover', e => { e.preventDefault(); dropZone.classList.add('drag-over'); });
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('drag-over'));
dropZone.addEventListener('drop', e => { e.preventDefault(); dropZone.classList.remove('drag-over'); loadFile(e.dataTransfer.files[0]); });

function loadFile(file) {
  if (!file) return;
  document.getElementById('file-name-display').textContent = file.name;
  const r = new FileReader();
  r.onload  = e => { pendingFileText = e.target.result; showCSVPreview(pendingFileText); setStatus('Datei bereit.', 'success'); };
  r.onerror = () => setStatus('Fehler beim Lesen.', 'error');
  r.readAsText(file);
}

function showCSVPreview(text) {
  const panel = document.getElementById('csv-preview');
  const table = document.getElementById('csv-preview-table');
  const meta  = document.getElementById('csv-preview-meta');
  if (!text || !text.trim()) { panel.classList.add('hidden'); return; }

  const parsed = parseCSV(text);
  if (!parsed.length) { panel.classList.add('hidden'); return; }

  const REQUIRED = ['Quelle','Beziehung','Ziel'];
  const headers  = Object.keys(parsed[0]);
  const missingRequired = REQUIRED.filter(h => !headers.includes(h));
  const preview  = parsed.slice(0, 5);

  const totalLines = parsed.length;
  meta.innerHTML = `${totalLines} Zeilen · ${headers.length} Spalten` +
    (missingRequired.length ? ` · <span style="color:var(--ink-danger)"><i class="fas fa-triangle-exclamation"></i> Pflichtfelder fehlen: ${missingRequired.join(', ')}</span>` : '');

  table.innerHTML =
    `<thead><tr>${headers.map(h => `<th class="${REQUIRED.includes(h) ? 'csv-th-required' : ''}">${esc(h)}</th>`).join('')}</tr></thead>` +
    `<tbody>${preview.map(row =>
      `<tr>${headers.map(h => `<td>${esc(row[h] || '')}</td>`).join('')}</tr>`
    ).join('')}</tbody>`;

  renderNormalizationHints(parsed);
  panel.classList.remove('hidden');
}

function renderNormalizationHints(rows) {
  const box  = document.getElementById('csv-quality');
  const list = document.getElementById('csv-quality-list');
  const btn  = document.getElementById('btn-normalize');
  const f = analyzeNormalization(rows);
  if (!normalizationIssueCount(f)) { box.classList.add('hidden'); return; }

  const times = n => `${n}×`;
  const items = [];

  f.vocab.forEach(v => {
    items.push(v.suggestion
      ? `<li><span class="q-field">${esc(v.field)}</span> „${esc(v.raw)}" (${times(v.count)}) → <strong>${esc(v.suggestion)}</strong></li>`
      : `<li><span class="q-field q-unknown">${esc(v.field)}</span> „${esc(v.raw)}" (${times(v.count)}) — unbekannter Wert, bleibt unverändert</li>`);
  });
  const groupItem = (label, g) =>
    `<li><span class="q-field">${label}</span> ${g.variants.map(v => `„${esc(v.value)}" (${times(v.count)})`).join(', ')} → <strong>${esc(g.canonical)}</strong></li>`;
  f.actors.forEach(g => items.push(groupItem('Akteur', g)));
  f.orgs.forEach(g   => items.push(groupItem('Organisation', g)));

  list.innerHTML = items.join('');
  // Nur anbieten, wenn es etwas eindeutig Anwendbares gibt
  const applicable = f.vocab.some(v => v.suggestion) || f.actors.length || f.orgs.length;
  btn.classList.toggle('hidden', !applicable);
  box.classList.remove('hidden');
}

// Vereinheitlichte Fassung sichtbar in das Eingabefeld schreiben, damit klar ist,
// was importiert wird — und damit alle drei Importwege sie danach verwenden.
document.getElementById('btn-normalize').addEventListener('click', () => {
  getCSVText().then(text => {
    const rows = parseCSV(text);
    if (!rows.length) return;
    const before = analyzeNormalization(rows);
    const fixed  = applyNormalization(rows, before);
    document.getElementById('csv-input').value = toCSV(fixed);
    document.querySelectorAll('.import-method-tab').forEach(t => t.classList.toggle('active', t.dataset.import === 'paste'));
    document.querySelectorAll('.import-section').forEach(s => s.classList.toggle('active', s.id === 'import-paste'));
    showCSVPreview(document.getElementById('csv-input').value);
    const offen = analyzeNormalization(fixed).vocab.filter(v => !v.suggestion).length;
    setStatus(offen
      ? `Schreibweisen vereinheitlicht. ${offen} unbekannte${offen === 1 ? 'r Wert' : ' Werte'} bleibt zur Prüfung.`
      : 'Schreibweisen vereinheitlicht.', 'success');
  }).catch(e => setStatus(e.message, 'error'));
});

function setStatus(msg, type = '') {
  const el = document.getElementById('status-message');
  el.textContent = msg;
  el.className   = type;
}

// ── View tabs ─────────────────────────────────────────────────────────────────
function switchTab(tabName) {
  document.querySelectorAll('.view-tab, .mobile-nav-tab').forEach(t =>
    t.classList.toggle('active', t.dataset.tab === tabName)
  );
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
  document.getElementById('panel-' + tabName).classList.add('active');
  if (tabName === 'network' && networkChart) setTimeout(() => { networkChart.resize(); networkChart.fit(); }, 50);
  if (tabName === 'analyse') clearBriefingStale();
}

document.querySelectorAll('.view-tab').forEach(tab => {
  tab.addEventListener('click', () => switchTab(tab.dataset.tab));
});

// ── Mobile navigation ─────────────────────────────────────────────────────────
const mobileNavBtn = document.getElementById('mobile-nav-btn');
const mobileNav    = document.getElementById('mobile-nav');

mobileNavBtn.addEventListener('click', e => { e.stopPropagation(); mobileNav.classList.toggle('hidden'); });
document.addEventListener('click', () => mobileNav.classList.add('hidden'));
mobileNav.addEventListener('click', e => e.stopPropagation());

document.getElementById('mobile-wizard-btn').addEventListener('click', () => {
  mobileNav.classList.add('hidden');
  openWizard();
});

document.querySelectorAll('.mobile-nav-tab').forEach(tab => {
  tab.addEventListener('click', () => {
    switchTab(tab.dataset.tab);
    mobileNav.classList.add('hidden');
  });
});

window.addEventListener('resize', () => {
  mobileNav.classList.add('hidden');
  if (window.innerWidth <= 768) toggleSidebar(true);
});

// ── Sidebar ───────────────────────────────────────────────────────────────────
const sidebar        = document.getElementById('sidebar');
const sidebarOverlay = document.getElementById('sidebar-overlay');

function toggleSidebar(forceClose) {
  const closing = forceClose || !sidebar.classList.contains('collapsed');
  sidebar.classList.toggle('collapsed', closing);
  sidebarOverlay.classList.toggle('active', !closing);
}

document.getElementById('sidebar-toggle-btn').addEventListener('click', () => toggleSidebar());
sidebarOverlay.addEventListener('click', () => toggleSidebar(true));
document.getElementById('clear-filters-btn').addEventListener('click', clearFilters);
document.getElementById('filter-banner-reset').addEventListener('click', clearFilters);
document.getElementById('briefing-dismiss').addEventListener('click', () => {
  document.getElementById('analyse-briefing').classList.add('hidden');
});
document.getElementById('filter-organization').addEventListener('change', e => { activeFilters.organization = e.target.value; applyFilters(); });
document.getElementById('filter-department').addEventListener('change',   e => { activeFilters.department   = e.target.value; applyFilters(); });
document.getElementById('filter-frequency').addEventListener('change',    e => { activeFilters.frequency    = e.target.value; applyFilters(); });
document.getElementById('filter-format').addEventListener('change',       e => { activeFilters.format       = e.target.value; applyFilters(); });
document.getElementById('filter-search').addEventListener('input',        e => { activeFilters.search       = e.target.value.trim(); applyFilters(); });

// ── Network controls ──────────────────────────────────────────────────────────
document.getElementById('btn-reset-layout').addEventListener('click', () => { if (networkChart) networkChart.layout(COSE_OPTS).run(); });
document.getElementById('btn-zoom-in').addEventListener('click',  () => { if (networkChart) networkChart.zoom({ level: networkChart.zoom() * 1.2, renderedPosition: { x: networkChart.width() / 2, y: networkChart.height() / 2 } }); });
document.getElementById('btn-zoom-out').addEventListener('click', () => { if (networkChart) networkChart.zoom({ level: networkChart.zoom() * 0.8, renderedPosition: { x: networkChart.width() / 2, y: networkChart.height() / 2 } }); });
document.getElementById('btn-zoom-fit').addEventListener('click', () => { if (networkChart) { networkChart.fit(); networkChart.center(); } });
// ── Network Export ────────────────────────────────────────────────────────────
function downloadBlob(blob, filename) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}

document.getElementById('btn-export-png').addEventListener('click', () => {
  if (!networkChart) return;
  // png() liefert den Blob direkt zurück – einen Callback kennt Cytoscape nicht.
  // Bis v68 stand hier einer; er wurde nie aufgerufen, der Button tat nichts.
  const blob = networkChart.png({ output: 'blob', full: true, scale: 2, bg: '#f0edf8' });
  downloadBlob(blob, 'datengraf-netzwerk.png');
});

document.getElementById('btn-export-svg').addEventListener('click', () => {
  if (!networkChart) return;
  if (typeof networkChart.svg !== 'function') {
    setStatus('SVG-Export nicht verfügbar (Bibliothek fehlt) – bitte PNG verwenden.', 'error');
    return;
  }
  const svg  = networkChart.svg({ full: true });
  const blob = new Blob([svg], { type: 'image/svg+xml' });
  downloadBlob(blob, 'datengraf-netzwerk.svg');
});

document.getElementById('nd-close').addEventListener('click', () => {
  document.getElementById('node-detail').classList.add('hidden');
  if (networkChart) networkChart.elements().removeClass('highlighted faded');
});

document.getElementById('nd-show-in-list').addEventListener('click', () => {
  const name = document.getElementById('nd-name').textContent;
  if (!name) return;
  activeFilters.search = name;
  document.getElementById('filter-search').value = name;
  applyFilters();
  switchTab('list');
});

document.getElementById('list-sort-select').addEventListener('change', e => {
  listSort.col = e.target.value;
  renderList(filteredData);
});

document.getElementById('list-sort-dir').addEventListener('click', () => {
  listSort.dir *= -1;
  const icon = document.querySelector('#list-sort-dir i');
  icon.className = listSort.dir === 1 ? 'fas fa-arrow-down-a-z' : 'fas fa-arrow-up-z-a';
  if (listSort.col) renderList(filteredData);
});

// ── Pathfinder ────────────────────────────────────────────────────────────────
function populatePathfinderSelects() {
  if (!networkChart) return;
  const nodes = networkChart.nodes().map(n => n.id()).sort((a, b) => a.localeCompare(b));
  ['path-from', 'path-to'].forEach(id => {
    const sel = document.getElementById(id);
    const cur = sel.value;
    sel.innerHTML = '<option value="">Knoten wählen…</option>';
    nodes.forEach(name => {
      const opt = document.createElement('option');
      opt.value = name; opt.textContent = name;
      sel.appendChild(opt);
    });
    if (nodes.includes(cur)) sel.value = cur;
  });
}

function clearPath() {
  if (networkChart) networkChart.elements().removeClass('path-node path-edge faded highlighted');
  const r = document.getElementById('pathfinder-result');
  r.textContent = '';
  r.className = 'pathfinder-result';
}

document.getElementById('btn-toggle-pathfinder').addEventListener('click', () => {
  const bar = document.getElementById('pathfinder-bar');
  bar.classList.toggle('hidden');
  const isOpen = !bar.classList.contains('hidden');
  if (isOpen) {
    populatePathfinderSelects();
  } else {
    clearPath();
  }
  // Stack legends below pathfinder bar when it is open
  const barOffset = isOpen ? (bar.offsetHeight + 58) : 60;
  stackLegends(barOffset);
});

document.getElementById('btn-find-path').addEventListener('click', () => {
  if (!networkChart) return;
  const from = document.getElementById('path-from').value;
  const to   = document.getElementById('path-to').value;
  const resultEl = document.getElementById('pathfinder-result');

  if (!from || !to) {
    resultEl.textContent = 'Bitte Von- und Nach-Knoten wählen.';
    resultEl.className = 'pathfinder-result';
    return;
  }
  if (from === to) {
    resultEl.textContent = 'Von und Nach sind identisch.';
    resultEl.className = 'pathfinder-result';
    return;
  }

  networkChart.elements().removeClass('path-node path-edge faded highlighted');

  const root = networkChart.$id(from);
  const goal = networkChart.$id(to);
  if (!root.length || !goal.length) return;

  const result = networkChart.elements().aStar({ root, goal, directed: true });

  if (result.found) {
    networkChart.elements().difference(result.path).addClass('faded');
    result.path.nodes().addClass('path-node');
    result.path.edges().addClass('path-edge');
    const nodeCount = result.path.nodes().length;
    const edgeCount = result.path.edges().length;
    const stepNames = result.path.nodes().map(n => n.id()).join(' → ');
    resultEl.textContent = `${nodeCount} Knoten · ${edgeCount} Schritt${edgeCount !== 1 ? 'e' : ''}: ${stepNames}`;
    resultEl.className = 'pathfinder-result found';
    networkChart.fit(result.path, 80);
  } else {
    resultEl.textContent = `Kein Pfad von „${from}" nach „${to}" gefunden.`;
    resultEl.className = 'pathfinder-result not-found';
  }
});

document.getElementById('btn-clear-path').addEventListener('click', clearPath);

// ── Org-Farben ────────────────────────────────────────────────────────────────
function buildOrgColorMap() {
  if (!networkChart) return {};
  // nur Knoten mit tatsächlicher Org-Angabe — leere/unbekannte behalten Standard-Farbe
  const orgs = [...new Set(networkChart.nodes().map(n => n.data('org')).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const map = {};
  orgs.forEach((org, i) => { map[org] = ORG_PALETTE[i % ORG_PALETTE.length]; });
  return map;
}

function applyOrgColors() {
  if (!networkChart) return;
  const map = buildOrgColorMap();
  networkChart.nodes().forEach(node => {
    const org = node.data('org');
    const c = org && map[org] ? map[org] : null;
    if (c) {
      node.data('orgColor',        c.bg);
      node.data('orgOutlineColor', c.outline);
    } else {
      node.data('orgColor',        '#7a6fa8');
      node.data('orgOutlineColor', '#5c5080');
    }
  });
  const legendItems = document.getElementById('org-legend-items');
  legendItems.innerHTML = Object.entries(map).map(([org, c]) =>
    `<div class="org-legend-item"><span class="org-legend-dot" style="background:${c.bg}"></span><span>${esc(org)}</span></div>`
  ).join('');
  document.getElementById('org-legend').classList.remove('hidden');
  requestAnimationFrame(() => stackLegends());
}

function clearOrgColors() {
  if (!networkChart) return;
  networkChart.nodes().forEach(node => {
    node.data('orgColor',        '#7a6fa8');
    node.data('orgOutlineColor', '#5c5080');
  });
  document.getElementById('org-legend').classList.add('hidden');
}

function renderRelLegend(data) {
  const usedRels = [...new Set(data.map(r => r.Beziehung).filter(Boolean))];
  if (!usedRels.length) return;
  const relOrder = ['übergibt', 'nutzt', 'erstellt', 'empfängt', 'verarbeitet'];
  const sorted = usedRels.sort((a, b) => {
    const ai = relOrder.indexOf(a), bi = relOrder.indexOf(b);
    return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
  });
  document.getElementById('rel-legend-items').innerHTML = sorted.map(rel => {
    const color = REL_COLORS_HEX[rel] || '#999';
    return `<div class="org-legend-item rel-legend-item" data-rel="${esc(rel)}" title="Klicken zum Filtern"><span class="org-legend-dot" style="background:${color}"></span><span>${esc(rel)}</span></div>`;
  }).join('');
  document.getElementById('rel-legend').classList.remove('hidden');
  requestAnimationFrame(() => stackLegends());
}

function pushUndo() {
  undoStack.push(allData.map(r => ({ ...r })));
  if (undoStack.length > 20) undoStack.shift();
}

function performUndo() {
  if (!undoStack.length) { setStatus('Nichts zum Rückgängigmachen.', ''); return; }
  allData = undoStack.pop();
  buildSidebarFilters();
  applyFilters();
  markBriefingStale();
  setStatus('Rückgängig gemacht.', 'success');
}

function markBriefingStale() {
  const tab = document.querySelector('[data-tab="analyse"]');
  if (tab && !tab.querySelector('.stale-dot')) {
    const dot = document.createElement('span');
    dot.className = 'stale-dot';
    dot.title = 'Briefing veraltet – Daten haben sich geändert';
    tab.appendChild(dot);
  }
}
function clearBriefingStale() {
  document.querySelectorAll('.stale-dot').forEach(d => d.remove());
}

function updateNetworkStats(data) {
  const el = document.getElementById('network-stats');
  if (!el) return;
  if (!data.length) { el.textContent = ''; return; }
  const nodeCount = new Set([...data.map(r => r.Quelle), ...data.map(r => r.Ziel)].filter(Boolean)).size;
  const edgeCount = data.filter(r => r.Quelle && r.Ziel && r.Beziehung).length;
  el.textContent = `${nodeCount} Knoten · ${edgeCount} Kanten`;
}

function applyEdgeLabelToggle() {
  if (!networkChart) return;
  networkChart.edges().style({ label: edgeLabelsVisible ? 'data(type)' : '' });
}

function renderTopoLegend(data) {
  const { hubs, gatekeepers } = cachedTopoRisks || computeTopologyRisks(data);
  if (!hubs.size && !gatekeepers.size) return;
  document.getElementById('topo-legend').classList.remove('hidden');
  requestAnimationFrame(() => stackLegends());
}

function applyRelFilter(rel) {
  if (!networkChart) return;
  if (activeRelFilter === rel) {
    activeRelFilter = null;
    networkChart.elements().removeClass('highlighted faded');
  } else {
    activeRelFilter = rel;
    const matchEdges = networkChart.edges().filter(e => e.data('type') === rel);
    const matchNodes = matchEdges.connectedNodes();
    networkChart.elements().removeClass('highlighted faded');
    networkChart.elements().difference(matchEdges.union(matchNodes)).addClass('faded');
    matchEdges.union(matchNodes).addClass('highlighted');
  }
  document.querySelectorAll('.rel-legend-item').forEach(el => {
    el.classList.toggle('active', el.dataset.rel === activeRelFilter);
  });
  const searchInput = document.getElementById('network-node-search');
  if (searchInput) searchInput.value = '';
}

function applyNodeSearch(query) {
  if (!networkChart) return;
  activeRelFilter = null;
  document.querySelectorAll('.rel-legend-item').forEach(el => el.classList.remove('active'));
  if (!query) {
    networkChart.elements().removeClass('highlighted faded');
    return;
  }
  const q = query.toLowerCase();
  const matchNodes = networkChart.nodes().filter(n => n.id().toLowerCase().includes(q));
  if (!matchNodes.length) {
    networkChart.elements().removeClass('highlighted faded');
    return;
  }
  const matchEdges = matchNodes.connectedEdges();
  const neighbors = matchEdges.connectedNodes();
  networkChart.elements().removeClass('highlighted faded');
  networkChart.elements().difference(matchNodes.union(matchEdges).union(neighbors)).addClass('faded');
  matchNodes.addClass('highlighted');
}

function clearNetworkSearch() {
  activeRelFilter = null;
  document.querySelectorAll('.rel-legend-item').forEach(el => el.classList.remove('active'));
  const searchInput = document.getElementById('network-node-search');
  if (searchInput) searchInput.value = '';
  if (networkChart) networkChart.elements().removeClass('highlighted faded');
}

function stackLegends(topStart = 60) {
  let cursor = topStart;
  ['rel-legend', 'org-legend', 'freq-legend', 'hier-legend', 'topo-legend'].forEach(id => {
    const el = document.getElementById(id);
    if (!el.classList.contains('hidden')) {
      el.style.top = cursor + 'px';
      cursor += el.offsetHeight + 8;
    } else {
      el.style.top = '';
    }
  });
}

function applyFrequencyVis() {
  if (!networkChart) return;
  networkChart.edges().forEach(edge => {
    const h = edge.data('haeufigkeit') || '';
    const vis = FREQ_VIS[h] || { width: 1.5, lineStyle: 'solid', opacity: 0.6 };
    edge.style({ width: vis.width, 'line-style': vis.lineStyle, opacity: vis.opacity });
  });
  const legendItems = document.getElementById('freq-legend-items');
  const shown = new Map();
  networkChart.edges().forEach(edge => {
    const h = edge.data('haeufigkeit') || '(keine Angabe)';
    if (!shown.has(h)) shown.set(h, FREQ_VIS[h] || { width: 1.5, lineStyle: 'solid', opacity: 0.6 });
  });
  const order = ['sofort','stündlich','täglich','wöchentlich','monatlich','quartalsweise','halbjährlich','jährlich','bei Bedarf','unregelmäßig','(keine Angabe)'];
  const sorted = [...shown.entries()].sort((a, b) => {
    const ai = order.indexOf(a[0]), bi = order.indexOf(b[0]);
    return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
  });
  legendItems.innerHTML = sorted.map(([label, vis]) =>
    `<div class="freq-legend-item">
       <svg class="freq-legend-line" viewBox="0 0 32 8" xmlns="http://www.w3.org/2000/svg">
         <line x1="2" y1="4" x2="30" y2="4"
           stroke="var(--c-accent)" stroke-width="${Math.min(vis.width, 3)}"
           stroke-dasharray="${vis.lineStyle === 'dashed' ? '6,3' : vis.lineStyle === 'dotted' ? '2,3' : 'none'}"
           stroke-opacity="${vis.opacity}" stroke-linecap="round"/>
       </svg>
       <span>${esc(label)}</span>
     </div>`
  ).join('');
  document.getElementById('freq-legend').classList.remove('hidden');
  requestAnimationFrame(() => stackLegends());
}

function clearFrequencyVis() {
  if (!networkChart) return;
  networkChart.edges().forEach(edge => {
    edge.style({ width: 2, 'line-style': 'solid', opacity: 0.7 });
  });
  document.getElementById('freq-legend').classList.add('hidden');
}

document.getElementById('btn-color-by-org').addEventListener('click', () => {
  colorByOrg = !colorByOrg;
  document.getElementById('btn-color-by-org').classList.toggle('active', colorByOrg);
  if (colorByOrg) applyOrgColors(); else clearOrgColors();
  stackLegends();
});

document.getElementById('btn-freq-vis').addEventListener('click', () => {
  frequencyVisMode = !frequencyVisMode;
  document.getElementById('btn-freq-vis').classList.toggle('active', frequencyVisMode);
  if (frequencyVisMode) applyFrequencyVis(); else clearFrequencyVis();
  stackLegends();
});

document.getElementById('btn-toggle-hierarchy').addEventListener('click', () => {
  orgHierarchyMode = !orgHierarchyMode;
  document.getElementById('btn-toggle-hierarchy').classList.toggle('active', orgHierarchyMode);
  document.getElementById('hier-legend').classList.toggle('hidden', !orgHierarchyMode);
  renderNetwork(filteredData);
  if (orgHierarchyMode) requestAnimationFrame(() => stackLegends());
});

document.getElementById('btn-fullscreen').addEventListener('click', () => {
  document.getElementById('panel-network').classList.toggle('fullscreen');
  setTimeout(() => { if (networkChart) { networkChart.resize(); networkChart.fit(); } }, 100);
});

// ── LocalStorage ──────────────────────────────────────────────────────────────
document.getElementById('save-local-btn').addEventListener('click', () => {
  try {
    localStorage.setItem(LS_KEY, JSON.stringify(allData));
    setStatus(`${allData.length} Einträge gespeichert.`, 'success');
  } catch {
    setStatus('Speichern fehlgeschlagen – Browser-Speicher voll.', 'error');
  }
});

document.getElementById('load-local-btn').addEventListener('click', () => {
  const saved = localStorage.getItem(LS_KEY);
  if (!saved) { setStatus('Keine gespeicherten Daten gefunden.', 'error'); return; }
  try {
    allData = JSON.parse(saved);
    buildSidebarFilters();
    restoreFilters();
    applyFilters();
    showAnalyseBriefing();
    setStatus(`${allData.length} Einträge geladen.`, 'success');
  } catch (e) {
    setStatus('Fehler beim Laden der Daten: Speicher beschädigt.', 'error');
  }
});

// ── CSV Export ────────────────────────────────────────────────────────────────
document.getElementById('export-csv-btn').addEventListener('click', () => {
  if (!allData.length) { setStatus('Keine Daten zum Exportieren.', 'error'); return; }
  const filtersActive = filteredData.length < allData.length;
  const exportData = filtersActive ? filteredData : allData;
  const blob = new Blob([toCSV(exportData)], { type: 'text/csv;charset=utf-8;' });
  const a    = document.createElement('a');
  a.href     = URL.createObjectURL(blob);
  a.download = `datengraf_${new Date().toISOString().slice(0,10)}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
  if (filtersActive) setStatus(`${exportData.length} gefilterte Einträge exportiert (${allData.length - exportData.length} ausgeblendet).`, 'success');
});

// ── Sample Data ───────────────────────────────────────────────────────────────
const EXAMPLES = {
  wirtschaft: {
    sector: 'Wirtschaft',
    sectorClass: 'sample-card-sector--wirtschaft',
    title: 'Globex Handels GmbH',
    subtitle: 'E-Commerce-Händler · ~180 MA · 28 Datenflüsse',
    file: 'data/sample-wirtschaft.csv',
    context: 'Ein mittelständischer Händler mit hybridem Online-/Stationärgeschäft. Alle Systeme sind über eine zentrale Warenwirtschaft verbunden – die aber historisch gewachsen ist und zunehmend zum Engpass wird. Marketing und Logistik haben sich weitgehend entkoppelt, obwohl ihre Planung voneinander abhängt.',
    findings: [
      { icon: 'fa-arrows-to-dot', label: 'Zentraler Hub',   text: 'Warenwirtschaft hat den höchsten Degree-Wert – kritischer Single Point of Failure mit 9 Verbindungen.' },
      { icon: 'fa-scissors',      label: 'Datensilo',        text: 'Marketing und Logistik sind nicht direkt verbunden – Kampagnenplanung und Lieferzeiten werden nie abgeglichen.' },
      { icon: 'fa-route',         label: 'Lange Kette',      text: 'Online-Bestellung → Warenwirtschaft → Logistik → Retouren → Buchhaltung: 4 Hops, zwei davon manuell.' },
    ]
  },
  zivilgesellschaft: {
    sector: 'Zivilgesellschaft',
    sectorClass: 'sample-card-sector--zivi',
    title: 'Nachbarschaftshilfe e.V.',
    subtitle: 'Wohlfahrtsverband · 6 Gliederungen · 30 Datenflüsse',
    file: 'data/sample-zivilgesellschaft.csv',
    context: 'Ein bundesweit aktiver Wohlfahrtsverband mit Bundesverband, zwei Regionalstellen und drei Ortsgruppen. Datenflüsse sind historisch über E-Mails und Excel gewachsen – ohne einheitliche Struktur. Spendenverwaltung und Programmabteilungen arbeiten vollständig aneinander vorbei.',
    findings: [
      { icon: 'fa-spider',        label: 'Spinnennetz',      text: 'Hohe Kantendichte rund um die Koordinierungsstelle – viele Verbindungen, keine klare Eigentümerschaft.' },
      { icon: 'fa-circle-xmark',  label: 'Isolation',        text: 'Spendenverwaltung und Sozialdienst sind kaum verbunden – Förderberichte können nicht mit Wirkungsdaten belegt werden.' },
      { icon: 'fa-route',         label: 'Langer Pfad',      text: 'Ehrenamtsstunden → Regionalstelle → Bundesverband → Fördermittelmanagement: 3 manuelle Hops bis zum Verwendungsnachweis.' },
    ]
  },
  wissenschaft: {
    sector: 'Wissenschaft',
    sectorClass: 'sample-card-sector--wissenschaft',
    title: 'Institut für Klimaforschung',
    subtitle: 'Forschungsinstitut · 3 Gruppen · 27 Datenflüsse',
    file: 'data/sample-wissenschaft.csv',
    context: 'Ein öffentlich gefördertes Forschungsinstitut mit drei Forschungsgruppen, zentralem Datenmanagement und Drittmittelverwaltung. Jede Gruppe arbeitet in eigenen Datensilos – obwohl alle drei auf denselben Messdaten aufbauen. Alle Außenkommunikation läuft zwingend durch die Drittmittelverwaltung.',
    findings: [
      { icon: 'fa-filter',        label: 'Engpass Verwaltung', text: 'Drittmittelverwaltung liegt auf jedem Pfad zum Fördergeber – höchste Betweenness, aber rein administrativ.' },
      { icon: 'fa-scissors',      label: 'Parallelarbeit',     text: 'Alle drei Forschungsgruppen bereiten dieselben Rohdaten separat auf – kein Datenfluss zwischen ihnen.' },
      { icon: 'fa-hand-paper',    label: 'Blocker-Knoten',     text: 'Ethikkommission hat Betweenness-Wert trotz nur 2 Verbindungen: Forschung wartet auf Votum, bevor sie starten kann.' },
    ]
  },
  medien: {
    sector: 'Medien',
    sectorClass: 'sample-card-sector--medien',
    title: 'Tagesblatt Regional GmbH',
    subtitle: 'Regionalredaktion · digital & print · 28 Datenflüsse',
    file: 'data/sample-medien.csv',
    context: 'Eine Regionalzeitung im Transformationsprozess: Print und Digital laufen parallel, das CMS ist der zentrale Hub. Reichweiten- und Leserdaten werden erhoben, aber nie zur Redaktionsplanung genutzt. Zwischen Vertrieb und Redaktion gibt es keine Verbindung auf Inhaltsebene.',
    findings: [
      { icon: 'fa-arrows-to-dot', label: 'Hub CMS',            text: 'Das CMS bündelt alle Inhalte – aber als reiner Durchlaufknoten ohne Rückkopplung an die Redaktion.' },
      { icon: 'fa-circle-xmark',  label: 'Fehlende Schleife',  text: 'Social-Media-Daten und Leserzahlen fließen nicht in die Themenplanung zurück – Redaktion arbeitet ohne Feedback-Loop.' },
      { icon: 'fa-box-archive',   label: 'Archiv als Sackgasse', text: 'Das Archiv empfängt alles, sendet aber nur auf manuelle Anfrage – automatische Kontextualisierung fehlt.' },
    ]
  },
  verwaltung: {
    sector: 'Verwaltung',
    sectorClass: 'sample-card-sector--verwaltung',
    title: 'Stadtverwaltung Musterstadt',
    subtitle: 'Kommunalverwaltung · ~50.000 EW · 28 Datenflüsse',
    file: 'data/sample-verwaltung.csv',
    context: 'Stadtverwaltung einer Mittelstadt mit 12 Ämtern. Fast alle Informationsflüsse laufen hierarchisch zum Bürgermeisterbüro – aber nie zurück. Ämter kommunizieren kaum lateral miteinander, obwohl viele Fälle mehrere Stellen gleichzeitig betreffen.',
    findings: [
      { icon: 'fa-star',          label: 'Sterntopologie',   text: 'Bürgermeisterbüro hat In-Degree 8, Out-Degree 0 – reiner Empfänger, keine Rückkopplung von Entscheidungen.' },
      { icon: 'fa-circle-xmark',  label: 'Fehlende Brücke',  text: 'Sozialamt und Jugendamt tauschen keine Daten aus – obwohl beide mit denselben Familien arbeiten.' },
      { icon: 'fa-user-shield',   label: 'Passive Rolle',    text: 'IT- und Datenschutzbeauftragte erscheinen nur als Empfänger von Meldungen – ohne ausgehende Empfehlungen.' },
    ]
  }
};

// Gibt das Promise zurück, damit der Rundgang auf die Daten warten kann.
function loadExample(key) {
  const ex = EXAMPLES[key];
  if (!ex) return Promise.resolve();
  setStatus('Lade Beispieldaten…', 'loading');
  document.querySelectorAll('.sample-card').forEach(c =>
    c.classList.toggle('active', c.dataset.sample === key)
  );
  return fetch(ex.file)
    .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.text(); })
    .then(text => {
      if (!text) { setStatus('Beispieldaten leer.', 'error'); return; }
      allData = parseCSV(text);
      buildSidebarFilters();
      restoreFilters();
      applyFilters();
      showAnalyseBriefing();
      setStatus(`${allData.length} Datenflüsse geladen.`, 'success');
      showExampleInfo(ex);
      switchTab('list');
    })
    .catch(e => setStatus(`Fehler beim Laden: ${e.message}`, 'error'));
}

function showExampleInfo(ex) {
  const panel = document.getElementById('example-info');
  document.getElementById('example-info-sector').textContent    = ex.sector;
  document.getElementById('example-info-sector').className      = 'example-info-sector ' + ex.sectorClass;
  document.getElementById('example-info-title').textContent     = ex.title;
  document.getElementById('example-info-subtitle').textContent  = ex.subtitle;
  document.getElementById('example-info-context').textContent   = ex.context;
  document.getElementById('example-info-findings').innerHTML    = ex.findings.map(f => `
    <div class="example-finding">
      <div class="example-finding-icon"><i class="fas ${esc(f.icon)}"></i></div>
      <div class="example-finding-body">
        <strong>${esc(f.label)}</strong>
        <span>${esc(f.text)}</span>
      </div>
    </div>`).join('');
  panel.classList.remove('hidden');
}

document.querySelectorAll('.sample-card').forEach(card => {
  card.addEventListener('click', () => loadExample(card.dataset.sample));
});

// ── Template Download ─────────────────────────────────────────────────────────
document.getElementById('btn-download-template').addEventListener('click', () => {
  fetch('data/template.csv')
    .then(r => r.blob())
    .then(blob => {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'datengraf-vorlage.csv';
      a.click();
      URL.revokeObjectURL(a.href);
    })
    .catch(() => {
      // Fallback: direkt navigieren
      const a = document.createElement('a');
      a.href = 'data/template.csv';
      a.download = 'datengraf-vorlage.csv';
      a.click();
    });
});

// ── Hero Section ───────────────────────────────────────────────────────────────
document.getElementById('hero-wizard-btn').addEventListener('click', () => openWizard());
document.getElementById('hero-sample-btn').addEventListener('click', () => {
  if (!importBody.classList.contains('open')) {
    importBody.classList.add('open');
    importToggle.classList.add('open');
    importLabel.textContent = '▲ schließen';
  }
  document.querySelector('.sample-selector')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
});

// ── Page Navigation ────────────────────────────────────────────────────────────
document.getElementById('topbar-brand-link').addEventListener('click', () => location.reload());

// ── Theory Modal ──────────────────────────────────────────────────────────────

// ── PDF-Bericht ───────────────────────────────────────────────────────────────
function buildReportHTML(networkImgUri) {
  const data = filteredData.length ? filteredData : allData;
  const isFiltered = filteredData.length !== allData.length && allData.length > 0;
  const e = s => (s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  // Briefing section — reuse cached results from showAnalyseBriefing() if available
  const briefingFindings = lastBriefing ? lastBriefing.findings : runAnalysis(allData);
  const { score, categories, gaps } = lastBriefing ? lastBriefing.vs : calcVollstaendigkeit(allData);
  const sevColor = { high: '#c0392b', medium: '#d4820a', low: '#2e9e60' };
  const sevLabel = { high: 'Hoch', medium: 'Mittel', low: 'Niedrig' };
  const findingsHTML = briefingFindings.map(f => `
    <tr>
      <td><span style="color:${sevColor[f.severity] || '#420093'};font-weight:700;">${e(sevLabel[f.severity] || f.severity)}</span></td>
      <td><strong>${e(f.title)}</strong><br><span style="color:#7a7591;">${e(f.text)}</span></td>
    </tr>`).join('') || '<tr><td colspan="2" style="color:#7a7591;">Keine Befunde.</td></tr>';

  const scoreBarWidth = score;
  const scoreColor = score >= 75 ? '#2e9e60' : score >= 50 ? '#d4820a' : '#c0392b';
  const categoriesHTML = categories.map(c => `
    <tr>
      <td>${e(c.label)}</td>
      <td style="width:120px;"><div style="background:#ede9f8;border-radius:4px;height:8px;"><div style="background:${c.pct >= 75 ? '#2e9e60' : c.pct >= 50 ? '#d4820a' : '#c0392b'};width:${c.pct}%;height:8px;border-radius:4px;"></div></div></td>
      <td class="num">${c.pct}%</td>
      <td class="num" style="color:#7a7591;">${c.missing > 0 ? c.missing + ' von ' + c.total + ' fehlend' : '✓'}</td>
    </tr>`).join('');

  const nodes = new Set([...data.map(r => r.Quelle), ...data.map(r => r.Ziel)].filter(Boolean));
  const dsgvoCount = data.filter(r => r.Schutzbedarf === 'DSGVO-relevant').length;
  const orgs = new Set([...data.map(r => r.QuelleOrganisation), ...data.map(r => r.ZielOrganisation)].filter(Boolean));

  const deg = {};
  data.forEach(r => {
    if (r.Quelle) { if (!deg[r.Quelle]) deg[r.Quelle] = { out: 0, inn: 0 }; deg[r.Quelle].out++; }
    if (r.Ziel)   { if (!deg[r.Ziel])   deg[r.Ziel]   = { out: 0, inn: 0 }; deg[r.Ziel].inn++; }
  });
  const topNodes = Object.entries(deg)
    .sort((a, b) => (b[1].out + b[1].inn) - (a[1].out + a[1].inn))
    .slice(0, 10);

  const date = new Date().toLocaleDateString('de-DE', { day: '2-digit', month: 'long', year: 'numeric' });

  const schutzBadge = v => {
    const safe = e(v);
    if (v === 'DSGVO-relevant') return `<span class="badge badge-dsgvo">${safe}</span>`;
    if (v === 'Intern')         return `<span class="badge badge-intern">${safe}</span>`;
    if (v === 'Öffentlich')     return `<span class="badge badge-public">${safe}</span>`;
    return safe;
  };

  return `<!DOCTYPE html><html lang="de"><head>
<meta charset="UTF-8">
<title>DatenGraf – Bericht</title>
<style>
* { box-sizing: border-box; margin: 0; padding: 0; }
body { font-family: 'Helvetica Neue', Arial, sans-serif; color: #1e1b2e; padding: 40px; font-size: 12px; line-height: 1.5; }
h1 { font-size: 22px; color: #420093; font-weight: 800; letter-spacing: -0.5px; }
.meta { color: #7a7591; font-size: 12px; margin: 4px 0 28px; }
.section-title { font-size: 10px; text-transform: uppercase; letter-spacing: 0.1em; color: #7a7591; font-weight: 700; margin: 28px 0 12px; border-bottom: 2px solid #ede9f8; padding-bottom: 5px; }
.stats-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 12px; }
.stat-box { background: #f5f3fb; border-radius: 8px; padding: 14px 12px; text-align: center; }
.stat-value { font-size: 26px; font-weight: 800; color: #420093; }
.stat-label { font-size: 10px; color: #7a7591; margin-top: 2px; text-transform: uppercase; letter-spacing: 0.05em; }
img.net { max-width: 100%; border-radius: 8px; border: 1px solid #e0dce8; display: block; }
table { width: 100%; border-collapse: collapse; font-size: 11px; margin-top: 4px; }
th { background: #420093; color: #fff; padding: 7px 10px; text-align: left; font-weight: 600; white-space: nowrap; }
td { padding: 6px 10px; border-bottom: 1px solid #ede9f8; vertical-align: middle; }
tr:nth-child(even) td { background: #f8f6fc; }
.num { text-align: center; }
.bold { font-weight: 700; }
.badge { display: inline-block; padding: 2px 7px; border-radius: 10px; font-size: 10px; font-weight: 600; }
.badge-dsgvo  { background: #fde8e8; color: #c0392b; }
.badge-intern { background: #fef3e2; color: #d4820a; }
.badge-public { background: #e8f8ee; color: #2e9e60; }
.filter-note { font-size: 11px; color: #7a7591; font-style: italic; margin-top: 8px; }
.score-wrap { display: flex; align-items: center; gap: 12px; margin: 8px 0; }
.score-num { font-size: 28px; font-weight: 800; color: #420093; min-width: 48px; }
.score-bar-bg { flex: 1; background: #ede9f8; border-radius: 6px; height: 12px; }
.score-bar-fill { height: 12px; border-radius: 6px; transition: width 0.3s; }
@media print { @page { margin: 15mm 18mm; size: A4; } body { padding: 0; } }
</style></head><body>
<h1>DatenGraf – Datenfluss-Bericht</h1>
<div class="meta">Erstellt am ${date}${isFiltered ? ' &nbsp;·&nbsp; Gefilterter Datensatz' : ''}</div>

<div class="section-title">Übersicht</div>
<div class="stats-grid">
  <div class="stat-box"><div class="stat-value">${data.length}</div><div class="stat-label">Datenflüsse</div></div>
  <div class="stat-box"><div class="stat-value">${nodes.size}</div><div class="stat-label">Knoten</div></div>
  <div class="stat-box"><div class="stat-value">${dsgvoCount}</div><div class="stat-label">DSGVO-relevant</div></div>
  <div class="stat-box"><div class="stat-value">${orgs.size || '—'}</div><div class="stat-label">Organisationen</div></div>
</div>
${isFiltered ? '<p class="filter-note">* Es sind Filter aktiv – der Bericht zeigt nur den gefilterten Datensatz.</p>' : ''}

${networkImgUri ? `
<div class="section-title">Netzwerkkarte</div>
<img class="net" src="${networkImgUri}" alt="Netzwerkkarte">
` : ''}

<div class="section-title">Analyse-Briefing – Vollständigkeit</div>
<div class="score-wrap">
  <div class="score-num">${score}%</div>
  <div class="score-bar-bg"><div class="score-bar-fill" style="background:${scoreColor};width:${scoreBarWidth}%;"></div></div>
</div>
<table>
  <thead><tr><th>Kategorie</th><th>Abdeckung</th><th class="num">%</th><th class="num">Status</th></tr></thead>
  <tbody>${categoriesHTML}</tbody>
</table>
${gaps.length > 0 ? `<p class="filter-note" style="margin-top:8px;">Lücken: ${e(gaps.map(g => g.label).join(', '))}</p>` : ''}

<div class="section-title">Analyse-Briefing – Befunde</div>
<table>
  <thead><tr><th style="width:80px;">Priorität</th><th>Befund</th></tr></thead>
  <tbody>${findingsHTML}</tbody>
</table>
${isFiltered ? '<p class="filter-note">* Befunde basieren auf dem vollständigen Datensatz (nicht auf dem gefilterten).</p>' : ''}

<div class="section-title">Top-Knoten nach Vernetzungsgrad</div>
<table>
  <thead><tr><th>#</th><th>Knoten</th><th class="num">Ausgehend</th><th class="num">Eingehend</th><th class="num">Gesamt</th></tr></thead>
  <tbody>${topNodes.map(([name, d], i) => `
    <tr><td>${i + 1}</td><td>${e(name)}</td><td class="num">${d.out}</td><td class="num">${d.inn}</td><td class="num bold">${d.out + d.inn}</td></tr>`).join('')}
  </tbody>
</table>

<div class="section-title">Alle Datenflüsse (${data.length})</div>
<table>
  <thead><tr><th>Quelle</th><th>Ziel</th><th>Beziehung</th><th>Datentyp</th><th>Häufigkeit</th><th>Format</th><th>Schutzbedarf</th><th>Ansprechpartner</th></tr></thead>
  <tbody>${data.map(r => `
    <tr><td>${e(r.Quelle)}</td><td>${e(r.Ziel)}</td><td>${e(r.Beziehung)}</td><td>${e(r.Datentyp)}</td><td>${e(r.Häufigkeit)}</td><td>${e(r.Format)}</td><td>${schutzBadge(r.Schutzbedarf)}</td><td>${e(r.Ansprechpartner)}</td></tr>`).join('')}
  </tbody>
</table>
</body></html>`;
}

document.getElementById('pdf-report-btn').addEventListener('click', () => {
  if (!allData.length) { setStatus('Keine Daten für Bericht.', 'error'); return; }
  const openReport = uri => {
    const win = window.open('', '_blank');
    if (!win) { setStatus('Popup blockiert – bitte Popup-Blocker deaktivieren.', 'error'); return; }
    win.document.write(buildReportHTML(uri));
    win.document.close();
    if (win.document.readyState === 'complete') {
      setTimeout(() => win.print(), 300);
    } else {
      win.addEventListener('load', () => setTimeout(() => win.print(), 300));
    }
  };
  if (networkChart) {
    const uri = networkChart.png({ output: 'base64uri', full: true, scale: 2, bg: '#f0edf8' });
    openReport(typeof uri === 'string' ? uri : null);
  } else {
    openReport(null);
  }
});

// ── Share Link ────────────────────────────────────────────────────────────────
document.getElementById('share-link-btn').addEventListener('click', () => {
  if (!allData.length) { setStatus('Keine Daten zum Teilen.', 'error'); return; }
  if (typeof LZString === 'undefined') {
    setStatus('Link-Funktion nicht verfügbar (Bibliothek blockiert) – bitte CSV-Export nutzen.', 'error');
    return;
  }
  const compressed = LZString.compressToEncodedURIComponent(JSON.stringify(allData));
  const url = `${location.origin}${location.pathname}#share=${compressed}`;
  if (url.length > 15000) {
    setStatus('Datensatz zu groß für einen Link – bitte CSV-Export verwenden.', 'error');
    return;
  }
  navigator.clipboard.writeText(url)
    .then(() => setStatus('Link kopiert! Einfach weiterschicken.', 'success'))
    .catch(() => { prompt('Link kopieren:', url); });
});

function loadFromShareHash() {
  const hash = location.hash;
  if (!hash.startsWith('#share=')) return;
  try {
    const json = LZString.decompressFromEncodedURIComponent(hash.slice(7));
    if (!json) { setStatus('Link-Daten konnten nicht geladen werden.', 'error'); return; }
    const data = JSON.parse(json);
    if (!Array.isArray(data) || !data.length) return;
    allData = data;
    buildSidebarFilters();
    restoreFilters();
    applyFilters();
    showAnalyseBriefing();
    switchTab('list');
    setStatus(`${data.length} Datenflüsse aus geteiltem Link geladen.`, 'success');
    history.replaceState(null, '', location.pathname);
  } catch {
    setStatus('Link-Daten konnten nicht geladen werden.', 'error');
  }
}

function renderSnapshotList() {
  const listEl      = document.getElementById('snapshot-list');
  const snaps       = listSnapshots();
  const baselineKey = localStorage.getItem(LS_BASELINE_KEY);

  if (!snaps.length) {
    listEl.innerHTML = '<p class="snapshot-empty">Noch keine Snapshots gespeichert.</p>';
    return;
  }

  listEl.innerHTML = snaps.map((s, i) => {
    const isBase = s.key === baselineKey;
    return `
    <div class="snapshot-item">
      <div class="snapshot-meta">
        <span class="snapshot-name">${esc(s.name)}</span>
        <span class="snapshot-age">
          ${s.savedAt ? `${esc(formatSnapAge(s.savedAt))} · ` : ''}${s.data.length} Einträge${isBase ? ' · <span class="snapshot-baseline-badge">Vergleichsbasis</span>' : ''}
        </span>
      </div>
      <div class="snapshot-item-actions">
        <button class="btn btn-secondary btn-sm${isBase ? ' snapshot-baseline-active' : ''}" data-snap-base="${i}" title="${isBase ? 'Vergleichsbasis entfernen' : 'Als Vergleichsbasis setzen'}">${isBase ? '✓ Basis' : 'Als Basis'}</button>
        <button class="btn btn-primary btn-sm" data-snap-idx="${i}">Laden</button>
        <button class="btn btn-secondary btn-sm" data-snap-del="${esc(s.key)}">✕</button>
      </div>
    </div>`;
  }).join('');

  const snapArr = snaps;

  listEl.querySelectorAll('[data-snap-base]').forEach(btn => {
    btn.addEventListener('click', () => {
      const s = snapArr[parseInt(btn.dataset.snapBase)];
      if (!s) return;
      if (localStorage.getItem(LS_BASELINE_KEY) === s.key) {
        localStorage.removeItem(LS_BASELINE_KEY);
      } else {
        localStorage.setItem(LS_BASELINE_KEY, s.key);
      }
      renderSnapshotList();
    });
  });

  listEl.querySelectorAll('[data-snap-idx]').forEach(btn => {
    btn.addEventListener('click', () => {
      const s = snapArr[parseInt(btn.dataset.snapIdx)];
      if (!s) return;
      allData = s.data;
      buildSidebarFilters();
      restoreFilters();
      applyFilters();
      showAnalyseBriefing();
      switchTab('list');
      setStatus(`Snapshot „${s.name}" geladen (${allData.length} Einträge).`, 'success');
      closeSnapshotModal();
    });
  });

  listEl.querySelectorAll('[data-snap-del]').forEach(btn => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.snapDel;
      if (localStorage.getItem(LS_BASELINE_KEY) === key) localStorage.removeItem(LS_BASELINE_KEY);
      localStorage.removeItem(key);
      renderSnapshotList();
    });
  });
}

function openSnapshotModal() {
  renderSnapshotList();
  document.getElementById('snapshot-backdrop').classList.remove('hidden');
}

function closeSnapshotModal() {
  document.getElementById('snapshot-backdrop').classList.add('hidden');
  document.getElementById('snapshot-name-input').value = '';
}

document.getElementById('snapshot-save-btn').addEventListener('click', () => {
  const name = document.getElementById('snapshot-name-input').value.trim();
  if (!name) { document.getElementById('snapshot-name-input').focus(); return; }
  if (!allData.length) { setStatus('Keine Daten zum Speichern.', 'error'); return; }
  try {
    localStorage.setItem(LS_SNAP_PREFIX + name, JSON.stringify({ data: allData, savedAt: Date.now(), name }));
    setStatus(`Snapshot „${name}" gespeichert (${allData.length} Einträge).`, 'success');
  } catch {
    setStatus('Snapshot-Speichern fehlgeschlagen – Browser-Speicher voll.', 'error');
    return;
  }
  document.getElementById('snapshot-name-input').value = '';
  renderSnapshotList();
});

document.getElementById('open-snapshots-btn').addEventListener('click', openSnapshotModal);
document.getElementById('snapshot-close-btn').addEventListener('click', closeSnapshotModal);
document.getElementById('snapshot-backdrop').addEventListener('click', e => { if (e.target === e.currentTarget) closeSnapshotModal(); });

// ── Settings ──────────────────────────────────────────────────────────────────
function updateKeyStatus(forceError) {
  const status = document.getElementById('settings-key-status');
  if (!status) return;
  const hasKey = !!localStorage.getItem(LS_API_KEY);
  if (forceError === 'error') {
    status.textContent = 'Ungültiger API-Key – bitte prüfen.';
    status.className = 'settings-key-status key-error';
  } else if (hasKey) {
    status.textContent = 'API-Key gespeichert — Claude-Analyse aktiv.';
    status.className = 'settings-key-status has-key';
  } else {
    status.textContent = 'Kein API-Key gesetzt — Template-Narrativ aktiv.';
    status.className = 'settings-key-status no-key';
  }
}

function openSettingsModal() {
  const input = document.getElementById('settings-api-key');
  input.value = localStorage.getItem(LS_API_KEY) ? '(gesetzt – zum Ändern neu eingeben)' : '';
  updateKeyStatus();
  document.getElementById('settings-backdrop').classList.remove('hidden');
}

function closeSettingsModal() {
  document.getElementById('settings-backdrop').classList.add('hidden');
}


// ── Theme-Toggle (Hell/Dunkel) ──────────────────────────────────
const LS_THEME_KEY = 'datengraf_theme';
function applyThemeIcon(theme) {
  const icon = document.querySelector('#theme-toggle-btn i');
  if (icon) icon.className = theme === 'dark' ? 'fas fa-sun' : 'fas fa-moon';
}
function toggleTheme() {
  const current = document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
  const next = current === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  try { localStorage.setItem(LS_THEME_KEY, next); } catch (e) {}
  applyThemeIcon(next);
  // Cytoscape-Styles leben ausserhalb von CSS – neu anwenden, sonst bleiben alte Farben stehen.
  if (networkChart) {
    networkChart.style(buildCyStyle()).update();
    if (colorByOrg) applyOrgColors();
    if (frequencyVisMode) applyFrequencyVis();
    if (!edgeLabelsVisible) networkChart.edges().style({ label: '' });
  }
}

// ── Fokus-Management für Modals ─────────────────────────────────
// Beobachtet die .hidden-Klasse, damit es unabhängig davon greift,
// welche Stelle ein Modal öffnet oder schließt (inkl. Escape).
const MODAL_BACKDROP_IDS = ['wizard-backdrop', 'snapshot-backdrop', 'settings-backdrop', 'tour-backdrop'];
const FOCUSABLE_SELECTOR = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';
let focusBeforeModal = null;

function focusablesIn(el) {
  return [...el.querySelectorAll(FOCUSABLE_SELECTOR)].filter(n => n.getClientRects().length > 0);
}

function openModalBackdrops() {
  return MODAL_BACKDROP_IDS
    .map(id => document.getElementById(id))
    .filter(el => el && !el.classList.contains('hidden'));
}

MODAL_BACKDROP_IDS.forEach(id => {
  const backdrop = document.getElementById(id);
  if (!backdrop) return;
  new MutationObserver(() => {
    const isOpen = !backdrop.classList.contains('hidden');
    if (isOpen && !backdrop.dataset.focusArmed) {
      backdrop.dataset.focusArmed = '1';
      focusBeforeModal = document.activeElement;
      const items = focusablesIn(backdrop);
      if (items.length) items[0].focus();
    } else if (!isOpen && backdrop.dataset.focusArmed) {
      delete backdrop.dataset.focusArmed;
      if (focusBeforeModal && document.contains(focusBeforeModal)) focusBeforeModal.focus();
      focusBeforeModal = null;
    }
  }).observe(backdrop, { attributes: true, attributeFilter: ['class'] });
});

// Tab hält den Fokus im obersten offenen Modal
document.addEventListener('keydown', e => {
  if (e.key !== 'Tab') return;
  const open = openModalBackdrops();
  if (!open.length) return;
  const modal = open[open.length - 1];
  const items = focusablesIn(modal);
  if (!items.length) return;
  const first = items[0], last = items[items.length - 1];
  const outside = !modal.contains(document.activeElement);
  if (e.shiftKey && (outside || document.activeElement === first)) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && (outside || document.activeElement === last)) {
    e.preventDefault();
    first.focus();
  }
});

document.getElementById('network-a11y-to-list')?.addEventListener('click', () => switchTab('list'));
applyThemeIcon(document.documentElement.getAttribute('data-theme'));
document.getElementById('theme-toggle-btn').addEventListener('click', toggleTheme);

document.getElementById('rel-legend').addEventListener('click', e => {
  const item = e.target.closest('.rel-legend-item');
  if (item) applyRelFilter(item.dataset.rel);
});

document.getElementById('network-node-search').addEventListener('input', e => {
  applyNodeSearch(e.target.value.trim());
});

document.getElementById('settings-btn').addEventListener('click', () => { openSettingsModal(); });
document.getElementById('mobile-settings-btn').addEventListener('click', () => {
  mobileNav.classList.add('hidden');
  openSettingsModal();
});
document.getElementById('settings-close-btn').addEventListener('click', closeSettingsModal);
document.getElementById('settings-backdrop').addEventListener('click', e => { if (e.target === e.currentTarget) closeSettingsModal(); });

document.getElementById('settings-save-key-btn').addEventListener('click', () => {
  const val = document.getElementById('settings-api-key').value.trim();
  if (!val || val.startsWith('(gesetzt')) return;
  if (!val.startsWith('sk-ant-')) {
    updateKeyStatus('error');
    return;
  }
  localStorage.setItem(LS_API_KEY, val);
  document.getElementById('settings-api-key').value = '(gesetzt – zum Ändern neu eingeben)';
  updateKeyStatus();
  setStatus('API-Key gespeichert. KI-Analyse wird beim nächsten Datenladen aktiv.', 'success');
});

document.getElementById('settings-api-key').addEventListener('keydown', e => {
  if (e.key === 'Enter') document.getElementById('settings-save-key-btn').click();
});

document.addEventListener('keydown', e => {
  const anyModalOpen = MODAL_BACKDROP_IDS
    .some(id => !document.getElementById(id).classList.contains('hidden'));

  if (e.key === 'Escape') {
    const pairs = [
      ['tour-backdrop',     endTour],
      ['wizard-backdrop',   closeWizard],
      ['snapshot-backdrop', closeSnapshotModal],
      ['settings-backdrop', closeSettingsModal],
    ];
    for (const [id, fn] of pairs) {
      if (!document.getElementById(id).classList.contains('hidden')) { fn(); break; }
    }
    return;
  }

  if (anyModalOpen || e.target.matches('input,textarea,select')) return;

  if (e.key === 'z' && (e.ctrlKey || e.metaKey) && !e.shiftKey) {
    e.preventDefault();
    performUndo();
  }
  if (e.key === 'n' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    openWizard();
  }
  if (e.key === 'f' && (e.ctrlKey || e.metaKey)) {
    const search = document.getElementById('network-node-search');
    if (document.getElementById('panel-network').classList.contains('active')) {
      e.preventDefault();
      search.focus();
      search.select();
    }
  }
});

document.getElementById('btn-edge-labels').addEventListener('click', () => {
  edgeLabelsVisible = !edgeLabelsVisible;
  applyEdgeLabelToggle();
  document.getElementById('btn-edge-labels').classList.toggle('active', !edgeLabelsVisible);
  document.getElementById('btn-edge-labels').title = edgeLabelsVisible ? 'Kantenbeschriftung ausblenden' : 'Kantenbeschriftung einblenden';
});

// ── Geführter Rundgang ────────────────────────────────────────────────────────
// Führt Schritt für Schritt durch alle Bereiche der Seite. Ohne Bibliothek:
// Ein Spotlight (Ausschnitt mit großem box-shadow) liegt über dem Zielelement,
// daneben die Erklärkarte. Schritte mit `needsData` brauchen einen Datensatz –
// fehlt er, lädt der Rundgang ein Beispiel. Eigene Daten werden nie ersetzt.
//
// `target` ist eine Liste von Alternativen: Die erste mit sichtbaren Treffern
// gewinnt (z. B. Desktop-Button, sonst Mobile-Menü). Ein Selektor darf mehrere
// Elemente treffen; das Spotlight umschließt dann alle.
const LS_TOUR_KEY = 'datengraf_tour_seen';
const TOUR_SAMPLE = 'verwaltung';

const TOUR_STEPS = [
  {
    title: 'Willkommen beim DatenGraf',
    target: null,
    body: () => `
      <p>Der DatenGraf macht sichtbar, welche Daten in deiner Organisation von wem zu wem fließen –
      und findet darin Flaschenhälse, Datensilos und Lücken beim Datenschutz.</p>
      <p>Dieser Rundgang zeigt dir in rund zwei Minuten alle Bereiche. Mit den Pfeiltasten blätterst du,
      <kbd>Esc</kbd> beendet ihn jederzeit.</p>
      <p class="tour-note"><i class="fas fa-lock"></i> Alles läuft in deinem Browser – dein Datensatz wird an keinen Server übertragen.</p>`
  },
  {
    title: 'Datenflüsse erfassen',
    target: ['#hero-wizard-btn', '#open-wizard-btn'],
    body: () => `
      <p>Ein Datenfluss besteht aus drei Angaben: <strong>Quelle</strong>, <strong>Beziehung</strong> und
      <strong>Ziel</strong> – etwa „Personalamt übergibt Gehaltsdaten an Kämmerei“.</p>
      <p>Der Assistent fragt sie Schritt für Schritt ab, dazu optional Schutzbedarf, Häufigkeit und Ansprechperson.
      Tastenkürzel: <kbd>Strg</kbd>+<kbd>N</kbd>.</p>`
  },
  {
    title: 'Vorhandene Listen importieren',
    target: ['.import-panel-header, .import-method-tabs, .import-section.active, #btn-download-template'],
    before: () => { tourOpenImport(); },
    body: () => `
      <p>Gibt es schon eine Tabelle, füge sie als Text ein, lade eine Datei hoch oder gib eine Adresse an.
      Komma und Semikolon (wie aus Excel) werden automatisch erkannt.</p>
      <p>Vor dem Import prüft der DatenGraf uneinheitliche Schreibweisen – „Kämmerei“ und „Kaemmerei“ würden sonst
      zu zwei Akteuren. Die Vorlage enthält alle Spalten.</p>`
  },
  {
    title: 'Beispieldaten zum Ausprobieren',
    target: ['.sample-selector'],
    before: () => { tourOpenImport(); },
    nextLabel: () => allData.length ? null : 'Beispiel laden',
    body: () => `
      <p>Fünf realistische Datensätze – Unternehmen, Verein, Verwaltung, Forschung und Redaktion – zeigen typische Muster.</p>
      <p>${allData.length
        ? 'Für den Rest des Rundgangs nutzen wir die Daten, die du bereits geladen hast.'
        : 'Für den Rest des Rundgangs laden wir jetzt das Beispiel einer <strong>Stadtverwaltung</strong>.'}</p>`
  },
  {
    title: 'Drei Ansichten auf dieselben Daten',
    target: ['#view-switcher'],
    needsData: true,
    tab: 'list',
    body: () => `
      <p><strong>Listenansicht</strong> zum Prüfen und Bearbeiten, <strong>Netzwerkkarte</strong> für das Gesamtbild,
      <strong>Netzwerk-Insights</strong> für die Kennzahlen.</p>
      <p>Alle drei zeigen denselben Datensatz und folgen denselben Filtern.</p>`
  },
  {
    title: 'Das Analyse-Briefing',
    target: ['#analyse-briefing'],
    needsData: true,
    before: () => {
      // Hat jemand das Briefing ausgeblendet, holen wir es für diesen Schritt zurück.
      const b = document.getElementById('analyse-briefing');
      if (document.getElementById('briefing-findings').children.length) b.classList.remove('hidden');
    },
    body: () => `
      <p>Hier fasst der DatenGraf zusammen, was er im Netzwerk gefunden hat: zentrale <strong>Hubs</strong>,
      <strong>Gatekeeper</strong>, über die viele Wege laufen, <strong>isolierte Bereiche</strong> und fehlende Angaben –
      etwa Ansprechpersonen bei DSGVO-relevanten Flüssen.</p>
      <p>Jeder Befund lässt sich aufklappen: mit Erklärung, betroffenen Akteuren und einer Empfehlung.
      Der <strong>Vollständigkeits-Score</strong> zeigt, wie gut der Datensatz ausgefüllt ist.</p>`
  },
  {
    title: 'Listenansicht',
    target: ['.list-toolbar, #list-content > :first-child'],
    needsData: true,
    tab: 'list',
    body: () => `
      <p>Jeder Datenfluss als Karte. Hier sortierst du, bearbeitest, duplizierst oder löschst Einträge.</p>
      <p>Die Liste ist zugleich die barrierefreie Fassung der Netzwerkkarte – sie enthält dieselben Informationen als Text.
      Versehentlich gelöscht? <kbd>Strg</kbd>+<kbd>Z</kbd> macht bis zu 20 Schritte rückgängig.</p>`
  },
  {
    title: 'Die Netzwerkkarte',
    target: ['#network-container'],
    needsData: true,
    tab: 'network',
    body: () => `
      <p>Jeder Kreis ist ein Akteur, jeder Pfeil ein Datenfluss; die Farbe zeigt die Art der Beziehung.
      <strong>Orange</strong> umrandete Knoten sind Hubs, <strong>rot</strong> umrandete Gatekeeper.</p>
      <p>Ein Klick auf einen Knoten zeigt seine Verbindungen und Kennzahlen, ein Doppelklick öffnet ihn zum Bearbeiten.
      Zoomen geht mit dem Mausrad oder zwei Fingern, Verschieben durch Ziehen.</p>`
  },
  {
    title: 'Werkzeuge der Karte',
    target: ['.network-toolbar'],
    needsData: true,
    tab: 'network',
    body: () => `
      <ul>
        <li><strong>Pfadfinder</strong> – zeigt den Weg zwischen zwei Akteuren</li>
        <li><strong>Org-Farben</strong> und <strong>Hierarchie</strong> – färben bzw. gruppieren nach Organisation und Bereich</li>
        <li><strong>Häufigkeit</strong> – dickere Pfeile für häufigere Flüsse</li>
        <li><strong>PNG</strong> und <strong>SVG</strong> – die Karte als Bild für Präsentationen</li>
        <li><strong>Suche</strong> – einen Akteur finden, auch mit <kbd>Strg</kbd>+<kbd>F</kbd></li>
      </ul>`
  },
  {
    title: 'Netzwerk-Insights',
    target: ['#insights-grid'],
    needsData: true,
    tab: 'insights',
    body: () => `
      <p>Die Kennzahlen hinter der Karte: wer die meisten Daten liefert und sammelt, welche Akteure als Flaschenhals wirken
      und welche Gruppen eng zusammenarbeiten – dazu die Verteilung nach Schutzbedarf und Erfassungsart.</p>`
  },
  {
    title: 'Filter, Export und Speichern',
    target: ['#sidebar'],
    needsData: true,
    sidebar: true,
    body: () => `
      <p>Das Menü-Symbol <i class="fas fa-bars"></i> oben rechts öffnet diese Leiste. Oben filterst du nach Beziehung,
      Schutzbedarf, Organisation, Abteilung und mehr.</p>
      <p>Unten exportierst du als CSV oder PDF-Bericht, teilst einen Link und legst <strong>Snapshots</strong> an,
      um später zu sehen, was sich verändert hat.</p>
      <p class="tour-note"><i class="fas fa-floppy-disk"></i> Wichtig: Ohne „Im Browser speichern“ ist der Datensatz beim Schließen des Tabs weg.</p>`
  },
  {
    title: 'Einstellungen und KI-Zusammenfassung',
    target: ['#settings-btn'],
    body: () => `
      <p>Optional hinterlegst du hier einen eigenen Anthropic-API-Schlüssel. Das Briefing wird dann zusätzlich als Fließtext formuliert.</p>
      <p>Übertragen werden dabei nicht deine Daten, sondern Kennzahlen – und die Namen der drei zentralsten Akteure.
      Ohne Schlüssel wird nichts gesendet.</p>`
  },
  {
    title: 'Hell oder dunkel',
    target: ['#theme-toggle-btn'],
    body: () => `
      <p>Schaltet zwischen hellem und dunklem Erscheinungsbild um. Ohne eigene Wahl folgt der DatenGraf der Einstellung deines Systems.</p>`
  },
  {
    title: 'Hilfe und Hintergrund',
    target: ['.topbar a[href="faq.html"]'],
    body: () => `
      <p>Antworten auf häufige Fragen findest du hinter dem Fragezeichen. Wie Hubs, Gatekeeper und Datensilos entstehen
      und was man dagegen tut, erklärt die Seite <strong>Hintergrund</strong> – verlinkt im lila Band und im Fußbereich.</p>`
  },
  {
    title: 'Bereit für deine eigenen Daten',
    target: null,
    nextLabel: () => 'Los geht’s',
    body: () => `
      <p>${tour.loadedSample
        ? 'Das Beispiel bleibt geladen. Für eigene Daten importierst du eine Liste mit „Visualisieren“ – das ersetzt das Beispiel. Oder du lädst die Seite über das Logo neu und beginnst leer.'
        : 'Erfasse weitere Datenflüsse mit dem Assistenten oder importiere eine Liste.'}</p>
      <ul class="tour-keys">
        <li><kbd>Strg</kbd>+<kbd>N</kbd> neuer Datenfluss</li>
        <li><kbd>Strg</kbd>+<kbd>Z</kbd> rückgängig</li>
        <li><kbd>Strg</kbd>+<kbd>F</kbd> Akteur in der Karte suchen</li>
      </ul>
      <p>Den Rundgang findest du jederzeit wieder über den Kompass <i class="fas fa-compass"></i> oben.</p>`
  }
];

const tour = {
  index: -1,
  busy: false,
  loadedSample: false,
  restore: null,        // Zustand vor dem Rundgang: { tab, sidebarCollapsed }
  rafPending: false
};

function tourEl(id) { return document.getElementById(id); }

function tourIsOpen() { return !tourEl('tour-backdrop').classList.contains('hidden'); }

function tourReducedMotion() {
  return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function tourWait(ms) { return new Promise(r => setTimeout(r, ms)); }

function tourOpenImport() {
  if (!importBody.classList.contains('open')) {
    importBody.classList.add('open');
    importToggle.classList.add('open');
    importLabel.textContent = '▲ schließen';
  }
}

function tourActiveTab() {
  const p = document.querySelector('.tab-panel.active');
  return p ? p.id.replace('panel-', '') : 'list';
}

// Erste Alternative mit sichtbaren Treffern; null, wenn keine passt.
function tourResolveTarget(step) {
  if (!step.target) return null;
  for (const sel of step.target) {
    const els = [...document.querySelectorAll(sel)].filter(el => el.getClientRects().length > 0);
    if (els.length) return els;
  }
  return null;
}

// Die Topbar bleibt beim Scrollen stehen; darunter beginnt der sichtbare Bereich.
function tourTopInset() {
  const bar = document.querySelector('.main > .topbar');
  return bar ? Math.max(0, bar.getBoundingClientRect().bottom) : 0;
}

// Ziele in Topbar oder Filterleiste sind fest positioniert – Scrollen hilft dort nicht.
function tourIsFixed(el) { return !!el.closest('.topbar, .sidebar'); }

function tourUnionRect(els) {
  const rs = els.map(el => el.getBoundingClientRect());
  const top = Math.min(...rs.map(r => r.top)),   left  = Math.min(...rs.map(r => r.left));
  const bottom = Math.max(...rs.map(r => r.bottom)), right = Math.max(...rs.map(r => r.right));
  return { top, left, bottom, right, width: right - left, height: bottom - top };
}

// Reine Funktion: Wohin kommt die Karte? Bevorzugt unter, dann über, rechts,
// links vom Ziel; passt nichts, sitzt sie unten im Bild über dem Ziel.
// Auf schmalen Bildschirmen immer als Leiste am unteren Rand.
function tourCardPosition(rect, card, vp, gap = 14, margin = 8) {
  if (vp.width <= 640 || !rect) {
    if (!rect && vp.width > 640) {
      return { side: 'center', top: Math.max(margin, (vp.height - card.height) / 2), left: (vp.width - card.width) / 2 };
    }
    return { side: 'sheet', top: vp.height - card.height - margin, left: margin };
  }
  const clampX = x => Math.min(Math.max(x, margin), vp.width - card.width - margin);
  const clampY = y => Math.min(Math.max(y, margin), vp.height - card.height - margin);
  const cx = rect.left + rect.width / 2 - card.width / 2;
  const cy = rect.top + rect.height / 2 - card.height / 2;

  if (rect.bottom + gap + card.height <= vp.height - margin) return { side: 'bottom', top: rect.bottom + gap, left: clampX(cx) };
  if (rect.top - gap - card.height >= margin)                return { side: 'top',    top: rect.top - gap - card.height, left: clampX(cx) };
  if (rect.right + gap + card.width <= vp.width - margin)    return { side: 'right',  top: clampY(cy), left: rect.right + gap };
  if (rect.left - gap - card.width >= margin)                return { side: 'left',   top: clampY(cy), left: rect.left - gap - card.width };
  // Passt nichts: unten rechts über dem Ziel – verdeckt am wenigsten von dessen Mitte.
  return { side: 'overlay', top: vp.height - card.height - margin - 16, left: clampX(rect.right - card.width - 16) };
}

function tourPosition() {
  if (!tourIsOpen() || tour.index < 0) return;
  const step = TOUR_STEPS[tour.index];
  const spot = tourEl('tour-spotlight');
  const card = tourEl('tour-card');
  const vp   = { width: window.innerWidth, height: window.innerHeight };
  const els  = tourResolveTarget(step);

  let rect = null;
  if (els) {
    const pad = 6, r = tourUnionRect(els);
    // Auf den sichtbaren Bereich beschneiden – sonst zeigt das Spotlight ins Leere
    // oder liegt über der Topbar.
    const minTop = els.some(tourIsFixed) ? 4 : tourTopInset() + 2;
    const top = Math.max(r.top - pad, minTop), left = Math.max(r.left - pad, 4);
    const bottom = Math.min(r.bottom + pad, vp.height - 4), right = Math.min(r.right + pad, vp.width - 4);
    rect = { top, left, bottom, right, width: Math.max(right - left, 0), height: Math.max(bottom - top, 0) };
  }

  if (rect) {
    spot.classList.remove('is-empty');
    Object.assign(spot.style, { top: rect.top + 'px', left: rect.left + 'px', width: rect.width + 'px', height: rect.height + 'px' });
  } else {
    spot.classList.add('is-empty');
    Object.assign(spot.style, { top: vp.height / 2 + 'px', left: vp.width / 2 + 'px', width: '0px', height: '0px' });
  }

  const size = { width: card.offsetWidth, height: card.offsetHeight };
  const pos  = tourCardPosition(rect, size, vp);
  card.dataset.side = pos.side;
  if (pos.side === 'sheet') {
    Object.assign(card.style, { top: '', left: '' });
  } else {
    Object.assign(card.style, { top: Math.round(pos.top) + 'px', left: Math.round(pos.left) + 'px' });
  }
}

function tourSchedulePosition() {
  if (tour.rafPending) return;
  tour.rafPending = true;
  requestAnimationFrame(() => { tour.rafPending = false; tourPosition(); });
}

async function tourEnsureData() {
  if (allData.length) return;
  tour.loadedSample = true;
  await loadExample(TOUR_SAMPLE);
}

// Nächster anzeigbarer Schritt in Richtung `dir` ab `from` (inklusive).
function tourFindStep(from, dir) {
  for (let i = from; i >= 0 && i < TOUR_STEPS.length; i += dir) {
    if (!TOUR_STEPS[i].needsData || allData.length) return i;
  }
  return -1;
}

async function tourGoTo(target, dir = 1) {
  if (tour.busy) return;
  tour.busy = true;
  const next = tourEl('tour-next-btn'), prev = tourEl('tour-prev-btn');
  next.disabled = prev.disabled = true;
  tourEl('tour-card').setAttribute('aria-busy', 'true');

  try {
    // Beim Schritt in den datenabhängigen Teil: Beispiel laden, falls nötig.
    const candidate = TOUR_STEPS[target];
    if (candidate && candidate.needsData && !allData.length) {
      next.innerHTML = '<i class="fas fa-spinner fa-spin"></i> Lädt…';
      await tourEnsureData().catch(() => {});
    }
    const i = tourFindStep(target, dir);
    if (i < 0) { endTour(); return; }
    const step = TOUR_STEPS[i];
    tour.index = i;

    // Zustand der Seite für diesen Schritt herstellen
    let settle = 0;
    if (step.tab && tourActiveTab() !== step.tab) { switchTab(step.tab); settle = 120; }
    const wantCollapsed = !step.sidebar;
    if (sidebar.classList.contains('collapsed') !== wantCollapsed) { toggleSidebar(wantCollapsed); settle = 320; }
    if (step.before) step.before();

    tourRender(step, i);

    // Erst nach dem Umschalten von Tab/Leiste messen
    if (settle) await tourWait(settle);
    tourPosition();

    // Gescrollt wird nur, wenn das Ziel nicht ganz sichtbar ist oder die Karte
    // es sonst verdecken müsste. Dann an den oberen Rand, knapp unter die Topbar.
    const els = tourResolveTarget(step);
    if (els && !els.some(tourIsFixed)) {
      const r = tourUnionRect(els);
      const card = tourEl('tour-card');
      const visibleBottom = card.dataset.side === 'sheet' ? card.getBoundingClientRect().top : window.innerHeight;
      const fullyVisible = r.top >= tourTopInset() && r.bottom <= visibleBottom;
      if (!fullyVisible || card.dataset.side === 'overlay') {
        const first = els.reduce((a, b) => a.getBoundingClientRect().top <= b.getBoundingClientRect().top ? a : b);
        first.style.scrollMarginTop = (tourTopInset() + 12) + 'px';
        first.scrollIntoView({ block: 'start', behavior: tourReducedMotion() ? 'auto' : 'smooth' });
        if (!tourReducedMotion()) await tourWait(420);
        first.style.scrollMarginTop = '';
        tourPosition();
      }
    }
  } finally {
    tour.busy = false;
    next.disabled = false;
    prev.disabled = tourFindStep(tour.index - 1, -1) < 0;
    tourEl('tour-card').removeAttribute('aria-busy');
    if (tourIsOpen()) {
      tourRenderButtons();
      // Nach dem MutationObserver des Fokus-Managements, der sonst „Schließen“ fokussiert
      setTimeout(() => { if (tourIsOpen()) next.focus(); }, 0);
    }
  }
}

function tourRender(step, i) {
  tourEl('tour-title').textContent = step.title;
  tourEl('tour-body').innerHTML = step.body();
  tourEl('tour-step-count').textContent = `Schritt ${i + 1} von ${TOUR_STEPS.length}`;
  tourEl('tour-progress-bar').style.width = ((i + 1) / TOUR_STEPS.length * 100) + '%';
  tourRenderButtons();
}

function tourRenderButtons() {
  const step = TOUR_STEPS[tour.index];
  if (!step) return;
  const isLast = tour.index >= TOUR_STEPS.length - 1;
  const custom = step.nextLabel && step.nextLabel();
  const label = custom || (isLast ? 'Fertig' : 'Weiter');
  tourEl('tour-next-btn').innerHTML = isLast ? esc(label) : `${esc(label)} <i class="fas fa-arrow-right"></i>`;
  tourEl('tour-prev-btn').classList.toggle('tour-hidden', tour.index === 0);
}

function tourMarkSeen() {
  try { localStorage.setItem(LS_TOUR_KEY, '1'); } catch (e) { /* privater Modus */ }
  tourEl('tour-invite').classList.add('hidden');
}

function startTour() {
  if (tourIsOpen()) return;
  // Offene Dialoge und Menüs schließen, damit nichts über dem Rundgang liegt
  if (!tourEl('wizard-backdrop').classList.contains('hidden')) closeWizard();
  if (!tourEl('snapshot-backdrop').classList.contains('hidden')) closeSnapshotModal();
  if (!tourEl('settings-backdrop').classList.contains('hidden')) closeSettingsModal();
  mobileNav.classList.add('hidden');
  if (document.querySelector('.fullscreen')) document.getElementById('btn-fullscreen').click();

  tourMarkSeen();
  tour.loadedSample = false;
  tour.restore = { tab: tourActiveTab(), sidebarCollapsed: sidebar.classList.contains('collapsed') };
  tourEl('tour-backdrop').classList.remove('hidden');
  document.body.classList.add('tour-open');
  tour.index = -1;
  tourGoTo(0, 1);
}

function endTour() {
  if (!tourIsOpen()) return;
  tourEl('tour-backdrop').classList.add('hidden');
  document.body.classList.remove('tour-open');
  if (tour.restore) {
    if (sidebar.classList.contains('collapsed') !== tour.restore.sidebarCollapsed) toggleSidebar(tour.restore.sidebarCollapsed);
    // Hat der Rundgang das Beispiel geladen, bleibt die Liste offen; sonst der Tab von vorher.
    if (allData.length) switchTab(tour.loadedSample ? 'list' : tour.restore.tab);
  }
  tour.index = -1;
  tour.restore = null;
  // Kam der Start aus der inzwischen ausgeblendeten Einladung, gibt es kein
  // Element, zu dem der Fokus zurückkehren kann – dann zum Kompass.
  setTimeout(() => {
    // Chrome lässt activeElement kurz auf dem ausgeblendeten Button stehen –
    // deshalb auf Sichtbarkeit prüfen, nicht auf body.
    const a = document.activeElement;
    if (a && a !== document.body && a.getClientRects().length) return;
    const back = ['tour-btn', 'mobile-nav-btn'].map(tourEl).find(el => el && el.getClientRects().length);
    if (back) back.focus();
  }, 0);
}

tourEl('tour-next-btn').addEventListener('click', () => {
  if (tour.index >= TOUR_STEPS.length - 1) endTour();
  else tourGoTo(tour.index + 1, 1);
});
tourEl('tour-prev-btn').addEventListener('click', () => tourGoTo(tour.index - 1, -1));
tourEl('tour-close-btn').addEventListener('click', endTour);
tourEl('tour-btn').addEventListener('click', startTour);
tourEl('hero-tour-btn').addEventListener('click', startTour);
tourEl('mobile-tour-btn').addEventListener('click', () => { mobileNav.classList.add('hidden'); startTour(); });
tourEl('tour-invite-start').addEventListener('click', startTour);
tourEl('tour-invite-dismiss').addEventListener('click', tourMarkSeen);

window.addEventListener('resize', tourSchedulePosition);
// capture: erfasst auch Scrollcontainer innerhalb der Seite, nicht nur das Fenster
document.addEventListener('scroll', tourSchedulePosition, { capture: true, passive: true });
document.addEventListener('keydown', e => {
  if (!tourIsOpen() || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === 'ArrowRight') { e.preventDefault(); tourEl('tour-next-btn').click(); }
  if (e.key === 'ArrowLeft' && tour.index > 0) { e.preventDefault(); tourGoTo(tour.index - 1, -1); }
});

// Einladung nur beim ersten Besuch, nur ohne geladene Daten und nicht im
// Test-Iframe – dort würde sie die Testläufe stören.
function maybeInviteTour() {
  let seen = false;
  try { seen = localStorage.getItem(LS_TOUR_KEY) === '1'; } catch (e) { seen = true; }
  if (seen || allData.length || window.self !== window.top) return;
  setTimeout(() => {
    if (!allData.length && !tourIsOpen()) tourEl('tour-invite').classList.remove('hidden');
  }, 1200);
}

// ── Init ──────────────────────────────────────────────────────────────────────
loadFromShareHash();
renderAll();
maybeInviteTour();
