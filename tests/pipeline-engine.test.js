import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  scoreApplication,
  runDataQualityChecks,
  computeOperationalTrends,
  exportPipelineCsv,
} from '../js/pipeline-engine.js';
import { DEMO_APPLICATIONS, REFERENCE_DATE } from '../js/demo-data.js';

test('Apply-Next triage ranks high-fit urgent deadline above low-urgency leads and closes out Closed rows', () => {
  const urgentQueued = DEMO_APPLICATIONS.find((a) => a.id === 'APP-104'); // deadline in 2 days, High fit
  const expiredQueued = DEMO_APPLICATIONS.find((a) => a.id === 'APP-107'); // expired deadline, Medium fit
  const closed = { ...urgentQueued, stage: 'Closed' };

  assert.ok(scoreApplication(urgentQueued, REFERENCE_DATE) > scoreApplication(expiredQueued, REFERENCE_DATE));
  assert.equal(scoreApplication(closed, REFERENCE_DATE), -1);
});

test('automated data-quality checks catch all 6 anomaly classes accurately', () => {
  const sample = [
    ...DEMO_APPLICATIONS,
    {
      id: 'APP-901',
      company: 'Northstar Cloud Systems',
      role: 'Duplicate Req Test',
      reqId: 'NCS-2026-441', // duplicate of APP-101
      stage: 'Applied',
      fit: 'Medium',
      appliedDate: '2026-12-28',
      nextFollowUp: '2026-12-20', // inverted dates
      resumeTag: 'v1',
      postingUrl: 'https://jobs.example.com/dup',
    },
  ];

  const report = runDataQualityChecks(sample, REFERENCE_DATE);
  const codes = new Set(report.issues.map((i) => i.code));

  assert.ok(codes.has('MISSING_URL'));
  assert.ok(codes.has('OVERDUE_DEADLINE'));
  assert.ok(codes.has('STALE_FOLLOWUP'));
  assert.ok(codes.has('MISSING_RESUME_TAG'));
  assert.ok(codes.has('DUPLICATE_REQ'));
  assert.ok(codes.has('INVALID_DATE_ORDER'));
  assert.ok(report.healthScore < 100);
});

test('operational trend analytics calculates stage counts, response rate, and 4-week buckets', () => {
  const trends = computeOperationalTrends(DEMO_APPLICATIONS, REFERENCE_DATE);
  assert.equal(trends.total, DEMO_APPLICATIONS.length);
  assert.equal(trends.counts.Queued, 3);
  assert.ok(trends.responseRatePct > 0);
  assert.equal(trends.weeklyVelocity.length, 4);
});

test('CSV export includes header row and escaped application records', () => {
  const csv = exportPipelineCsv(DEMO_APPLICATIONS);
  assert.match(csv, /^id,company,role,reqId,stage/m);
  assert.match(csv, /"Northstar Cloud Systems"/);
});

test('repository contains zero personal paths, personal emails, phone numbers, or API tokens', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const patterns = [
    /\/Users\/[A-Za-z0-9_-]+/,
    /[A-Za-z0-9._%+-]+@gmail\.com/i,
    /\(\d{3}\)\s*\d{3}-\d{4}/,
    /\b(?:ghp|gho|sk|plaid)_[A-Za-z0-9]{12,}\b/i,
  ];

  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (['.git', 'node_modules', '__pycache__'].includes(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (!entry.name.endsWith('.db')) {
        const text = fs.readFileSync(full, 'utf8');
        for (const rx of patterns) {
          assert.equal(
            rx.test(text),
            false,
            `Sensitive pattern ${rx} matched in ${path.relative(root, full)}`
          );
        }
      }
    }
  }
  walk(root);
});
