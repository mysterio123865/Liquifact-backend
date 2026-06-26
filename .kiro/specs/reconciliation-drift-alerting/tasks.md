# Implementation Plan

## Overview

Implementation tasks for Issue #264 — Reconciliation Drift Alerting & History Endpoint. Adds two Prometheus metrics, structured log alerting on drift threshold breach, a paginated admin-only `GET /api/admin/reconciliation/runs` endpoint, OpenAPI documentation, and ≥ 95% test coverage across all impacted modules.

## Tasks

- [ ] 1. Register new Prometheus metrics in src/metrics.js
  - [ ] 1.1 Add `escrowReconciliationDriftPerRun` Gauge with name `escrow_reconciliation_drift_per_run`, registered against the shared `registry`, with JSDoc matching the existing counter/gauge style
  - [ ] 1.2 Add `escrowReconciliationAlertBreachesTotal` Counter with name `escrow_reconciliation_alert_threshold_breaches_total`, registered against `registry`, with JSDoc
  - [ ] 1.3 Export both new metrics from `module.exports`
  - [ ] 1.4 Verify the shim in the `try/catch` block still satisfies both a `Gauge` shim (needs `.set()`) and a `Counter` shim (needs `.inc()`) — no change needed if the shim already provides both; confirm and document
  - Spec reference: FR-1, FR-2, design §1

- [ ] 2. Add drift alerting to performReconciliation in src/jobs/reconcileEscrow.js
  - [ ] 2.1 Import `escrowReconciliationDriftPerRun` and `escrowReconciliationAlertBreachesTotal` from `../metrics` alongside the existing `escrowReconciliationMismatches` import
  - [ ] 2.2 After the `persistReconciliationSummary` call, read `RECONCILIATION_ALERT_THRESHOLD` from `process.env`, default to `0`, guard against non-finite/negative values
  - [ ] 2.3 Call `escrowReconciliationDriftPerRun.set(summary.mismatches)` unconditionally after every run
  - [ ] 2.4 When `summary.mismatches > alertThreshold`: call `escrowReconciliationAlertBreachesTotal.inc()` and call `logger.error` with structured fields `{ mismatches, threshold, reconciledAt, total, matches, errors }` and message `'Reconciliation drift threshold breached'`
  - [ ] 2.5 Add JSDoc to document the new alerting behaviour in the `performReconciliation` function header
  - Spec reference: FR-3, design §2

- [ ] 3. Create src/routes/reconciliation.js
  - [ ] 3.1 Scaffold the file with `'use strict'`, `@fileoverview` JSDoc, and Express Router setup; apply `router.use(...adminStack)` from `src/middleware/stacks.js`
  - [ ] 3.2 Implement `GET /runs` handler with JSDoc (`@param`, `@returns`); parse and validate `page` and `limit` query params — return `400` via `responseHelper.error` for out-of-range values
  - [ ] 3.3 Query `reconciliation_runs` using knex: `SELECT id, total, matches, mismatches, errors, reconciled_at` (no `results` column), ordered by `reconciled_at DESC`, with `LIMIT` and `OFFSET`; run a parallel `COUNT` query
  - [ ] 3.4 Map `reconciled_at` to camelCase `reconciledAt` in each row before returning
  - [ ] 3.5 Return `200` using `responseHelper.success(data, { page, limit, total, totalPages })`
  - [ ] 3.6 Wrap the handler body in try/catch; pass unexpected errors to `next(err)`
  - [ ] 3.7 Export the router via `module.exports = router`
  - Spec reference: FR-4, design §3

- [ ] 4. Mount the reconciliation router in src/app.js
  - [ ] 4.1 Require `./routes/reconciliation` and mount it at `/api/admin/reconciliation`
  - [ ] 4.2 Ensure the mount appears alongside the existing `/api/admin/escrow` mount so ordering is consistent
  - Spec reference: FR-5, design §4

- [ ] 5. Update OpenAPI spec in src/openapi/openapiSpec.js
  - [ ] 5.1 Add `GET /api/admin/reconciliation/runs` path entry with `summary`, `description`, `tags`, `security`, `parameters` (page, limit), and `responses` (200, 400, 401)
  - [ ] 5.2 Add `ReconciliationRun` schema to `components/schemas`: properties `id` (uuid), `total`, `matches`, `mismatches`, `errors`, `reconciledAt` (date-time)
  - [ ] 5.3 Add `ReconciliationRunsResponse` schema to `components/schemas`: `data` (array of `$ref ReconciliationRun`), `meta` (page, limit, total, totalPages, timestamp, version), `error` (nullable)
  - [ ] 5.4 Reference `ReconciliationRunsResponse` from the `200` response of the path entry
  - Spec reference: FR-6, design §5

- [ ] 6. Write tests for the new metrics and alerting in tests/reconcileEscrow.test.js
  - [ ] 6.1 Test: `escrowReconciliationDriftPerRun.set` is called with `0` when there are no mismatches
  - [ ] 6.2 Test: `escrowReconciliationDriftPerRun.set` is called with `N` when there are N mismatches
  - [ ] 6.3 Test: `logger.error` is NOT called when `mismatches === threshold` (boundary — at threshold, no breach)
  - [ ] 6.4 Test: `logger.error` IS called with the correct structured fields when `mismatches > threshold`
  - [ ] 6.5 Test: `escrowReconciliationAlertBreachesTotal.inc` is called exactly once when mismatches exceed threshold
  - [ ] 6.6 Test: `escrowReconciliationAlertBreachesTotal.inc` is NOT called when mismatches ≤ threshold
  - [ ] 6.7 Test: custom threshold via `RECONCILIATION_ALERT_THRESHOLD=5` — 5 mismatches → no alert; 6 mismatches → alert
  - [ ] 6.8 Test: invalid env var (`RECONCILIATION_ALERT_THRESHOLD=abc`) falls back to threshold `0` — 1 mismatch triggers alert
  - Spec reference: NFR-2, design §6

- [ ] 7. Write route tests in tests/reconciliation.route.test.js
  - [ ] 7.1 Setup: create an Express app instance with the reconciliation router mounted, mock knex, mock adminStack or inject a test JWT
  - [ ] 7.2 Test: valid admin JWT + empty DB → `200`, `data: []`, `meta.total=0`, `meta.totalPages=0`
  - [ ] 7.3 Test: valid admin JWT + 25 runs, `page=1&limit=20` → `200`, `data.length=20`, `meta.totalPages=2`
  - [ ] 7.4 Test: valid admin JWT + 25 runs, `page=2&limit=20` → `200`, `data.length=5`
  - [ ] 7.5 Test: `limit=100` (max boundary) → `200`
  - [ ] 7.6 Test: `limit=101` → `400`, error code in response
  - [ ] 7.7 Test: `limit=0` → `400`
  - [ ] 7.8 Test: `page=0` → `400`
  - [ ] 7.9 Test: `page=-1` → `400`
  - [ ] 7.10 Test: no `Authorization` header, no `x-api-key` → `401`
  - [ ] 7.11 Test: malformed JWT → `401`
  - [ ] 7.12 Test: valid JWT with no `tenantId` claim and no `x-tenant-id` header → `400`
  - [ ] 7.13 Test: `results` field is absent from every object in `data`
  - [ ] 7.14 Test: response envelope matches `{ data, meta: { page, limit, total, totalPages, timestamp, version }, error: null }`
  - Spec reference: NFR-2, AC-4 through AC-9, design §6

- [ ] 8. Document RECONCILIATION_ALERT_THRESHOLD in .env.example
  - [ ] 8.1 Add `RECONCILIATION_ALERT_THRESHOLD=0` with an inline comment explaining the default and unit (mismatch count per run)
  - Spec reference: NFR-3.2

- [ ] 9. Verify test coverage and linting
  - [ ] 9.1 Run `npm test` and confirm overall coverage for `src/jobs/reconcileEscrow.js`, `src/routes/reconciliation.js`, and `src/metrics.js` meets ≥ 95%
  - [ ] 9.2 Run `npm run lint` and fix any ESLint/Prettier issues in the changed files
  - [ ] 9.3 Confirm no raw on-chain invoice-level data appears in any error response or log line (manual review of test output)
  - Spec reference: NFR-1, NFR-2, AC-10

## Task Dependency Graph

```json
{
  "waves": [
    {
      "wave": 1,
      "tasks": ["1.1"]
    },
    {
      "wave": 2,
      "tasks": ["1.2"]
    },
    {
      "wave": 3,
      "tasks": ["1.3"]
    },
    {
      "wave": 4,
      "tasks": ["1.4"]
    },
    {
      "wave": 5,
      "tasks": ["2.1", "3.1", "4.1", "5.1", "8.1"]
    },
    {
      "wave": 6,
      "tasks": ["2.2", "3.2", "4.2", "5.2"]
    },
    {
      "wave": 7,
      "tasks": ["2.3", "3.3", "5.3"]
    },
    {
      "wave": 8,
      "tasks": ["2.4", "3.4", "5.4"]
    },
    {
      "wave": 9,
      "tasks": ["2.5", "3.5"]
    },
    {
      "wave": 10,
      "tasks": ["3.6"]
    },
    {
      "wave": 11,
      "tasks": ["3.7"]
    },
    {
      "wave": 12,
      "tasks": ["6.1", "7.1"]
    },
    {
      "wave": 13,
      "tasks": ["6.2", "7.2"]
    },
    {
      "wave": 14,
      "tasks": ["6.3", "7.3"]
    },
    {
      "wave": 15,
      "tasks": ["6.4", "7.4"]
    },
    {
      "wave": 16,
      "tasks": ["6.5", "7.5"]
    },
    {
      "wave": 17,
      "tasks": ["6.6", "7.6"]
    },
    {
      "wave": 18,
      "tasks": ["6.7", "7.7"]
    },
    {
      "wave": 19,
      "tasks": ["6.8", "7.8"]
    },
    {
      "wave": 20,
      "tasks": ["7.9"]
    },
    {
      "wave": 21,
      "tasks": ["7.10"]
    },
    {
      "wave": 22,
      "tasks": ["7.11"]
    },
    {
      "wave": 23,
      "tasks": ["7.12"]
    },
    {
      "wave": 24,
      "tasks": ["7.13"]
    },
    {
      "wave": 25,
      "tasks": ["7.14"]
    },
    {
      "wave": 26,
      "tasks": ["9.1"]
    },
    {
      "wave": 27,
      "tasks": ["9.2"]
    },
    {
      "wave": 28,
      "tasks": ["9.3"]
    }
  ]
}
```

## Notes

- All implementation must follow the existing code style in the project (single quotes, `'use strict'`, JSDoc on all exports).
- The `results` (JSONB) column must never be selected or returned by the route handler.
- No raw on-chain values (per-invoice amounts) may appear in error responses or alert log lines — only run-level aggregates.
- Minimum 95% statement/branch coverage for `src/jobs/reconcileEscrow.js`, `src/routes/reconciliation.js`, and `src/metrics.js`.
- The `adminStack` from `src/middleware/stacks.js` handles all auth — do not duplicate middleware setup in the route file.
- `RECONCILIATION_ALERT_THRESHOLD` env var defaults to `0` — any mismatch triggers an alert when unset.
