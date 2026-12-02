const { existsSync, readFileSync, writeFileSync, renameSync } = require('fs');
const path = require('path');

// Cassandra-backed data store for the organisation portal.
// Uses Cassandra (AstraDB) when connected, falls back to local JSON files in dev/test.
// Replaces all JSON file storage (accounts.json, portal.json, advertising.json, banner-payments.json).

const FALLBACK_MODE = process.env.ORG_STORE_FALLBACK === 'true' || process.env.NODE_ENV === 'test';

function createStore() {
  let useCassandra = !FALLBACK_MODE && Boolean(process.env.ASTRA_DB_USERNAME && process.env.ASTRA_DB_PASSWORD);
  let cassandraClient = null;

  // ── Fallback file helpers ───────────────────────────────────────────────────
  const fileDir = process.env.ORG_PORTAL_DATA_DIR || path.join(__dirname, '..', '.local-data');
  const file = (name) => path.join(fileDir, name);

  function loadJson(name, fallback) {
    const f = file(name);
    if (existsSync(f)) {
      try { return JSON.parse(readFileSync(f, 'utf8')); } catch { /* corrupted */ }
    }
    return fallback;
  }
  function saveJson(name, data) {
    const f = file(name);
    const tmp = f + '.tmp';
    writeFileSync(tmp, JSON.stringify(data, null, 2));
    renameSync(tmp, f);
  }

  // In-memory caches (synchronised with Cassandra on write)
  let accountsCache = null; // { users: [], sessions: [] } — shared for accounts.json
  let workspaceCache = null;
  let advertisingCache = null;
  let invoiceCache = null;

  function loadAccounts() {
    if (!accountsCache) accountsCache = loadJson('accounts.json', { users: [], sessions: [] });
    return accountsCache;
  }
  function saveAccounts() {
    if (accountsCache) saveJson('accounts.json', accountsCache);
  }

  // ── Cassandra lazy init ─────────────────────────────────────────────────────
  async function ensureCassandra() {
    if (!useCassandra || cassandraClient) return cassandraClient;
    try {
      const { getClient } = require('./cassandra');
      const raw = getClient();
      // Test connection
      await raw.execute('SELECT release_version FROM system.local');
      // Always use prepared statements. Without `prepare: true` the driver guesses
      // CQL types from JS values and sends every number as an 8-byte double, which
      // Cassandra rejects for INT columns ("Expected 4 or 0 byte int (8)").
      cassandraClient = {
        execute: (query, params, options) => raw.execute(query, params, { prepare: true, ...options }),
      };
      return cassandraClient;
    } catch (err) {
      console.warn('⚠️ Organisation store: Cassandra unavailable, using file fallback:', err.message);
      // Fall back to file mode for this session
      useCassandra = false;
      return null;
    }
  }

  // ── Accounts ────────────────────────────────────────────────────────────────
  const accounts = {
    async findAll() {
      const c = await ensureCassandra();
      if (c) {
        const { rows } = await c.execute('SELECT * FROM org_accounts');
        return rows;
      }
      return loadAccounts().users || [];
    },
    async findByEmail(email) {
      const c = await ensureCassandra();
      if (c) {
        const { rows } = await c.execute('SELECT * FROM org_accounts WHERE email = ? ALLOW FILTERING', [email]);
        return rows[0] || null;
      }
      const users = await this.findAll();
      return users.find(u => u.email === email) || null;
    },
    async findByPhone(phone) {
      const c = await ensureCassandra();
      if (c) {
        const { rows } = await c.execute('SELECT * FROM org_accounts WHERE phone = ? ALLOW FILTERING', [phone]);
        return rows[0] || null;
      }
      const users = await this.findAll();
      return users.find(u => u.phone === phone) || null;
    },
    async findById(id) {
      const c = await ensureCassandra();
      if (c) {
        const { rows } = await c.execute('SELECT * FROM org_accounts WHERE id = ?', [Number(id)]);
        return rows[0] || null;
      }
      const users = await this.findAll();
      return users.find(u => u.id === Number(id)) || null;
    },
    async create({ name, email, phone, password_hash, role }) {
      const c = await ensureCassandra();
      const now = new Date();
      if (c) {
        const { rows } = await c.execute('SELECT MAX(id) AS max_id FROM org_accounts');
        const id = (rows[0]?.max_id || 0) + 1;
        await c.execute(
          'INSERT INTO org_accounts (id, name, email, phone, password_hash, role, email_verified_at, phone_verified_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          [id, name, email, phone, password_hash, role, null, null, now, now]
        );
        return { id, name, email, phone, password_hash, role, email_verified_at: null, phone_verified_at: null, created_at: now, updated_at: now };
      }
      const acc = loadAccounts();
      const id = Math.max(0, ...acc.users.map(u => Number(u.id) || 0)) + 1;
      const user = { id, name, email, phone, password_hash, role, email_verified_at: null, phone_verified_at: null, created_at: now, updated_at: now };
      acc.users.push(user);
      saveAccounts();
      return user;
    },
    async updateVerify(id, field) {
      const c = await ensureCassandra();
      const now = new Date();
      if (c) {
        if (field === 'email') {
          await c.execute('UPDATE org_accounts SET email_verified_at = ? WHERE id = ?', [now, Number(id)]);
        } else {
          await c.execute('UPDATE org_accounts SET phone_verified_at = ? WHERE id = ?', [now, Number(id)]);
        }
      }
    },
    async updatePassword(id, password_hash) {
      const c = await ensureCassandra();
      if (c) {
        await c.execute('UPDATE org_accounts SET password_hash = ?, updated_at = ? WHERE id = ?', [password_hash, new Date(), Number(id)]);
      }
    },
  };

  // ── Sessions ────────────────────────────────────────────────────────────────
  const sessions = {
    async findValid(token) {
      const c = await ensureCassandra();
      if (c) {
        const { rows } = await c.execute('SELECT * FROM org_sessions WHERE "token" = ? ALLOW FILTERING', [token]);
        const s = rows[0];
        if (!s) return null;
        if (new Date(s.expires_at) <= new Date()) { await this.delete(token); return null; }
        return s;
      }
      const acc = loadAccounts();
      const s = (acc.sessions || []).find(s => s.token === token);
      if (!s) return null;
      if (new Date(s.expires_at) <= new Date()) { await this.delete(token); return null; }
      return s;
    },
    async create(userId, token, expiresAt) {
      const c = await ensureCassandra();
      if (c) {
        const { rows } = await c.execute('SELECT MAX(id) AS max_id FROM org_sessions');
        const id = (rows[0]?.max_id || 0) + 1;
        await c.execute('INSERT INTO org_sessions (id, user_id, "token", expires_at, created_at) VALUES (?, ?, ?, ?, ?)', [id, Number(userId), token, expiresAt, new Date()]);
        return;
      }
      const acc = loadAccounts();
      acc.sessions ||= [];
      const id = Math.max(0, ...acc.sessions.map(s => s.id)) + 1;
      acc.sessions.push({ id, user_id: Number(userId), token, expires_at: expiresAt, created_at: new Date() });
      saveAccounts();
    },
    async delete(token) {
      const c = await ensureCassandra();
      if (c) {
        const { rows } = await c.execute('SELECT id FROM org_sessions WHERE "token" = ? ALLOW FILTERING', [token]);
        if (rows[0]) await c.execute('DELETE FROM org_sessions WHERE id = ?', [rows[0].id]);
        return;
      }
      const acc = loadAccounts();
      acc.sessions = (acc.sessions || []).filter(s => s.token !== token);
      saveAccounts();
    },
    async deleteByUserId(userId) {
      const c = await ensureCassandra();
      if (c) {
        const { rows } = await c.execute('SELECT id FROM org_sessions WHERE user_id = ? ALLOW FILTERING', [Number(userId)]);
        for (const row of rows) await c.execute('DELETE FROM org_sessions WHERE id = ?', [row.id]);
        return;
      }
      const acc = loadAccounts();
      acc.sessions = (acc.sessions || []).filter(s => s.user_id !== Number(userId));
      saveAccounts();
    },
    async cleanup() {
      const c = await ensureCassandra();
      const now = new Date();
      if (c) {
        const { rows } = await c.execute('SELECT id, expires_at FROM org_sessions');
        for (const row of rows) {
          if (new Date(row.expires_at) <= now) await c.execute('DELETE FROM org_sessions WHERE id = ?', [row.id]);
        }
        return;
      }
      const acc = loadAccounts();
      acc.sessions = (acc.sessions || []).filter(s => new Date(s.expires_at) > now);
      saveAccounts();
    },
    async _findAll() {
      const c = await ensureCassandra();
      if (c) {
        const { rows } = await c.execute('SELECT * FROM org_sessions');
        return rows;
      }
      const acc = loadAccounts();
      return acc.sessions || [];
    },
  };

  // ── Workspaces ──────────────────────────────────────────────────────────────
  const workspaces = {
    async findAll() {
      const c = await ensureCassandra();
      if (c) {
        const { rows } = await c.execute('SELECT * FROM org_workspaces');
        return rows.map(r => ({ id: r.id, owner_user_id: r.owner_user_id, ...JSON.parse(r.data), updated_at: r.updated_at }));
      }
      if (!workspaceCache) workspaceCache = loadJson('portal.json', []);
      return workspaceCache;
    },
    async findByOwner(ownerUserId) {
      const c = await ensureCassandra();
      if (c) {
        const { rows } = await c.execute('SELECT * FROM org_workspaces WHERE owner_user_id = ? ALLOW FILTERING', [Number(ownerUserId)]);
        return rows.map(r => ({ id: r.id, owner_user_id: r.owner_user_id, ...JSON.parse(r.data), updated_at: r.updated_at }));
      }
      const all = await this.findAll();
      return all.filter(w => w.organisation?.owner_user_id === Number(ownerUserId) || w.owner_user_id === Number(ownerUserId));
    },
    async findById(id) {
      const c = await ensureCassandra();
      if (c) {
        const { rows } = await c.execute('SELECT * FROM org_workspaces WHERE id = ?', [Number(id)]);
        if (!rows[0]) return null;
        return { id: rows[0].id, owner_user_id: rows[0].owner_user_id, ...JSON.parse(rows[0].data), updated_at: rows[0].updated_at };
      }
      const all = await this.findAll();
      return all.find(w => w.organisation?.id === Number(id) || w.id === Number(id)) || null;
    },
    async create({ ownerUserId, data }) {
      const c = await ensureCassandra();
      const now = new Date().toISOString();
      if (c) {
        const { rows } = await c.execute('SELECT MAX(id) AS max_id FROM org_workspaces');
        const id = (rows[0]?.max_id || 0) + 1;
        const ws = { ...data, organisation: { ...data.organisation, id, owner_user_id: Number(ownerUserId) } };
        await c.execute('INSERT INTO org_workspaces (id, owner_user_id, data, updated_at) VALUES (?, ?, ?, ?)', [id, Number(ownerUserId), JSON.stringify(ws), now]);
        return { id, owner_user_id: Number(ownerUserId), ...ws };
      }
      if (!workspaceCache) workspaceCache = loadJson('portal.json', []);
      const id = Math.max(0, ...workspaceCache.map(w => w.organisation?.id || 0)) + 1;
      const w = { ...data, organisation: { ...data.organisation, id, owner_user_id: Number(ownerUserId) } };
      workspaceCache.push(w);
      saveJson('portal.json', workspaceCache);
      return { id, owner_user_id: Number(ownerUserId), ...w };
    },
    async update(id, data) {
      const c = await ensureCassandra();
      const now = new Date().toISOString();
      if (c) {
        await c.execute('UPDATE org_workspaces SET data = ?, updated_at = ? WHERE id = ?', [JSON.stringify(data), now, Number(id)]);
        return { id, ...data };
      }
      if (!workspaceCache) workspaceCache = loadJson('portal.json', []);
      const idx = workspaceCache.findIndex(w => w.organisation?.id === Number(id) || w.id === Number(id));
      if (idx !== -1) workspaceCache[idx] = { ...workspaceCache[idx], ...data };
      else workspaceCache.push({ id: Number(id), ...data });
      saveJson('portal.json', workspaceCache);
      return { id, ...data };
    },
    async delete(id) {
      const c = await ensureCassandra();
      if (c) { await c.execute('DELETE FROM org_workspaces WHERE id = ?', [Number(id)]); return; }
      if (!workspaceCache) workspaceCache = loadJson('portal.json', []);
      workspaceCache = workspaceCache.filter(w => w.organisation?.id !== Number(id) && w.id !== Number(id));
      saveJson('portal.json', workspaceCache);
    },
  };

  // ── Advertising inventory ───────────────────────────────────────────────────
  const advertising = {
    async load() {
      const c = await ensureCassandra();
      if (c) {
        const { rows } = await c.execute("SELECT * FROM org_advertising WHERE id = 'global'");
        if (rows[0]) return JSON.parse(rows[0].data);
        return null;
      }
      if (!advertisingCache) advertisingCache = loadJson('advertising.json', null);
      return advertisingCache;
    },
    async save(inventory) {
      const c = await ensureCassandra();
      const now = new Date().toISOString();
      if (c) {
        await c.execute("UPDATE org_advertising SET data = ?, updated_at = ? WHERE id = 'global'", [JSON.stringify(inventory), now]);
        return;
      }
      advertisingCache = inventory;
      saveJson('advertising.json', inventory);
    },
    /**
     * Reads the inventory together with a version token for saveIfUnchanged().
     * Always reads storage (never a cache), so every booking/payment decision sees the latest data.
     */
    async loadVersioned() {
      const c = await ensureCassandra();
      if (c) {
        const { rows } = await c.execute("SELECT data, updated_at FROM org_advertising WHERE id = 'global'");
        if (!rows[0]) return { inventory: null, version: null };
        return { inventory: rows[0].data ? JSON.parse(rows[0].data) : null, version: { at: rows[0].updated_at || null } };
      }
      if (!advertisingCache) advertisingCache = loadJson('advertising.json', null);
      return { inventory: advertisingCache ? JSON.parse(JSON.stringify(advertisingCache)) : null, version: advertisingVersion };
    },
    /**
     * Compare-and-set save: writes only if nobody saved since loadVersioned() returned `version`.
     * Cassandra uses a lightweight transaction, so two API servers can never sell the same hour twice.
     * Returns false when another write won; the caller reloads and retries.
     */
    async saveIfUnchanged(inventory, version) {
      const c = await ensureCassandra();
      if (c) {
        // version: null = no row yet; { at: Date|null } = the row's updated_at when it was read.
        const previous = version?.at ? new Date(version.at).getTime() : 0;
        const next = new Date(Math.max(Date.now(), previous + 1));
        const data = JSON.stringify(inventory);
        let result;
        if (!version) result = await c.execute("INSERT INTO org_advertising (id, data, updated_at) VALUES ('global', ?, ?) IF NOT EXISTS", [data, next]);
        else if (!version.at) result = await c.execute("UPDATE org_advertising SET data = ?, updated_at = ? WHERE id = 'global' IF updated_at = null", [data, next]);
        else result = await c.execute("UPDATE org_advertising SET data = ?, updated_at = ? WHERE id = 'global' IF updated_at = ?", [data, next, new Date(version.at)]);
        return result.wasApplied();
      }
      // File mode serves a single process; the caller already serialises writes.
      if (version !== advertisingVersion) return false;
      advertisingVersion++;
      advertisingCache = inventory;
      saveJson('advertising.json', inventory);
      return true;
    },
  };
  let advertisingVersion = 0;

  // ── Banner invoices ─────────────────────────────────────────────────────────
  const bannerInvoices = {
    async findAll() {
      const c = await ensureCassandra();
      if (c) {
        const { rows } = await c.execute('SELECT * FROM org_banner_invoices');
        return rows.map(r => ({ ...JSON.parse(r.data), order_id: r.order_id, campaign_id: r.campaign_id, organisation_id: r.organisation_id, status: r.status }));
      }
      if (!invoiceCache) invoiceCache = loadJson('banner-payments.json', []);
      return invoiceCache;
    },
    async findByOrderId(orderId) {
      const c = await ensureCassandra();
      if (c) {
        const { rows } = await c.execute('SELECT * FROM org_banner_invoices WHERE order_id = ?', [orderId]);
        if (!rows[0]) return null;
        return { ...JSON.parse(rows[0].data), order_id: rows[0].order_id, campaign_id: rows[0].campaign_id, organisation_id: rows[0].organisation_id, status: rows[0].status };
      }
      const all = await this.findAll();
      return all.find(i => i.order_id === orderId) || null;
    },
    async findByCampaign(campaignId, organisationId) {
      const c = await ensureCassandra();
      if (c) {
        const { rows } = await c.execute('SELECT * FROM org_banner_invoices WHERE campaign_id = ? AND organisation_id = ? ALLOW FILTERING', [campaignId, Number(organisationId)]);
        return rows.map(r => ({ ...JSON.parse(r.data), order_id: r.order_id, campaign_id: r.campaign_id, organisation_id: r.organisation_id, status: r.status }));
      }
      const all = await this.findAll();
      return all.filter(i => i.campaign_id === campaignId && i.organisation_id === Number(organisationId));
    },
    async create(invoice) {
      const c = await ensureCassandra();
      if (c) {
        await c.execute('INSERT INTO org_banner_invoices (order_id, campaign_id, organisation_id, status, data, created_at) VALUES (?, ?, ?, ?, ?, ?)', [invoice.order_id, invoice.campaign_id, Number(invoice.organisation_id), invoice.status, JSON.stringify(invoice), new Date().toISOString()]);
        return;
      }
      if (!invoiceCache) invoiceCache = loadJson('banner-payments.json', []);
      invoiceCache.push(invoice);
      saveJson('banner-payments.json', invoiceCache);
    },
    async update(orderId, invoice) {
      const c = await ensureCassandra();
      if (c) {
        await c.execute('UPDATE org_banner_invoices SET status = ?, data = ? WHERE order_id = ?', [invoice.status, JSON.stringify(invoice), orderId]);
        return;
      }
      if (!invoiceCache) invoiceCache = loadJson('banner-payments.json', []);
      const idx = invoiceCache.findIndex(i => i.order_id === orderId);
      if (idx !== -1) invoiceCache[idx] = { ...invoiceCache[idx], ...invoice };
      saveJson('banner-payments.json', invoiceCache);
    },
  };

  // ── Teacher ↔ organisation links ────────────────────────────────────────────
  // One row per (organisation, teacher email) pair; the id is derived from that pair
  // so the same teacher can never be linked to the same organisation twice.
  // status: 'pending' (waiting for the side that did not initiate) | 'accepted' | 'declined'
  let teacherLinkCache = null;
  const loadTeacherLinks = () => { if (!teacherLinkCache) teacherLinkCache = loadJson('teacher-links.json', []); return teacherLinkCache; };
  const linkFromRow = r => ({ ...JSON.parse(r.data || '{}'), id: r.id, organisation_id: r.organisation_id, teacher_email: r.teacher_email, status: r.status, initiated_by: r.initiated_by });
  const teacherLinks = {
    async findById(id) {
      const c = await ensureCassandra();
      if (c) {
        const { rows } = await c.execute('SELECT * FROM org_teacher_links WHERE id = ?', [id]);
        return rows[0] ? linkFromRow(rows[0]) : null;
      }
      return loadTeacherLinks().find(l => l.id === id) || null;
    },
    async findByOrganisation(organisationId) {
      const c = await ensureCassandra();
      if (c) {
        const { rows } = await c.execute('SELECT * FROM org_teacher_links WHERE organisation_id = ?', [Number(organisationId)]);
        return rows.map(linkFromRow);
      }
      return loadTeacherLinks().filter(l => l.organisation_id === Number(organisationId));
    },
    async findByTeacher(email) {
      const c = await ensureCassandra();
      if (c) {
        const { rows } = await c.execute('SELECT * FROM org_teacher_links WHERE teacher_email = ?', [email]);
        return rows.map(linkFromRow);
      }
      return loadTeacherLinks().filter(l => l.teacher_email === email);
    },
    async save(link) {
      const c = await ensureCassandra();
      if (c) {
        await c.execute(
          'INSERT INTO org_teacher_links (id, organisation_id, teacher_email, status, initiated_by, data, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
          [link.id, Number(link.organisation_id), link.teacher_email, link.status, link.initiated_by, JSON.stringify(link), new Date()]
        );
        return link;
      }
      const all = loadTeacherLinks();
      const idx = all.findIndex(l => l.id === link.id);
      if (idx === -1) all.push(link); else all[idx] = link;
      saveJson('teacher-links.json', all);
      return link;
    },
    async delete(id) {
      const c = await ensureCassandra();
      if (c) { await c.execute('DELETE FROM org_teacher_links WHERE id = ?', [id]); return; }
      teacherLinkCache = loadTeacherLinks().filter(l => l.id !== id);
      saveJson('teacher-links.json', teacherLinkCache);
    },
  };

  // ── Media ───────────────────────────────────────────────────────────────────
  const media = {
    async findByWorkspace(workspaceId) {
      // Media is stored inside the workspace JSON in Cassandra; this is a helper
      return [];
    },
    async findById(id) {
      return null;
    },
    async create({ id, organisationId, workspaceId, fileName, mimeType, fileSize, mediaType, storageKey }) {
      const now = new Date().toISOString();
      return { id, file_name: fileName, mime_type: mimeType, file_size: fileSize, media_type: mediaType, created_at: now };
    },
    async delete(id) {
      return;
    },
  };

  return { accounts, sessions, workspaces, advertising, bannerInvoices, teacherLinks, media, mode: () => useCassandra ? 'cassandra' : 'file' };
}

module.exports = { createStore };