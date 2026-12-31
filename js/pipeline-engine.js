/**
 * Pure pipeline triage, automated data-quality / posting-integrity checks,
 * and operational trend analytics (zero DOM dependencies).
 */

export const STAGES = ['Queued', 'Applied', 'Screen', 'Interview', 'Offer', 'Closed'];

const FIT_WEIGHTS = { High: 38, Medium: 22, Low: 10 };

export function daysBetween(isoA, isoB) {
  if (!isoA || !isoB) return null;
  const a = new Date(`${isoA.slice(0, 10)}T00:00:00Z`);
  const b = new Date(`${isoB.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime())) return null;
  return Math.round((b - a) / 86400000);
}

/**
 * Computes an Apply-Next / Action-Urgency score combining role fit,
 * deadline proximity, and days untouched so urgent high-fit leads surface first.
 */
export function scoreApplication(app, refDate = '2026-12-30') {
  if (!app || app.stage === 'Closed') return -1;

  const fitScore = FIT_WEIGHTS[app.fit] || 15;
  const idleDays = Math.max(0, daysBetween(app.lastTouchDate || refDate, refDate) ?? 0);
  const idleBoost = Math.min(idleDays, 21) * 1.4;

  let deadlineBoost = 0;
  if (app.deadline && app.stage === 'Queued') {
    const daysLeft = daysBetween(refDate, app.deadline);
    if (daysLeft !== null) {
      if (daysLeft < 0) deadlineBoost = -20; // already expired
      else if (daysLeft <= 2) deadlineBoost = 35;
      else if (daysLeft <= 5) deadlineBoost = 22;
      else if (daysLeft <= 10) deadlineBoost = 10;
    }
  }

  let followUpBoost = 0;
  if (app.nextFollowUp && ['Applied', 'Screen', 'Interview'].includes(app.stage)) {
    const fuDays = daysBetween(refDate, app.nextFollowUp);
    if (fuDays !== null && fuDays <= 0) followUpBoost = 25;
  }

  return Number((fitScore + idleBoost + deadlineBoost + followUpBoost).toFixed(1));
}

/**
 * Runs 6 deterministic data-quality and SLA checks across all pipeline records.
 */
export function runDataQualityChecks(apps, refDate = '2026-12-30') {
  const issues = [];
  const seenReqKeys = new Map();

  for (const app of apps) {
    const label = `${app.company || 'Unknown'} — ${app.role || 'Untitled'} (${app.id})`;

    // 1. Missing posting URL on active pipeline item
    if (app.stage !== 'Closed' && (!app.postingUrl || !/^https?:\/\//i.test(app.postingUrl.trim()))) {
      issues.push({
        id: `DQ-URL-${app.id}`,
        appId: app.id,
        code: 'MISSING_URL',
        severity: 'warn',
        message: `${label}: missing valid http(s) job posting URL.`,
      });
    }

    // 2. Overdue application deadline while still in Queued
    if (app.stage === 'Queued' && app.deadline) {
      const left = daysBetween(refDate, app.deadline);
      if (left !== null && left < 0) {
        issues.push({
          id: `DQ-EXP-${app.id}`,
          appId: app.id,
          code: 'OVERDUE_DEADLINE',
          severity: 'fail',
          message: `${label}: posting deadline (${app.deadline}) passed ${Math.abs(left)}d ago while still Queued.`,
        });
      }
    }

    // 3. Stale follow-up SLA on active submitted applications
    if (['Applied', 'Screen', 'Interview'].includes(app.stage)) {
      const fuDelta = app.nextFollowUp ? daysBetween(refDate, app.nextFollowUp) : null;
      const idle = daysBetween(app.lastTouchDate || app.appliedDate || refDate, refDate) ?? 0;
      if ((fuDelta !== null && fuDelta < 0) || idle >= 12) {
        issues.push({
          id: `DQ-SLA-${app.id}`,
          appId: app.id,
          code: 'STALE_FOLLOWUP',
          severity: 'warn',
          message: `${label}: follow-up overdue (${fuDelta !== null && fuDelta < 0 ? `${Math.abs(fuDelta)}d past ${app.nextFollowUp}` : `${idle}d untouched`}).`,
        });
      }
    }

    // 4. Duplicate company + requisition ID
    if (app.reqId && app.reqId.trim()) {
      const key = `${(app.company || '').trim().toLowerCase()}::${app.reqId.trim().toLowerCase()}`;
      if (seenReqKeys.has(key)) {
        issues.push({
          id: `DQ-DUP-${app.id}`,
          appId: app.id,
          code: 'DUPLICATE_REQ',
          severity: 'fail',
          message: `${label}: duplicate requisition ID "${app.reqId}" (also on ${seenReqKeys.get(key)}).`,
        });
      } else {
        seenReqKeys.set(key, app.id);
      }
    }

    // 5. Missing resume version tag on submitted application
    if (['Applied', 'Screen', 'Interview', 'Offer'].includes(app.stage) && !(app.resumeTag || '').trim()) {
      issues.push({
        id: `DQ-TAG-${app.id}`,
        appId: app.id,
        code: 'MISSING_RESUME_TAG',
        severity: 'warn',
        message: `${label}: submitted application has no resume version tag recorded.`,
      });
    }

    // 6. Chronological date inversion (appliedDate > nextFollowUp)
    if (app.appliedDate && app.nextFollowUp) {
      const gap = daysBetween(app.appliedDate, app.nextFollowUp);
      if (gap !== null && gap < 0) {
        issues.push({
          id: `DQ-DATE-${app.id}`,
          appId: app.id,
          code: 'INVALID_DATE_ORDER',
          severity: 'fail',
          message: `${label}: nextFollowUp (${app.nextFollowUp}) precedes appliedDate (${app.appliedDate}).`,
        });
      }
    }
  }

  const failCount = issues.filter((i) => i.severity === 'fail').length;
  const warnCount = issues.filter((i) => i.severity === 'warn').length;
  const healthScore =
    apps.length === 0
      ? 100
      : Math.max(0, Math.round(100 - failCount * 15 - warnCount * 6));

  return {
    checkedCount: apps.length,
    failCount,
    warnCount,
    healthScore,
    issues,
  };
}

/**
 * Computes stage distribution, conversion funnel, and weekly submission velocity trends.
 */
export function computeOperationalTrends(apps, refDate = '2026-12-30') {
  const counts = Object.fromEntries(STAGES.map((s) => [s, 0]));
  apps.forEach((a) => {
    counts[a.stage] = (counts[a.stage] || 0) + 1;
  });

  const submitted = apps.filter((a) => a.stage !== 'Queued');
  const progressed = apps.filter((a) => ['Screen', 'Interview', 'Offer'].includes(a.stage));
  const responseRatePct =
    submitted.length > 0 ? Number(((progressed.length / submitted.length) * 100).toFixed(1)) : 0;

  // Bucket appliedDate into 4 rolling 7-day windows ending at refDate
  const buckets = [
    { label: 'W-3', count: 0 },
    { label: 'W-2', count: 0 },
    { label: 'W-1', count: 0 },
    { label: 'This Wk', count: 0 },
  ];

  for (const app of submitted) {
    if (!app.appliedDate) continue;
    const age = daysBetween(app.appliedDate, refDate);
    if (age === null || age < 0 || age >= 28) continue;
    const idx = 3 - Math.floor(age / 7);
    if (buckets[idx]) buckets[idx].count += 1;
  }

  const dueSoon = apps.filter((a) => {
    const target = a.stage === 'Queued' ? a.deadline : a.nextFollowUp;
    if (!target || a.stage === 'Closed') return false;
    const d = daysBetween(refDate, target);
    return d !== null && d <= 3;
  });

  return {
    total: apps.length,
    counts,
    submittedCount: submitted.length,
    progressedCount: progressed.length,
    responseRatePct,
    dueSoonCount: dueSoon.length,
    weeklyVelocity: buckets,
  };
}

export function exportPipelineCsv(apps) {
  const cols = [
    'id',
    'company',
    'role',
    'reqId',
    'stage',
    'fit',
    'location',
    'appliedDate',
    'deadline',
    'nextFollowUp',
    'lastTouchDate',
    'resumeTag',
    'postingUrl',
  ];
  const escCsv = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = [cols.join(',')];
  for (const app of apps) {
    rows.push(cols.map((c) => escCsv(app[c])).join(','));
  }
  return rows.join('\n');
}
