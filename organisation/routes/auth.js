const express = require('express');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');

// Organisation-owner sign up, sign in, sign out and profile.
function createAuthRouter({ accounts, authenticate, secret }) {
  const router = express.Router();

  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  // Database/connection failures get a clear "try again" message instead of a
  // generic failure, so the user is not told their details are wrong.
  const isDatabaseError = error => Boolean(error && (error.name === 'ResponseError' || error.name === 'NoHostAvailableError' || error.code === 'ECONNREFUSED' || /cassandra|astra/i.test(error.message || '')));
  const serverError = (res, error, fallback) => {
    if (isDatabaseError(error)) {
      return res.status(503).json({ error: 'Our account service is temporarily unavailable. Please try again in a moment.', code: 'SERVICE_UNAVAILABLE' });
    }
    return res.status(500).json({ error: fallback, code: 'SERVER_ERROR' });
  };

  // Tell the sign-in / sign-up screens whether an email or phone already has an
  // organisation account, so they can send the user to the right place.
  router.post('/check-account', async (req, res) => {
    try {
      const { email, phone } = req.body || {};
      const e = accounts.normaliseEmail(email);
      const p = accounts.normalisePhone(phone);
      if (!e && !p) return res.status(400).json({ error: 'Enter an email address or phone number.', code: 'MISSING_IDENTIFIER' });
      if (e && !EMAIL_RE.test(e)) return res.status(400).json({ error: 'Enter a valid email address.', code: 'INVALID_EMAIL' });
      if (p && !/^\d{10}$/.test(p)) return res.status(400).json({ error: 'Enter a ten digit phone number.', code: 'INVALID_PHONE' });

      const byEmail = e ? await accounts.findByEmail(e) : null;
      const byPhone = p ? await accounts.findByPhone(p) : null;
      const isOrg = user => Boolean(user && ['organisation_owner', 'admin'].includes(user.role));
      res.json({
        exists: Boolean(byEmail || byPhone),
        emailExists: Boolean(byEmail),
        phoneExists: Boolean(byPhone),
        canSignIn: isOrg(byEmail),
        name: byEmail ? String(byEmail.name || '').split(' ')[0] : undefined,
      });
    } catch (error) {
      console.error('Organisation check-account error:', error);
      serverError(res, error, 'Could not check this account.');
    }
  });

  router.post('/register', async (req, res) => {
    try {
      const { name, password } = req.body || {};
      const email = accounts.normaliseEmail(req.body?.email);
      const phone = accounts.normalisePhone(req.body?.phone);
      if (!name || !email || !phone || !password) {
        return res.status(400).json({ error: 'Fill in your name, email, phone number and password.', code: 'MISSING_FIELDS' });
      }
      if (typeof name !== 'string' || !name.trim()) return res.status(400).json({ error: 'Enter your full name.', code: 'INVALID_NAME' });
      if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Enter a valid email address.', code: 'INVALID_EMAIL' });
      if (!/^\d{10}$/.test(phone)) return res.status(400).json({ error: 'Enter a ten digit phone number.', code: 'INVALID_PHONE' });
      if (typeof password !== 'string' || password.length < 8) return res.status(400).json({ error: 'Use a password of at least eight characters.', code: 'WEAK_PASSWORD' });

      if (await accounts.findByEmail(email)) {
        return res.status(409).json({ error: 'An account with this email already exists. Please sign in instead.', code: 'EMAIL_EXISTS' });
      }
      if (await accounts.findByPhone(phone)) {
        return res.status(409).json({ error: 'This phone number is already registered to another account. Sign in with that account or use a different number.', code: 'PHONE_EXISTS' });
      }

      // This portal only registers organisation owners.
      const password_hash = await bcrypt.hash(password, 10);
      const user = await accounts.createUser({ name, email, phone, password_hash, role: 'organisation_owner' });
      res.status(201).json({
        message: 'Account created successfully',
        user: { id: user.id, name: user.name, email: user.email, phone: user.phone, role: user.role },
      });
    } catch (error) {
      console.error('Organisation registration error:', error);
      serverError(res, error, 'Registration failed. Please try again.');
    }
  });

  router.post('/login', async (req, res) => {
    try {
      const { password } = req.body || {};
      const email = accounts.normaliseEmail(req.body?.email);
      if (!email || !password) return res.status(400).json({ error: 'Enter your email and password.', code: 'MISSING_FIELDS' });
      if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Enter a valid email address.', code: 'INVALID_EMAIL' });

      const user = await accounts.findByEmail(email);
      if (!user) {
        return res.status(404).json({ error: 'No account found with this email. Please sign up first.', code: 'ACCOUNT_NOT_FOUND' });
      }
      // Only organisation accounts may sign in to this portal.
      if (!['organisation_owner', 'admin'].includes(user.role)) {
        return res.status(403).json({ error: 'This portal is for organisation accounts only.', code: 'NOT_ORGANISATION_ACCOUNT' });
      }
      if (typeof password !== 'string' || !user.password_hash || !(await bcrypt.compare(password, user.password_hash))) {
        return res.status(401).json({ error: 'Incorrect password. Please try again.', code: 'INVALID_PASSWORD' });
      }

      const token = jwt.sign({ userId: user.id, email: user.email, role: user.role }, secret, { expiresIn: '7d' });
      await accounts.createSession(user.id, token, new Date(Date.now() + 7 * 24 * 60 * 60 * 1000));
      res.json({
        message: 'Login successful',
        token,
        user: { id: user.id, name: user.name, email: user.email, phone: user.phone, role: user.role },
      });
    } catch (error) {
      console.error('Organisation login error:', error);
      serverError(res, error, 'Login failed. Please try again.');
    }
  });

  router.post('/logout', authenticate, async (req, res) => {
    try {
      await accounts.deleteSession(req.headers.authorization.replace('Bearer ', ''));
      res.json({ message: 'Logout successful' });
    } catch (error) {
      console.error('Organisation logout error:', error);
      res.status(500).json({ error: 'Logout failed' });
    }
  });

  router.get('/profile', authenticate, async (req, res) => {
    try {
      const user = await accounts.findById(req.user.id);
      if (!user) return res.status(404).json({ error: 'User not found' });
      res.json(accounts.profile(user));
    } catch (error) {
      console.error('Organisation profile error:', error);
      res.status(500).json({ error: 'Failed to load profile' });
    }
  });

  // Forgot password — sends reset link (placeholder for email integration)
  router.post('/forgot-password', async (req, res) => {
    try {
      const { email } = req.body || {};
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ error: 'Enter a valid email address.' });
      }
      const user = await accounts.findByEmail(email);
      // Always return success to prevent email enumeration
      if (user) {
        // TODO: Generate reset token, store in DB, send email via nodemailer
        // For now, just acknowledge
      }
      res.json({ message: 'If an account exists with this email, a password reset link has been sent.' });
    } catch (error) {
      console.error('Forgot password error:', error);
      res.status(500).json({ error: 'Failed to process request' });
    }
  });

  // Reset password — verifies token and updates password
  router.post('/reset-password', async (req, res) => {
    try {
      const { token, password } = req.body || {};
      if (!token || !password || typeof password !== 'string' || password.length < 8) {
        return res.status(400).json({ error: 'Enter a valid reset token and a password of at least eight characters.' });
      }
      // TODO: Verify reset token from DB, find user, update password
      // For now, reject since reset tokens are not yet implemented
      res.status(501).json({ error: 'Password reset is not yet available. Contact support.' });
    } catch (error) {
      console.error('Reset password error:', error);
      res.status(500).json({ error: 'Failed to reset password' });
    }
  });

  return router;
}

module.exports = { createAuthRouter };