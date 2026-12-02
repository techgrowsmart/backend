const cassandra = require('cassandra-driver');
const path = require('path');

// Reuse the same AstraDB connection as the main backend.
// The secure-connect bundle and credentials come from the backend .env.
// Client is created lazily — never at module load time.

let client = null;
let connected = false;

function getClient() {
  if (client) return client;
  const bundle = process.env.ASTRA_SECURE_BUNDLE || path.join(__dirname, '../../secure-connect-gogrowsmart.zip');
  const username = process.env.ASTRA_DB_USERNAME;
  const password = process.env.ASTRA_DB_PASSWORD;
  if (!username || !password) {
    throw new Error('ASTRA_DB_USERNAME and ASTRA_DB_PASSWORD must be set');
  }
  client = new cassandra.Client({
    cloud: { secureConnectBundle: bundle },
    authProvider: new cassandra.auth.PlainTextAuthProvider(username, password),
    keyspace: process.env.ASTRA_DB_KEYSPACE,
  });
  return client;
}

async function init() {
  if (connected) return;
  if (process.env.ORG_STORE_FALLBACK === 'true' || process.env.NODE_ENV === 'test') {
    // Skip Cassandra in test/fallback mode
    return;
  }
  const c = getClient();
  await c.connect();
  connected = true;
  await createTables(c);
}

async function createTables(c) {
  const tables = [
    `CREATE TABLE IF NOT EXISTS org_accounts (
      id INT PRIMARY KEY,
      name TEXT,
      email TEXT,
      phone TEXT,
      password_hash TEXT,
      role TEXT,
      email_verified_at TIMESTAMP,
      phone_verified_at TIMESTAMP,
      created_at TIMESTAMP,
      updated_at TIMESTAMP
    )`,
    `CREATE INDEX IF NOT EXISTS org_accounts_email_idx ON org_accounts(email)`,
    `CREATE INDEX IF NOT EXISTS org_accounts_phone_idx ON org_accounts(phone)`,
    // "token" is a reserved CQL word, so the column must always be quoted.
    `CREATE TABLE IF NOT EXISTS org_sessions (
      id INT PRIMARY KEY,
      user_id INT,
      "token" TEXT,
      expires_at TIMESTAMP,
      created_at TIMESTAMP
    )`,
    `CREATE INDEX IF NOT EXISTS org_sessions_token_idx ON org_sessions("token")`,
    `CREATE INDEX IF NOT EXISTS org_sessions_user_idx ON org_sessions(user_id)`,
    `CREATE TABLE IF NOT EXISTS org_workspaces (
      id INT PRIMARY KEY,
      owner_user_id INT,
      data TEXT,
      updated_at TIMESTAMP
    )`,
    `CREATE INDEX IF NOT EXISTS org_workspaces_owner_idx ON org_workspaces(owner_user_id)`,
    `CREATE TABLE IF NOT EXISTS org_advertising (
      id TEXT PRIMARY KEY,
      data TEXT,
      updated_at TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS org_banner_invoices (
      order_id TEXT PRIMARY KEY,
      campaign_id TEXT,
      organisation_id INT,
      status TEXT,
      data TEXT,
      created_at TIMESTAMP
    )`,
    `CREATE INDEX IF NOT EXISTS org_banner_invoices_campaign_idx ON org_banner_invoices(campaign_id)`,
    `CREATE INDEX IF NOT EXISTS org_banner_invoices_org_idx ON org_banner_invoices(organisation_id)`,
    `CREATE TABLE IF NOT EXISTS org_teacher_links (
      id TEXT PRIMARY KEY,
      organisation_id INT,
      teacher_email TEXT,
      status TEXT,
      initiated_by TEXT,
      data TEXT,
      updated_at TIMESTAMP
    )`,
    `CREATE INDEX IF NOT EXISTS org_teacher_links_org_idx ON org_teacher_links(organisation_id)`,
    `CREATE INDEX IF NOT EXISTS org_teacher_links_teacher_idx ON org_teacher_links(teacher_email)`,
    `CREATE TABLE IF NOT EXISTS org_media (
      id TEXT PRIMARY KEY,
      organisation_id INT,
      workspace_id INT,
      file_name TEXT,
      mime_type TEXT,
      file_size INT,
      media_type TEXT,
      storage_key TEXT,
      created_at TIMESTAMP
    )`,
    `CREATE INDEX IF NOT EXISTS org_media_org_idx ON org_media(organisation_id)`,
    `CREATE INDEX IF NOT EXISTS org_media_workspace_idx ON org_media(workspace_id)`,
  ];

  for (const ddl of tables) {
    try {
      await c.execute(ddl);
    } catch (err) {
      if (!err.message?.includes('already exists')) {
        console.error('Organisation table init error:', err.message);
      }
    }
  }
}

module.exports = { init, getClient, isConnected: () => connected };