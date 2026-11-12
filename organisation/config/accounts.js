const { existsSync, readFileSync, writeFileSync, renameSync } = require('fs');
const path = require('path');

// Organisation-owner accounts and login sessions, stored in <data folder>/accounts.json.
// These are separate from the main GrowSmart student/teacher accounts.
function createAccountStore(directory, demoUser) {
  const file = path.join(directory, 'accounts.json');
  const saved = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  const users = saved?.users || [demoUser];
  let sessions = saved?.sessions || [];
  let nextUserId = Math.max(1, ...users.map(u => u.id)) + 1;
  let nextSessionId = Math.max(0, ...sessions.map(s => s.id)) + 1;

  function save() {
    sessions = sessions.filter(s => new Date(s.expires_at) > new Date());
    writeFileSync(file + '.tmp', JSON.stringify({ users, sessions }, null, 2));
    renameSync(file + '.tmp', file);
  }
  const profile = user => {
    if (!user) return null;
    const { password_hash, ...rest } = user;
    return rest;
  };

  return {
    findByEmail: email => users.find(u => u.email === email) || null,
    findByPhone: phone => users.find(u => u.phone === phone) || null,
    findById: id => users.find(u => u.id === Number(id)) || null,
    profile,
    createUser({ name, email, phone, password_hash, role }) {
      const now = new Date();
      const user = { id: nextUserId++, name, email, phone, password_hash, role, email_verified_at: null, phone_verified_at: null, created_at: now, updated_at: now };
      users.push(user);
      save();
      return user;
    },
    createSession(userId, token, expiresAt) {
      sessions.push({ id: nextSessionId++, user_id: userId, token, expires_at: expiresAt, created_at: new Date() });
      save();
    },
    findSession: token => sessions.find(s => s.token === token && new Date(s.expires_at) > new Date()) || null,
    deleteSession(token) {
      sessions = sessions.filter(s => s.token !== token);
      save();
    },
    displayName: id => users.find(u => u.id === id)?.name || 'Organisation owner',
  };
}

module.exports = { createAccountStore };
