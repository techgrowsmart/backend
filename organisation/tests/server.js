// Minimal server for the organisation portal tests. It mirrors the middleware app.js
// applies before /api/org (CORS, body parsing, timeout) without starting MongoDB,
// Cassandra, Redis or Socket.io. Not used in production.
const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const timeout = require('../../middleware/timeout');
const verifyToken = require('../../utils/verifyToken');
const { createOrganisationPortal, getTeacherOrganisationsRouter, keepRawBody } = require('..');

// Use file fallback for tests (no Cassandra available in test environment)
process.env.ORG_STORE_FALLBACK = 'true';
// Teacher-app tokens are signed with this secret in the smoke test.
process.env.JWT_SECRET_KEY ||= 'organisation-portal-test-teacher-secret';

const app = express();
app.use(timeout.requestTimeout(30000));
app.use(cors({ origin: true, credentials: true }));
app.use(bodyParser.json({ limit: '10mb', verify: keepRawBody }));
app.use(bodyParser.urlencoded({ extended: true, limit: '10mb' }));
app.use('/api/org', createOrganisationPortal({ basePath: '/api/org' }));
app.use('/api/teacher-organisations', verifyToken, getTeacherOrganisationsRouter());
app.use((err, _req, res, _next) => res.status(err.status || 500).json({ message: err.message }));

const port = Number(process.env.PORT || 3101);
app.listen(port, '127.0.0.1', () => console.log(`Organisation portal test server on http://127.0.0.1:${port}/api/org`));