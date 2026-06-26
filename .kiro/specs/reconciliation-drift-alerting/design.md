# Design — Reconciliation Drift Alerting & History Endpoint (Issue #264)

## Architecture Overview

This feature touches three existing files and introduces one new route file. No new database
migrations are required — the `reconciliation_runs` table (created by
`migrations/20260429000000_create_reconciliation_runs.js`) already stores everything the endpoint
needs.

```
┌──────────────────────────────────────────────────────────────┐
│                        HTTP Layer                            │
│  GET /api/admin/reconciliation/runs                          │
│   └─ adminStack (adminAuth → extractTenant)                  │
│       └─ src/routes/reconciliation.js  ◄── NEW               │
│           └─ reconciliation_runs (Postgres via knex)         │
└──────────────────────────────────────────────────────────────┘

┌──────────────────────────────────────────────────────────────┐
│                     Background Job Layer                     │
│  src/jobs/reconcileEscrow.js  (MODIFIED)                     │
│   └─ performReconciliation()                                 │
│       ├─ escrowReconciliationDriftPerRun.set(mismatches)      │
│       └─ if mismatches > threshold:                          │
│           ├─ escrowReconciliationAlertBreachesTotal.inc()     │
│           └─ logger.error({ mismatches, threshold, … })      │
└──────────────────────────────────────────────────────────────┘

┌──────────────────────────────────────────────────────────────┐
│                      Metrics Layer                           │
│  src/metrics.js  (MODIFIED)                                  │
│   ├─ escrowReconciliationDriftPerRun  (Gauge)   ◄── NEW       │
│   └─ escrowReconciliationAlertBreachesTotal (Counter) ◄── NEW │
└──────────────────────────────────────────────────────────────┘
```

---

## 1. `src/metrics.js` — New Metric Registrations

Add two new exports following the exact same pattern as the existing counters/gauges.

```js
/**
 * Gauge: mismatch count from the most recent reconciliation run.
 * Set to summary.mismatches at the end of every performReconciliation() call.
 * @type {import('prom-client').Gauge}
 */
const escrowReconciliationDriftPerRun = new client.Gauge({
  name: 'escrow_reconciliation_drift_per_run',
  help: 'Number of mismatches detected in the most recent nightly reconciliation run',
  registers: [registry],
});

/**
 * Counter: runs where mismatches exceeded RECONCILIATION_ALERT_THRESHOLD.
 * Incremented once per run that breaches the threshold.
 * @type {import('prom-client').Counter}
 */
const escrowReconciliationAlertBreachesTotal = new client.Counter({
  name: 'escrow_reconciliation_alert_threshold_breaches_total',
  help: 'Total number of reconciliation runs where mismatch count exceeded the alert threshold',
  registers: [registry],
});
```

Both must be added to the `module.exports` object.

---

## 2. `src/jobs/reconcileEscrow.js` — Drift Alerting in `performReconciliation`

### Imports to add
```js
const {
  escrowReconciliationMismatches,
  escrowReconciliationDriftPerRun,          // new
  escrowReconciliationAlertBreachesTotal,   // new
} = require('../metrics');
```

### Changes to `performReconciliation()`

After the existing `persistReconciliationSummary(summary, dbClient)` call, append:

```js
// --- Drift alerting (Issue #264) ---
const threshold = Number(process.env.RECONCILIATION_ALERT_THRESHOLD ?? 0);
const alertThreshold = Number.isFinite(threshold) && threshold >= 0 ? threshold : 0;

escrowReconciliationDriftPerRun.set(summary.mismatches);

if (summary.mismatches > alertThreshold) {
  escrowReconciliationAlertBreachesTotal.inc();
  logger.error(
    {
      mismatches: summary.mismatches,
      threshold: alertThreshold,
      reconciledAt: summary.reconciledAt,
      total: summary.total,
      matches: summary.matches,
      errors: summary.errors,
    },
    'Reconciliation drift threshold breached',
  );
}
```

No other changes to the job are required.

---

## 3. `src/routes/reconciliation.js` — New Route File

### Middleware stack

Reuse `adminStack` from `src/middleware/stacks.js`, identical to `src/routes/adminEscrow.js`:

```js
router.use(...adminStack);
```

### Query parameter validation

```js
const page  = Math.trunc(Number(req.query.page  ?? 1));
const limit = Math.trunc(Number(req.query.limit ?? 20));

if (!Number.isFinite(page)  || page  < 1)        → 400
if (!Number.isFinite(limit) || limit < 1 || limit > 100) → 400
```

### Database query

```js
const offset = (page - 1) * limit;

const [rows, countResult] = await Promise.all([
  db('reconciliation_runs')
    .select('id', 'total', 'matches', 'mismatches', 'errors', 'reconciled_at')
    .orderBy('reconciled_at', 'desc')
    .limit(limit)
    .offset(offset),
  db('reconciliation_runs').count('id as count').first(),
]);

const total      = Number(countResult.count);
const totalPages = Math.ceil(total / limit);
```

### Response shape

```json
{
  "data": [
    {
      "id": "uuid",
      "total": 150,
      "matches": 148,
      "mismatches": 2,
      "errors": 0,
      "reconciledAt": "2026-04-26T02:00:00.000Z"
    }
  ],
  "meta": {
    "page": 1,
    "limit": 20,
    "total": 42,
    "totalPages": 3,
    "timestamp": "2026-04-26T02:01:00.000Z",
    "version": "0.1.0"
  },
  "error": null
}
```

The `results` (JSONB) column is explicitly excluded from the `SELECT` — it is never sent to
the client.

### Error responses

Use `responseHelper.error(message, code)` for `400` validation errors and rely on the existing
Express error handler for `401` (thrown by `adminStack`).

---

## 4. `src/app.js` — Route Mounting

Add the following alongside the existing admin route mounts:

```js
const reconciliationRouter = require('./routes/reconciliation');
// ...
app.use('/api/admin/reconciliation', reconciliationRouter);
```

---

## 5. `src/openapi/openapiSpec.js` — Spec Entry

Add a new path entry:

```yaml
/api/admin/reconciliation/runs:
  get:
    summary: List reconciliation run history
    description: Returns paginated nightly escrow reconciliation run summaries. Admin only.
    tags: [Admin, Reconciliation]
    security:
      - bearerAuth: []
      - apiKeyAuth: []
    parameters:
      - name: page
        in: query
        schema: { type: integer, default: 1, minimum: 1 }
      - name: limit
        in: query
        schema: { type: integer, default: 20, minimum: 1, maximum: 100 }
    responses:
      200:
        description: Paginated list of reconciliation runs
        content:
          application/json:
            schema:
              $ref: '#/components/schemas/ReconciliationRunsResponse'
      400:
        description: Invalid pagination parameters
      401:
        description: Missing or invalid credentials
```

Add to `components/schemas`:

```yaml
ReconciliationRun:
  type: object
  properties:
    id:           { type: string, format: uuid }
    total:        { type: integer }
    matches:      { type: integer }
    mismatches:   { type: integer }
    errors:       { type: integer }
    reconciledAt: { type: string, format: date-time }

ReconciliationRunsResponse:
  type: object
  properties:
    data:
      type: array
      items:
        $ref: '#/components/schemas/ReconciliationRun'
    meta:
      type: object
      properties:
        page:       { type: integer }
        limit:      { type: integer }
        total:      { type: integer }
        totalPages: { type: integer }
        timestamp:  { type: string, format: date-time }
        version:    { type: string }
    error:
      nullable: true
```

---

## 6. Test Strategy

### `tests/reconcileEscrow.test.js` — additions

| Test case | What to assert |
|-----------|---------------|
| Drift gauge set to 0 when no mismatches | `escrowReconciliationDriftPerRun.set` called with `0` |
| Drift gauge set to N when N mismatches | Called with `N` |
| No alert logged when mismatches ≤ threshold | `logger.error` not called |
| Alert logged when mismatches > threshold | `logger.error` called with correct structured fields |
| Breach counter incremented above threshold | `escrowReconciliationAlertBreachesTotal.inc` called |
| Breach counter NOT incremented at/below threshold | `inc` not called |
| Custom threshold from env var | Set `RECONCILIATION_ALERT_THRESHOLD=5`, mismatches=5 → no alert |
| Invalid env var falls back to 0 | Set `RECONCILIATION_ALERT_THRESHOLD=abc` → threshold treated as 0 |

### `tests/reconciliation.route.test.js` — new file

| Test case | Expected |
|-----------|----------|
| Valid admin JWT, no runs in DB | `200`, `data: []`, correct pagination meta |
| Valid admin JWT, 25 runs, `page=1&limit=20` | `200`, `data.length=20`, `totalPages=2` |
| Valid admin JWT, `page=2&limit=20` | `200`, `data.length=5` |
| `limit=100` (boundary) | `200` |
| `limit=101` | `400` |
| `limit=0` | `400` |
| `page=0` | `400` |
| `page=-1` | `400` |
| No auth header | `401` |
| Invalid JWT | `401` |
| No `x-tenant-id` and no JWT tenant claim | `400` |
| Response must not contain `results` field | Assert key absent from each data item |

---

## File Change Summary

| File | Change type |
|------|------------|
| `src/metrics.js` | Add 2 metrics + exports |
| `src/jobs/reconcileEscrow.js` | Add alerting block in `performReconciliation` |
| `src/routes/reconciliation.js` | **New file** — paginated GET endpoint |
| `src/app.js` | Mount new router |
| `src/openapi/openapiSpec.js` | Add path + schemas |
| `tests/reconciliation.route.test.js` | **New file** — route tests |
| `tests/reconcileEscrow.test.js` | Extend with alerting tests |
| `.env.example` | Document `RECONCILIATION_ALERT_THRESHOLD` |
