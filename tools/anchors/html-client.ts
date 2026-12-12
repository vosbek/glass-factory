// The stylesheet and the script of the anchors page (html.ts puts them in the document). The script is two parts:
// CLIENT_CORE, pure functions with no DOM (hash parsing, linked-row stepping, filtering), which the tests run in a
// node:vm context, and CLIENT_PAGE, which builds the rows once from the page's JSON block and wires selection,
// filtering, tabs and keys. Both are plain ES2020 with no template literals (this file holds them in template
// literals), and every graph string reaches the page through textContent, never through an HTML parser.
// @anchor support: the anchors page's stylesheet and script, with the pure functions its tests run in isolation

/** Pure functions of the page script; the tests evaluate this string on its own. */
export const CLIENT_CORE = String.raw`
'use strict';
const COUNTED = /^(statement|deviation|module|aws|test|check)$/;
const HEAD = /^(doc|section|group)$/;

/** The key a location.hash names, or null for an empty or malformed one (a bad percent escape never throws). */
function keyFromHash(hash) {
  let raw = String(hash || '');
  if (raw.charAt(0) === '#') raw = raw.slice(1);
  if (!raw) return null;
  try { return decodeURIComponent(raw); } catch (e) { return null; }
}

/** The node id a location.hash selects, or null. idOfKey is a Map, so keys such as __proto__ are inert. */
function idFromHash(hash, idOfKey) {
  const key = keyFromHash(hash);
  return key !== null && idOfKey.has(key) ? idOfKey.get(key) : null;
}

/** The next linked row to step to: the first going down, the last going up, then round the list. */
function stepCursor(cursor, dir, n) {
  if (n <= 0) return -1;
  if (cursor < 0 || cursor >= n) return dir < 0 ? n - 1 : 0;
  return (cursor + dir + n) % n;
}

/** D-2 before D-10. */
function naturalCompare(a, b) {
  return String(a).localeCompare(String(b), 'en', { numeric: true });
}

/**
 * Which rows of a column a query and a status show, and how many counted rows each heading then holds. A row shows
 * when it matches (or a heading above it matches the query) and, under a status, is a statement of that status; a
 * heading or parent row shows when any row under it shows.
 */
function visibleRows(rows, texts, statuses, query, status) {
  const n = rows.length;
  const q = String(query || '').trim().toLowerCase();
  const hit = new Array(n);
  const anc = new Array(n);
  const vis = new Array(n).fill(false);
  for (let i = 0; i < n; i++) {
    const r = rows[i];
    hit[i] = !q || texts[i].indexOf(q) >= 0;
    anc[i] = !!q && r.parent >= 0 && (hit[r.parent] || anc[r.parent]);
    const statusOk = !status || (r.type === 'statement' && statuses[i] === status);
    vis[i] = status && HEAD.test(r.type) ? false : statusOk && (hit[i] || anc[i]);
  }
  for (let i = n - 1; i >= 0; i--) if (vis[i] && rows[i].parent >= 0) vis[rows[i].parent] = true;
  const counts = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    if (!vis[i] || !COUNTED.test(rows[i].type)) continue;
    for (let p = rows[i].parent; p >= 0; p = rows[p].parent) counts[p]++;
  }
  return { vis: vis, counts: counts };
}

/** How many of a selection's linked rows sit in each column. */
function linkSides(ids, sideOf) {
  const out = { left: 0, right: 0 };
  for (const id of ids) { const s = sideOf.get(id); if (s === 'left' || s === 'right') out[s]++; }
  return out;
}
`;

/** The DOM part of the page script. */
export const CLIENT_PAGE = String.raw`
(() => {
  const data = JSON.parse(document.getElementById('anchors-data').textContent);
  const view = data.view;
  const tags = data.tags || {};
  const nodes = new Map();
  for (const n of data.spec.nodes.concat(data.runtime.nodes)) nodes.set(n.id, n);
  const outE = new Map();
  const inE = new Map();
  const push = (m, k, v) => { let a = m.get(k); if (!a) m.set(k, (a = [])); a.push(v); };
  for (const e of data.spec.edges.concat(data.runtime.edges)) { push(outE, e.from, e); push(inE, e.to, e); }
  const outs = (id, kind) => (outE.get(id) || []).filter((e) => e.kind === kind).map((e) => e.to);
  const ins = (id, kind) => (inE.get(id) || []).filter((e) => e.kind === kind).map((e) => e.from);
  const idOfKey = new Map(Object.keys(view.keys).map((id) => [view.keys[id], id]));
  const BT = '\x60';
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  const tabbed = window.matchMedia('(max-width: 768px)');
  const behavior = () => (reduced.matches ? 'auto' : 'smooth');

  const h = (tag, cls, text) => {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text !== undefined && text !== null) el.textContent = String(text);
    return el;
  };
  /** Text with its backticked runs as code, all through text nodes. */
  const rich = (el, text) => {
    String(text).split(BT).forEach((part, i) => {
      if (!part) return;
      el.appendChild(i % 2 ? h('code', null, part) : document.createTextNode(part));
    });
    return el;
  };
  const plain = (text) => String(text).split(BT).join('');
  const label = (id) => { const n = nodes.get(id); return n ? n.label : id; };
  const short = (id) => id.replace(/^(spec|rt):[a-z]+:/, '');
  const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);
  const kindName = { statement: 'Statement', deviation: 'Logged difference', package: 'Package', module: 'Module', port: 'Port', adapter: 'Adapter', aws: 'AWS resource', test: 'Test file', check: 'Check' };

  // ---- the rows, built once ----
  const all = new Map();
  const sideOf = new Map();
  const cols = {};

  function build(side) {
    const rows = view[side];
    const list = document.getElementById(side + '-list');
    const totals = visibleRows(rows, rows.map(() => ''), rows.map(() => ''), '', '').counts;
    const frag = document.createDocumentFragment();
    const recs = rows.map((r, i) => {
      const rec = { row: r, i: i, side: side, el: null, text: '', status: '', more: null, n: null, total: totals[i] };
      rec.el = renderRow(rec);
      rec.el.style.setProperty('--depth', String(r.depth));
      frag.appendChild(rec.el);
      all.set(r.id, rec);
      sideOf.set(r.id, side);
      return rec;
    });
    list.appendChild(frag);
    return {
      side: side, rows: rows, recs: recs, list: list,
      texts: recs.map((r) => r.text), statuses: recs.map((r) => r.status),
      empty: document.getElementById(side + '-empty'), meta: document.getElementById(side + '-meta'),
    };
  }

  function tail(el) { const t = h('span', 'tail'); el.appendChild(t); return t; }
  function counted(n, what, title) {
    const s = h('span', null);
    s.appendChild(h('b', null, n));
    s.appendChild(document.createTextNode(' ' + what));
    if (title) s.title = title;
    return s;
  }
  const sep = () => h('span', 'sep', '·');
  /** The deviation ids a module realizes: its realizes edges and its deviation tags. */
  const devIdsOf = (id, path) => {
    const ids = new Set(outs(id, 'realizes').map(short));
    for (const t of tags[path] || []) if (t.kind === 'deviation') t.ids.forEach((x) => ids.add(x));
    return Array.from(ids).sort(naturalCompare);
  };

  function renderRow(rec) {
    const r = rec.row;
    const n = nodes.get(r.id) || { id: r.id, label: r.label || r.id, data: {} };
    const key = view.keys[r.id];
    let el;
    if (!key) {
      el = h('div', 'row hd lvl-' + Math.min(r.depth, 2) + (r.depth === 0 ? ' top-hd' : '') + (rec.total === 0 ? ' empty-hd' : ''));
      el.setAttribute('role', 'heading');
      el.setAttribute('aria-level', String(Math.min(r.depth + 3, 6)));
      const text = r.type === 'group' ? r.label : n.label;
      el.appendChild(h('span', 'label' + (r.type === 'doc' ? ' mono' : ''), text));
      if (rec.total > 0) { rec.n = h('span', 'n', rec.total); el.appendChild(rec.n); }
      rec.text = (text + ' ' + r.id).toLowerCase();
      return el;
    }
    el = h('a', 'row t-' + r.type);
    el.href = '#' + key;
    el.dataset.key = key;
    const d = n.data || {};
    if (r.type === 'statement' || r.type === 'deviation') {
      el.classList.add('it');
      el.appendChild(h('span', 'id', key));
      el.appendChild(rich(h('span', 'label'), n.label));
      const t = tail(el);
      if (r.type === 'statement') {
        if (d.status === 'planned' && d.milestone !== undefined) {
          const ms = h('span', 'ms', 'M' + d.milestone);
          ms.title = 'Milestone ' + d.milestone;
          t.appendChild(ms);
        }
        t.appendChild(h('span', 'pill s-' + d.status, d.status));
        rec.status = String(d.status);
        rec.text = [key, n.label, d.status, d.carrier || ''].join(' ').toLowerCase();
      } else {
        for (const c of [].concat(d.class || [])) t.appendChild(h('span', 'pill', c));
        rec.text = [key, n.label].concat(d.class || []).join(' ').toLowerCase();
      }
    } else if (r.type === 'package') {
      const lab = h('span', 'label', n.label);
      if (n.source) lab.appendChild(h('span', 'path', n.source.file));
      el.appendChild(lab);
      const t = tail(el);
      t.appendChild(document.createTextNode(plural(rec.total, 'module', 'modules')));
      const carried = outs(r.id, 'carries').length;
      if (carried) { t.appendChild(sep()); t.appendChild(counted(carried, 'carried', plural(carried, 'statement', 'statements') + ' carried by the package')); }
      rec.text = [r.id, n.label, n.source ? n.source.file : ''].join(' ').toLowerCase();
    } else if (r.type === 'module') {
      const pkg = r.parent >= 0 ? nodes.get(view.right[r.parent].id) : null;
      const base = pkg && pkg.source ? pkg.source.file + '/' : '';
      const lab = h('span', 'label', n.label.startsWith(base) ? n.label.slice(base.length) : n.label);
      lab.title = n.label;
      el.appendChild(lab);
      const t = tail(el);
      const carried = outs(r.id, 'carries').length;
      const devs = devIdsOf(r.id, n.label);
      if (carried) t.appendChild(counted(carried, 'carried', plural(carried, 'statement', 'statements') + ' carried'));
      if (carried && devs.length) t.appendChild(sep());
      if (devs.length) t.appendChild(counted(devs.length, devs.length === 1 ? 'difference' : 'differences', devs.join(' ')));
      const mt = tags[n.label] || [];
      const sup = mt.find((x) => x.kind === 'support') || mt.find((x) => x.kind === 'deviation');
      if (sup) { const s = h('span', 'summary', sup.reason); s.title = sup.reason; el.appendChild(s); }
      rec.text = [n.label, devs.join(' ')].concat(mt.map((x) => x.reason)).join(' ').toLowerCase();
    } else if (r.type === 'aws') {
      const at = n.label.indexOf('/');
      const lab = h('span', 'label', at < 0 ? n.label : n.label.slice(at + 1));
      lab.title = n.label;
      lab.appendChild(h('span', 'path', String(d.type || '')));
      el.appendChild(lab);
      const t = tail(el);
      const carried = outs(r.id, 'carries').length;
      const devs = outs(r.id, 'realizes').map(short).sort(naturalCompare);
      if (carried) t.appendChild(counted(carried, 'carried', plural(carried, 'statement', 'statements') + ' carried'));
      if (carried && devs.length) t.appendChild(sep());
      if (devs.length) t.appendChild(counted(devs.length, devs.length === 1 ? 'difference' : 'differences', devs.join(' ')));
      if (!carried && !devs.length && d.anchor === 'support') t.appendChild(document.createTextNode('support'));
      rec.text = ['aws', n.label, String(d.type || ''), String(d.anchor || '')].join(' ').toLowerCase();
    } else if (r.type === 'port' || r.type === 'adapter') {
      el.classList.add('sym');
      el.appendChild(h('span', 'k', r.type));
      const lab = h('span', 'label', n.label);
      const impl = outs(r.id, 'implements');
      if (impl.length) lab.appendChild(h('span', 'impl', ' implements ' + impl.map(label).join(', ')));
      el.appendChild(lab);
      const t = tail(el);
      if (r.type === 'port') t.appendChild(document.createTextNode(plural(ins(r.id, 'implements').length, 'adapter', 'adapters')));
      rec.text = [r.type, n.label, r.id].join(' ').toLowerCase();
    } else {
      el.appendChild(h('span', 'label', n.label));
      tail(el).appendChild(counted(outs(r.id, 'proves').length, 'proved', null));
      rec.text = [r.type, n.label].join(' ').toLowerCase();
    }
    return el;
  }

  for (const side of ['left', 'right']) cols[side] = build(side);

  // ---- the selected row's detail: made on first selection, placed after the row (outside its link) ----
  function addMore(rec) {
    if (rec.more) return;
    const r = rec.row;
    const n = nodes.get(r.id);
    const d = (n && n.data) || {};
    const box = h('div', 'more more-' + r.type);
    box.style.setProperty('--depth', String(r.depth));
    const dl = h('dl');
    const item = (term, value) => {
      if (value === undefined || value === null || value === '' || (Array.isArray(value) && !value.length)) return;
      dl.appendChild(h('dt', null, term));
      const dd = h('dd');
      if (Array.isArray(value)) {
        const ul = h('ul');
        for (const v of value) { const li = h('li'); li.appendChild(v instanceof Node ? v : h('span', 'mono', v)); ul.appendChild(li); }
        dd.appendChild(ul);
      } else if (value instanceof Node) dd.appendChild(value);
      else dd.textContent = String(value);
      dl.appendChild(dd);
    };
    const named = (id) => {
      const s = h('span');
      s.appendChild(h('span', 'mono', short(id)));
      const l = label(id);
      if (l !== short(id)) s.appendChild(rich(h('span', 'gap'), l));
      return s;
    };
    const src = (node) => node && node.source ? node.source.file + (node.source.line ? ':' + node.source.line : '') : '';
    let tests = null;
    if (r.type === 'statement') {
      item('Kind', d.kind);
      item('Milestone', d.milestone);
      item('Carrier', d.carrier ? [d.carrier].concat(ins(r.id, 'carries').map(short)).join(' → ') : '');
      item('Constrains', outs(r.id, 'constrains').map(short));
      item('Difference', ins(r.id, 'deviates').map(named));
      const list = (d.tests || []).map(String);
      if (list.length) {
        tests = h('details', 'tests');
        tests.appendChild(h('summary', null, 'Tests · ' + list.length));
        const ul = h('ul');
        for (const t of list) {
          const at = t.indexOf('::');
          const li = h('li');
          li.appendChild(h('span', 'mono file', at < 0 ? t : t.slice(0, at)));
          if (at >= 0) li.appendChild(h('span', 'name', t.slice(at + 2)));
          ul.appendChild(li);
        }
        tests.appendChild(ul);
      }
    } else if (r.type === 'deviation') {
      item('Class', [].concat(d.class || []).join(', '));
      item('Status', d.status);
      item('Source', src(n));
      item('Statements', outs(r.id, 'deviates').map(short).join('  '));
      item('Realized by', ins(r.id, 'realizes').map(short));
    } else if (r.type === 'module') {
      const mt = tags[n.label] || [];
      // the row already shows its summary tag's reason, so the detail does not repeat it
      const summaryTag = mt.find((x) => x.kind === 'support') || mt.find((x) => x.kind === 'deviation');
      const realized = mt.filter((t) => t.kind === 'deviation').map((t) => {
        const s = h('span', 'realized');
        const ids = h('span', 'chips');
        for (const x of t.ids) ids.appendChild(h('span', 'chip', x));
        s.appendChild(ids);
        if (t !== summaryTag) s.appendChild(h('span', 'why', t.reason));
        return s;
      });
      const tagged = new Set(mt.flatMap((t) => (t.kind === 'deviation' ? t.ids : [])));
      for (const x of devIdsOf(r.id, n.label)) if (!tagged.has(x)) realized.push(named('spec:deviation:' + x));
      item('Realizes', realized);
      item('Carries', outs(r.id, 'carries').map(short).join('  '));
      item('Imports', plural(outs(r.id, 'imports').length, 'module', 'modules') + ', imported by ' + ins(r.id, 'imports').length);
    } else if (r.type === 'package') {
      item('Source', src(n));
      item('Carries', outs(r.id, 'carries').map(short).join('  '));
    } else if (r.type === 'aws') {
      item('Type', d.type);
      item('Template', src(n));
      item('Anchor', d.anchor);
      item('Carries', outs(r.id, 'carries').map(short).join('  '));
      item('Realizes', outs(r.id, 'realizes').map(named));
    } else if (r.type === 'test' || r.type === 'check') {
      item('Proves', outs(r.id, 'proves').map(short).join('  '));
    } else {
      item('Source', src(n));
      item(r.type === 'port' ? 'Adapters' : 'Implements', (r.type === 'port' ? ins(r.id, 'implements') : outs(r.id, 'implements')).map(short));
    }
    if (dl.childNodes.length) box.appendChild(dl);
    if (tests) box.appendChild(tests);
    rec.more = box;
    if (box.childNodes.length) rec.el.after(box);
  }

  // ---- tabs (768px and below) ----
  const main = document.getElementById('main');
  const tabs = { left: document.getElementById('tab-left'), right: document.getElementById('tab-right') };
  const tabN = { left: document.getElementById('tab-left-n'), right: document.getElementById('tab-right-n') };
  let activeTab = 'left';
  const reveal = { left: false, right: false };
  const panels = { left: document.getElementById('left'), right: document.getElementById('right') };
  /** At 768px and below the columns are tab panels; above it they are plain labelled regions. */
  function applyTabRoles() {
    for (const s of ['left', 'right']) {
      if (tabbed.matches) { panels[s].setAttribute('role', 'tabpanel'); panels[s].setAttribute('aria-labelledby', 'tab-' + s); }
      else { panels[s].removeAttribute('role'); panels[s].setAttribute('aria-labelledby', s + '-title'); }
    }
  }
  function switchTab(side) {
    activeTab = side;
    main.dataset.tab = side;
    for (const s of ['left', 'right']) {
      tabs[s].setAttribute('aria-selected', String(s === side));
      tabs[s].setAttribute('tabindex', s === side ? '0' : '-1');
    }
    updateTabs();
    if (reveal[side]) {
      reveal[side] = false;
      const first = linked.find((o) => o.side === side && !o.el.classList.contains('is-hidden'));
      if (first) first.el.scrollIntoView({ block: 'center' });
    }
  }
  function updateTabs() {
    const c = linkSides(linked.map((o) => o.row.id), sideOf);
    for (const s of ['left', 'right']) tabN[s].textContent = s !== activeTab && c[s] ? c[s] + ' linked' : '';
  }
  for (const s of ['left', 'right']) {
    tabs[s].addEventListener('click', () => switchTab(s));
    tabs[s].addEventListener('keydown', (ev) => {
      if (!/^(ArrowLeft|ArrowRight|Home|End)$/.test(ev.key)) return;
      ev.preventDefault();
      const to = ev.key === 'Home' ? 'left' : ev.key === 'End' ? 'right' : s === 'left' ? 'right' : 'left';
      switchTab(to);
      tabs[to].focus();
    });
  }
  applyTabRoles();
  if (tabbed.addEventListener) tabbed.addEventListener('change', applyTabRoles);

  // ---- selection ----
  let selected = null;
  let marked = [];
  let linked = [];
  let cursor = -1;
  const selbar = document.getElementById('selbar');
  const selKind = document.getElementById('sel-kind');
  const selId = document.getElementById('sel-id');
  const selLabel = document.getElementById('sel-label');
  const selRel = document.getElementById('sel-rel');
  const selLive = document.getElementById('sel-live');
  const prevBtn = document.getElementById('sel-prev');
  const nextBtn = document.getElementById('sel-next');
  const shown = (o) => !o.el.classList.contains('is-hidden');

  function select(id, how) {
    const rec = id ? all.get(id) : null;
    const target = rec ? id : null;
    if (target === selected && how !== 'load') return;
    for (const o of marked) { o.el.classList.remove('is-sel', 'is-rel'); o.el.removeAttribute('aria-current'); }
    marked = [];
    linked = [];
    cursor = -1;
    selected = target;
    if (!rec) { selbar.hidden = true; if (how !== 'load') selLive.textContent = 'Selection cleared'; updateTabs(); return; }
    // a row the filter hides cannot be shown selected: a link to it clears the filter
    if (!shown(rec)) resetFilter();
    addMore(rec);
    rec.el.classList.add('is-sel');
    rec.el.setAttribute('aria-current', 'true');
    marked.push(rec);
    for (const x of view.related[id] || []) {
      const o = all.get(x);
      if (!o) continue;
      o.el.classList.add('is-rel');
      marked.push(o);
      linked.push(o);
    }
    linked.sort((a, b) => (a.side === b.side ? a.i - b.i : a.side === 'left' ? -1 : 1));
    selKind.textContent = kindName[rec.row.type] || rec.row.type;
    selId.textContent = /^(statement|deviation)$/.test(rec.row.type) ? view.keys[id] : short(id);
    selId.title = label(id);
    selLabel.textContent = /^(statement|deviation)$/.test(rec.row.type) ? plain(label(id)) : '';
    selRel.textContent = plural(linked.length, 'linked row', 'linked rows');
    selLive.textContent = selId.textContent + ' selected, ' + selRel.textContent;
    prevBtn.disabled = nextBtn.disabled = linked.length === 0;
    selbar.hidden = false;
    const other = rec.side === 'left' ? 'right' : 'left';
    const counterpart = linked.find((o) => o.side === other && shown(o));
    if (tabbed.matches) {
      reveal[other] = true;
      reveal[rec.side] = false;
      if (how === 'load' || activeTab !== rec.side) { switchTab(rec.side); rec.el.scrollIntoView({ block: 'center' }); }
      updateTabs();
      return;
    }
    updateTabs();
    if (how === 'load') {
      rec.el.scrollIntoView({ block: 'center' });
      if (counterpart) counterpart.el.scrollIntoView({ block: 'center' });
    } else if (counterpart) {
      counterpart.el.scrollIntoView({ block: 'center', behavior: behavior() });
    }
  }
  function step(dir) {
    const list = linked.filter(shown);
    cursor = stepCursor(cursor, dir, list.length);
    if (cursor < 0) return;
    const o = list[cursor];
    if (tabbed.matches && o.side !== activeTab) { reveal[o.side] = false; switchTab(o.side); }
    o.el.scrollIntoView({ block: 'center', behavior: behavior() });
    o.el.focus({ preventScroll: true });
  }
  function clear(focusRow) {
    if (!selected) return;
    const rec = all.get(selected);
    try { history.pushState(null, '', location.pathname + location.search); } catch (e) { location.hash = ''; }
    select(null);
    if (focusRow && rec) rec.el.focus({ preventScroll: true });
  }
  window.addEventListener('hashchange', () => select(idFromHash(location.hash, idOfKey), 'nav'));
  prevBtn.addEventListener('click', () => step(-1));
  nextBtn.addEventListener('click', () => step(1));
  document.getElementById('sel-clear').addEventListener('click', () => clear(true));
  for (const side of ['left', 'right']) {
    cols[side].list.addEventListener('click', (ev) => {
      const a = ev.target.closest('a.row');
      if (!a || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.button !== 0) return;
      if (selected && view.keys[selected] === a.dataset.key) { ev.preventDefault(); clear(false); }
    });
  }

  // ---- filter ----
  const q = document.getElementById('q');
  const filterBox = document.getElementById('filter');
  const filterBtn = document.getElementById('filter-btn');
  const filterLabel = document.getElementById('filter-label');
  const filterN = document.getElementById('filter-n');
  const statButtons = Array.from(document.querySelectorAll('.stat'));
  let status = '';
  let pending = 0;
  function filter() {
    pending = 0;
    const query = q.value.trim().toLowerCase();
    for (const side of ['left', 'right']) {
      const c = cols[side];
      const st = side === 'left' ? status : '';
      const res = visibleRows(c.rows, c.texts, c.statuses, query, st);
      const on = !!(query || st);
      const unit = side === 'left' ? 'statement' : 'module';
      let any = 0;
      let leaves = 0;
      c.recs.forEach((rec, i) => {
        rec.el.classList.toggle('is-hidden', !res.vis[i]);
        if (rec.n) rec.n.textContent = on ? res.counts[i] + ' of ' + rec.total : String(rec.total);
        if (res.vis[i]) { any++; if (rec.row.type === unit) leaves++; }
      });
      c.empty.hidden = any > 0;
      c.meta.textContent = meta(side, on ? leaves : -1);
    }
    updateTabs();
  }
  function meta(side, shownCount) {
    const recs = cols[side].recs;
    const count = (t) => recs.filter((r) => r.row.type === t).length;
    if (side === 'left') {
      const s = count('statement');
      return shownCount >= 0 ? shownCount + ' of ' + plural(s, 'statement', 'statements') : plural(s, 'statement', 'statements') + ' · ' + plural(count('section'), 'section', 'sections') + ' · ' + plural(count('deviation'), 'logged difference', 'logged differences');
    }
    const m = count('module');
    return shownCount >= 0 ? shownCount + ' of ' + plural(m, 'module', 'modules') : plural(count('package'), 'package', 'packages') + ' · ' + plural(m, 'module', 'modules') + ' · ' + (count('port') + count('adapter')) + ' ports and adapters · ' + plural(count('test') + count('check'), 'proof', 'proofs');
  }
  function setStatus(st) {
    status = st;
    for (const o of statButtons) o.setAttribute('aria-pressed', String(o.dataset.status === status));
    const b = statButtons.find((o) => o.dataset.status === status);
    filterLabel.textContent = b ? b.querySelector('.stat-label').textContent : 'All statements';
    filterN.textContent = b ? b.querySelector('.stat-n').textContent : '';
    filter();
  }
  function resetFilter() { q.value = ''; setStatus(''); }
  function openMenu(open) {
    filterBox.classList.toggle('open', open);
    filterBtn.setAttribute('aria-expanded', String(open));
  }
  q.addEventListener('input', () => { if (!pending) pending = requestAnimationFrame(filter); });
  for (const b of statButtons) {
    b.addEventListener('click', () => {
      setStatus(b.dataset.status === status && !filterBox.classList.contains('open') ? '' : b.dataset.status);
      if (filterBox.classList.contains('open')) { openMenu(false); filterBtn.focus(); }
    });
  }
  filterBtn.addEventListener('click', () => openMenu(!filterBox.classList.contains('open')));
  document.addEventListener('click', (ev) => { if (filterBox.classList.contains('open') && !filterBox.contains(ev.target)) openMenu(false); });

  // ---- keyboard ----
  document.addEventListener('keydown', (ev) => {
    const t = ev.target;
    const typing = t instanceof HTMLInputElement;
    if (ev.key === '/' && !typing && !ev.metaKey && !ev.ctrlKey) { ev.preventDefault(); q.focus(); q.select(); return; }
    if (ev.key === 'Escape') {
      if (filterBox.classList.contains('open')) { openMenu(false); filterBtn.focus(); return; }
      if (typing && q.value) { q.value = ''; filter(); return; }
      if (selected) { ev.preventDefault(); clear(true); }
      return;
    }
    if ((ev.key === 'ArrowDown' || ev.key === 'ArrowUp') && t instanceof HTMLAnchorElement && t.classList.contains('row')) {
      const recs = cols[t.closest('.col').id].recs;
      let i = recs.findIndex((r) => r.el === t);
      const dir = ev.key === 'ArrowDown' ? 1 : -1;
      for (i += dir; i >= 0 && i < recs.length; i += dir) {
        const el = recs[i].el;
        if (el.tagName === 'A' && !el.classList.contains('is-hidden')) { ev.preventDefault(); el.focus(); break; }
      }
    }
  });

  setStatus('');
  select(idFromHash(location.hash, idOfKey), 'load');
})();
`;

/** The whole page script. */
export const PAGE_SCRIPT = `${CLIENT_CORE}\n${CLIENT_PAGE}`;

// DevPin tokens, light and dark through light-dark(); dark surfaces and text roles from the design critique.
export const PAGE_CSS = String.raw`
:root {
  color-scheme: light dark;
  --ground: light-dark(#ffffff, #101214);
  --raised: light-dark(#ffffff, #181b20);
  --s100: light-dark(#f6f7f9, #181b20);
  --s200: light-dark(#eef0f3, #262b33);
  --ink: light-dark(#151718, #eef1f5);
  --muted: light-dark(#60656d, #aeb7c4);
  --hair: light-dark(#e4e7eb, #303640);
  --border: light-dark(#e1e4e8, #303640);
  --border-strong: light-dark(#767b82, #808894);
  --brand: light-dark(#1356c7, #7aa7ff);
  --brand-tint: light-dark(#e7effc, #1a2a47);
  --sel-fill: light-dark(rgba(19, 86, 199, 0.10), rgba(19, 86, 199, 0.34));
  --rel-fill: light-dark(rgba(19, 86, 199, 0.04), rgba(19, 86, 199, 0.13));
  --more-fill: light-dark(rgba(19, 86, 199, 0.05), rgba(19, 86, 199, 0.18));
  --ok: light-dark(#1d7a39, #62c785);
  --ok-tint: light-dark(#e3f2e8, #16301f);
  --warn: light-dark(#9a5500, #f0b45a);
  --warn-tint: light-dark(#f8ecdc, #3a2a12);
  --thumb: light-dark(#c4c9d0, #565d68);
  --shadow-float: 0 4px 8px rgba(0, 0, 0, 0.06), 0 16px 32px -8px rgba(0, 0, 0, 0.28);
  --gutter: 24px;
  --step: 16px;
  --sans: Geist, -apple-system, system-ui, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
  --mono: "Geist Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  scrollbar-color: var(--thumb) var(--ground);
}
* { box-sizing: border-box; }
html, body { margin: 0; height: 100%; }
body {
  display: flex; flex-direction: column; height: 100dvh; overflow: hidden;
  font: 400 14px/20px var(--sans); color: var(--ink); background: var(--ground);
  -webkit-font-smoothing: antialiased; text-rendering: optimizeLegibility;
}
h1, h2, p { margin: 0; }
code, kbd { font-family: var(--mono); }
.vh { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
button { font: inherit; color: inherit; }
:focus-visible { outline: 2px solid var(--brand); outline-offset: 2px; }

/* header */
.top { position: relative; z-index: 10; flex: none; background: var(--raised); border-bottom: 1px solid var(--hair); padding: 16px var(--gutter) 12px; }
.top-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; }
.top-row.second { margin-top: 12px; min-height: 32px; }
.ident { min-width: 0; }
h1 { font-size: 16px; line-height: 24px; font-weight: 600; letter-spacing: -0.01em; }
.sub { display: flex; flex-wrap: wrap; gap: 0 8px; font-size: 12px; line-height: 16px; color: var(--muted); }
.sep { color: var(--border-strong); }
.pin { font-size: 12px; color: var(--ink); }
.search { position: relative; display: flex; align-items: center; width: 360px; max-width: 100%; color: var(--muted); }
.search svg { position: absolute; left: 10px; pointer-events: none; }
.search input {
  width: 100%; height: 32px; padding: 0 36px 0 32px; border: 1px solid var(--border-strong); border-radius: 6px;
  background: var(--ground); color: var(--ink); font: 400 13px/20px var(--sans);
}
.search input::placeholder { color: var(--muted); }
.search input:focus-visible { outline: 2px solid var(--brand); outline-offset: 1px; border-color: var(--brand); }
.search input::-webkit-search-cancel-button { display: none; }
kbd.hint { font-size: 11px; line-height: 16px; padding: 0 5px; border: 1px solid var(--border); border-radius: 5px; color: var(--muted); background: var(--s100); }
.search kbd { position: absolute; right: 8px; pointer-events: none; }
.filter { position: relative; display: flex; min-width: 0; }
.filter-btn { display: none; }
.stats { display: flex; gap: 4px; min-width: 0; overflow-x: auto; scrollbar-width: none; }
.stat {
  display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 10px; flex: none;
  border: 1px solid var(--border); border-radius: 6px; background: var(--raised); font-size: 13px; line-height: 20px; cursor: pointer;
}
.stat:hover:not(:disabled) { background: var(--s100); }
.stat[aria-pressed="true"] { background: var(--brand-tint); border-color: var(--brand); }
.stat:disabled { cursor: default; color: var(--muted); opacity: .6; }
.stat-n { font-family: var(--mono); font-size: 12px; color: var(--muted); }
.stat[aria-pressed="true"] .stat-n { color: var(--ink); }
.dot { width: 8px; height: 8px; border-radius: 999px; background: var(--warn); flex: none; }
.dot.s-carried { background: var(--ok); }
.dot.s-planned { background: var(--border-strong); }
.selbar { display: flex; align-items: center; gap: 8px; min-width: 0; flex: none; font-size: 13px; }
.selbar[hidden] { display: none; }
.sel-kind, .sel-rel { color: var(--muted); white-space: nowrap; }
.sel-id { font-size: 12px; color: var(--brand); font-weight: 500; max-width: 320px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sel-label { display: none; }
.icon, .btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 28px; border: 1px solid var(--border);
  border-radius: 6px; background: var(--raised); cursor: pointer;
}
.icon { width: 28px; padding: 0; color: var(--muted); }
.btn { padding: 0 8px 0 10px; font-size: 13px; }
.icon:hover:not(:disabled), .btn:hover { background: var(--s100); color: var(--ink); }
.icon:disabled { opacity: .45; cursor: default; }
.tabs { display: none; }

/* columns */
main { flex: 1; min-height: 0; display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
.col { min-height: 0; overflow-y: auto; overscroll-behavior: contain; scrollbar-gutter: stable; scrollbar-color: var(--thumb) var(--ground); }
.col + .col { border-left: 1px solid var(--hair); }
.col-head {
  position: sticky; top: 0; z-index: 5; display: flex; align-items: baseline; justify-content: space-between; gap: 16px;
  padding: 12px var(--gutter); background: var(--raised); border-bottom: 1px solid var(--hair);
}
h2 { font-size: 14px; line-height: 20px; font-weight: 600; }
.col-meta { font-size: 12px; line-height: 16px; color: var(--muted); text-align: right; }
.list { padding-bottom: 48px; }
.empty { padding: 24px var(--gutter); color: var(--muted); font-size: 13px; }

/* rows: one depth scale, one right gutter */
.row {
  --depth: 0; display: grid; grid-template-columns: minmax(0, 1fr) auto; column-gap: 12px; align-items: baseline;
  padding-block: 8px; padding-inline: calc(var(--gutter) + var(--depth) * var(--step)) var(--gutter);
  color: inherit; text-decoration: none; font-size: 13px; line-height: 20px; font-weight: 400;
}
.row.is-hidden { display: none; }
a.row { cursor: pointer; }
a.row:hover { background: var(--s100); }
a.row:focus-visible { outline: 2px solid var(--brand); outline-offset: -2px; border-radius: 4px; }
.row.is-rel { background: var(--rel-fill); }
.row.is-sel { background: var(--sel-fill); box-shadow: inset 3px 0 0 var(--brand); }
.row.is-rel .tail::before { content: "Linked"; font-size: 12px; line-height: 16px; font-weight: 500; color: var(--brand); }
.hd { padding-block: 12px 4px; }
.hd .label { font-weight: 600; }
.hd.lvl-0 .label, .hd.lvl-1 .label { font-size: 14px; }
.hd.lvl-2 .label { font-size: 13px; }
.hd.empty-hd .label { color: var(--muted); }
.hd.top-hd { padding-top: 20px; border-top: 1px solid var(--hair); }
.list > .hd.top-hd:first-child { border-top: 0; padding-top: 12px; }
.hd .n, .tail { font-size: 12px; line-height: 16px; color: var(--muted); white-space: nowrap; }
.hd .n { font-family: var(--mono); }
.label { min-width: 0; overflow-wrap: anywhere; }
.mono { font-family: var(--mono); font-size: 12px; overflow-wrap: anywhere; }
.label code, .more code { font-family: var(--mono); font-size: 12px; padding: 0 4px; border-radius: 5px; background: var(--s200); overflow-wrap: anywhere; }
.tail { display: inline-flex; align-items: center; gap: 8px; justify-self: end; }
.tail b { font-weight: 600; color: var(--ink); }
.tail .sep { margin: 0 -2px; }

/* statements and logged differences: id, text, status */
.it { grid-template-columns: 52px minmax(0, 1fr) auto; }
.it .id { font-family: var(--mono); font-size: 12px; color: var(--muted); }
.is-sel .id { color: var(--brand); font-weight: 500; }
.ms { font-family: var(--mono); font-size: 12px; color: var(--muted); }
.pill { font-size: 12px; line-height: 16px; font-weight: 500; padding: 2px 6px; border-radius: 5px; color: var(--warn); background: var(--warn-tint); }
.pill.s-carried { color: var(--ok); background: var(--ok-tint); }
.pill.s-planned { color: var(--muted); background: var(--s200); }

/* architecture rows */
.t-package { padding-block: 16px 8px; border-top: 1px solid var(--hair); }
.list > .t-package:first-child { border-top: 0; padding-top: 12px; }
.t-package .label { font-size: 14px; font-weight: 600; }
.t-package .path { margin-left: 8px; font-family: var(--mono); font-size: 12px; font-weight: 400; color: var(--muted); }
.t-module .label, .t-aws .label, .t-test .label, .t-check .label { font-family: var(--mono); font-size: 12px; }
.t-aws .path { margin-left: 8px; color: var(--muted); }
.summary { grid-column: 1 / -1; min-width: 0; margin-top: 2px; font-size: 13px; line-height: 20px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sym { grid-template-columns: 52px minmax(0, 1fr) auto; padding-block: 4px; }
.sym .k { font-size: 12px; color: var(--muted); }
.sym .label { font-family: var(--mono); font-size: 12px; }
.sym .impl { color: var(--muted); }

/* the selected row's detail, a sibling after the row */
.more {
  --depth: 0; display: none; padding-block: 4px 12px; padding-inline: calc(var(--gutter) + var(--depth) * var(--step)) var(--gutter);
  background: var(--more-fill); box-shadow: inset 3px 0 0 var(--brand); font-size: 12px; line-height: 18px;
}
.more-statement, .more-deviation, .more-port, .more-adapter { padding-inline-start: calc(var(--gutter) + var(--depth) * var(--step) + 64px); }
.row.is-sel:not(.is-hidden) + .more { display: block; }
.more dl { display: grid; grid-template-columns: 88px minmax(0, 1fr); gap: 6px 12px; margin: 0; }
.more dt { color: var(--muted); }
.more dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
.more ul { margin: 0; padding: 0; list-style: none; }
.more li + li { margin-top: 6px; }
.more .gap { margin-left: 8px; }
.more .file { display: block; color: var(--muted); }
.more .realized { display: block; }
.chips { display: inline-flex; flex-wrap: wrap; gap: 4px; margin-right: 8px; }
.chip { font-family: var(--mono); font-size: 12px; line-height: 16px; padding: 1px 5px; border-radius: 5px; color: var(--warn); background: var(--warn-tint); }
.tests { margin-top: 8px; }
.tests summary { cursor: pointer; width: max-content; color: var(--ink); font-weight: 500; border-radius: 4px; }
.tests summary:focus-visible { outline: 2px solid var(--brand); outline-offset: 2px; }
.tests summary:hover { color: var(--brand); }
.tests ul { margin-top: 6px; padding-left: 100px; }
.tests .name { display: block; }

/* 768px and below: Spec and Architecture tabs, a filter menu, 44px targets */
@media (max-width: 768px) {
  :root { --gutter: 16px; --step: 12px; }
  .top { padding: 12px var(--gutter) 8px; }
  .top-row { flex-wrap: wrap; gap: 8px; }
  .top-row.second { margin-top: 8px; }
  .search { width: 100%; }
  .search input { height: 44px; }
  .hint { display: none; }
  .filter { width: 100%; }
  .filter-btn {
    display: inline-flex; align-items: center; gap: 8px; min-height: 44px; min-width: 44px; padding: 0 12px; width: 100%;
    border: 1px solid var(--border); border-radius: 6px; background: var(--raised); cursor: pointer; font-size: 14px;
  }
  .filter-btn svg { margin-left: auto; color: var(--muted); }
  .stats {
    display: none; position: absolute; top: calc(100% + 4px); left: 0; right: 0; z-index: 20; flex-direction: column; gap: 0; padding: 4px;
    background: var(--raised); border: 1px solid var(--border); border-radius: 12px; box-shadow: var(--shadow-float); overflow: visible;
  }
  .filter.open .stats { display: flex; }
  .stat { height: auto; min-height: 44px; border: 0; justify-content: flex-start; font-size: 14px; }
  .stat .stat-label { flex: 1; text-align: left; }
  .stat[aria-pressed="true"] { border: 0; }
  .selbar { width: 100%; }
  .sel-kind { display: none; }
  .sel-rel { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
  .tests summary { display: list-item; min-height: 44px; min-width: 44px; padding-block: 12px; line-height: 20px; }
  .sel-id { flex: none; }
  .sel-label { display: block; flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--muted); }
  .icon, .btn { min-height: 44px; min-width: 44px; }
  .tabs { display: flex; flex: none; background: var(--raised); border-bottom: 1px solid var(--hair); padding: 0 var(--gutter); gap: 8px; }
  .tab {
    flex: 1; min-height: 44px; border: 0; background: none; cursor: pointer; font-size: 14px; font-weight: 500; color: var(--muted);
    box-shadow: inset 0 -2px 0 transparent;
  }
  .tab[aria-selected="true"] { color: var(--ink); box-shadow: inset 0 -2px 0 var(--brand); }
  .tab-n { margin-left: 4px; font-size: 12px; font-weight: 500; color: var(--brand); }
  main { display: block; }
  main > .col { height: 100%; overflow-y: auto; min-height: 0; }
  main[data-tab="left"] > #right, main[data-tab="right"] > #left { display: none; }
  .col + .col { border-left: 0; }
  .col-head { padding: 8px var(--gutter); }
  .col-head h2 { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
  .col-meta { text-align: left; }
  a.row { min-height: 44px; align-content: center; }
  .list { padding-bottom: 24px; }
  .t-package .path { display: none; }
  .tests ul { padding-left: 0; }
}

/* 480px and below: the status moves under the text; nothing is clamped */
@media (max-width: 480px) {
  .it { grid-template-columns: 48px minmax(0, 1fr); }
  .it .tail { grid-column: 2; grid-row: 2; justify-self: start; margin-top: 4px; }
  .more-statement, .more-deviation, .more-port, .more-adapter { padding-inline-start: calc(var(--gutter) + var(--depth) * var(--step) + 56px); }
  .more dl { grid-template-columns: 72px minmax(0, 1fr); }
  .summary { white-space: normal; }
}
@media (prefers-reduced-motion: reduce) { html { scroll-behavior: auto; } }
`;
