(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  };

  const STATUS_META = {
    protected: {
      label: 'New Test Proposed',
      short: 'Protected',
      explain: 'Baseline missed the bug; Daybreak verified a catching test 3 times.',
      cls: 'tone-protected'
    },
    caught: {
      label: 'Already Covered',
      short: 'Caught',
      explain: 'Existing baseline tests already failed when this bug was injected.',
      cls: 'tone-caught'
    },
    review: {
      label: 'Needs Investigation',
      short: 'Review',
      explain: 'Bug survived tests and no catching test has been verified yet.',
      cls: 'tone-review'
    },
    error: {
      label: 'Check Failed',
      short: 'Error',
      explain: 'The check stopped or timed out before completing.',
      cls: 'tone-error'
    }
  };

  const PIPELINE_STEPS = ['probe', 'scout', 'propose', 'verify', 'editor', 'gate'];

  const state = {
    status: null,
    runs: [],
    selectedRunId: null,
    selectedRunData: null,
    labItems: [],
    labFilter: 'all',
    labSearch: '',
    selectedRuleId: null,
    lastDiscover: null,
    lastEval: null,
    activeShiftStatus: 'idle'
  };

  async function api(path, options = {}) {
    const init = {
      method: options.method || 'GET',
      headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
      body: options.body ? JSON.stringify(options.body) : undefined
    };
    const response = await fetch(path, init);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data.error || `Request failed (${response.status})`);
    }
    return data;
  }

  function formatDuration(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return '—';
    const sec = Math.floor(ms / 1000);
    if (sec < 60) return `${sec}s`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m ${sec % 60}s`;
    return `${Math.floor(min / 60)}h ${min % 60}m`;
  }

  function formatDate(iso) {
    if (!iso) return '—';
    const stamp = Date.parse(iso);
    if (!Number.isFinite(stamp)) return '—';
    return new Date(stamp).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  }

  function statusPill(statusKey) {
    const meta = STATUS_META[statusKey] || STATUS_META.error;
    return el('span', `status-pill ${meta.cls}`, meta.label);
  }

  function reportUrlFor(id) {
    return id === '__demo__' ? '/demo-report/' : `/runs/${encodeURIComponent(id)}/report/`;
  }

  // ------------------------------------------------ Navigation Tabs
  function switchTab(tabName) {
    document.querySelectorAll('.nav__tab').forEach(btn => {
      btn.setAttribute('aria-selected', String(btn.dataset.tab === tabName));
    });
    document.querySelectorAll('[data-panel]').forEach(panel => {
      panel.hidden = panel.dataset.panel !== tabName;
    });
    if (location.hash !== '#' + tabName) {
      history.replaceState(null, '', '#' + tabName);
    }
  }

  document.querySelectorAll('.nav__tab, [data-nav]').forEach(node => {
    node.addEventListener('click', event => {
      event.preventDefault();
      const target = node.dataset.tab || node.dataset.nav;
      if (target) switchTab(target);
    });
  });

  // ------------------------------------------------ Environment Status & Readiness
  async function loadStatus() {
    try {
      const data = await api('/api/status');
      state.status = data;
      renderStatus(data);
      renderTargetCard(data);
      updateShiftModeUI();
      if (data.activeShift) renderLiveShift(data.activeShift);
    } catch (error) {
      $('env-pill').className = 'pill pill--err';
      $('env-pill').textContent = 'Server check failed';
    }
  }

  function renderStatus(data) {
    const pill = $('env-pill');
    const liveReady = Boolean(data.env.hasAiKey && data.env.aiModel);
    pill.className = liveReady ? 'pill pill--ok' : 'pill pill--warn';
    pill.textContent = liveReady ? `Live Ready (${data.env.aiModel})` : 'Offline Ready (No .env API key)';

    if (data.target?.nightsmithMode === 'live' && liveReady && !state.modeInitialized) {
      const liveRadio = document.querySelector('input[name="shift-mode"][value="live"]');
      if (liveRadio) liveRadio.checked = true;
      state.modeInitialized = true;
    }

    const rows = [
      ['Node.js runtime', data.nodeVersion, true],
      ['Git executable', data.git.available ? `Ready (${data.git.branch || 'detached'} · ${data.git.revision.slice(0, 7)})` : 'Not found', data.git.available],
      ['AI Provider Key', data.env.hasAiKey ? `Configured (${data.env.aiProvider} · ${data.env.aiBaseUrl})` : 'Not set — needed only for Live / Night shifts', data.env.hasAiKey],
      ['AI Model', data.env.aiModel || 'Not set in .env', Boolean(data.env.aiModel)],
      ['Fast Direct Engine', 'Active for Live Shifts (direct API + 3× verification, avoids CLI hangs)', true],
      ['SonarQube Cloud project', data.env.sonarProjectKey ? `${data.env.sonarProjectKey} (${data.env.sonarBaseUrl})` : 'Not configured', Boolean(data.env.sonarProjectKey)],
      ['Target Repository', data.target?.repo ? `${data.target.repo} → ${data.target.rawPath || data.target.path}` : 'Not configured', Boolean(data.target?.repo)],
      ['Audio narration', data.env.hasTtsModel ? 'OpenAI TTS configured' : data.env.kokoroAvailable ? 'Local Kokoro TTS installed' : 'Browser device speech available (built-in)', true]
    ];

    const list = el('ul', 'readiness-list');
    for (const [label, detail, ok] of rows) {
      const item = el('li', 'readiness-item');
      const left = el('div');
      left.append(el('strong', '', label), el('div', 'muted', detail));
      const badge = el('span', `badge ${ok ? 'badge--teal' : 'badge--neutral'}`, ok ? 'Ready' : 'Optional');
      item.append(left, badge);
      list.append(item);
    }
    $('readiness-body').replaceChildren(list);
  }

  async function renderTargetCard(data) {
    const credsParts = [
      data.env?.hasAiKey ? `AI: ${data.env.aiModel || 'ready'}` : 'AI key: unset',
      data.env?.hasGithubToken ? 'GitHub token: set' : 'GitHub token: public only',
      data.env?.sonarProjectKey ? `Sonar: ${data.env.sonarProjectKey}` : 'Sonar: unset'
    ];
    $('creds-summary').textContent = credsParts.join(' · ');

    if (!$('auto-repo').value && data.target?.repo) $('auto-repo').value = data.target.repo;
    if (data.target?.branch) $('auto-branch').value = data.target.branch;
    if (!$('cfg-model').value && data.env?.aiModel) $('cfg-model').value = data.env.aiModel;
    if (!$('cfg-sonar-key').value && data.env?.sonarProjectKey) $('cfg-sonar-key').value = data.env.sonarProjectKey;
    if (!$('repo-path').value && data.target?.rawPath) $('repo-path').value = data.target.rawPath;

    if (data.target?.repo) {
      $('target-repo-title').textContent = `Autopilot · ${data.target.repo}`;
    }

    const strip = $('target-sonar-strip');
    if (!data.env?.sonarProjectKey) {
      strip.replaceChildren();
      return;
    }

    const localMetric = el('div', 'target-metric');
    localMetric.append(
      el('span', '', 'Local checkout'),
      el('strong', '', data.target?.existsLocally ? 'Ready on disk' : 'Auto-clones on run')
    );
    strip.replaceChildren(localMetric, el('div', 'target-metric', 'Loading SonarCloud…'));

    try {
      const sonar = await api('/api/target/sonar');
      if (!sonar.configured || sonar.error) {
        strip.replaceChildren(localMetric);
        if (sonar.error) {
          const errBox = el('div', 'target-metric');
          errBox.append(el('span', '', 'SonarCloud'), el('strong', '', sonar.error));
          strip.append(errBox);
        }
        return;
      }
      const metrics = [
        ['Local checkout', data.target?.existsLocally ? 'Ready on disk' : 'Auto-clones on run'],
        ['Sonar Quality Gate', sonar.qualityGate || 'UNKNOWN'],
        ['Coverage', sonar.metrics?.coverage != null ? `${sonar.metrics.coverage}%` : '—'],
        ['Bugs / Vulns', `${sonar.metrics?.bugs ?? 0} bugs · ${sonar.metrics?.vulnerabilities ?? 0} vulns`],
        ['Code Smells', `${sonar.metrics?.code_smells ?? 0} (${sonar.totalIssues ?? 0} open issues)`]
      ];
      const nodes = metrics.map(([label, val]) => {
        const box = el('div', 'target-metric');
        box.append(el('span', '', label), el('strong', '', val));
        return box;
      });
      strip.replaceChildren(...nodes);
    } catch {}
  }

  // ------------------------------------------------ Shift Runner & Live Monitor
  function selectedMode() {
    return document.querySelector('input[name="shift-mode"]:checked')?.value || 'rehearsal';
  }

  function updateShiftModeUI() {
    const mode = selectedMode();
    const btn = $('start-shift-btn');
    const warn = $('shift-warning');
    $('reset-wrap').hidden = !['rehearsal', 'live'].includes(mode);

    const labels = {
      rehearsal: 'Run Offline Rehearsal (28 rules)',
      live: 'Run Live AI Shift (All 28 rules)',
      night: 'Start Overnight Shift (28 rules · 6h+)'
    };
    btn.textContent = labels[mode];

    const liveReady = Boolean(state.status?.env?.hasAiKey && state.status?.env?.aiModel);
    if (mode !== 'rehearsal' && !liveReady) {
      warn.hidden = false;
      warn.textContent = 'Live and Night shifts require GEMINI_API_KEY + TIRION_MODEL or OPENAI_API_KEY + OPENAI_MODEL in .env. Switch to Offline Rehearsal to run right now without API credentials.';
    } else if (mode === 'night') {
      warn.hidden = false;
      warn.textContent = 'Note: Overnight Shift intentionally spaces 28 cases over 370 minutes (~6 hours). Use Live AI Shift to run all 28 rules in ~15 seconds.';
    } else {
      warn.hidden = true;
    }
  }

  document.querySelectorAll('input[name="shift-mode"]').forEach(radio => {
    radio.addEventListener('change', updateShiftModeUI);
  });

  const AUTO_STEPS = ['sync', 'deps', 'sonar', 'scan', 'ai-tests', 'save'];

  function humanizeShiftLabel(label) {
    const slash = String(label || '').indexOf(' / ');
    if (slash === -1) return label;
    const rule = label.slice(0, slash);
    const act = label.slice(slash + 3);
    if (act === 'start') return `${rule}: Starting check…`;
    if (act === 'workflow.step.started probe') return `${rule}: Running existing baseline tests…`;
    if (act === 'workflow.step.started scout') return `${rule}: Asking AI Scout where tests missed a boundary…`;
    if (act === 'workflow.step.started propose') return `${rule}: Requesting a catching input vector…`;
    if (act === 'workflow.step.started verify') return `${rule}: Verifying proposed input 3× deterministically…`;
    if (act === 'workflow.step.started editor') return `${rule}: Writing handover summary from proof…`;
    if (act === 'workflow.step.started gate') return `${rule}: Checking independent Sonar quality gate…`;
    if (act === 'protected') return `${rule}: ✓ Protected — new catching test verified 3×!`;
    if (act === 'caught') return `${rule}: ✓ Caught — existing baseline tests already detect this bug.`;
    if (act === 'review') return `${rule}: ⚠ Needs review — mutant survived.`;
    if (act === 'error') return `${rule}: ! Check failed — see event log.`;
    return label;
  }

  function renderAutopilotProgress(data) {
    if (!data) return;
    const headline = $('autopilot-headline');
    if (headline) headline.textContent = data.message || 'Analyzing repository…';

    const badge = $('autopilot-badge');
    if (badge) {
      badge.className = data.status === 'failed' ? 'badge badge--red' : data.status === 'running' ? 'badge badge--orange' : 'badge badge--teal';
      badge.textContent = data.status === 'running' ? `Running (${data.step})` : data.status === 'completed' ? 'Completed' : 'Error';
    }

    const total = data.total || 0;
    const done = data.completed || 0;
    const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
    $('auto-progress-fill').style.width = `${pct}%`;
    $('auto-progress-text').textContent = `${done} / ${total} boundary checks (${pct}%)`;
    $('auto-current-loc').textContent = data.currentLocation || '—';

    const activeIdx = AUTO_STEPS.indexOf(data.step);
    document.querySelectorAll('[data-auto-step]').forEach(node => {
      const idx = AUTO_STEPS.indexOf(node.dataset.autoStep);
      node.classList.remove('is-active', 'is-done');
      if (data.status === 'completed' || data.step === 'done') {
        node.classList.add('is-done');
      } else if (activeIdx !== -1) {
        if (idx < activeIdx) node.classList.add('is-done');
        else if (idx === activeIdx) node.classList.add('is-active');
      }
    });

    if (Array.isArray(data.narrative) && data.narrative.length) {
      const nodes = data.narrative.map(item => {
        const toneCls = item.tone === 'ok' ? 'narrative-item--ok' : item.tone === 'warn' ? 'narrative-item--warn' : item.tone === 'err' ? 'narrative-item--err' : '';
        const li = el('li', `narrative-item ${toneCls}`);
        li.append(el('strong', '', item.title), el('span', '', item.detail));
        return li;
      });
      const list = $('autopilot-narrative');
      list.replaceChildren(...nodes);
      list.scrollTop = list.scrollHeight;
    }

    if (data.status === 'running' && Array.isArray(data.liveRows) && data.liveRows.length) {
      $('repo-result-title').textContent = `Analyzing ${data.repo}…`;
      $('repo-result-badge').className = 'badge badge--orange';
      $('repo-result-badge').textContent = `${data.liveRows.length} / ${total} checked`;
      renderRowsTable($('repo-result-body'), data.liveRows, null);
    }
  }

  function buildSuggestionCard(suggestion) {
    const box = el('div', 'ai-suggest-box');
    const top = el('div', 'card__head');
    top.append(el('strong', '', suggestion.explanation || 'Suggested boundary test'));
    if (suggestion.testCode) {
      const copyBtn = el('button', 'btn btn--ghost', 'Copy Test');
      copyBtn.type = 'button';
      copyBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(suggestion.testCode);
          copyBtn.textContent = 'Copied!';
          setTimeout(() => { copyBtn.textContent = 'Copy Test'; }, 2000);
        } catch {}
      });
      top.append(copyBtn);
    }
    box.append(top, el('pre', 'ai-suggest-pre', suggestion.testCode || ''));
    return box;
  }

  function renderRowsTable(container, rows, scannedPath) {
    const wrap = el('div', 'table-wrap');
    const tbl = el('table', 'data-table');
    const thead = tbl.createTHead().insertRow();
    for (const h of ['Location', 'Simulated Bug', 'Result', 'Explanation & AI Catching Test', 'Action']) {
      thead.append(el('th', '', h));
    }
    const tbody = tbl.createTBody();
    for (const row of rows) {
      const tr = tbody.insertRow();
      tr.insertCell().textContent = row.title;
      const m = tr.insertCell();
      m.className = 'mono';
      m.textContent = row.change;
      tr.insertCell().append(statusPill(row.status));
      const proofCell = tr.insertCell();
      const plainMeaning = row.status === 'caught'
        ? 'Your existing tests caught this change (failed as expected).'
        : row.status === 'review'
          ? 'Bug slipped through! Existing tests still passed after flipping this operator.'
          : 'Test run timed out or errored; original file safely restored.';
      proofCell.append(el('div', '', plainMeaning), el('div', 'muted', row.proof || ''));
      if (row.aiSuggestion) {
        proofCell.append(buildSuggestionCard(row.aiSuggestion));
      }
      const actCell = tr.insertCell();
      if (row.status === 'review' && scannedPath && !row.aiSuggestion) {
        const suggestBtn = el('button', 'btn btn--ghost', 'Suggest Test (AI)');
        suggestBtn.type = 'button';
        suggestBtn.addEventListener('click', async () => {
          suggestBtn.disabled = true;
          suggestBtn.textContent = 'Asking AI…';
          try {
            const suggestion = await api('/api/repo/suggest-test', {
              method: 'POST',
              body: { path: scannedPath, location: row.title, change: row.change }
            });
            proofCell.append(buildSuggestionCard(suggestion));
            suggestBtn.textContent = 'Generated ✓';
          } catch (error) {
            suggestBtn.disabled = false;
            suggestBtn.textContent = 'Retry AI';
            proofCell.append(el('p', 'alert alert--error', error.message));
          }
        });
        actCell.append(suggestBtn);
      } else {
        actCell.textContent = row.aiSuggestion ? 'AI test ready ✓' : '—';
      }
    }
    wrap.append(tbl);
    container.replaceChildren(wrap);
  }
  function renderLiveShift(shift) {
    const prevStatus = state.activeShiftStatus;
    state.activeShiftStatus = shift.status || 'idle';

    const badge = $('live-status-badge');
    const title = $('live-status-title');
    const startBtn = $('start-shift-btn');
    const stopBtn = $('stop-shift-btn');

    if (shift.status === 'idle') {
      title.textContent = 'Ready to run';
      badge.className = 'badge badge--neutral';
      badge.textContent = 'Idle';
      startBtn.disabled = false;
      stopBtn.hidden = true;
      return;
    }

    const running = shift.status === 'running' || shift.status === 'stopping';
    startBtn.disabled = running;
    stopBtn.hidden = !running;

    const titles = {
      running: `Running ${shift.mode} (${shift.id})`,
      stopping: `Stopping ${shift.id}…`,
      completed: `Completed ${shift.mode} (${shift.id})`,
      failed: `Failed (${shift.id})`,
      stopped: `Stopped (${shift.id})`
    };
    title.textContent = titles[shift.status] || shift.status;

    const badgeMap = {
      running: ['badge--orange', 'Running'],
      stopping: ['badge--orange', 'Stopping'],
      completed: ['badge--teal', 'Completed'],
      failed: ['badge--red', 'Failed'],
      stopped: ['badge--neutral', 'Stopped']
    };
    const [cls, txt] = badgeMap[shift.status] || ['badge--neutral', shift.status];
    badge.className = `badge ${cls}`;
    badge.textContent = txt;

    const total = shift.total || 0;
    const done = shift.completed || 0;
    const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
    $('live-progress-fill').style.width = `${pct}%`;
    $('live-progress-text').textContent = `${done} / ${total} rules (${pct}%)`;
    $('live-current-rule').textContent = shift.currentRuleId ? `Rule: ${shift.currentRuleId}` : '—';

    const activeIdx = PIPELINE_STEPS.indexOf(shift.currentStep);
    document.querySelectorAll('.pipe-step').forEach(node => {
      const idx = PIPELINE_STEPS.indexOf(node.dataset.step);
      node.classList.remove('is-active', 'is-done');
      if (shift.status === 'completed') {
        node.classList.add('is-done');
      } else if (activeIdx !== -1) {
        if (idx < activeIdx) node.classList.add('is-done');
        else if (idx === activeIdx) node.classList.add('is-active');
      }
    });

    if (Array.isArray(shift.logs) && shift.logs.length) {
      const items = shift.logs.slice(-50).map(entry => {
        const li = el('li');
        const ts = entry.time ? new Date(entry.time).toLocaleTimeString(undefined, { hour12: false }) : '';
        li.append(el('span', 'log-box__time', ts), document.createTextNode(humanizeShiftLabel(entry.label)));
        return li;
      });
      const box = $('live-log-list');
      box.replaceChildren(...items);
      box.scrollTop = box.scrollHeight;
    }

    if (shift.error) {
      $('shift-error').hidden = false;
      $('shift-error').textContent = shift.error;
    }

    if (prevStatus === 'running' && !running) {
      loadRuns(shift.id);
    }
  }

  $('start-shift-btn').addEventListener('click', async () => {
    $('shift-error').hidden = true;
    const mode = selectedMode();
    const shiftId = $('shift-id').value.trim();
    const reset = $('shift-reset').checked;
    try {
      const snapshot = await api('/api/shifts/start', {
        method: 'POST',
        body: { mode, shiftId, reset }
      });
      renderLiveShift(snapshot);
    } catch (error) {
      $('shift-error').hidden = false;
      $('shift-error').textContent = error.message;
    }
  });

  $('stop-shift-btn').addEventListener('click', async () => {
    try {
      const snapshot = await api('/api/shifts/stop', { method: 'POST' });
      renderLiveShift(snapshot);
    } catch (error) {
      $('shift-error').hidden = false;
      $('shift-error').textContent = error.message;
    }
  });

  function connectStream() {
    const indicator = $('sse-indicator');
    const repoInd = $('sse-indicator-repo');
    const source = new EventSource('/api/stream');
    source.addEventListener('open', () => {
      if (indicator) { indicator.textContent = 'Live stream connected'; indicator.classList.remove('is-offline'); }
      if (repoInd) { repoInd.textContent = 'Live updates active'; repoInd.classList.remove('is-offline'); }
    });
    source.addEventListener('shift', event => {
      try {
        renderLiveShift(JSON.parse(event.data));
      } catch {}
    });
    source.addEventListener('repo', () => {
      loadRuns();
    });
    source.addEventListener('autopilot', event => {
      try {
        renderAutopilotProgress(JSON.parse(event.data));
      } catch {}
    });
    source.addEventListener('error', () => {
      if (indicator) { indicator.textContent = 'Reconnecting…'; indicator.classList.add('is-offline'); }
      if (repoInd) { repoInd.textContent = 'Reconnecting…'; repoInd.classList.add('is-offline'); }
    });
  }

  // ------------------------------------------------ Saved Runs Explorer
  async function loadRuns(preferId) {
    try {
      const { runs } = await api('/api/runs');
      state.runs = runs;
      renderRunList();
      const target = preferId && runs.some(r => r.id === preferId)
        ? preferId
        : (state.selectedRunId && runs.some(r => r.id === state.selectedRunId) ? state.selectedRunId : runs[0]?.id);
      if (target) selectRun(target);
      else $('run-detail').replaceChildren(el('p', 'muted', 'No saved runs yet. Click "Run Offline Rehearsal" above to generate one in ~2 seconds!'));
    } catch (error) {
      $('run-detail').replaceChildren(el('p', 'alert alert--error', error.message));
    }
  }

  function renderRunList() {
    const list = $('run-list');
    if (!state.runs.length) {
      list.replaceChildren(el('li', 'muted', 'No runs found.'));
      return;
    }
    const items = state.runs.map(run => {
      const li = el('li');
      const btn = el('button', 'run-item');
      btn.type = 'button';
      if (run.id === state.selectedRunId) btn.setAttribute('aria-current', 'true');
      const top = el('div', 'run-item__top');
      top.append(
        el('span', 'run-item__title', run.label),
        el('span', 'run-item__mode', run.mode)
      );
      const meta = el('div', 'run-item__meta');
      meta.append(
        el('span', '', `${run.completedCount}/${run.total} checked`),
        el('span', '', `${run.counts.protected} proposed · ${run.counts.caught} caught`)
      );
      btn.append(top, meta);
      btn.addEventListener('click', () => selectRun(run.id));
      li.append(btn);
      return li;
    });
    list.replaceChildren(...items);
  }

  async function selectRun(id) {
    state.selectedRunId = id;
    renderRunList();
    $('run-detail').replaceChildren(el('p', 'muted', 'Loading run details…'));
    try {
      const data = await api(`/api/runs/${encodeURIComponent(id)}`);
      state.selectedRunData = data;
      renderRunDetail(data);
    } catch (error) {
      $('run-detail').replaceChildren(el('p', 'alert alert--error', error.message));
    }
  }

  function renderRunDetail(data) {
    const { summary, audit, shift } = data;
    const container = $('run-detail');
    const frag = document.createDocumentFragment();

    const head = el('div', 'card__head');
    const titleBox = el('div');
    titleBox.append(
      el('p', 'eyebrow', `${summary.mode.toUpperCase()} · Updated ${formatDate(summary.updated || summary.started)}`),
      el('h3', '', summary.label)
    );
    const actions = el('div', 'btn-row');
    const openLink = el('a', 'btn btn--primary', 'Open Full Morning Report ↗');
    openLink.href = reportUrlFor(summary.id);
    openLink.target = '_blank';
    openLink.rel = 'noopener';

    const auditBtn = el('button', 'btn btn--ghost', 'Verify Integrity (Audit)');
    auditBtn.type = 'button';

    const downloadLink = el('a', 'btn btn--ghost', 'Download Standalone HTML');
    downloadLink.href = `/api/runs/${encodeURIComponent(summary.id)}/download`;
    actions.append(openLink, auditBtn, downloadLink);
    head.append(titleBox, actions);
    frag.append(head);

    // KPI strip
    const kpis = el('div', 'kpi-strip');
    const kpiData = [
      ['New Tests Proposed', String(summary.counts.protected), 'Missed by baseline · verified 3×', 'kpi--protected'],
      ['Already Covered', String(summary.counts.caught), 'Caught by existing tests', 'kpi--caught'],
      ['Needs Review / Failed', String(summary.counts.review + summary.counts.error), `${summary.counts.review} review · ${summary.counts.error} error`, 'kpi--open'],
      ['Run Duration', formatDuration(summary.durationMs), `${summary.eventCount} events recorded`, '']
    ];
    for (const [label, val, sub, cls] of kpiData) {
      const card = el('div', `kpi ${cls}`);
      card.append(el('span', 'kpi__label', label), el('span', 'kpi__value', val), el('span', 'kpi__sub', sub));
      kpis.append(card);
    }
    frag.append(kpis);

    // Audit panel
    const auditBox = el('div', 'audit-panel');
    function renderAudit(report) {
      const header = el('div', 'card__head');
      header.append(
        el('strong', '', 'Integrity & Audit Verification'),
        el('span', `badge ${report.ok ? 'badge--teal' : 'badge--orange'}`, report.ok ? 'Verified Clean' : 'Check Details')
      );
      const list = el('ul', 'audit-checks');
      for (const chk of report.checks || []) {
        const li = el('li');
        li.append(
          el('span', chk.ok ? 'check-ok' : 'check-fail', chk.ok ? '✓' : '!'),
          el('strong', '', chk.name + ':'),
          document.createTextNode(' ' + chk.detail)
        );
        list.append(li);
      }
      auditBox.replaceChildren(header, list);
    }
    renderAudit(audit);
    auditBtn.addEventListener('click', async () => {
      auditBtn.disabled = true;
      auditBtn.textContent = 'Auditing…';
      try {
        const fresh = await api(`/api/runs/${encodeURIComponent(summary.id)}/audit`, { method: 'POST' });
        renderAudit(fresh);
      } finally {
        auditBtn.disabled = false;
        auditBtn.textContent = 'Verify Integrity (Audit)';
      }
    });
    frag.append(auditBox);

    // Rules table
    const rows = Array.isArray(shift.rows) ? shift.rows : [];
    const labIds = new Set(state.labItems.map(i => i.id));
    const tableWrap = el('div', 'table-wrap');
    const table = el('table', 'data-table');
    const thead = table.createTHead().insertRow();
    for (const col of ['#', 'Rule / Location', 'Simulated Bug', 'Outcome', 'Proof Summary', 'Try']) {
      thead.append(el('th', '', col));
    }
    const tbody = table.createTBody();
    rows.forEach((row, idx) => {
      const tr = tbody.insertRow();
      tr.insertCell().textContent = String(idx + 1);
      const titleCell = tr.insertCell();
      titleCell.append(el('strong', '', row.title || row.id), el('div', 'muted', row.id || ''));
      const changeCell = tr.insertCell();
      changeCell.className = 'mono';
      changeCell.textContent = row.change || '—';
      tr.insertCell().append(statusPill(row.status));
      const proofCell = tr.insertCell();
      proofCell.className = 'mono';
      proofCell.textContent = row.proof || row.brief || '—';
      const tryCell = tr.insertCell();
      if (labIds.has(row.id)) {
        const jump = el('button', 'btn btn--ghost', 'Test rule →');
        jump.type = 'button';
        jump.addEventListener('click', () => {
          switchTab('lab');
          selectLabRule(row.id);
        });
        tryCell.append(jump);
      } else {
        tryCell.textContent = '—';
      }
    });
    tableWrap.append(table);
    frag.append(tableWrap);

    container.replaceChildren(frag);
  }

  $('refresh-runs-btn').addEventListener('click', () => loadRuns());

  // ------------------------------------------------ Billing Lab Playground
  async function loadLab() {
    try {
      const { items } = await api('/api/lab');
      state.labItems = items;
      renderLabList();
      if (!state.selectedRuleId && items.length) selectLabRule(items[0].id);
      if (state.selectedRunData) renderRunDetail(state.selectedRunData);
    } catch (error) {
      $('lab-workbench').replaceChildren(el('p', 'alert alert--error', error.message));
    }
  }

  function filteredLabItems() {
    const query = state.labSearch.trim().toLowerCase();
    return state.labItems.filter(item => {
      if (state.labFilter === 'survivor' && item.baselineCaught) return false;
      if (state.labFilter === 'caught' && !item.baselineCaught) return false;
      if (!query) return true;
      return item.title.toLowerCase().includes(query) ||
        item.id.toLowerCase().includes(query) ||
        item.originalFormula.toLowerCase().includes(query) ||
        item.mutantFormula.toLowerCase().includes(query);
    });
  }

  function renderLabList() {
    const list = $('lab-rule-list');
    const items = filteredLabItems();
    if (!items.length) {
      list.replaceChildren(el('li', 'muted', 'No billing rules match this filter.'));
      return;
    }
    const nodes = items.map(item => {
      const li = el('li');
      const btn = el('button', 'rule-btn');
      btn.type = 'button';
      if (item.id === state.selectedRuleId) btn.setAttribute('aria-current', 'true');
      btn.append(
        el('span', 'rule-btn__title', item.title),
        el('span', 'rule-btn__formula', `${item.originalFormula} → ${item.mutantFormula}`),
        el('span', 'rule-btn__tag', item.baselineCaught ? '✓ Baseline catches bug' : '⚠ Baseline misses bug (needs boundary test)')
      );
      btn.addEventListener('click', () => selectLabRule(item.id));
      li.append(btn);
      return li;
    });
    list.replaceChildren(...nodes);
  }

  $('lab-search').addEventListener('input', event => {
    state.labSearch = event.target.value;
    renderLabList();
  });

  document.querySelectorAll('[data-lab-filter]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.labFilter = btn.dataset.labFilter;
      document.querySelectorAll('[data-lab-filter]').forEach(b => b.setAttribute('aria-pressed', String(b === btn)));
      renderLabList();
    });
  });

  function selectLabRule(ruleId) {
    state.selectedRuleId = ruleId;
    renderLabList();
    const item = state.labItems.find(i => i.id === ruleId);
    if (!item) return;

    const wb = $('lab-workbench');
    const frag = document.createDocumentFragment();

    const head = el('div', 'card__head');
    const left = el('div');
    left.append(
      el('p', 'eyebrow', `${item.category} · ${item.id}`),
      el('h2', '', item.title)
    );
    const badge = el('span', `badge ${item.baselineCaught ? 'badge--teal' : 'badge--orange'}`,
      item.baselineCaught ? 'Existing baseline catches bug' : 'Bug slips past existing baseline');
    head.append(left, badge);
    frag.append(head);

    // Original vs Mutant Diff
    const diff = el('div', 'diff-grid');
    const origBox = el('div', 'diff-box diff-box--orig');
    origBox.append(el('span', 'diff-box__label', 'Original Rule (Intended)'), el('code', 'diff-box__expr', item.originalFormula));
    const mutBox = el('div', 'diff-box diff-box--mut');
    mutBox.append(el('span', 'diff-box__label', 'Simulated Bug (Mutant)'), el('code', 'diff-box__expr', item.mutantFormula));
    diff.append(origBox, mutBox);
    frag.append(diff);

    // Baseline vectors table
    const baseWrap = el('div');
    baseWrap.append(el('h3', '', 'Existing Baseline Tests (Why they caught or missed the bug)'));
    const tblWrap = el('div', 'table-wrap');
    tblWrap.style.marginTop = '.45rem';
    const tbl = el('table', 'data-table');
    const thead = tbl.createTHead().insertRow();
    for (const h of ['Baseline Input', 'Expected', 'Original Output', 'Mutant Output', 'Caught?']) {
      thead.append(el('th', '', h));
    }
    const tbody = tbl.createTBody();
    for (const row of item.baselineResults) {
      const tr = tbody.insertRow();
      tr.insertCell().textContent = JSON.stringify(row.args);
      tr.insertCell().textContent = String(row.expected);
      tr.insertCell().textContent = String(row.original);
      tr.insertCell().textContent = String(row.mutant);
      tr.insertCell().append(el('span', `badge ${row.caught ? 'badge--teal' : 'badge--orange'}`, row.caught ? 'Yes (Caught)' : 'No (Slipped through)'));
    }
    tblWrap.append(tbl);
    baseWrap.append(tblWrap);
    frag.append(baseWrap);

    // Interactive Evaluator
    const tester = el('div', 'tester-box');
    const testerHead = el('div', 'card__head');
    testerHead.append(el('h3', '', 'Try Your Own Input Values'));
    const hintBtn = item.witnessHint ? el('button', 'btn btn--ghost', 'Show Catching Witness Hint') : null;
    if (hintBtn) testerHead.append(hintBtn);
    tester.append(testerHead);

    const paramGrid = el('div', 'param-grid');
    const inputs = item.parameters.map((param, idx) => {
      const wrap = el('div', 'field');
      const inputId = `lab-arg-${idx}`;
      const label = el('label');
      label.setAttribute('for', inputId);
      label.textContent = `${param.name} `;
      label.append(el('small', '', `(${param.min} to ${param.max})`));
      const input = el('input');
      input.id = inputId;
      input.type = 'number';
      input.min = String(param.min);
      input.max = String(param.max);
      input.step = '1';
      input.value = String(item.baselineResults[0]?.args[idx] ?? param.min);
      wrap.append(label, input);
      paramGrid.append(wrap);
      return input;
    });
    tester.append(paramGrid);

    const presetRow = el('div', 'btn-row');
    const evalBtn = el('button', 'btn btn--primary', 'Test Original vs. Mutant');
    evalBtn.type = 'button';
    presetRow.append(evalBtn);

    item.baselineResults.forEach(vec => {
      const b = el('button', 'btn btn--ghost', `Baseline: [${vec.args.join(', ')}]`);
      b.type = 'button';
      b.addEventListener('click', () => {
        vec.args.forEach((v, i) => { inputs[i].value = String(v); });
        evaluateCurrent();
      });
      presetRow.append(b);
    });
    tester.append(presetRow);

    const evalOutput = el('div');
    tester.append(evalOutput);

    async function evaluateCurrent() {
      const args = inputs.map(inp => Number(inp.value));
      try {
        const res = await api('/api/lab/evaluate', {
          method: 'POST',
          body: { id: item.id, args }
        });
        const banner = el('div', `eval-banner ${res.caught ? 'eval-banner--caught' : 'eval-banner--missed'}`);
        banner.append(
          el('strong', '', res.caught
            ? `BUG CAUGHT! Input [${res.args.join(', ')}] exposes the difference.`
            : `SLIPPED THROUGH! Both versions returned ${res.original} for [${res.args.join(', ')}].`),
          (() => {
            const outs = el('div', 'eval-outputs');
            outs.append(
              el('span', '', `Original: ${res.original}`),
              el('span', '', `Mutant: ${res.mutant}`)
            );
            return outs;
          })()
        );
        if (res.caught) {
          const jsonText = JSON.stringify({ args: res.args, expected: res.original });
          const row = el('div', 'btn-row');
          row.style.marginTop = '.45rem';
          const code = el('code', '', jsonText);
          const copyBtn = el('button', 'btn btn--ghost', 'Copy JSON test');
          copyBtn.type = 'button';
          copyBtn.addEventListener('click', async () => {
            try {
              await navigator.clipboard.writeText(jsonText);
              copyBtn.textContent = 'Copied!';
              setTimeout(() => { copyBtn.textContent = 'Copy JSON test'; }, 2000);
            } catch {}
          });
          row.append(code, copyBtn);
          banner.append(row);
        }
        evalOutput.replaceChildren(banner);
      } catch (error) {
        evalOutput.replaceChildren(el('p', 'alert alert--error', error.message));
      }
    }

    if (hintBtn && item.witnessHint) {
      hintBtn.addEventListener('click', () => {
        item.witnessHint.args.forEach((v, i) => { inputs[i].value = String(v); });
        evaluateCurrent();
      });
    }

    evalBtn.addEventListener('click', evaluateCurrent);
    inputs.forEach(inp => inp.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); evaluateCurrent(); }
    }));

    frag.append(tester);
    wb.replaceChildren(frag);
    evaluateCurrent();
  }

  // ------------------------------------------------ Repository Scanner
  function renderDiscoverPreview(info) {
    $('repo-result-title').textContent = info.cwd.split(/[\\/]/).at(-1) || info.cwd;
    const badge = $('repo-result-badge');
    if (!info.isClean) {
      badge.className = 'badge badge--orange';
      badge.textContent = 'Dirty working tree';
    } else if (!info.comparisons.length) {
      badge.className = 'badge badge--neutral';
      badge.textContent = '0 comparisons';
    } else {
      badge.className = 'badge badge--teal';
      badge.textContent = `${info.comparisons.length} ready to test`;
    }

    const frag = document.createDocumentFragment();
    const meta = el('p', 'muted',
      `Branch: ${info.branch || 'detached'} · Commit: ${info.revision.slice(0, 8)} · ` +
      `${info.isClean ? 'Clean working tree' : 'Has uncommitted tracked edits (commit/stash before scanning)'}`
    );
    frag.append(meta);

    if (!info.isClean) {
      frag.append(el('p', 'alert alert--warn', 'Daybreak only mutates clean Git checkouts so every temporary edit can be safely restored. Commit or stash your tracked edits to run the scan.'));
    }
    if (!info.hasTestScript) {
      frag.append(el('p', 'alert alert--warn', 'No supported test runner (npm test or pytest) detected.'));
    }

    if (!info.comparisons.length) {
      frag.append(el('p', 'muted', 'No eligible comparison operators (<, <=, >, >=) found in tracked JS/TS or Python files for this folder.'));
    } else {
      const list = el('ul', 'snippet-list');
      for (const cmp of info.comparisons) {
        const card = el('li', 'snippet-card');
        const head = el('div', 'snippet-card__head');
        head.append(
          el('strong', '', `${cmp.index}. ${cmp.location}`),
          el('span', 'badge badge--orange', `${cmp.op} → ${cmp.swapped}`)
        );
        const pre = el('pre', 'snippet-pre');
        for (const line of cmp.snippet.lines) {
          const lineEl = el('div', line.active ? 'snippet-line--active' : '', `${String(line.number).padStart(4, ' ')} | ${line.text}`);
          pre.append(lineEl);
        }
        card.append(head, pre);
        list.append(card);
      }
      frag.append(list);
    }

    $('repo-result-body').replaceChildren(frag);
    $('repo-scan-btn').disabled = !(info.isClean && info.hasTestScript && info.comparisons.length);
  }

  function renderRepoScanResult(runId, report, scannedPath) {
    $('repo-result-title').textContent = `Analysis Complete: ${report.repository}`;
    $('repo-result-badge').className = 'badge badge--teal';
    $('repo-result-badge').textContent = `${report.rows.length} checked (${report.runner || 'tests'})`;

    const caughtCount = report.rows.filter(r => r.status === 'caught').length;
    const reviewCount = report.rows.filter(r => r.status === 'review').length;
    const errorCount = report.rows.filter(r => r.status === 'error').length;
    const aiCount = report.rows.filter(r => Boolean(r.aiSuggestion?.testCode)).length;

    const frag = document.createDocumentFragment();
    const summaryBox = el('div', 'summary-callout');
    summaryBox.append(
      el('strong', '', 'Plain-English Summary'),
      el('span', '', `Checked ${report.rows.length} comparison boundaries using ${report.runner || 'your tests'}: ` +
        `${caughtCount} already caught by your tests, ${reviewCount} gap(s) where bugs slipped through` +
        `${aiCount ? ` (${aiCount} AI catching test${aiCount === 1 ? '' : 's'} generated below)` : ''}` +
        `${errorCount ? `, and ${errorCount} check(s) timed out safely` : ''}. Every file was restored cleanly.`)
    );
    frag.append(summaryBox);

    const actions = el('div', 'btn-row');
    const openBtn = el('a', 'btn btn--primary', 'Open Full Morning Report ↗');
    openBtn.href = reportUrlFor(runId);
    openBtn.target = '_blank';
    openBtn.rel = 'noopener';
    const dlBtn = el('a', 'btn btn--ghost', 'Download Standalone HTML');
    dlBtn.href = `/api/runs/${encodeURIComponent(runId)}/download`;
    actions.append(openBtn, dlBtn);
    frag.append(actions);

    const tableHolder = el('div');
    renderRowsTable(tableHolder, report.rows, scannedPath);
    frag.append(tableHolder);
    $('repo-result-body').replaceChildren(frag);
  }

  $('repo-form').addEventListener('submit', async event => {
    event.preventDefault();
    $('repo-error').hidden = true;
    $('repo-scan-btn').disabled = true;
    $('repo-discover-btn').disabled = true;
    try {
      const info = await api('/api/repo/discover', {
        method: 'POST',
        body: {
          path: $('repo-path').value,
          source: $('repo-source').value,
          limit: Number($('repo-limit').value)
        }
      });
      state.lastDiscover = info;
      renderDiscoverPreview(info);
    } catch (error) {
      $('repo-error').hidden = false;
      $('repo-error').textContent = error.message;
    } finally {
      $('repo-discover-btn').disabled = false;
    }
  });

  $('repo-scan-btn').addEventListener('click', async () => {
    $('repo-error').hidden = true;
    $('repo-scan-btn').disabled = true;
    $('repo-scan-btn').textContent = 'Running tests…';
    const pathVal = $('repo-path').value;
    try {
      const { runId, report } = await api('/api/repo/scan', {
        method: 'POST',
        body: {
          path: pathVal,
          source: $('repo-source').value,
          limit: Number($('repo-limit').value)
        }
      });
      renderRepoScanResult(runId, report, pathVal);
      loadRuns(runId);
    } catch (error) {
      $('repo-error').hidden = false;
      $('repo-error').textContent = error.message;
    } finally {
      $('repo-scan-btn').textContent = '2. Run Mutation Scan';
    }
  });

  $('save-creds-btn')?.addEventListener('click', async () => {
    $('target-error').hidden = true;
    $('creds-saved-msg').textContent = 'Saving…';
    try {
      const payload = {
        targetRepo: $('auto-repo').value.trim(),
        targetBranch: $('auto-branch').value.trim(),
        githubToken: $('cfg-github-token').value.trim(),
        geminiApiKey: $('cfg-gemini-key').value.trim(),
        tirionModel: $('cfg-model').value.trim(),
        sonarProjectKey: $('cfg-sonar-key').value.trim(),
        sonarToken: $('cfg-sonar-token').value.trim()
      };
      const status = await api('/api/config', { method: 'POST', body: payload });
      state.status = status;
      renderStatus(status);
      renderTargetCard(status);
      $('cfg-github-token').value = '';
      $('cfg-gemini-key').value = '';
      $('cfg-sonar-token').value = '';
      $('creds-saved-msg').textContent = 'Saved to .env ✓';
      setTimeout(() => { $('creds-saved-msg').textContent = ''; }, 3000);
    } catch (error) {
      $('creds-saved-msg').textContent = '';
      $('target-error').hidden = false;
      $('target-error').textContent = error.message;
    }
  });

  $('target-sync-btn')?.addEventListener('click', async () => {
    $('target-error').hidden = true;
    const btn = $('target-sync-btn');
    btn.disabled = true;
    btn.textContent = 'Syncing…';
    try {
      const info = await api('/api/target/sync', {
        method: 'POST',
        body: {
          repo: $('auto-repo').value.trim(),
          branch: $('auto-branch').value.trim(),
          source: $('auto-source').value.trim(),
          limit: Number($('auto-limit').value)
        }
      });
      $('repo-path').value = info.cwd;
      $('repo-source').value = $('auto-source').value.trim();
      $('repo-limit').value = $('auto-limit').value;
      renderDiscoverPreview(info);
      loadStatus();
    } catch (error) {
      $('target-error').hidden = false;
      $('target-error').textContent = error.message;
    } finally {
      btn.disabled = false;
      btn.textContent = 'Sync & Preview Only';
    }
  });

  $('autopilot-form')?.addEventListener('submit', async event => {
    event.preventDefault();
    $('target-error').hidden = true;
    const btn = $('autopilot-run-btn');
    btn.disabled = true;
    btn.textContent = 'Analyzing Repository…';
    renderAutopilotProgress({
      status: 'running',
      step: 'sync',
      message: `Starting optimal analysis for ${$('auto-repo').value.trim()}…`,
      total: Number($('auto-limit').value) || 10,
      completed: 0,
      narrative: [{ stage: 'sync', title: 'Starting analysis…', detail: 'Cloning/syncing your repository and checking test setup.' }]
    });
    try {
      const res = await api('/api/autopilot', {
        method: 'POST',
        body: {
          repo: $('auto-repo').value.trim(),
          branch: $('auto-branch').value.trim(),
          source: $('auto-source').value.trim(),
          limit: Number($('auto-limit').value),
          sonarProjectKey: $('cfg-sonar-key').value.trim(),
          installDeps: $('auto-deps').checked,
          suggestTests: $('auto-ai').checked
        }
      });
      $('repo-path').value = res.cwd;
      renderRepoScanResult(res.runId, res.report, res.cwd);
      loadStatus();
      loadRuns(res.runId);
    } catch (error) {
      $('target-error').hidden = false;
      $('target-error').textContent = error.message;
    } finally {
      btn.disabled = false;
      btn.textContent = 'Analyze Repository Now';
    }
  });

  $('repo-sandbox-btn').addEventListener('click', async () => {
    $('repo-error').hidden = true;
    const btn = $('repo-sandbox-btn');
    btn.disabled = true;
    btn.textContent = 'Scanning temp sample repo…';
    $('repo-result-title').textContent = 'Running safe sandbox scan…';
    $('repo-result-badge').className = 'badge badge--orange';
    $('repo-result-badge').textContent = 'Running';
    try {
      const { runId, report } = await api('/api/repo/sandbox-demo', { method: 'POST', body: {} });
      renderRepoScanResult(runId, report);
      loadRuns(runId);
    } catch (error) {
      $('repo-error').hidden = false;
      $('repo-error').textContent = error.message;
    } finally {
      btn.disabled = false;
      btn.textContent = 'Try Sample Repo Scan (~3s)';
    }
  });

  $('refresh-status-btn').addEventListener('click', loadStatus);

  // ------------------------------------------------ Boot
  const initialHash = location.hash.replace('#', '');
  if (['runs', 'lab', 'repo', 'guide'].includes(initialHash)) switchTab(initialHash);
  connectStream();
  loadStatus();
  loadLab();
  loadRuns();
})();
