// Organisation-owner accounts and login sessions, stored in Cassandra (AstraDB)
// with a local JSON fallback. These are separate from the main GrowSmart
// student/teacher accounts.

const normaliseEmail = email => (typeof email === 'string' ? email.trim().toLowerCase() : '');
const normalisePhone = phone => (typeof phone === 'string' ? phone.replace(/\D/g, '') : '');

function createAccountStore(store, demoUser) {
  const { accounts: acc, sessions: ses } = store;
  // Names of users seen so far, for the synchronous displayName() helper.
  const names = new Map();
  let sessionList = [];
  let loadPromise = null;

  const remember = user => {
    if (user) names.set(Number(user.id), user.name);
    return user || null;
  };

  async function doLoad() {
    const dbUsers = await acc.findAll();
    dbUsers.forEach(remember);
    // Seed the demo organisation owner into an empty account table.
    if (!dbUsers.length && demoUser) {
      remember(await acc.create({ ...demoUser, email: normaliseEmail(demoUser.email) }));
    }
    try {
      sessionList = ses._findAll ? await ses._findAll() : [];
    } catch {
      sessionList = [];
    }
  }

  // Load once; if loading fails (e.g. database briefly down) retry on the next call.
  function load() {
    if (!loadPromise) loadPromise = doLoad().catch(err => { loadPromise = null; throw err; });
    return loadPromise;
  }

  const profile = user => {
    if (!user) return null;
    const { password_hash, ...rest } = user;
    return rest;
  };

  return {
    load,
    normaliseEmail,
    normalisePhone,
    // Lookups always go to the store so accounts created by another server
    // instance are found immediately.
    async findByEmail(email) {
      await load();
      const e = normaliseEmail(email);
      if (!e) return null;
      return remember(await acc.findByEmail(e));
    },
    async findByPhone(phone) {
      await load();
      const p = normalisePhone(phone);
      if (!p) return null;
      return remember(await acc.findByPhone(p));
    },
    async findById(id) {
      await load();
      return remember(await acc.findById(id));
    },
    profile,
    async createUser({ name, email, phone, password_hash, role }) {
      await load();
      const user = await acc.create({
        name: name.trim(),
        email: normaliseEmail(email),
        phone: normalisePhone(phone),
        password_hash,
        role,
      });
      return remember(user);
    },
    async createSession(userId, token, expiresAt) {
      await load();
      await ses.create(userId, token, expiresAt);
      sessionList.push({ user_id: Number(userId), token, expires_at: expiresAt, created_at: new Date() });
    },
    async findSession(token) {
      await load();
      const s = sessionList.find(s => s.token === token && new Date(s.expires_at) > new Date());
      if (s) return s;
      // Check the store directly in case another instance created it.
      const dbSession = await ses.findValid(token);
      if (dbSession) { sessionList.push(dbSession); return dbSession; }
      return null;
    },
    async deleteSession(token) {
      await load();
      sessionList = sessionList.filter(s => s.token !== token);
      await ses.delete(token);
    },
    async cleanupSessions() {
      await load();
      sessionList = sessionList.filter(s => new Date(s.expires_at) > new Date());
      await ses.cleanup();
    },
    displayName(id) {
      return names.get(Number(id)) || 'Organisation owner';
    },
  };
}

module.exports = { createAccountStore, normaliseEmail, normalisePhone };
