(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const put = (id, value) => { $(id).textContent = value; };
  function node(tag, className, text) {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text != null) element.textContent = text;
    return element;
  }
  const outcomes = new Map([
    ['protected', ['Protected', 'Review proposed test', '✳']],
    ['caught', ['Caught', 'No test needed', '✓']],
    ['review', ['Review', 'Investigate coverage', '◐']],
    ['error', ['Error', 'Inspect failure', '!']],
  ]);
  const filterLabels = new Map([
    ['all', 'All outcomes'],
    ['protected', 'New tests (Protected)'],
    ['caught', 'Already covered (Caught)'],
    ['review', 'Needs review'],
    ['error', 'Failed'],
  ]);
  const date = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
  const time = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZone: 'UTC' });
  const stamp = (value) => typeof value === 'string' ? Date.parse(value) : Number.NaN;
  const clock = (value) => Number.isFinite(value) ? time.format(value) : '—';
  const byTime = (a, b) => (stamp(a.time) || 0) - (stamp(b.time) || 0);
  const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

  function gateURL(value) {
    if (typeof value !== 'string') return '';
    try {
      const url = new URL(value);
      return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : '';
    } catch { return ''; }
  }
  function setGateLink(link, gate) {
    const href = gateURL(gate?.url);
    link.hidden = !href;
    if (href) link.href = href;
  }
  function duration(ms) {
    const seconds = Math.floor(Math.max(0, ms) / 1000);
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor(seconds / 60) % 60;
    return hours ? `${hours}h ${minutes}m` : minutes ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
  }

  const studioLink = $('studio-link');
  if (studioLink && /^\/(?:runs\/|demo-report|report)/.test(location.pathname)) {
    studioLink.hidden = false;
    $('setup-link').href = '/setup/';
  }

  function renderReport(shiftData) {
    const shift = shiftData || {};
    window.SHIFT = shift;
    const repository = shift.mode === 'repository';
    const mode = repository ? 'repository' : shift.mode === 'live' ? 'live' : shift.mode === 'rehearsal' ? 'rehearsal' : 'unknown';
    const run = { repository: 'Repository check', live: 'Live run', rehearsal: 'Rehearsal', unknown: 'No run data' }[mode];
    const rows = (Array.isArray(shift.rows) ? shift.rows : []).filter((row) => row && outcomes.has(row.status));
    const events = (Array.isArray(shift.events) ? shift.events : []).filter(Boolean);
    const total = Math.max(rows.length, Number.isSafeInteger(shift.total) ? shift.total : 0);
    const remaining = total - rows.length;
    const counts = Object.fromEntries([...outcomes.keys()].map((key) => [key, rows.filter((row) => row.status === key).length]));
    const startStamp = stamp(shift.started);
    const updateStamp = stamp(events.findLast(e => e.label === 'Shift closed')?.time ?? shift.updated);

    $('empty-loader').hidden = mode !== 'unknown';

    const failedGate = rows.slice().sort(byTime).reverse().find((row) => row.gate?.status === 'FAIL');
    const gated = rows.filter((row) => row.gate?.status === 'PASS');
    const pendingGate = rows.find((row) => !['PASS', 'FAIL'].includes(row.gate?.status));
    const gate = failedGate ? 'FAIL' : rows.length && !remaining && shift.finished && gated.length === rows.length ? 'PASS' : 'Pending';
    const gateRow = failedGate || pendingGate || gated[gated.length - 1];
    const gateNote = failedGate ? 'At least one reported Sonar gate failed.' : gate === 'PASS'
      ? 'All reported Sonar gates passed. Proposed tests still need human review.'
      : `${gated.length} of ${rows.length} reported gates passed. No final pass recorded.`;
    const unresolved = counts.review + counts.error;
    const lead = rows.find(r => r.status === 'protected');
    const trial = lead?.details?.proof?.trials?.[0];
    const isTrial = lead?.id === 'trial-expiry' && lead.candidate?.args?.[0] === 14 &&
      trial?.original === false && trial.mutant === true;
    const story = isTrial ? 'On day 14, the original rule denied trial access. A simulated change allowed it. The proposed test caught the difference.'
      : lead ? 'A proposed test caught a simulated change to this rule. ' + lead.title + '.'
      : rows.length ? 'No new regression tests were verified.' : 'Waiting for the first result.';
    const priority = counts.error ? 'Inspect the failed checks first.' : counts.review ? 'Investigate the unproven cases first.'
      : lead ? 'Review the proposed tests.' : remaining ? 'More results are due.' : 'No tests need review.';
    const block = gate === 'FAIL' ? 'Export held. Sonar failed.' : gate === 'Pending' ? 'Export held. Sonar unconfirmed.'
      : mode === 'rehearsal' ? 'Rehearsal only.' : 'Sonar passed. Export requires a fresh check.';
    const exportStatus = shift.exported ? 'Review export ready. Sonar passed at export.' : block;
    put('hold', mode === 'unknown' ? 'No run loaded yet.' : exportStatus);
    put('h1', lead ? (isTrial ? 'The day 14 test we missed' : 'A gap in the tests') : 'Good morning.');
    put('next', unresolved ? 'Inspect unresolved cases' : lead ? 'Review proposed tests' : 'View the ledger');
    $('next').href = (!unresolved && !lead) ? '#ledger' : '#queue';
    if (repository) {
      document.querySelector('.mast__meta').textContent = shift.repository;
      put('h1', counts.review ? plural(counts.review, 'change') + ' survived' : 'Boundary checks');
      put('hold', 'Revision ' + (shift.revision || '').slice(0, 8));
      document.querySelector('.fig--protected dt').textContent = 'Comparisons';
      document.querySelector('.fig--protected .fig__sub').textContent = 'checked with npm test';
      document.querySelector('.fig--caught dt').textContent = 'Detected';
      document.querySelector('.foot p').textContent = 'Repository check · Tests ran in a disposable checkout. No changes were pushed.';
    } else {
      const meta = document.querySelector('.mast__meta');
      const sep = node('span', '', '/');
      sep.setAttribute('aria-hidden', 'true');
      meta.replaceChildren(document.createTextNode('Mutation crew handover '), sep, document.createTextNode(' SaaS billing'));
      document.querySelector('.fig--protected dt').textContent = 'Proposed tests';
      document.querySelector('.fig--protected .fig__sub').textContent = 'verified against both rules';
      document.querySelector('.fig--caught dt').textContent = 'Already covered';
      document.querySelector('.foot p').textContent = 'Daybreak · Proposed tests are pending human review. Nothing on this page has been merged.';
    }
    const repositoryBrief = shift.repository + '. The original test run passed. With simulated changes, ' + counts.review + ' still passed, ' + counts.caught + ' failed and ' + counts.error + ' were inconclusive.';
    const brief = repository ? repositoryBrief : story + ' ' + rows.length + ' of ' + total + ' cases reported. ' + priority;
    function narration() {
      const reader = $('reader').value.trim();
      const text = 'Good morning' + (reader ? ', ' + reader : '') + '. ' + run + '. ' + brief +
        (repository ? ' Inspect the results before changing tests.' : ' ' + counts.protected + ' proposed tests. ' + counts.caught + ' already covered. ' +
        counts.error + ' failed. ' + counts.review + ' unproven. ' + exportStatus + ' Nothing was merged.');
      put('script', text);
      return text;
    }
    put('eb-date', Number.isFinite(startStamp) ? date.format(startStamp) : 'Morning handover');
    put('eb-mode', run);
    $('eb-mode').dataset.mode = mode;
    put('eb-state', mode === 'unknown' ? '' : shift.finished ? 'Run complete' : 'Partial snapshot');
    put('eb-updated', Number.isFinite(updateStamp) ? `Updated ${clock(updateStamp)} UTC` : '');
    put('lede', brief);
    put('fig-protected', repository ? rows.length : counts.protected);
    put('fig-caught', counts.caught);
    put('fig-open', unresolved);
    put('fig-open-sub', `${counts.review} unproven · ${counts.error} failed`);
    put('fig-gate', shift.exported ? 'PASS' : gate);
    put('fig-gate-sub', shift.exported ? 'Sonar at export' : 'Sonar quality gate');
    $('decision').dataset.gate = gate;
    put('dec-word', gate);
    put('dec-line', `${gateNote}${gateRow?.gate?.reason ? ` ${gateRow.gate.reason}` : ''}`);
    if (shift.exported) {
      $('decision').dataset.gate = 'PASS';
      put('dec-word', 'Passed at export');
      put('dec-line', `Sonar passed for the exported revision. During the run, ${gated.length} of ${rows.length} cases recorded a pass. ${counts.error} failed to complete. No changes were merged.`);
      put('eb-mode', 'Live run snapshot');
    }
    if (repository) {
      const status = rows[0]?.gate;
      const decision = status?.status === 'UNKNOWN' ? 'Unknown' : gate;
      put('fig-gate', decision);
      put('dec-word', decision);
      put('dec-line', status?.reason || 'No gate queried');
      put('fig-open-sub', counts.review + ' survived · ' + counts.error + ' errors');
    }
    setGateLink($('dec-link'), gateRow?.gate?.url ? gateRow.gate : gated[0]?.gate);
    put('plate-note', 'Daybreak / 01');

    window.mountVoice({ shift, fallback: narration });

    $('filters').replaceChildren();
    $('rows').replaceChildren();
    $('tl-bar').replaceChildren();
    $('tl-axis').replaceChildren();
    $('legend').replaceChildren();
    $('log-list').replaceChildren();

    const ledger = new Map();
    let filter = 'all';
    let searchQuery = '';
    const filterButtons = new Map();
    const searchInput = $('lg-search');
    if (searchInput) searchInput.value = '';

    function applyFilter(key) {
      filter = key;
      const q = searchQuery.trim().toLowerCase();
      let shown = 0;
      for (const [value, button] of filterButtons) button.setAttribute('aria-pressed', String(key === value));
      for (const [row, entry] of ledger) {
        const matchesOutcome = key === 'all' || row.status === key;
        const matchesSearch = !q ||
          String(row.title || '').toLowerCase().includes(q) ||
          String(row.id || '').toLowerCase().includes(q) ||
          String(row.change || '').toLowerCase().includes(q) ||
          String(row.proof || '').toLowerCase().includes(q);
        const visible = matchesOutcome && matchesSearch;
        entry.item.hidden = !visible;
        if (visible) shown++;
      }
      put('lg-count', `${shown} shown / ${rows.length} reported${remaining ? ` / ${total} planned` : ''}`);
      $('rows-empty').hidden = shown > 0;
      if (!shown) put('rows-empty', rows.length ? 'No results match this filter or search.' : 'No results yet. The ledger fills as the crew reports.');
    }

    if (searchInput) {
      searchInput.oninput = () => {
        searchQuery = searchInput.value;
        applyFilter(filter);
      };
    }

    for (const [key, label] of filterLabels) {
      const button = node('button', 'filter', label);
      button.type = 'button';
      button.append(node('span', 'filter__count', key === 'all' ? rows.length : counts[key]));
      button.addEventListener('click', () => applyFilter(key));
      filterButtons.set(key, button);
      $('filters').append(button);
    }

    function detail(label, text, className = '') {
      const section = node('section', `detail ${className}`);
      section.append(node('h3', 'label', label), node('p', 'detail__text', text));
      return section;
    }
    const comparisons = {
      protected: 'Original: proposed test passed. Mutant: proposed test failed. Independently verified; human review pending.',
      caught: 'Baseline already caught the mutant. No additional test was needed.',
      review: 'A passing original and failing mutant have not been verified.',
      error: 'The run failed; no verified comparison is available.',
    };
    rows.forEach((row, index) => {
      const [label, action, mark] = outcomes.get(row.status);
      const item = node('li', 'row');
      const details = node('details', 'row__details');
      const summary = node('summary', 'row__summary');
      const name = node('span', 'row__name');
      name.append(node('strong', '', row.title || 'Untitled mutant'), node('span', 'row__id', row.id || ''));
      const arrow = node('span', 'row__arrow', '+');
      arrow.setAttribute('aria-hidden', 'true');
      const badge = node('span', `outcome tone-${row.status}`);
      const glyph = node('span', 'outcome__mark', mark);
      glyph.setAttribute('aria-hidden', 'true');
      badge.append(glyph, node('span', '', label));
      const when = node('time', 'row__time', clock(stamp(row.time)));
      if (Number.isFinite(stamp(row.time))) when.dateTime = row.time;
      summary.append(node('span', 'row__num', String(index + 1).padStart(2, '0')), name, badge, node('span', 'row__action', action), when, arrow);
      const body = node('div', 'row__body');
      body.append(detail('Before / after', row.change || 'No change description supplied.', 'detail--change'));
      body.append(detail('Actual proof', row.proof || 'No proof supplied.', 'detail--proof'));
      if (row.status === 'error') body.append(detail('Next step', followUp(row)));
      const notes = [row.brief, row.advice].filter(Boolean).join('\n\n');
      body.append(detail('Verification', repository ? row.brief : comparisons[row.status]), detail('Agent notes', notes || 'No notes supplied.'));
      const rowGate = ['PASS', 'FAIL'].includes(row.gate?.status) ? row.gate.status : 'UNKNOWN';
      const gateDetail = detail('Sonar gate', `${rowGate}${row.gate?.reason ? ` — ${row.gate.reason}` : ''}`);
      const link = node('a', 'link', 'Open gate in Sonar ↗');
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      setGateLink(link, row.gate);
      gateDetail.append(link);
      body.append(gateDetail);
      const candidate = row.candidate;
      if (candidate && Array.isArray(candidate.args) && candidate.args.every(Number.isFinite) &&
        (typeof candidate.expected === 'boolean' || Number.isFinite(candidate.expected))) {
        const json = JSON.stringify({ args: candidate.args, expected: candidate.expected }, null, 2);
        const test = node('section', 'detail detail--test');
        const code = node('code', '', json);
        const pre = node('pre');
        pre.append(code);
        const copy = node('button', 'btn', 'Copy JSON test');
        copy.type = 'button';
        const notice = node('span', 'copy-note');
        notice.setAttribute('role', 'status');
        copy.addEventListener('click', async () => {
          try {
            await navigator.clipboard.writeText(json);
            notice.textContent = 'Copied.';
          } catch {
            const selection = window.getSelection();
            if (selection) {
              const range = document.createRange();
              range.selectNodeContents(code);
              selection.removeAllRanges();
              selection.addRange(range);
            }
            notice.textContent = selection ? 'JSON selected. Use your copy shortcut.' : 'Clipboard unavailable. Select and copy the JSON above.';
          }
        });
        test.append(node('h3', 'label', 'Candidate test'), pre, copy, notice);
        body.append(test);
      }
      details.append(summary, body);
      item.append(details);
      $('rows').append(item);
      ledger.set(row, { item, details, summary });
    });
    applyFilter('all');
    function openEvidence(row) {
      searchQuery = '';
      if (searchInput) searchInput.value = '';
      applyFilter('all');
      const entry = ledger.get(row);
      entry.details.open = true;
      entry.summary.focus();
      entry.summary.scrollIntoView({ block: 'start' });
    }
    function followUp(row) {
      if (row.status !== 'error') return row.title || row.id;
      if (!repository && row.id === 'overage-alert') {
        const scout = events.some(e => e.label === 'overage-alert / workflow.step.started scout');
        const finished = events.some(e => e.label === 'overage-alert / workflow.step.finished scout');
        const reason = scout && !finished ? 'The scout started but never reported a result.' : 'The check was interrupted.';
        return 'Overage alert. ' + reason + ' Inspect the run log, then retry at 10,000 and 10,001 events.';
      }
      return (row.title || row.id) + '. Inspect the run log before retrying.';
    }
    const firstIssue = rows.find(r => r.status === 'error') || rows.find(r => r.status === 'review');
    if (firstIssue?.id === 'overage-alert' && !repository && counts.error === 1) {
      put('next', 'Inspect the overage alert');
      $('next').onclick = event => { event.preventDefault(); openEvidence(firstIssue); };
      put('lede', story + ' One check was interrupted.');
    } else {
      $('next').onclick = null;
    }
    const copy = $('copy-brief');
    copy.onclick = async () => {
      const summary = [
        'Daybreak / ' + run + (Number.isFinite(startStamp) ? ' / ' + date.format(startStamp) : ''),
        repository ? repositoryBrief : story,
        repository ? '' : rows.length + ' of ' + total + ' reported. ' + counts.protected + ' proposed, ' + counts.caught + ' already covered, ' + unresolved + ' unresolved.',
        firstIssue ? 'First up: ' + followUp(firstIssue) : '',
        repository ? '' : exportStatus + ' Nothing was merged.'
      ].filter(Boolean).join('\n');
      try {
        await navigator.clipboard.writeText(summary);
        put('copy-brief', 'Brief copied');
        setTimeout(() => put('copy-brief', 'Copy team brief'), 2500);
      } catch {
        const field = $('brief-text');
        field.value = summary;
        field.hidden = false;
        field.focus();
        field.select();
      }
    };
    window.mountQueue({ rows, open: openEvidence, followUp });
    window.mountAlerts({ shift, rows, events, run, openEvidence, followUp });

    const ordered = [...rows].filter((row) => Number.isFinite(stamp(row.time))).sort(byTime);
    const first = stamp(ordered[0]?.time);
    const start = Number.isFinite(startStamp) ? Math.min(startStamp, Number.isFinite(first) ? first : startStamp) : first;
    const last = stamp(ordered[ordered.length - 1]?.time);
    const end = Math.max(...[start, last, updateStamp].filter(Number.isFinite));
    const elapsed = Number.isFinite(start) && Number.isFinite(end) ? end - start : 0;
    const defaultReadout = ordered.length ? 'Focus or hover a segment to inspect it. Activate it to open the ledger entry.' : 'No timed results available yet.';
    $('tl').dataset.mode = mode;
    put('tl-meta', `${run} / ${plural(ordered.length, 'timed result')}${rows.length > ordered.length ? ` / ${rows.length - ordered.length} without timestamps` : ''}`);
    put('tl-start', Number.isFinite(start) ? `${clock(start)} UTC` : '—');
    put('tl-dur', Number.isFinite(start) ? `${duration(elapsed)} elapsed` : 'Awaiting timestamps');
    put('tl-end', Number.isFinite(end) ? `${clock(end)} UTC` : '—');
    put('tl-readout', defaultReadout);
    $('tl-readout').setAttribute('aria-live', 'polite');
    const axis = $('tl-axis');
    for (let tick = 0; tick <= 8; tick++) axis.append(node('span'));
    let previous = start;
    for (const row of ordered) {
      const edge = stamp(row.time);
      const span = edge - previous;
      const [label, , mark] = outcomes.get(row.status);
      const interval = row !== ordered[0] ? `${duration(span)} since previous result`
        : start === startStamp ? `${duration(span)} since run start` : 'First timed result';
      const description = `${run} · ${row.title || row.id || 'Mutant'} · ${label} · ${clock(edge)} UTC · ${interval}`;
      const item = node('div', `tl__item tone-${row.status}`);
      item.setAttribute('role', 'listitem');
      item.style.flexGrow = elapsed ? span / elapsed : 1;
      const button = node('button', 'tl__segment', mark);
      button.type = 'button';
      button.setAttribute('aria-label', description);
      button.addEventListener('focus', () => put('tl-readout', description));
      button.addEventListener('pointerenter', () => put('tl-readout', description));
      button.addEventListener('click', () => {
        if (filter !== 'all' && filter !== row.status) applyFilter('all');
        const entry = ledger.get(row);
        entry.details.open = true;
        entry.summary.focus();
      });
      item.append(button);
      $('tl-bar').append(item);
      previous = edge;
    }
    if (!ordered.length || end > previous) {
      const tail = node('div', 'tl__rest', ordered.length ? '' : 'Awaiting results');
      tail.setAttribute('role', 'listitem');
      if (ordered.length) tail.setAttribute('aria-label', `${duration(end - previous)} after the last result`);
      tail.style.flexGrow = ordered.length && elapsed ? (end - previous) / elapsed : 1;
      $('tl-bar').append(tail);
    }
    for (const [key, [label, , mark]] of outcomes) {
      const entry = node('li', `tone-${key}`);
      entry.append(node('span', 'legend__ink', mark), node('span', '', label));
      entry.firstChild.setAttribute('aria-hidden', 'true');
      $('legend').append(entry);
    }
    $('legend').append(node('li', 'legend__note', 'Width ≈ time between results · colored stripes = rehearsal · gray = no result'));

    put('ev-meta', `${events.length} ${events.length === 1 ? 'entry' : 'entries'}`);
    $('log-empty').hidden = events.length > 0;
    for (const event of [...events].sort(byTime)) {
      const item = node('li', 'log__entry');
      const at = stamp(event.time);
      const when = node('time', '', Number.isFinite(at) ? `${date.format(at)} · ${clock(at)} UTC` : 'Time not recorded');
      if (Number.isFinite(at)) when.dateTime = event.time;
      item.append(when, node('span', '', event.label || 'Unnamed event'));
      $('log-list').append(item);
    }
  }

  $('print').addEventListener('click', () => window.print());
  $('log').addEventListener('toggle', () => put('log-summary', $('log').open ? 'Hide event log' : 'Show event log'));

  const fileInput = $('json-file-input');
  if (fileInput) {
    fileInput.addEventListener('change', async () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      $('json-load-error').hidden = true;
      try {
        const parsed = JSON.parse(await file.text());
        if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.rows)) {
          throw new Error('Expected a Daybreak shift.json or report.json with a rows array.');
        }
        renderReport(parsed);
      } catch (error) {
        $('json-load-error').hidden = false;
        $('json-load-error').textContent = error.message;
      }
    });
  }

  let printState;
  window.addEventListener('beforeprint', () => {
    if (printState) return;
    printState = [...document.querySelectorAll('details')].map((element) => [element, element.open]);
    printState.forEach(([element]) => { element.open = true; });
  });
  window.addEventListener('afterprint', () => {
    printState?.forEach(([element, open]) => { element.open = open; });
    printState = null;
  });

  // The plate is engraved from fixed geometry and a seeded grain; it never consumes report data.
  function drawPlate() {
    const art = $('art');
    const ns = 'http://www.w3.org/2000/svg';
    const width = 900;
    const height = 780;
    art.setAttribute('viewBox', `0 0 ${width} ${height}`);
    let seed = 1939;
    function rng() {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
      return seed / 4294967296;
    }
    function ink(tag, attrs, parent = art) {
      const element = document.createElementNS(ns, tag);
      for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, value);
      parent.append(element);
      return element;
    }
    const path = (d, attrs, parent) => ink('path', { d, ...attrs }, parent);
    const rect = (x, y, w, h, fill, parent) => ink('rect', { x, y, width: w, height: h, fill }, parent);
    const defs = ink('defs', {});
    const sunClip = ink('clipPath', { id: 'plate-sun' }, defs);
    ink('circle', { cx: 567, cy: 285, r: 161 }, sunClip);
    rect(0, 0, width, height, '#f0e0bf');

    let grain = '';
    for (let i = 0; i < 2700; i++) {
      grain += `M${(rng() * width).toFixed(1)} ${(rng() * height).toFixed(1)}h${(.25 + rng() * 2).toFixed(1)}`;
    }
    path(grain, { fill: 'none', stroke: '#6f4f35', opacity: '.21', 'stroke-width': '.7' });
    const sun = ink('g', { 'clip-path': 'url(#plate-sun)' });
    rect(395, 120, 341, 329, '#ec5019', sun);
    let cuts = '';
    for (let i = 0; i < 208; i++) {
      const x = (386 + rng() * 360).toFixed(1);
      const y = (129 + rng() * 316).toFixed(1);
      cuts += `M${x} ${y}q${(7 + rng() * 28).toFixed(1)} -.9 ${(19 + rng() * 65).toFixed(1)} .3`;
    }
    path(cuts, { fill: 'none', stroke: '#ffb36f', opacity: '.57', 'stroke-width': '.85' }, sun);

    const clouds = [
      [55, 111, 270, 26], [651, 101, 223, 21], [15, 230, 344, 32],
      [217, 333, 224, 15], [683, 246, 217, 20], [748, 351, 156, 12], [24, 369, 173, 12],
    ];
    for (const [x, y, w, h] of clouds) {
      path(`M${x} ${y}q${w * .14} -3 ${w * .29} ${-h * .31}q${w * .1} ${-h * .6} ${w * .24} ${-h * .19}q${w * .1} ${-h * .42} ${w * .24} ${h * .16}L${x + w} ${y + 2}Q${x + w * .53} ${y + h * .65} ${x} ${y}Z`, { fill: '#f7e9cb', opacity: '.91' });
      let lines = '';
      for (let j = 0; j < 13; j++) {
        const a = x + rng() * w * .69;
        lines += `M${a.toFixed(1)} ${(y + (rng() - .55) * h).toFixed(1)}q${(w * .12).toFixed(1)} -2 ${(w * (.1 + rng() * .19)).toFixed(1)} 0`;
      }
      path(lines, { fill: 'none', stroke: '#866e51', opacity: '.64', 'stroke-width': '.85', 'stroke-linecap': 'round' });
    }
    for (const [x, y, scale] of [[224, 187, 1], [260, 172, .68], [290, 197, .78], [333, 156, .46], [741, 172, .67], [770, 160, .5], [794, 181, .46]]) {
      path('M-18 -4Q-8 -7 0 2Q8 -8 18 -6Q7 -3 1 5L-1 5Q-10 -3 -18 -4Z', { fill: '#263f38', transform: `translate(${x} ${y}) scale(${scale})` });
    }

    const layers = [
      ['#657a69', '#eeddb8', [[0, 405], [76, 379], [127, 338], [163, 321], [201, 356], [239, 366], [287, 405], [337, 430], [390, 411], [455, 420], [512, 390], [558, 399], [619, 364], [660, 381], [712, 364], [750, 322], [788, 336], [836, 296], [900, 333]]],
      ['#375a50', '#b1ae8d', [[0, 466], [63, 429], [119, 420], [172, 389], [223, 405], [259, 386], [294, 379], [331, 412], [376, 436], [431, 453], [492, 480], [553, 468], [613, 442], [682, 455], [739, 416], [788, 392], [833, 406], [900, 376]]],
      ['#23473e', '#92a184', [[0, 494], [67, 485], [124, 493], [183, 457], [216, 470], [281, 454], [327, 472], [382, 507], [438, 535], [509, 557], [569, 538], [626, 492], [675, 478], [718, 453], [764, 461], [817, 430], [862, 439], [900, 419]]],
      ['#163932', '#8c9a7d', [[0, 541], [66, 535], [127, 568], [176, 559], [229, 589], [300, 605], [367, 621], [431, 610], [500, 636], [570, 605], [629, 583], [678, 590], [740, 566], [801, 524], [848, 530], [900, 494]]],
      ['#112d28', '#697d64', [[0, 601], [81, 619], [155, 646], [212, 666], [279, 659], [358, 695], [434, 713], [510, 696], [587, 674], [638, 685], [698, 663], [753, 619], [812, 601], [854, 564], [900, 552]]],
    ];
    const ridge = (pts, x) => {
      const j = pts.findIndex(([px]) => px >= x);
      if (j < 1) return pts[j === 0 ? 0 : pts.length - 1][1];
      const [ax, ay] = pts[j - 1];
      const [bx, by] = pts[j];
      return ay + (by - ay) * (x - ax) / (bx - ax);
    };
    layers.forEach(([fill, etch, pts], layer) => {
      const crest = `M${pts.map((pt) => pt.join(' ')).join('L')}`;
      const shape = `${crest}V${height}H0Z`;
      const outline = ink('clipPath', { id: `plate-ridge-${layer}` }, defs);
      path(shape, {}, outline);
      path(shape, { fill });
      const contours = ink('g', { 'clip-path': `url(#plate-ridge-${layer})`, fill: 'none', stroke: etch, 'stroke-linecap': 'round' });
      let long = '';
      for (let i = 0; i < 28; i++) {
        const x = rng() * 900;
        const y = ridge(pts, x) + 4 + rng() * 125;
        const w = 24 + rng() * 95;
        const dy = (ridge(pts, x + w) - ridge(pts, x)) * .65 + 4;
        long += `M${x.toFixed(1)} ${y.toFixed(1)}q${(w * .45).toFixed(1)} ${(dy * .1 - 5).toFixed(1)} ${w.toFixed(1)} ${dy.toFixed(1)}`;
      }
      path(long, { opacity: '.51', 'stroke-width': '1.2' }, contours);
      let hatch = '';
      for (let i = 0; i < 760; i++) {
        const x = rng() * width;
        const y = ridge(pts, x) + rng() * (95 + layer * 12);
        const l = 1 + rng() * (12 - layer);
        hatch += `M${x.toFixed(1)} ${y.toFixed(1)}l${(l * (layer % 2 ? -.77 : 1)).toFixed(1)} ${(l * .43).toFixed(1)}`;
      }
      path(hatch, { opacity: '.48', 'stroke-width': '.83' }, contours);
      path(crest, { stroke: etch, fill: 'none', opacity: '.52', 'stroke-width': '1.15' });
      if (!layer) return;
      const forests = ink('g', { fill: ['#375a50', '#264a40', '#193c34', '#112f29', '#0c2622'][layer] });
      for (let x = -8; x < width + 10; x += 3 + rng() * (4 + layer)) {
        const y = ridge(pts, x) + rng() * (4 + layer * 2);
        const h = (3 + rng() ** 1.8 * (13 + layer * 11)) * (layer === 4 && x > 305 && x < 640 ? .57 : 1);
        const w = h * (.16 + rng() * .12);
        const lean = (rng() - .5) * w;
        path('M0 1V-.06L-1 0l.34-.23-.25.04.43-.3-.25.06.43-.34-.19.06.4-.67.4.66-.17-.03.42.3-.22-.05.44.29-.24-.04L1 0 .12-.06V1Z', { transform: `translate(${x.toFixed(1)} ${y.toFixed(1)}) matrix(${w.toFixed(2)} 0 ${(-lean).toFixed(2)} ${h.toFixed(2)} 0 0)` }, forests);
      }
    });
    ink('rect', { x: 10, y: 10, width: 880, height: 760, fill: 'none', stroke: '#f0e0bf', opacity: '.6' });
  }

  renderReport(window.SHIFT || {});
  drawPlate();
})();
