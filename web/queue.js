(function () {
  'use strict';

  const reviewed = new WeakSet();
  const statusOrder = { error: 0, review: 1, protected: 2 };
  const statusDetails = {
    protected: {
      badge: 'New test verified (Protected)',
      explain: 'Your existing tests missed this change. Daybreak found an input where Original and Mutated rules differ, and verified it 3 times.'
    },
    review: {
      badge: 'Needs investigation (Review)',
      explain: 'This simulated bug survived existing tests, and no catching test has been verified yet.'
    },
    error: {
      badge: 'Check failed (Error)',
      explain: 'The check stopped or timed out before completing. Inspect the event log and retry.'
    }
  };

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function button(text, onClick) {
    const node = element('button', text);
    node.type = 'button';
    node.addEventListener('click', onClick);
    return node;
  }

  function status(row) {
    return row.status === 'errors' ? 'error' : row.status;
  }

  function format(value) {
    if (value === undefined) return 'Unavailable';
    if (typeof value === 'string') return value === '' ? '""' : value;
    try {
      return JSON.stringify(value) ?? 'Unavailable';
    } catch {
      return 'Unavailable';
    }
  }

  function cleanNote(text) {
    return String(text || '').replace(/\*\*/g, '').trim();
  }

  function appendDiffCards(panel, changeText) {
    const parts = String(changeText || '').split(' → ');
    if (parts.length !== 2) {
      panel.append(element('h4', 'Rule change'), element('p', format(changeText)));
      return;
    }
    const grid = element('div', undefined, 'q-diff');
    const orig = element('div', undefined, 'q-diff__card q-diff__card--orig');
    orig.append(element('span', 'Original rule (intended)', 'q-diff__label'), element('code', parts[0]));
    const mut = element('div', undefined, 'q-diff__card q-diff__card--mut');
    mut.append(element('span', 'Simulated bug (mutant)', 'q-diff__label'), element('code', parts[1]));
    grid.append(orig, mut);
    panel.append(grid);
  }

  function appendBaselineTable(panel, vectors) {
    if (!Array.isArray(vectors) || !vectors.length) return;
    const table = element('table');
    table.append(element('caption', 'Existing baseline tests (why the simulated bug slipped through)'));
    const header = table.createTHead().insertRow();
    for (const label of ['Input', 'Expected', 'Original', 'Simulated', 'Result']) {
      const cell = element('th', label);
      cell.scope = 'col';
      header.append(cell);
    }
    const body = table.createTBody();
    for (const vec of vectors) {
      const tr = body.insertRow();
      tr.insertCell().textContent = format(vec.args);
      tr.insertCell().textContent = format(vec.expected);
      tr.insertCell().textContent = format(vec.original);
      tr.insertCell().textContent = format(vec.mutant);
      const caught = vec.original !== vec.mutant;
      const resCell = tr.insertCell();
      resCell.className = caught ? 'q-caught' : 'q-missed';
      resCell.textContent = caught ? 'Caught' : 'Missed';
    }
    panel.append(table);
  }

  function appendEvidence(panel, row) {
    const candidate = row.candidate ?? {};
    const details = row.details ?? {};
    appendDiffCards(panel, row.change ?? row.ruleChange);

    const error = row.error ?? details.error;
    if (error != null) {
      panel.append(element('p', 'Error: ' + format(error.message ?? error)));
    } else if (status(row) === 'error') {
      panel.append(element('p', row.brief || 'Error details are unavailable.'));
    }

    if (window.SHIFT?.mode === 'repository') {
      panel.append(element('p', row.proof), element('p', row.advice));
      return;
    }

    const vectors = details.probe?.vectors;
    appendBaselineTable(panel, vectors);

    const trials = Array.isArray(details.proof?.trials) ? details.proof.trials : [];
    const first = trials[0];
    if (first == null) {
      panel.append(element('p', 'No verified catching trial yet.'));
      return;
    }

    const table = element('table');
    const verifiedNote = trials.length > 1 ? ` (${trials.length} identical verification trials)` : '';
    table.append(element('caption', 'Proposed test comparison' + verifiedNote));
    const header = table.createTHead().insertRow();
    for (const label of ['Proposed input', 'Expected', 'Original', 'Simulated']) {
      const cell = element('th', label);
      cell.scope = 'col';
      header.append(cell);
    }
    const values = table.createTBody().insertRow();
    for (const value of [candidate.args, candidate.expected, first?.original, first?.mutant]) {
      values.insertCell().textContent = format(value);
    }
    panel.append(table);

    const noteText = cleanNote(row.brief || row.advice);
    if (noteText) {
      const notes = element('div', undefined, 'q-notes');
      notes.append(element('h4', 'Crew summary'), element('p', noteText));
      panel.append(notes);
    }
  }

  function evalOp(op, a, b) {
    if (op === '<') return a < b;
    if (op === '<=') return a <= b;
    if (op === '>') return a > b;
    if (op === '>=') return a >= b;
    return false;
  }

  function tryComparisonBoundary(panel, row) {
    const match = /^\(?([a-z0-9_]+)\s*(<=|>=|<|>)\s*(\d+)\)?\s*→\s*\(?\1\s*(<=|>=|<|>)\s*\3\)?$/i.exec(row.change || '');
    if (!match) return;
    const [, paramName, origOp, limitStr, mutOp] = match;
    const limit = Number(limitStr);
    if (!Number.isSafeInteger(limit)) return;

    const demo = element('fieldset', undefined, 'boundary');
    const result = element('p');
    result.setAttribute('role', 'status');
    demo.append(element('legend', row.id === 'trial-expiry' ? 'Try the trial rule' : `Try ${paramName} around the boundary (${limit})`));

    const points = limit > 0 ? [limit - 1, limit, limit + 1] : [0, 1, 2];
    const controls = points.map((val, idx) => {
      const label = row.id === 'trial-expiry' ? 'Day ' + val : `${paramName} = ${val}`;
      const ctrl = button(label, () => {
        controls.forEach((c, i) => c.setAttribute('aria-pressed', String(i === idx)));
        const orig = evalOp(origOp, val, limit);
        const sim = evalOp(mutOp, val, limit);
        if (orig === sim) {
          result.textContent = row.id === 'trial-expiry'
            ? `Both rules ${orig ? 'allow' : 'deny'} access. The change slips through.`
            : `Both rules return ${orig}. The simulated bug slips through.`;
        } else {
          result.textContent = row.id === 'trial-expiry'
            ? 'Original denies access. Simulation allows it. This test catches the extra day.'
            : `Original returns ${orig}, while Simulated bug returns ${sim}. This boundary input catches the bug!`;
        }
      });
      return ctrl;
    });
    demo.append(...controls, result);
    panel.append(demo);
    const boundaryIdx = points.indexOf(limit);
    controls[boundaryIdx >= 0 ? boundaryIdx : 0].click();
  }

  window.mountQueue = function mountQueue({ rows, open, followUp } = {}) {
    const queue = document.getElementById('queue');
    if (!queue) return;

    const inbox = [];
    let skipped = 0;
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row || typeof row !== 'object') continue;
      const state = status(row);
      if (state === 'caught') {
        skipped += 1;
      } else if (Object.prototype.hasOwnProperty.call(statusOrder, state)) {
        inbox.push(row);
      }
    }
    inbox.sort((a, b) => statusOrder[status(a)] - statusOrder[status(b)]);

    const heading = element('h2', 'Review queue');
    heading.id = 'queue-heading';
    queue.setAttribute('aria-labelledby', heading.id);
    const count = element('p', '', 'queue-count');
    count.setAttribute('role', 'status');
    const skippedNote = element('p', 'Already covered: ' + skipped +
      '. Existing baseline coverage already caught these cases, so they are not queued for review.');
    const note = element('p', 'Marks clear on reload. They do not approve or merge changes.');
    queue.replaceChildren(heading, count, skippedNote, note);

    function updateCount() {
      const pending = inbox.filter(row => !reviewed.has(row)).length;
      count.textContent = pending + ' pending review';
    }
    updateCount();
    if (!inbox.length) {
      queue.append(element('p', 'No items in the review queue.'));
      return;
    }

    const layout = element('div', undefined, 'queue-layout');
    const list = element('ul', undefined, 'queue-list');
    list.setAttribute('aria-label', 'Review items');
    const panel = element('article', undefined, 'queue-panel');
    panel.id = 'queue-evidence';
    panel.setAttribute('aria-labelledby', 'queue-evidence-heading');
    layout.append(list, panel);
    queue.append(layout);

    const buttons = inbox.map((row, index) => {
      const item = element('li');
      const control = button('', () => select(index));
      control.setAttribute('aria-controls', panel.id);
      item.append(control);
      list.append(item);
      return control;
    });

    function updateButtons(selected) {
      buttons.forEach((control, index) => {
        const row = inbox[index];
        const shortState = { protected: 'New test', review: 'Needs review', error: 'Failed' }[status(row)] || status(row);
        control.textContent = (row.title ?? 'Untitled item') + ' — ' + shortState +
          (reviewed.has(row) ? ' (marked reviewed)' : '');
        if (index === selected) control.setAttribute('aria-current', 'true');
        else control.removeAttribute('aria-current');
      });
    }

    function select(index) {
      const row = inbox[index];
      updateButtons(index);
      const stateKey = status(row);
      const meta = statusDetails[stateKey] || { badge: stateKey, explain: '' };

      const title = element('h3', row.title ?? 'Untitled item');
      title.id = 'queue-evidence-heading';

      const statusBox = element('div', undefined, `q-status tone-${stateKey}`);
      const statusCopy = element('div');
      statusCopy.append(element('strong', meta.badge), element('span', meta.explain));
      statusBox.append(statusCopy);

      panel.replaceChildren(title, statusBox);
      if (row.status === 'error' && row.id === 'overage-alert' && followUp) {
        panel.append(element('h4', 'Next step'), element('p', followUp(row)));
      } else {
        appendEvidence(panel, row);
      }
      if (window.SHIFT?.mode !== 'repository') {
        tryComparisonBoundary(panel, row);
      }

      const actions = element('div', undefined, 'queue-actions');
      const openEvidence = button('Open evidence', () => open(row));
      openEvidence.disabled = typeof open !== 'function';
      const mark = button('', () => {
        if (reviewed.has(row)) reviewed.delete(row);
        else reviewed.add(row);
        updateMark();
        updateButtons(index);
        updateCount();
      });
      function updateMark() {
        mark.textContent = reviewed.has(row) ? 'Undo mark reviewed' : 'Mark reviewed';
      }
      updateMark();
      actions.append(openEvidence);
      if (row.candidate && Array.isArray(row.candidate.args)) {
        const copyJson = button('Copy JSON test', async () => {
          const text = JSON.stringify({ args: row.candidate.args, expected: row.candidate.expected }, null, 2);
          try {
            await navigator.clipboard.writeText(text);
            copyJson.textContent = 'Copied!';
            setTimeout(() => { copyJson.textContent = 'Copy JSON test'; }, 2000);
          } catch {}
        });
        actions.append(copyJson);
      }
      actions.append(mark);
      panel.append(actions);
    }

    select(0);
  };
}());
