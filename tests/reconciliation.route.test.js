'use strict';

/**
 * @fileoverview Route tests for GET /api/admin/reconciliation/runs (Issue #264).
 *
 * Strategy: spin up a minimal Express app that mounts only the reconciliation
 * router, bypassing the global `createApp()` factory to isolate the unit under
 * test. The Knex module is replaced with a per-test controllable stub so we
 * can exercise all pagination branches, auth failures, and validation errors
 * without a real database.
 *
 * Auth: the `adminStack` reads from `src/middleware/stacks.js` which calls
 * `authenticateToken` (JWT) or `apiKeyAuth` (X-API-KEY), then `extractTenant`.
 * We use `jsonwebtoken` to mint test JWTs signed with the test secret set in
 * `tests/mocks/setup.js` (JWT_SECRET = 'test-secret-at-least-32-characters…').
 */

const express   = require('express');
const supertest = require('supertest');
const jwt       = require('jsonwebtoken');

// ── Knex mock ────────────────────────────────────────────────────────────────
// We need a fresh, per-test-controllable mock that overrides the global one
// from tests/mocks/setup.js for this module only.

const knexState = {
  rows:       [],    // rows returned by the SELECT query
  countValue: 0,     // value returned by COUNT query
  failQuery:  false, // throw on any query
};

/**
 * Build a chainable query builder that drains `knexState` on termination.
 * Supports .select().orderBy().limit().offset() and .count().first() chains.
 */
function makeKnexMock() {
  let isCount = false;

  const builder = {
    select:  jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    limit:   jest.fn().mockReturnThis(),
    offset:  jest.fn().mockReturnThis(),
    count(col) {
      isCount = true;
      // rename the column so .first() can return { count: N }
      void col;
      return builder;
    },
    first: jest.fn().mockImplementation(() => {
      if (knexState.failQuery) return Promise.reject(new Error('db error'));
      return Promise.resolve({ count: String(knexState.countValue) });
    }),
    // Awaiting the builder itself (for the SELECT path).
    then(resolve, reject) {
      if (knexState.failQuery) return Promise.reject(new Error('db error')).then(resolve, reject);
      return Promise.resolve(knexState.rows).then(resolve, reject);
    },
  };
  return builder;
}

const mockKnex = jest.fn(() => makeKnexMock());
jest.mock('../src/db/knex', () => mockKnex, { virtual: true });

// ── apiKey mock (sqlite3 dep avoided in unit tests) ──────────────────────────
jest.mock('../src/middleware/apiKey', () => ({
  apiKeyAuth: jest.fn((req, res, next) => {
    req.apiKey = { id: 1, name: 'test-key' };
    next();
  }),
}), { virtual: true });

// ── Subject under test ───────────────────────────────────────────────────────
const reconciliationRouter = require('../src/routes/reconciliation');

// ── Test app factory ─────────────────────────────────────────────────────────
function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/admin/reconciliation', reconciliationRouter);
  // Minimal error handler so 4xx/5xx reach the test client.
  app.use((err, req, res, _next) => {
    const status = err.status || 500;
    res.status(status).json({ error: err.message || 'Internal server error' });
  });
  return app;
}

// ── JWT helpers ───────────────────────────────────────────────────────────────
const JWT_SECRET = process.env.JWT_SECRET || 'test-secret-at-least-32-characters-long-string-for-jest';

/**
 * Mint a valid admin JWT with the test secret.
 * @param {object} [extraClaims={}] - Additional JWT claims.
 * @returns {string} Signed JWT.
 */
function adminToken(extraClaims = {}) {
  return jwt.sign(
    { sub: 'admin-user', role: 'admin', tenantId: 'tenant-abc', ...extraClaims },
    JWT_SECRET,
    { expiresIn: '1h' },
  );
}

// ── Fixtures ─────────────────────────────────────────────────────────────────
function makeRuns(n) {
  return Array.from({ length: n }, (_, i) => ({
    id:           `run-${i + 1}`,
    total:        10,
    matches:      9,
    mismatches:   1,
    errors:       0,
    reconciled_at: new Date(2026, 0, i + 1).toISOString(),
  }));
}

// ── Setup / Teardown ─────────────────────────────────────────────────────────
let app;

beforeEach(() => {
  app = buildApp();
  knexState.rows       = [];
  knexState.countValue = 0;
  knexState.failQuery  = false;
  jest.clearAllMocks();
});

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('GET /api/admin/reconciliation/runs', () => {

  // 7.2 — empty DB
  it('returns 200 with empty data and correct pagination meta when DB is empty', async () => {
    knexState.rows       = [];
    knexState.countValue = 0;

    const res = await supertest(app)
      .get('/api/admin/reconciliation/runs')
      .set('Authorization', `Bearer ${adminToken()}`)
      .set('x-tenant-id', 'tenant-abc');

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]);
    expect(res.body.meta.total).toBe(0);
    expect(res.body.meta.totalPages).toBe(0);
    expect(res.body.error).toBeNull();
  });

  // 7.3 — 25 runs, page 1 limit 20
  it('returns 200 with 20 items and totalPages=2 for 25 total runs on page 1', async () => {
    knexState.rows       = makeRuns(20);
    knexState.countValue = 25;

    const res = await supertest(app)
      .get('/api/admin/reconciliation/runs?page=1&limit=20')
      .set('Authorization', `Bearer ${adminToken()}`)
      .set('x-tenant-id', 'tenant-abc');

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(20);
    expect(res.body.meta.page).toBe(1);
    expect(res.body.meta.limit).toBe(20);
    expect(res.body.meta.total).toBe(25);
    expect(res.body.meta.totalPages).toBe(2);
  });

  // 7.4 — 25 runs, page 2 limit 20
  it('returns 200 with 5 items on page 2 of 25 total runs', async () => {
    knexState.rows       = makeRuns(5);
    knexState.countValue = 25;

    const res = await supertest(app)
      .get('/api/admin/reconciliation/runs?page=2&limit=20')
      .set('Authorization', `Bearer ${adminToken()}`)
      .set('x-tenant-id', 'tenant-abc');

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(5);
    expect(res.body.meta.page).toBe(2);
  });

  // 7.5 — limit=100 boundary
  it('returns 200 for limit=100 (max boundary)', async () => {
    knexState.rows       = makeRuns(10);
    knexState.countValue = 10;

    const res = await supertest(app)
      .get('/api/admin/reconciliation/runs?limit=100')
      .set('Authorization', `Bearer ${adminToken()}`)
      .set('x-tenant-id', 'tenant-abc');

    expect(res.status).toBe(200);
  });

  // 7.6 — limit=101
  it('returns 400 for limit=101', async () => {
    const res = await supertest(app)
      .get('/api/admin/reconciliation/runs?limit=101')
      .set('Authorization', `Bearer ${adminToken()}`)
      .set('x-tenant-id', 'tenant-abc');

    expect(res.status).toBe(400);
    expect(res.body.error).toBeDefined();
  });

  // 7.7 — limit=0
  it('returns 400 for limit=0', async () => {
    const res = await supertest(app)
      .get('/api/admin/reconciliation/runs?limit=0')
      .set('Authorization', `Bearer ${adminToken()}`)
      .set('x-tenant-id', 'tenant-abc');

    expect(res.status).toBe(400);
  });

  // 7.8 — page=0
  it('returns 400 for page=0', async () => {
    const res = await supertest(app)
      .get('/api/admin/reconciliation/runs?page=0')
      .set('Authorization', `Bearer ${adminToken()}`)
      .set('x-tenant-id', 'tenant-abc');

    expect(res.status).toBe(400);
  });

  // 7.9 — page=-1
  it('returns 400 for page=-1', async () => {
    const res = await supertest(app)
      .get('/api/admin/reconciliation/runs?page=-1')
      .set('Authorization', `Bearer ${adminToken()}`)
      .set('x-tenant-id', 'tenant-abc');

    expect(res.status).toBe(400);
  });

  // 7.10 — no auth
  it('returns 401 when no Authorization header and no x-api-key', async () => {
    // Re-build app with the real apiKeyAuth (not the always-pass mock above)
    // by temporarily restoring it; easiest is just to assert the status.
    const res = await supertest(app)
      .get('/api/admin/reconciliation/runs')
      .set('x-tenant-id', 'tenant-abc');
      // No Authorization / X-API-KEY headers

    expect(res.status).toBe(401);
  });

  // 7.11 — malformed JWT
  it('returns 401 for a malformed JWT', async () => {
    const res = await supertest(app)
      .get('/api/admin/reconciliation/runs')
      .set('Authorization', 'Bearer not.a.valid.jwt')
      .set('x-tenant-id', 'tenant-abc');

    expect(res.status).toBe(401);
  });

  // 7.12 — valid JWT but no tenantId
  it('returns 400 when JWT has no tenantId claim and no x-tenant-id header', async () => {
    const tokenWithoutTenant = jwt.sign(
      { sub: 'admin-user', role: 'admin' }, // no tenantId claim
      JWT_SECRET,
      { expiresIn: '1h' },
    );

    const res = await supertest(app)
      .get('/api/admin/reconciliation/runs')
      .set('Authorization', `Bearer ${tokenWithoutTenant}`);
      // No x-tenant-id header

    expect(res.status).toBe(400);
  });

  // 7.13 — results field absent
  it('does not expose the results (JSONB) field in any response item', async () => {
    knexState.rows       = makeRuns(3).map((r) => ({ ...r, results: '[{"invoiceId":"x"}]' }));
    knexState.countValue = 3;

    const res = await supertest(app)
      .get('/api/admin/reconciliation/runs')
      .set('Authorization', `Bearer ${adminToken()}`)
      .set('x-tenant-id', 'tenant-abc');

    expect(res.status).toBe(200);
    res.body.data.forEach((item) => {
      expect(item).not.toHaveProperty('results');
    });
  });

  // 7.14 — full envelope shape
  it('response envelope matches { data, meta: { page, limit, total, totalPages, timestamp, version }, error: null }', async () => {
    knexState.rows       = makeRuns(2);
    knexState.countValue = 2;

    const res = await supertest(app)
      .get('/api/admin/reconciliation/runs?page=1&limit=20')
      .set('Authorization', `Bearer ${adminToken()}`)
      .set('x-tenant-id', 'tenant-abc');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      data:  expect.any(Array),
      meta: {
        page:       1,
        limit:      20,
        total:      2,
        totalPages: 1,
        timestamp:  expect.any(String),
        version:    expect.any(String),
      },
      error: null,
    });
  });

  // Bonus: reconciledAt camelCase mapping
  it('maps reconciled_at to reconciledAt in each data item', async () => {
    const isoDate = '2026-04-29T02:00:00.000Z';
    knexState.rows       = [{ id: 'r1', total: 1, matches: 1, mismatches: 0, errors: 0, reconciled_at: isoDate }];
    knexState.countValue = 1;

    const res = await supertest(app)
      .get('/api/admin/reconciliation/runs')
      .set('Authorization', `Bearer ${adminToken()}`)
      .set('x-tenant-id', 'tenant-abc');

    expect(res.status).toBe(200);
    expect(res.body.data[0].reconciledAt).toBe(isoDate);
    expect(res.body.data[0]).not.toHaveProperty('reconciled_at');
  });

  // DB error bubbles to error handler
  it('returns 500 when the database query throws', async () => {
    knexState.failQuery = true;

    const res = await supertest(app)
      .get('/api/admin/reconciliation/runs')
      .set('Authorization', `Bearer ${adminToken()}`)
      .set('x-tenant-id', 'tenant-abc');

    expect(res.status).toBe(500);
  });
});
