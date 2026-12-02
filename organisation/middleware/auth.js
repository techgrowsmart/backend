const crypto = require('crypto');
const jwt = require('jsonwebtoken');

// Organisation tokens use their own secret so they are never accepted by the main
// GrowSmart API, and main API tokens are never accepted here.
function organisationJwtSecret() {
  if (process.env.ORG_JWT_SECRET) return process.env.ORG_JWT_SECRET;
  if (process.env.JWT_SECRET_KEY) {
    return crypto.createHmac('sha256', process.env.JWT_SECRET_KEY).update('growsmart-organisation-portal').digest('hex');
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Set ORG_JWT_SECRET (or JWT_SECRET_KEY) before starting the organisation portal.');
  }
  return 'organisation-portal-development-secret';
}

function createAuthenticate(accounts, secret) {
  return async function authenticate(req, res, next) {
    try {
      const token = req.headers.authorization?.replace('Bearer ', '');
      if (!token) return res.status(401).json({ error: 'No token provided' });
      let decoded;
      try {
        decoded = jwt.verify(token, secret);
      } catch {
        return res.status(401).json({ error: 'Invalid token' });
      }
      const session = await accounts.findSession(token);
      if (!session) return res.status(401).json({ error: 'Invalid or expired token' });
      req.user = { id: decoded.userId, email: decoded.email, role: decoded.role };
      next();
    } catch (error) {
      console.error('Auth middleware error:', error);
      res.status(500).json({ error: 'Authentication error' });
    }
  };
}

module.exports = { organisationJwtSecret, createAuthenticate };