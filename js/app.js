import {
  STAGES,
  scoreApplication,
  runDataQualityChecks,
  computeOperationalTrends,
  exportPipelineCsv,
} from './pipeline-engine.js';
import {
  REFERENCE_DATE,
  DEMO_APPLICATIONS,
  INITIAL_EVENTS,
} from './demo-data.js';

const LOCAL_KEY = 'jobSearchOpsDashboard_v1';
let backendMode = 'demo'; // 'sqlite' when server.py responds, otherwise 'demo'
let viewMode = 'table';
let applications = [];
let events = [];

/* ---- Coalesce duplicate GETs within 2 seconds ---- */
const inflightGets = new Map();
async function apiGet(url) {
  const hit = inflightGets.get(url);
  if (hit && Date.now() - hit.ts < 2000) return structuredClone(await hit.promise);
  const p = fetch(url, { cache: 'no-store' }).then(async (r) => {
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  });
  inflightGets.set(url, { ts: Date.now(), promise: p });
  p.catch(() => inflightGets.delete(url));
  return structuredClone(await p);
}

function esc(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function saveLocal() {
  if (backendMode === 'demo') {
    try {
      localStorage.setItem(LOCAL_KEY, JSON.stringify({ applications, events }));
    } catch (_) {}
  }
}

function logLocalEvent(level, source, message) {
  events.unshift({
    id: events.length + 1,
    ts: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    level,
    source,
    message,
  });
  events = events.slice(0, 60);
  saveLocal();
}

/* ---- Startup & Health / Version Drift Probes ---- */
async function bootstrap() {
  try {
    const [health, ver] = await Promise.all([
      apiGet('/api/health'),
      apiGet('/api/version'),
    ]);
    if (health && health.ok) {
      backendMode = 'sqlite';
      const meta = document.querySelector('meta[name="dashboard-build-id"]');
      if (meta && ver.dashboard_build && ver.dashboard_build !== meta.content) {
        document.getElementById('versionDriftBanner').hidden = false;
      }
      const [{ applications: rows }, { events: evs }] = await Promise.all([
        apiGet('/api/applications'),
        apiGet('/api/events'),
      ]);
      applications = rows;
      events = evs;
    }
  } catch (_) {
    backendMode = 'demo';
    try {
      const saved = JSON.parse(localStorage.getItem(LOCAL_KEY) || 'null');
      if (saved && Array.isArray(saved.applications)) {
        applications = saved.applications;
        events = saved.events || structuredClone(INITIAL_EVENTS);
      } else {
        applications = structuredClone(DEMO_APPLICATIONS);
        events = structuredClone(INITIAL_EVENTS);
      }
    } catch (_) {
      applications = structuredClone(DEMO_APPLICATIONS);
      events = structuredClone(INITIAL_EVENTS);
    }
  }
  updateHealthStrip();
  renderAll();
}

function updateHealthStrip() {
  const apiPill = document.getElementById('healthApi');
  if (backendMode === 'sqlite') {
    apiPill.dataset.ok = 'true';
    apiPill.textContent = 'Storage: Local SQLite REST API';
  } else {
    apiPill.dataset.ok = 'demo';
    apiPill.textContent = 'Storage: Browser Demo (localStorage)';
  }
}

/* ---- Mutations (SQLite API or Browser Demo) ---- */
async function createRecord(payload) {
  if (backendMode === 'sqlite') {
    const res = await fetch('/api/applications', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const created = await res.json();
    applications.push(created);
    events = (await apiGet('/api/events')).events;
  } else {
    const id = `APP-${101 + applications.length}`;
    const rec = { id, lastTouchDate: REFERENCE_DATE, ...payload };
    applications.push(rec);
    logLocalEvent('INFO', 'demo.create', `Added ${id} (${rec.company} — ${rec.role}).`);
  }
  renderAll();
}

async function patchRecord(id, patch) {
  if (backendMode === 'sqlite') {
    const res = await fetch(`/api/applications/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    const updated = await res.json();
    const idx = applications.findIndex((a) => a.id === id);
    if (idx >= 0) applications[idx] = updated;
    events = (await apiGet('/api/events')).events;
  } else {
    const app = applications.find((a) => a.id === id);
    if (app) {
      Object.assign(app, patch, { lastTouchDate: REFERENCE_DATE });
      logLocalEvent('INFO', 'demo.update', `Updated ${id} (${app.company}) -> ${JSON.stringify(patch)}`);
    }
  }
  renderAll();
}

/* ---- Rendering ---- */
function renderAll() {
  const dq = runDataQualityChecks(applications, REFERENCE_DATE);
  const trends = computeOperationalTrends(applications, REFERENCE_DATE);

  document.getElementById('dqCountBadge').textContent = dq.issues.length;
  document.getElementById('healthMonitor').textContent = `Monitors: ${dq.healthScore}/100 (${dq.issues.length} flags)`;

  document.getElementById('globalKpis').innerHTML = `
    <div class="kpi-card"><div class="kpi-label">Active Pipeline</div><div class="kpi-value">${trends.total - (trends.counts.Closed || 0)}</div><div class="kpi-sub">${trends.submittedCount} submitted · ${trends.counts.Queued || 0} queued</div></div>
    <div class="kpi-card"><div class="kpi-label">Interview / Offer Rate</div><div class="kpi-value">${trends.responseRatePct}%</div><div class="kpi-sub">${trends.progressedCount} progressed past Applied</div></div>
    <div class="kpi-card"><div class="kpi-label">Deadlines &amp; Follow-Ups (≤3d)</div><div class="kpi-value">${trends.dueSoonCount}</div><div class="kpi-sub">Immediate SLA attention</div></div>
    <div class="kpi-card"><div class="kpi-label">Data-Quality Health</div><div class="kpi-value">${dq.healthScore} / 100</div><div class="kpi-sub">${dq.failCount} critical · ${dq.warnCount} warnings</div></div>
  `;

  renderPipeline();
  renderMonitors(dq);
  renderTrends(trends);
  renderEvents();
}

function renderPipeline() {
  const q = document.getElementById('searchBox').value.trim().toLowerCase();
  const sf = document.getElementById('stageFilter').value;

  const filtered = applications
    .filter((a) => (sf === 'ALL' ? true : a.stage === sf))
    .filter((a) => {
      if (!q) return true;
      return [a.id, a.company, a.role, a.reqId, a.resumeTag, a.location]
        .join(' ')
        .toLowerCase()
        .includes(q);
    })
    .map((a) => ({ ...a, urgency: scoreApplication(a, REFERENCE_DATE) }))
    .sort((a, b) => b.urgency - a.urgency);

  const tbody = document.getElementById('pipelineTbody');
  tbody.innerHTML = filtered
    .map((a) => {
      const urgCls = a.urgency >= 55 ? 'urg-high' : a.urgency >= 35 ? 'urg-med' : 'urg-low';
      const stageOpts = STAGES.map(
        (s) => `<option value="${s}" ${a.stage === s ? 'selected' : ''}>${s}</option>`
      ).join('');
      const dateNote =
        a.stage === 'Queued'
          ? `Deadline: ${esc(a.deadline || '—')}`
          : `Follow-up: ${esc(a.nextFollowUp || '—')}`;
      const urlCell =
        a.postingUrl && /^https?:\/\//i.test(a.postingUrl)
          ? `<a href="${esc(a.postingUrl)}" target="_blank" rel="noopener">Link ↗</a>`
          : `<span style="color:var(--amber)">Missing</span>`;

      return `<tr>
        <td><span class="urg-chip ${urgCls}">${a.urgency < 0 ? 'Closed' : a.urgency}</span></td>
        <td><code>${esc(a.id)}</code></td>
        <td><strong>${esc(a.company)}</strong><br/><span style="color:var(--muted);font-size:0.8rem">${esc(a.role)} ${a.reqId ? `· ${esc(a.reqId)}` : ''}</span></td>
        <td><select data-stage-id="${esc(a.id)}" aria-label="Stage for ${esc(a.company)}">${stageOpts}</select></td>
        <td>${esc(a.fit)}</td>
        <td>${dateNote}</td>
        <td><code>${esc(a.resumeTag || '—')}</code></td>
        <td>${urlCell}</td>
        <td><button type="button" class="btn ghost small" data-touch-id="${esc(a.id)}">Log Follow-Up</button></td>
      </tr>`;
    })
    .join('');

  tbody.querySelectorAll('[data-stage-id]').forEach((sel) => {
    sel.addEventListener('change', (e) => {
      const patch = { stage: e.target.value };
      if (e.target.value === 'Applied') patch.appliedDate = REFERENCE_DATE;
      patchRecord(e.target.dataset.stageId, patch);
    });
  });

  tbody.querySelectorAll('[data-touch-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      patchRecord(btn.dataset.touchId, {
        nextFollowUp: '2027-01-06',
        lastTouchDate: REFERENCE_DATE,
      });
    });
  });

  const kb = document.getElementById('kanbanWrap');
  kb.innerHTML = STAGES.map((st) => {
    const items = filtered.filter((a) => a.stage === st);
    return `<div class="kb-col">
      <h3>${st} (${items.length})</h3>
      ${items
        .map(
          (a) => `<div class="kb-card">
            <strong>${esc(a.company)}</strong>
            <div style="color:var(--muted)">${esc(a.role)}</div>
            <div style="margin-top:4px;font-size:0.75rem">Score: <strong>${a.urgency}</strong> · Fit: ${esc(a.fit)}</div>
          </div>`
        )
        .join('')}
    </div>`;
  }).join('');
}

function renderMonitors(dq) {
  document.getElementById('dqScorePill').textContent = `Health Score: ${dq.healthScore} / 100`;
  const host = document.getElementById('dqIssuesList');
  if (dq.issues.length === 0) {
    host.innerHTML = `<div class="issue-row"><span>✅ All ${dq.checkedCount} pipeline records passed posting-integrity and follow-up SLA checks.</span></div>`;
    return;
  }

  host.innerHTML = dq.issues
    .map((iss) => {
      const lvl = iss.severity === 'fail' ? 'FAIL' : 'WARN';
      let fixBtn = '';
      if (iss.code === 'STALE_FOLLOWUP') {
        fixBtn = `<button type="button" class="btn secondary small" data-fix="${esc(iss.appId)}" data-kind="followup">Log Follow-Up (+7d)</button>`;
      } else if (iss.code === 'OVERDUE_DEADLINE') {
        fixBtn = `<button type="button" class="btn secondary small" data-fix="${esc(iss.appId)}" data-kind="close">Archive Expired Posting</button>`;
      } else if (iss.code === 'MISSING_RESUME_TAG') {
        fixBtn = `<button type="button" class="btn secondary small" data-fix="${esc(iss.appId)}" data-kind="tag">Assign Default Tag</button>`;
      } else if (iss.code === 'MISSING_URL') {
        fixBtn = `<button type="button" class="btn secondary small" data-fix="${esc(iss.appId)}" data-kind="url">Attach Placeholder URL</button>`;
      }
      return `<div class="issue-row">
        <div><span class="lvl-chip lvl-${lvl}">${lvl}</span> <code>${esc(iss.code)}</code> — ${esc(iss.message)}</div>
        <div>${fixBtn}</div>
      </div>`;
    })
    .join('');

  host.querySelectorAll('[data-fix]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.fix;
      const kind = btn.dataset.kind;
      if (kind === 'followup') patchRecord(id, { nextFollowUp: '2027-01-06', lastTouchDate: REFERENCE_DATE });
      if (kind === 'close') patchRecord(id, { stage: 'Closed' });
      if (kind === 'tag') patchRecord(id, { resumeTag: 'IT-Ops-v3' });
      if (kind === 'url') patchRecord(id, { postingUrl: `https://jobs.example.com/archive/${id.toLowerCase()}` });
    });
  });
}

function renderTrends(trends) {
  const maxB = Math.max(...trends.weeklyVelocity.map((b) => b.count), 4);
  const w = 420;
  const h = 190;
  const barW = 58;
  const bars = trends.weeklyVelocity
    .map((b, i) => {
      const bh = Math.round((b.count / maxB) * 120);
      const x = 45 + i * 92;
      const y = 148 - bh;
      return `<rect x="${x}" y="${y}" width="${barW}" height="${bh}" rx="6" fill="#38bdf8" />
              <text x="${x + barW / 2}" y="${y - 6}" fill="#e2e8f0" font-size="12" text-anchor="middle">${b.count}</text>
              <text x="${x + barW / 2}" y="168" fill="#94a3b8" font-size="11" text-anchor="middle">${b.label}</text>`;
    })
    .join('');

  document.getElementById('velocitySvg').innerHTML = `
    <svg viewBox="0 0 ${w} ${h}" role="img" aria-label="4-week submission velocity bar chart" style="width:100%;max-height:210px">
      <line x1="28" y1="148" x2="${w - 20}" y2="148" stroke="#2c3d5e" />
      ${bars}
    </svg>`;

  document.getElementById('funnelBars').innerHTML = STAGES.map((s) => {
    const cnt = trends.counts[s] || 0;
    const pct = trends.total ? Math.round((cnt / trends.total) * 100) : 0;
    return `<div class="funnel-row">
      <span><strong>${s}</strong></span>
      <div class="funnel-track"><div class="funnel-fill" style="width:${pct}%"></div></div>
      <span>${cnt} (${pct}%)</span>
    </div>`;
  }).join('');
}

function renderEvents() {
  document.getElementById('eventsTbody').innerHTML = events
    .map(
      (ev) => `<tr>
        <td><code>${esc(ev.ts)}</code></td>
        <td><span class="lvl-chip lvl-${esc(ev.level)}">${esc(ev.level)}</span></td>
        <td><code>${esc(ev.source)}</code></td>
        <td>${esc(ev.message)}</td>
      </tr>`
    )
    .join('');
}

/* ---- UI Events ---- */
document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    const target = btn.dataset.tab;
    document.querySelectorAll('.tab').forEach((b) => {
      b.classList.toggle('active', b === btn);
      b.setAttribute('aria-selected', String(b === btn));
    });
    document.querySelectorAll('.panel').forEach((p) => {
      const active = p.id === `tab-${target}`;
      p.classList.toggle('active', active);
      p.hidden = !active;
    });
  });
});

document.getElementById('searchBox').addEventListener('input', renderPipeline);
document.getElementById('stageFilter').addEventListener('change', renderPipeline);

document.getElementById('btnTableView').addEventListener('click', () => {
  viewMode = 'table';
  document.getElementById('tableWrap').hidden = false;
  document.getElementById('kanbanWrap').hidden = true;
  document.getElementById('btnTableView').className = 'btn small secondary';
  document.getElementById('btnKanbanView').className = 'btn small ghost';
});

document.getElementById('btnKanbanView').addEventListener('click', () => {
  viewMode = 'kanban';
  document.getElementById('tableWrap').hidden = true;
  document.getElementById('kanbanWrap').hidden = false;
  document.getElementById('btnKanbanView').className = 'btn small secondary';
  document.getElementById('btnTableView').className = 'btn small ghost';
});

document.getElementById('btnNewApp').addEventListener('click', () => {
  const f = document.getElementById('newAppForm');
  f.hidden = !f.hidden;
});

document.getElementById('btnCancelApp').addEventListener('click', () => {
  document.getElementById('newAppForm').hidden = true;
});

document.getElementById('newAppForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const stage = document.getElementById('fStage').value;
  await createRecord({
    company: document.getElementById('fCompany').value.trim(),
    role: document.getElementById('fRole').value.trim(),
    reqId: document.getElementById('fReqId').value.trim(),
    stage,
    fit: document.getElementById('fFit').value,
    appliedDate: stage === 'Queued' ? '' : REFERENCE_DATE,
    deadline: document.getElementById('fDeadline').value,
    nextFollowUp: document.getElementById('fFollowUp').value,
    resumeTag: document.getElementById('fResumeTag').value.trim(),
    postingUrl: document.getElementById('fUrl').value.trim(),
  });
  e.target.reset();
  document.getElementById('newAppForm').hidden = true;
});

document.getElementById('btnRunMonitors').addEventListener('click', async () => {
  if (backendMode === 'sqlite') {
    await fetch('/api/monitors/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refDate: REFERENCE_DATE }),
    });
    events = (await apiGet('/api/events')).events;
  } else {
    const dq = runDataQualityChecks(applications, REFERENCE_DATE);
    const lvl = dq.failCount ? 'FAIL' : dq.warnCount ? 'WARN' : 'INFO';
    logLocalEvent(
      lvl,
      'monitor.sweep',
      `Manual monitor sweep across ${dq.checkedCount} records: ${dq.failCount} fail, ${dq.warnCount} warn, health=${dq.healthScore}/100.`
    );
  }
  renderAll();
});

document.getElementById('btnExportCsv').addEventListener('click', () => {
  const csv = exportPipelineCsv(applications);
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'job_search_pipeline.csv';
  a.click();
  URL.revokeObjectURL(url);
});

document.getElementById('btnResetDemo').addEventListener('click', () => {
  localStorage.removeItem(LOCAL_KEY);
  if (backendMode === 'demo') {
    applications = structuredClone(DEMO_APPLICATIONS);
    events = structuredClone(INITIAL_EVENTS);
    renderAll();
  } else {
    window.location.reload();
  }
});

bootstrap();
