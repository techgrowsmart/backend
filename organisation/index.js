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
 * Data is stored in Cassandra (AstraDB) and media files in S3 (or local disk in dev).
 * Environment variables:
 *   ORG_JWT_SECRET                 token secret (defaults to one derived from JWT_SECRET_KEY)
 *   RAZORPAY_KEY_ID/SECRET         Razorpay keys for subscription and banner payments
 *   ORG_RAZORPAY_KEY_ID/SECRET     optional separate keys for subscription payments
 *   BANNER_RAZORPAY_KEY_ID/SECRET  optional separate keys for banner payments
 *   ASTRA_DB_KEYSPACE              Cassandra keyspace (shared with main backend)
 *   ASTRA_DB_USERNAME              Cassandra username
 *   ASTRA_DB_PASSWORD              Cassandra password
 */
const express = require('express');
const path = require('path');
const { mkdirSync } = require('fs');
const { createDemoData } = require('./config/demoData');
const { createAccountStore } = require('./config/accounts');
const { createStore } = require('./config/store');
const { init: initCassandra } = require('./config/cassandra');
const { organisationJwtSecret, createAuthenticate } = require('./middleware/auth');
const { createAuthRouter } = require('./routes/auth');
const { createWorkspaceRoutes } = require('./routes/workspace');

// Pass as the `verify` option of every JSON body parser in front of /api/org, so the
// Razorpay webhook can check its signature against the exact bytes Razorpay sent.
function keepRawBody(req, _res, buffer) { req.rawBody = buffer; }

let storeInstance = null;
let teacherRouterInstance = null;

function createOrganisationPortal({ basePath = '/api/org', directory } = {}) {
  const dataDirectory = directory || process.env.ORG_PORTAL_DATA_DIR || path.join(__dirname, '.local-data');
  mkdirSync(dataDirectory, { recursive: true });

  const demo = createDemoData();
  const store = createStore();
  storeInstance = store;
  const accounts = createAccountStore(store, demo.user);
  const secret = organisationJwtSecret();
  const authenticate = createAuthenticate(accounts, secret);
  const workspace = createWorkspaceRoutes({ directory: dataDirectory, basePath, authenticate, accounts, demo, store });
  teacherRouterInstance = workspace.teacherRouter;

  const router = express.Router();
  let thoughtsRouter = null;
  // rawBody is kept for Razorpay webhook signature checks (when app.js has not parsed the body already).
  router.use(express.json({ limit: '1mb', verify: keepRawBody }));
  router.get('/health', (_req, res) => res.json({ status: 'ok', timestamp: new Date().toISOString(), mode: 'cassandra' }));
  router.use('/auth', createAuthRouter({ accounts, authenticate, secret }));
  router.use('/organisations', workspace.router);
  router.use('/public/organisations', workspace.publicPortal);
  router.use('/public/advertising', workspace.publicAdvertising);

  // GrowThoughts: the same shared feed (MongoDB posts) students and teachers
  // use, reached with an organisation token. Organisations post as role
  // "organisation" under their organisation's name.
  router.use('/thoughts', authenticate, async (req, _res, next) => {
    try {
      const [owned, account] = await Promise.all([
        store.workspaces.findByOwner(req.user.id).catch(() => []),
        accounts.findById(req.user.id).catch(() => null),
      ]);
      const orgName = owned.map(w => w.organisation?.organisation_name).find(n => n && n.trim());
      req.orgThoughtsUser = {
        id: req.user.id,
        email: req.user.email,
        role: 'organisation',
        profile: { name: (orgName || account?.name || req.user.email.split('@')[0]).trim(), profile_pic: '' },
      };
      next();
    } catch (error) {
      next(error);
    }
  }, (req, res, next) => {
    // Loaded on first use: the posts module connects to the main databases when required.
    thoughtsRouter ||= require('../routes/posts-mongo');
    thoughtsRouter(req, res, next);
  });

  // Never fall through to the main GrowSmart /api routes.
  router.use((_req, res) => res.status(404).json({ error: 'Not found.' }));
  // eslint-disable-next-line no-unused-vars
  router.use((error, _req, res, _next) => {
    console.error('Organisation portal error:', error);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Something went wrong. Please try again.' });
  });

  // Initialise Cassandra connection (non-blocking — server continues if DB is down)
  initCassandra().catch(err => {
    console.error('Organisation portal Cassandra connection failed:', err.message);
    console.warn('Organisation portal will start with limited functionality.');
  });

  return router;
}

function getStore() {
  return storeInstance;
}

// Teacher-facing collaboration API (browse organisations, request to join, accept
// invitations). Mount it behind the main GrowSmart verifyToken middleware, after
// createOrganisationPortal() has run:
//   app.use('/api/teacher-organisations', verifyToken, getTeacherOrganisationsRouter());
function getTeacherOrganisationsRouter() {
  if (!teacherRouterInstance) throw new Error('Call createOrganisationPortal() before getTeacherOrganisationsRouter().');
  return teacherRouterInstance;
}

module.exports = { createOrganisationPortal, getStore, getTeacherOrganisationsRouter, keepRawBody };