# Job-Search & Operations Tracking Dashboard

**[▶ Live browser demo: https://bclarkcodes.github.io/job-search-ops-dashboard/](https://bclarkcodes.github.io/job-search-ops-dashboard/)**

A local-first **SQLite + Python stdlib REST API** web dashboard (with zero-config browser `localStorage` fallback for GitHub Pages) that tracks job-application pipelines, deadline SLAs, automated data-quality checks, background health monitors, and weekly operational trends.

Zero third-party packages, zero API keys, and 100% synthetic demonstration data.

---

## Why build an operations-grade job tracker?

Spreadsheets silently rot during an active search: job links break, queued postings expire before you apply, submitted applications sit 14+ days without a follow-up, and duplicate requisitions slip in across job boards. Treating the pipeline like an operational system fixes all four problems:

1. **Apply-Next urgency triage (`scoreApplication`)** ranks open opportunities by role fit, deadline proximity, and days untouched so high-fit deadlines never expire quietly at the bottom of a sheet.
2. **Automated posting-integrity & SLA monitors (`runDataQualityChecks`)** continuously scan records for six failure modes (`MISSING_URL`, `OVERDUE_DEADLINE`, `STALE_FOLLOWUP`, `DUPLICATE_REQ`, `MISSING_RESUME_TAG`, and `INVALID_DATE_ORDER`) and compute a 0–100 pipeline health score with 1-click remediation actions.
3. **Structured event telemetry (`monitor_events`)** logs background sweeps, SLA flags, and stage transitions with UTC timestamps.
4. **Dual runtime modes** — run `python3 server.py` locally for persistent SQLite storage + background monitor sweeps, or open the static build directly on GitHub Pages in `localStorage` demo mode.

---

## Dashboard Views

| Tab | Capabilities |
|---|---|
| **1. Pipeline & Apply-Next Queue** | Filterable Table & Kanban views, urgency triage score chips, inline stage updates, 1-click follow-up logging, and `+ Add Opportunity` form. |
| **2. Data-Quality & SLA Monitors** | 0–100 health score, categorized `FAIL` / `WARN` findings across 6 integrity checks, manual `⟳ Run Monitor Sweep`, and 1-click quick fixes. |
| **3. Operational Trends & Funnel** | 4-week rolling submission velocity SVG bar chart, stage-conversion funnel, and interview/offer progression rate. |
| **4. Monitor Event Log** | Chronological `INFO` / `WARN` / `FAIL` audit trail from background sweeps and API mutations. |

Header telemetry also includes a **3-pill Health Strip** (`Core`, `Storage Backend`, `Monitors`), **2-second duplicate-GET coalescing**, and a **build-ID version-drift banner** (`/api/version`).

---

## Architecture

```text
server.py                       Zero-dependency Python 3 SQLite + REST API + background monitor thread
index.html                      Single-page shell with Health Strip & 4 operational tabs
css/styles.css                  Responsive dark theme with ≥44px coarse-pointer touch targets
js/
  pipeline-engine.js            Pure logic: Apply-Next scoring, 6 data-quality checks, funnel/velocity math, CSV export
  demo-data.js                  10 synthetic pipeline records seeded with sample SLA/integrity alerts
  app.js                        REST API client with automatic localStorage demo fallback & GET coalescing
tests/
  pipeline-engine.test.js       Node test suite (triage scoring, all 6 DQ rules, trends, CSV, zero-PII scan)
  test_server.py                Python unittest suite (SQLite schema, REST CRUD, monitor sweep, event log)
```

---

## Run locally (SQLite + REST API mode)

Requires only Python 3.10+ (standard library `sqlite3` and `http.server`):

```bash
python3 server.py --port 8080
# Open http://127.0.0.1:8080
```

Your local `pipeline.db` file is git-ignored automatically so personal job-search records stay strictly on your own machine.

## Run tests

Runs both the JavaScript unit tests (`node --test`) and the Python SQLite/REST API integration tests (`unittest`):

```bash
npm test
```

## License

MIT
