'use strict';

/**
 * @fileoverview Admin route for querying reconciliation run history.
 *
 * Exposes a paginated, read-only endpoint that returns recent rows from the
 * `reconciliation_runs` table. The route is protected by `adminStack` (JWT or
 * API-key authentication followed by tenant extraction).
 *
 * The `results` (JSONB) column is never selected — only run-level aggregates
 * are returned to prevent leaking per-invoice or on-chain values.
 *
 * @module routes/reconciliation
 */

const express = require('express');
const router = express.Router();
const { adminStack } = require('../middleware/stacks');
const db = require('../db/knex');
const { success, error } = require('../utils/responseHelper');

// Apply admin auth + tenant extraction to all routes in this router.
router.use(...adminStack);

/**
 * GET /runs
 *
 * Returns a paginated list of reconciliation run summaries ordered by most
 * recent first. Excludes the per-invoice `results` JSONB column.
 *
 * @swagger
 * /api/admin/reconciliation/runs:
 *   get:
 *     summary: List reconciliation run history
 *     description: >
 *       Returns paginated nightly escrow reconciliation run summaries.
 *       Admin-only — requires a valid JWT (Bearer) or API key (X-API-KEY).
 *       The per-invoice `results` column is never included in the response.
 *     tags:
 *       - Admin
 *       - Reconciliation
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - name: page
 *         in: query
 *         description: Page number (1-based)
 *         schema:
 *           type: integer
 *           default: 1
 *           minimum: 1
 *       - name: limit
 *         in: query
 *         description: Number of results per page (max 100)
 *         schema:
 *           type: integer
 *           default: 20
 *           minimum: 1
 *           maximum: 100
 *     responses:
 *       200:
 *         description: Paginated list of reconciliation runs
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ReconciliationRunsResponse'
 *       400:
 *         description: Invalid pagination parameters
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 data:  { nullable: true }
 *                 error:
 *                   type: object
 *                   properties:
 *                     message: { type: string }
 *                     code:    { type: string, example: INVALID_PAGINATION }
 *       401:
 *         description: Missing or invalid credentials
 *
 * @param {import('express').Request} req - Express request. Query params: page, limit.
 * @param {import('express').Response} res - Express response.
 * @param {import('express').NextFunction} next - Express next middleware.
 * @returns {Promise<void>}
 */
router.get('/runs', async (req, res, next) => {
  try {
    const rawPage  = req.query.page  !== undefined ? req.query.page  : '1';
    const rawLimit = req.query.limit !== undefined ? req.query.limit : '20';

    const page  = Math.trunc(Number(rawPage));
    const limit = Math.trunc(Number(rawLimit));

    if (!Number.isFinite(page) || page < 1) {
      return res.status(400).json(
        error('Invalid page parameter. Must be a positive integer.', 'INVALID_PAGINATION'),
      );
    }

    if (!Number.isFinite(limit) || limit < 1 || limit > 100) {
      return res.status(400).json(
        error('Invalid limit parameter. Must be an integer between 1 and 100.', 'INVALID_PAGINATION'),
      );
    }

    const offset = (page - 1) * limit;

    const [rows, countResult] = await Promise.all([
      db('reconciliation_runs')
        .select('id', 'total', 'matches', 'mismatches', 'errors', 'reconciled_at')
        .orderBy('reconciled_at', 'desc')
        .limit(limit)
        .offset(offset),
      db('reconciliation_runs').count('id as count').first(),
    ]);

    const total      = Number(countResult ? countResult.count : 0);
    const totalPages = total === 0 ? 0 : Math.ceil(total / limit);

    const data = rows.map((row) => ({
      id:           row.id,
      total:        row.total,
      matches:      row.matches,
      mismatches:   row.mismatches,
      errors:       row.errors,
      reconciledAt: row.reconciled_at instanceof Date
        ? row.reconciled_at.toISOString()
        : row.reconciled_at,
    }));

    return res.status(200).json(
      success(data, { page, limit, total, totalPages }),
    );
  } catch (err) {
    next(err);
  }
});

module.exports = router;
