# Requirements — Reconciliation Drift Alerting & History Endpoint (Issue #264)

## Overview

The nightly escrow reconciliation job (`src/jobs/reconcileEscrow.js`) already detects and persists
drift between DB `fundedTotal` and on-chain `funded_amount`, but the results are not surfaced
operationally. This feature adds:

1. Prometheus metrics that track drift magnitude and threshold breaches per run.
2. Structured log alerting when drift exceeds a configurable threshold.
3. A paginated, admin-only REST endpoint to query reconciliation run history.

---

## Functional Requirements

### FR-1 — Prometheus Drift Gauge

- **FR-1.1** Register a Gauge `escrow_reconciliation_drift_per_run` in `src/metrics.js` that is
  set to the `mismatches` count at the end of every `performReconciliation()` call.
- **FR-1.2** The Gauge must be registered against the shared `registry` instance using the same
  pattern as existing metrics (e.g. `escrowReconciliationMismatches`).
- **FR-1.3** The Gauge must be exported from `src/metrics.js` so the job can import it.

### FR-2 — Prometheus Alert-Breach Counter

- **FR-2.1** Register a Counter `escrow_reconciliation_alert_threshold_breaches_total` in
  `src/metrics.js` that is incremented once per run when `mismatches > RECONCILIATION_ALERT_THRESHOLD`.
- **FR-2.2** The threshold is read from `process.env.RECONCILIATION_ALERT_THRESHOLD`; it defaults
  to `0` (any mismatch triggers an alert).
- **FR-2.3** The Counter must be exported from `src/metrics.js`.

### FR-3 — Structured Log Alerting

- **FR-3.1** After `persistReconciliationSummary()` completes, if `summary.mismatches > threshold`,
  `performReconciliation()` must call `logger.error` with a structured object:
  `{ mismatches, threshold, reconciledAt, total, matches, errors }` and the message
  `"Reconciliation drift threshold breached"`.
- **FR-3.2** No raw on-chain values (individual invoice amounts) must appear in the alert log
  line — only the run-level aggregates listed in FR-3.1.
- **FR-3.3** The alert log must use the `src/logger.js` instance already imported by the job.

### FR-4 — Paginated Admin Endpoint

- **FR-4.1** Mount `GET /api/admin/reconciliation/runs` in a new file `src/routes/reconciliation.js`.
- **FR-4.2** The route must apply the `adminStack` from `src/middleware/stacks.js`
  (`adminAuth` → `extractTenant`), which composes `authenticateToken` / `apiKeyAuth` and
  `extractTenant` consistently with other admin routes.
- **FR-4.3** Accept query parameters:
  - `page` — positive integer, default `1`.
  - `limit` — positive integer, default `20`, maximum `100`.
- **FR-4.4** Return a `200 OK` using the `success(data, meta)` envelope from
  `src/utils/responseHelper.js` where:
  - `data` is an array of run objects: `{ id, total, matches, mismatches, errors, reconciledAt }`.
  - `meta` contains `{ page, limit, total, totalPages }` in addition to the standard
    `timestamp` and `version` fields injected by `responseHelper`.
- **FR-4.5** Return `400 Bad Request` (using the `error` envelope) when `page` or `limit` values
  are non-positive integers or when `limit > 100`.
- **FR-4.6** Return `401 Unauthorized` when no valid JWT or API key is provided (delegated to
  `adminStack` middleware).
- **FR-4.7** Return `400 Bad Request` when the tenant context cannot be resolved (delegated to
  `extractTenant`).
- **FR-4.8** The `results` (per-invoice JSONB) column must **not** be included in the response
  payload — only run-level aggregate fields are returned.
- **FR-4.9** The route file must include a JSDoc `@fileoverview` block and JSDoc on the handler.

### FR-5 — App Wiring

- **FR-5.1** The new reconciliation router must be mounted in `src/app.js` at the path
  `/api/admin/reconciliation`, consistent with the existing `/api/admin/escrow` mount.

### FR-6 — OpenAPI Documentation

- **FR-6.1** Add a `GET /api/admin/reconciliation/runs` path entry in `src/openapi/openapiSpec.js`
  documenting: query params (`page`, `limit`), `200` success schema, `400` and `401` error schemas.
- **FR-6.2** The schema must reference or inline the `ReconciliationRun` object shape:
  `{ id, total, matches, mismatches, errors, reconciledAt }`.

---

## Non-Functional Requirements

### NFR-1 — Security

- **NFR-1.1** The endpoint is accessible to admin role only. No per-tenant data scoping is applied
  to the query (runs are global), but only callers who pass `adminStack` can reach it.
- **NFR-1.2** No individual invoice IDs or on-chain amounts must appear in error responses or
  alert log lines.
- **NFR-1.3** Pagination inputs (`page`, `limit`) are validated server-side before being passed
  to the database query.

### NFR-2 — Test Coverage

- **NFR-2.1** Minimum 95% statement/branch coverage for:
  - `src/jobs/reconcileEscrow.js` (additions to `performReconciliation`).
  - `src/routes/reconciliation.js` (new file, 100% target).
  - `src/metrics.js` (new metric registrations).
- **NFR-2.2** Tests live in `tests/reconcileEscrow.test.js` (existing file) and a new
  `tests/reconciliation.route.test.js`.
- **NFR-2.3** Edge cases to cover: zero drift, drift at threshold, drift above threshold,
  empty run history, `limit=100` boundary, invalid `page`/`limit`, missing auth, missing tenant.

### NFR-3 — Documentation

- **NFR-3.1** All new exported functions must have JSDoc with `@param` and `@returns` tags.
- **NFR-3.2** New env vars (`RECONCILIATION_ALERT_THRESHOLD`) must be documented in `.env.example`.

---

## Acceptance Criteria

| ID    | Criterion |
|-------|-----------|
| AC-1  | After a run with N mismatches, `escrow_reconciliation_drift_per_run` Gauge equals N. |
| AC-2  | After a run where mismatches > threshold, `escrow_reconciliation_alert_threshold_breaches_total` Counter is incremented and a `logger.error` line is emitted. |
| AC-3  | After a run where mismatches ≤ threshold, no error log is emitted and the breach counter is not incremented. |
| AC-4  | `GET /api/admin/reconciliation/runs` returns `200` with paginated run summaries for a valid admin caller. |
| AC-5  | `GET /api/admin/reconciliation/runs` returns `401` for an unauthenticated caller. |
| AC-6  | `GET /api/admin/reconciliation/runs` returns `400` for `limit=0`, `limit=101`, `page=0`, or non-numeric values. |
| AC-7  | Response body matches the `success` envelope shape with `data[]` and `meta.pagination` fields. |
| AC-8  | No `results` (per-invoice JSONB) field appears in any response from the endpoint. |
| AC-9  | OpenAPI spec documents the endpoint with correct `200`/`400`/`401` response schemas. |
| AC-10 | `npm test` passes with ≥ 95% coverage on impacted modules. |
