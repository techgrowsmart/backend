/**
 * GrowSmart organisation registration & advertising portal API.
 *
 * Mounted by app.js at /api/org. The organisation frontend points its API URL at
 * <backend origin>/api/org (see frontend/public/config.js).
 *
 *   /api/org/health                        health check
 *   /api/org/auth/...                      organisation-owner register / login / logout / profile
 *   /api/org/organisations/...             workspaces, media, subscription, comments, banner ads
 *   /api/org/public/organisations/:id      published listing (no login)
 *   /api/org/public/advertising/active     banner currently showing in a placement (no login)
 *
 * Data is stored as JSON files and uploads in organisation/.local-data
 * (override with ORG_PORTAL_DATA_DIR). Environment variables:
 *   ORG_JWT_SECRET                 token secret (defaults to one derived from JWT_SECRET_KEY)
 *   BANNER_RAZORPAY_KEY_ID/SECRET  separate Razorpay keys for banner payments (optional)
 */
const express = require('express');
const path = require('path');
const { mkdirSync } = require('fs');
const { createDemoData } = require('./config/demoData');
const { createAccountStore } = require('./config/accounts');
const { organisationJwtSecret, createAuthenticate } = require('./middleware/auth');
const { createAuthRouter } = require('./routes/auth');
const { createWorkspaceRoutes } = require('./routes/workspace');

function createOrganisationPortal({ basePath = '/api/org', directory } = {}) {
  const dataDirectory = directory || process.env.ORG_PORTAL_DATA_DIR || path.join(__dirname, '.local-data');
  mkdirSync(dataDirectory, { recursive: true });

  const demo = createDemoData();
  const accounts = createAccountStore(dataDirectory, demo.user);
  const secret = organisationJwtSecret();
  const authenticate = createAuthenticate(accounts, secret);
  const workspace = createWorkspaceRoutes({ directory: dataDirectory, basePath, authenticate, accounts, demo });

  const router = express.Router();
  router.use(express.json({ limit: '1mb' }));
  router.get('/health', (_req, res) => res.json({ status: 'ok', timestamp: new Date().toISOString() }));
  router.use('/auth', createAuthRouter({ accounts, authenticate, secret }));
  router.use('/organisations', workspace.router);
  router.use('/public/organisations', workspace.publicPortal);
  router.use('/public/advertising', workspace.publicAdvertising);

  // Never fall through to the main GrowSmart /api routes.
  router.use((_req, res) => res.status(404).json({ error: 'Not found.' }));
  // eslint-disable-next-line no-unused-vars
  router.use((error, _req, res, _next) => {
    console.error('Organisation portal error:', error);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Something went wrong. Please try again.' });
  });

  return router;
}

module.exports = { createOrganisationPortal };
