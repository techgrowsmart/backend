const express = require('express');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');

// Organisation-owner sign up, sign in, sign out and profile.
function createAuthRouter({ accounts, authenticate, secret }) {
  const router = express.Router();

  router.post('/register', async (req, res) => {
    try {
      const { name, email, phone, password } = req.body || {};
      if (!name || !email || !phone || !password) {
        return res.status(400).json({ error: 'Missing required fields' });
      }
      if (typeof name !== 'string' || typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || typeof phone !== 'string' || !/^\d{10}$/.test(phone) || typeof password !== 'string' || password.length < 8) {
        return res.status(400).json({ error: 'Enter a name, valid email, ten digit phone and a password of at least eight characters.' });
      }
      if (accounts.findByEmail(email)) return res.status(400).json({ error: 'Email already registered' });
      if (accounts.findByPhone(phone)) return res.status(400).json({ error: 'Phone number already registered' });

      // This portal only registers organisation owners.
      const password_hash = await bcrypt.hash(password, 10);
      const user = accounts.createUser({ name, email, phone, password_hash, role: 'organisation_owner' });
      res.status(201).json({
        message: 'User registered successfully',
        user: { id: user.id, name: user.name, email: user.email, phone: user.phone, role: user.role },
      });
    } catch (error) {
      console.error('Organisation registration error:', error);
      res.status(500).json({ error: 'Registration failed' });
    }
  });

  router.post('/login', async (req, res) => {
    try {
      const { email, password } = req.body || {};
      if (!email || !password) return res.status(400).json({ error: 'Email and password required' });

      const user = accounts.findByEmail(email);
      if (!user || typeof password !== 'string' || !(await bcrypt.compare(password, user.password_hash))) {
        return res.status(401).json({ error: 'Invalid credentials' });
      }
      // Only organisation accounts may sign in to this portal.
      if (!['organisation_owner', 'admin'].includes(user.role)) {
        return res.status(403).json({ error: 'This portal is for organisation accounts only.' });
      }

      const token = jwt.sign({ userId: user.id, email: user.email, role: user.role }, secret, { expiresIn: '7d' });
      accounts.createSession(user.id, token, new Date(Date.now() + 7 * 24 * 60 * 60 * 1000));
      res.json({
        message: 'Login successful',
        token,
        user: { id: user.id, name: user.name, email: user.email, phone: user.phone, role: user.role },
      });
    } catch (error) {
      console.error('Organisation login error:', error);
      res.status(500).json({ error: 'Login failed' });
    }
  });

  router.post('/logout', authenticate, (req, res) => {
    accounts.deleteSession(req.headers.authorization.replace('Bearer ', ''));
    res.json({ message: 'Logout successful' });
  });

  router.get('/profile', authenticate, (req, res) => {
    const user = accounts.findById(req.user.id);
    if (!user) return res.status(404).json({ error: 'User not found' });
    res.json(accounts.profile(user));
  });

  return router;
}

module.exports = { createAuthRouter };
