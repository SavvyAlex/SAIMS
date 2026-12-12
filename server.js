const express = require('express');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');

const app = express();
const PORT = process.env.PORT || 3000;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'saims.db');
const SESSION_TTL_MS = (Number(process.env.SESSION_TTL_HOURS) || 6) * 60 * 60 * 1000;

app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');

// Fresh ITAM schema (replaces legacy tool checkout tables)
db.exec(`
  DROP TABLE IF EXISTS Tools;
  DROP TABLE IF EXISTS Checkouts;
  DROP TABLE IF EXISTS MaintenanceLog;

  CREATE TABLE IF NOT EXISTS Users (
    username TEXT PRIMARY KEY,
    name TEXT DEFAULT '',
    role TEXT NOT NULL DEFAULT 'viewer',
    password TEXT NOT NULL,
    active TEXT NOT NULL DEFAULT 'TRUE',
    createdAt TEXT,
    updatedAt TEXT
  );

  CREATE TABLE IF NOT EXISTS CatalogItems (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    listType TEXT NOT NULL,
    value TEXT NOT NULL,
    createdBy TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    UNIQUE(listType, value)
  );

  CREATE TABLE IF NOT EXISTS Assets (
    assetTag TEXT PRIMARY KEY,
    serialNumber TEXT NOT NULL,
    category TEXT NOT NULL,
    manufacturer TEXT NOT NULL,
    assignedTo TEXT DEFAULT '',
    location TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'In Stock',
    createdBy TEXT NOT NULL,
    updatedBy TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    updatedAt TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS AuditLog (
    auditId TEXT PRIMARY KEY,
    timestamp TEXT NOT NULL,
    actorUsername TEXT NOT NULL,
    action TEXT NOT NULL,
    entityType TEXT NOT NULL,
    entityId TEXT NOT NULL,
    assetTag TEXT DEFAULT '',
    serialNumber TEXT DEFAULT '',
    category TEXT DEFAULT '',
    manufacturer TEXT DEFAULT '',
    assignedTo TEXT DEFAULT '',
    location TEXT DEFAULT '',
    state TEXT DEFAULT '',
    summary TEXT DEFAULT '',
    details TEXT DEFAULT '{}'
  );

  CREATE TABLE IF NOT EXISTS Sessions (
    token TEXT PRIMARY KEY,
    username TEXT NOT NULL,
    expiresAt INTEGER NOT NULL
  );
`);

// Ensure columns exist if an existing AuditLog table was present
const auditCols = db.prepare('PRAGMA table_info(AuditLog)').all().map((c) => c.name);
for (const col of [
  'assetTag',
  'serialNumber',
  'category',
  'manufacturer',
  'assignedTo',
  'location',
  'state',
  'summary'
]) {
  if (!auditCols.includes(col)) {
    db.exec(`ALTER TABLE AuditLog ADD COLUMN ${col} TEXT DEFAULT ''`);
  }
}

// Seed default admin if database has no users
const userCount = db.prepare('SELECT COUNT(*) AS cnt FROM Users').get().cnt;
if (userCount === 0) {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO Users (username, name, role, password, active, createdAt, updatedAt)
    VALUES (?, ?, ?, ?, 'TRUE', ?, ?)
  `).run('admin', 'System Admin', 'admin', 'admin123', now, now);
}

const ROLE_RANK = {
  viewer: 0,
  technician: 1,
  manager: 2,
  admin: 3
};

const VALID_STATES = ['In Stock', 'In Use', 'Maintenance', 'Retired'];

function normalizeUsername(username) {
  return String(username || '').trim().toLowerCase();
}

function normalizeTag(tag) {
  return String(tag || '').trim().toUpperCase();
}

function createId(prefix) {
  return `${prefix}-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
}

function roleMeets(actualRole, requiredRole) {
  const actual = String(actualRole || '').trim().toLowerCase();
  const required = String(requiredRole || '').trim().toLowerCase();
  return (ROLE_RANK[actual] ?? 0) >= (ROLE_RANK[required] ?? 0);
}

function isActive(user) {
  return String(user.active || '').trim().toLowerCase() === 'true';
}

function sanitizeUser(user) {
  const copy = { ...user };
  delete copy.password;
  return copy;
}

function ensureCatalogEntry(listType, value, actorUsername) {
  const clean = String(value || '').trim();
  if (!clean) return;
  const existing = db
    .prepare('SELECT id FROM CatalogItems WHERE listType = ? AND LOWER(value) = LOWER(?)')
    .get(listType, clean);
  if (!existing) {
    db.prepare(`
      INSERT INTO CatalogItems (listType, value, createdBy, createdAt)
      VALUES (?, ?, ?, ?)
    `).run(listType, clean, actorUsername, new Date().toISOString());
  }
}

function assertCatalogValue(listType, value, label) {
  const clean = String(value || '').trim();
  if (!clean) throw new Error(`${label} is required.`);
  const match = db
    .prepare('SELECT value FROM CatalogItems WHERE listType = ? AND LOWER(value) = LOWER(?)')
    .get(listType, clean);
  if (!match) {
    throw new Error(`${label} "${clean}" is not in the admin-approved list.`);
  }
  return match.value;
}

function assertValidAssignee(assignedTo) {
  const clean = normalizeUsername(assignedTo);
  if (!clean) return '';
  const user = db.prepare('SELECT username, active FROM Users WHERE LOWER(username) = ?').get(clean);
  if (!user || !isActive(user)) {
    throw new Error(`Assigned To user "${clean}" is not an active user in the system.`);
  }
  return user.username;
}

function assertValidState(stateVal) {
  const clean = String(stateVal || '').trim();
  if (!VALID_STATES.includes(clean)) {
    throw new Error(`Invalid state "${clean}". Allowed states: ${VALID_STATES.join(', ')}.`);
  }
  return clean;
}

function audit(actorUsername, action, entityType, entityId, fields = {}, summary = '', details = {}) {
  db.prepare(`
    INSERT INTO AuditLog (
      auditId, timestamp, actorUsername, action, entityType, entityId,
      assetTag, serialNumber, category, manufacturer, assignedTo, location, state,
      summary, details
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    createId('AUD'),
    new Date().toISOString(),
    actorUsername,
    action,
    entityType,
    entityId,
    fields.assetTag || '',
    fields.serialNumber || '',
    fields.category || '',
    fields.manufacturer || '',
    fields.assignedTo || '',
    fields.location || '',
    fields.state || '',
    summary,
    JSON.stringify(details || {})
  );
}

function getCurrentUser(sessionToken) {
  const token = String(sessionToken || '').trim();
  if (!token) throw new Error('Please log in with your username and password.');

  const session = db.prepare('SELECT username, expiresAt FROM Sessions WHERE token = ?').get(token);
  if (!session || session.expiresAt < Date.now()) {
    db.prepare('DELETE FROM Sessions WHERE token = ?').run(token);
    throw new Error('Session expired. Please log in again.');
  }

  const user = db.prepare('SELECT * FROM Users WHERE LOWER(username) = ?').get(normalizeUsername(session.username));
  if (!user || !isActive(user)) throw new Error('You do not have active access.');
  return user;
}

function requireRole(user, requiredRole) {
  if (!roleMeets(user.role, requiredRole)) {
    throw new Error(`Requires ${requiredRole} access.`);
  }
}

function buildAppState(actor) {
  const assets = db.prepare('SELECT * FROM Assets ORDER BY assetTag ASC').all();
  const categories = db
    .prepare("SELECT value FROM CatalogItems WHERE listType = 'category' ORDER BY value ASC")
    .all()
    .map((r) => r.value);
  const manufacturers = db
    .prepare("SELECT value FROM CatalogItems WHERE listType = 'manufacturer' ORDER BY value ASC")
    .all()
    .map((r) => r.value);
  const locations = db
    .prepare("SELECT value FROM CatalogItems WHERE listType = 'location' ORDER BY value ASC")
    .all()
    .map((r) => r.value);

  const users = db
    .prepare('SELECT * FROM Users ORDER BY username ASC')
    .all()
    .map(sanitizeUser);

  const auditLogs = db
    .prepare('SELECT * FROM AuditLog ORDER BY timestamp DESC LIMIT 250')
    .all();

  return {
    currentUser: sanitizeUser(actor),
    assets,
    catalog: {
      categories,
      manufacturers,
      locations,
      states: VALID_STATES
    },
    users,
    auditLogs
  };
}

app.post('/api/:action', (req, res) => {
  try {
    const { action } = req.params;
    const { sessionToken, payload } = req.body || {};

    if (action === 'loginUser') {
      const username = normalizeUsername(payload?.username);
      const password = String(payload?.password || '').trim();
      if (!username || !password) throw new Error('Username and password are required.');

      const user = db.prepare('SELECT * FROM Users WHERE LOWER(username) = ?').get(username);
      if (!user || !isActive(user) || String(user.password || '').trim() !== password) {
        throw new Error('Invalid username or password.');
      }

      const token = crypto.randomUUID();
      db.prepare('INSERT INTO Sessions (token, username, expiresAt) VALUES (?, ?, ?)').run(
        token,
        user.username,
        Date.now() + SESSION_TTL_MS
      );
      audit(
        user.username,
        'login',
        'user',
        user.username,
        { assignedTo: user.username },
        `User ${user.username} logged in.`
      );
      return res.json({ ok: true, data: { sessionToken: token, state: buildAppState(user) } });
    }

    if (action === 'logoutUser') {
      if (sessionToken) {
        const session = db.prepare('SELECT username FROM Sessions WHERE token = ?').get(sessionToken);
        db.prepare('DELETE FROM Sessions WHERE token = ?').run(sessionToken);
        if (session?.username) {
          audit(
            session.username,
            'logout',
            'user',
            session.username,
            { assignedTo: session.username },
            `User ${session.username} logged out.`
          );
        }
      }
      return res.json({ ok: true, data: true });
    }

    const actor = getCurrentUser(sessionToken);

    switch (action) {
      case 'getAppState': {
        requireRole(actor, 'viewer');
        return res.json({ ok: true, data: buildAppState(actor) });
      }

      case 'addCatalogItem': {
        requireRole(actor, 'admin');
        const listType = String(payload?.listType || '').trim().toLowerCase();
        const value = String(payload?.value || '').trim();
        if (!['category', 'manufacturer', 'location'].includes(listType)) {
          throw new Error('Invalid catalog list type.');
        }
        if (!value) {
          throw new Error('Value is required.');
        }

        const existing = db
          .prepare('SELECT value FROM CatalogItems WHERE listType = ? AND LOWER(value) = LOWER(?)')
          .get(listType, value);
        if (existing) {
          throw new Error(`"${value}" already exists in ${listType}.`);
        }

        const now = new Date().toISOString();
        db.prepare(`
          INSERT INTO CatalogItems (listType, value, createdBy, createdAt)
          VALUES (?, ?, ?, ?)
        `).run(listType, value, actor.username, now);

        const fieldMap = {
          category: { category: value },
          manufacturer: { manufacturer: value },
          location: { location: value }
        };

        audit(
          actor.username,
          `add_${listType}`,
          'catalog',
          value,
          fieldMap[listType],
          `Added ${listType}: "${value}".`
        );
        return res.json({ ok: true, data: buildAppState(actor) });
      }

      case 'removeCatalogItem': {
        requireRole(actor, 'admin');
        const listType = String(payload?.listType || '').trim().toLowerCase();
        const value = String(payload?.value || '').trim();
        if (!['category', 'manufacturer', 'location'].includes(listType)) {
          throw new Error('Invalid catalog list type.');
        }
        if (!value) {
          throw new Error('Value is required.');
        }

        const colMap = {
          category: 'category',
          manufacturer: 'manufacturer',
          location: 'location'
        };
        const col = colMap[listType];
        const inUse = db
          .prepare(`SELECT COUNT(*) AS cnt FROM Assets WHERE LOWER(${col}) = LOWER(?)`)
          .get(value).cnt;
        if (inUse > 0) {
          throw new Error(`Cannot remove "${value}" because ${inUse} asset(s) currently use it.`);
        }

        db.prepare('DELETE FROM CatalogItems WHERE listType = ? AND LOWER(value) = LOWER(?)').run(listType, value);

        const fieldMap = {
          category: { category: value },
          manufacturer: { manufacturer: value },
          location: { location: value }
        };

        audit(
          actor.username,
          `remove_${listType}`,
          'catalog',
          value,
          fieldMap[listType],
          `Removed ${listType}: "${value}".`
        );
        return res.json({ ok: true, data: buildAppState(actor) });
      }

      case 'addAsset': {
        requireRole(actor, 'manager');
        const assetTag = normalizeTag(payload?.assetTag);
        const serialNumber = String(payload?.serialNumber || '').trim();
        const rawCategory = String(payload?.category || '').trim();
        const rawManufacturer = String(payload?.manufacturer || '').trim();
        const rawLocation = String(payload?.location || '').trim();
        const stateVal = assertValidState(payload?.state || 'In Stock');
        const assignedTo = assertValidAssignee(payload?.assignedTo || '');

        if (!assetTag) throw new Error('Asset Tag is required.');
        if (!serialNumber) throw new Error('Serial Number (S/N) is required.');

        const existingTag = db.prepare('SELECT assetTag FROM Assets WHERE UPPER(assetTag) = ?').get(assetTag);
        if (existingTag) throw new Error(`Asset Tag "${assetTag}" already exists.`);

        if (roleMeets(actor.role, 'admin') && rawCategory) {
          ensureCatalogEntry('category', rawCategory, actor.username);
        }

        const category = assertCatalogValue('category', rawCategory, 'Category');
        const manufacturer = assertCatalogValue('manufacturer', rawManufacturer, 'Manufacturer');
        const location = assertCatalogValue('location', rawLocation, 'Location');

        const now = new Date().toISOString();
        const record = {
          assetTag,
          serialNumber,
          category,
          manufacturer,
          assignedTo,
          location,
          state: stateVal
        };

        db.prepare(`
          INSERT INTO Assets (
            assetTag, serialNumber, category, manufacturer, assignedTo, location, state,
            createdBy, updatedBy, createdAt, updatedAt
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          assetTag,
          serialNumber,
          category,
          manufacturer,
          assignedTo,
          location,
          stateVal,
          actor.username,
          actor.username,
          now,
          now
        );

        audit(
          actor.username,
          'create_asset',
          'asset',
          assetTag,
          record,
          `Created asset ${assetTag} (S/N: ${serialNumber}, ${category}, ${manufacturer}, State: ${stateVal}, Location: ${location}, Assigned To: ${assignedTo || 'Unassigned'}).`
        );
        return res.json({ ok: true, data: buildAppState(actor) });
      }

      case 'updateAsset': {
        requireRole(actor, 'manager');
        const originalTag = normalizeTag(payload?.originalAssetTag || payload?.assetTag);
        if (!originalTag) throw new Error('Original Asset Tag is required.');

        const existing = db.prepare('SELECT * FROM Assets WHERE UPPER(assetTag) = ?').get(originalTag);
        if (!existing) throw new Error(`Asset "${originalTag}" not found.`);

        const nextAssetTag = normalizeTag(payload?.assetTag ?? existing.assetTag);
        if (!nextAssetTag) throw new Error('Asset Tag cannot be empty.');
        if (nextAssetTag !== existing.assetTag) {
          const conflict = db.prepare('SELECT assetTag FROM Assets WHERE UPPER(assetTag) = ?').get(nextAssetTag);
          if (conflict) throw new Error(`Asset Tag "${nextAssetTag}" already exists.`);
        }

        const serialNumber = String(payload?.serialNumber ?? existing.serialNumber).trim();
        if (!serialNumber) throw new Error('Serial Number (S/N) is required.');

        const rawCategory = String(payload?.category ?? existing.category).trim();
        const rawManufacturer = String(payload?.manufacturer ?? existing.manufacturer).trim();
        const rawLocation = String(payload?.location ?? existing.location).trim();
        const stateVal = assertValidState(payload?.state ?? existing.state);
        const assignedTo = assertValidAssignee(payload?.assignedTo ?? existing.assignedTo);

        if (roleMeets(actor.role, 'admin') && rawCategory) {
          ensureCatalogEntry('category', rawCategory, actor.username);
        }

        const category = assertCatalogValue('category', rawCategory, 'Category');
        const manufacturer = assertCatalogValue('manufacturer', rawManufacturer, 'Manufacturer');
        const location = assertCatalogValue('location', rawLocation, 'Location');

        const nextRecord = {
          assetTag: nextAssetTag,
          serialNumber,
          category,
          manufacturer,
          assignedTo,
          location,
          state: stateVal
        };

        const changes = [];
        const fieldLabels = {
          assetTag: 'Asset Tag',
          serialNumber: 'S/N',
          category: 'Category',
          manufacturer: 'Manufacturer',
          assignedTo: 'Assigned To',
          location: 'Location',
          state: 'State'
        };
        for (const key of Object.keys(fieldLabels)) {
          const beforeVal = String(existing[key] || '');
          const afterVal = String(nextRecord[key] || '');
          if (beforeVal !== afterVal) {
            changes.push(`${fieldLabels[key]}: "${beforeVal || 'Unassigned'}" -> "${afterVal || 'Unassigned'}"`);
          }
        }

        const now = new Date().toISOString();
        db.prepare(`
          UPDATE Assets
          SET assetTag = ?, serialNumber = ?, category = ?, manufacturer = ?,
              assignedTo = ?, location = ?, state = ?, updatedBy = ?, updatedAt = ?
          WHERE UPPER(assetTag) = ?
        `).run(
          nextAssetTag,
          serialNumber,
          category,
          manufacturer,
          assignedTo,
          location,
          stateVal,
          actor.username,
          now,
          originalTag
        );

        audit(
          actor.username,
          'update_asset',
          'asset',
          nextAssetTag,
          nextRecord,
          changes.length ? changes.join('; ') : `Updated asset ${nextAssetTag} with no field diffs.`,
          { before: existing, after: nextRecord }
        );
        return res.json({ ok: true, data: buildAppState(actor) });
      }

      case 'retireAsset': {
        requireRole(actor, 'manager');
        const assetTag = normalizeTag(payload?.assetTag);
        if (!assetTag) throw new Error('Asset Tag is required.');

        const existing = db.prepare('SELECT * FROM Assets WHERE UPPER(assetTag) = ?').get(assetTag);
        if (!existing) throw new Error(`Asset "${assetTag}" not found.`);

        const now = new Date().toISOString();
        const nextRecord = {
          assetTag: existing.assetTag,
          serialNumber: existing.serialNumber,
          category: existing.category,
          manufacturer: existing.manufacturer,
          assignedTo: existing.assignedTo,
          location: existing.location,
          state: 'Retired'
        };

        db.prepare(`
          UPDATE Assets
          SET state = 'Retired', updatedBy = ?, updatedAt = ?
          WHERE UPPER(assetTag) = ?
        `).run(actor.username, now, assetTag);

        audit(
          actor.username,
          'retire_asset',
          'asset',
          assetTag,
          nextRecord,
          `Retired asset ${assetTag} (State: "${existing.state}" -> "Retired").`
        );
        return res.json({ ok: true, data: buildAppState(actor) });
      }

      case 'deleteAsset': {
        requireRole(actor, 'admin');
        const assetTag = normalizeTag(payload?.assetTag);
        if (!assetTag) throw new Error('Asset Tag is required.');

        const existing = db.prepare('SELECT * FROM Assets WHERE UPPER(assetTag) = ?').get(assetTag);
        if (!existing) throw new Error(`Asset "${assetTag}" not found.`);

        db.prepare('DELETE FROM Assets WHERE UPPER(assetTag) = ?').run(assetTag);

        audit(
          actor.username,
          'delete_asset',
          'asset',
          assetTag,
          {
            assetTag: existing.assetTag,
            serialNumber: existing.serialNumber,
            category: existing.category,
            manufacturer: existing.manufacturer,
            assignedTo: existing.assignedTo,
            location: existing.location,
            state: existing.state
          },
          `Permanently deleted asset ${assetTag} (S/N: ${existing.serialNumber}).`
        );
        return res.json({ ok: true, data: buildAppState(actor) });
      }

      case 'addUser': {
        requireRole(actor, 'admin');
        const username = normalizeUsername(payload?.username);
        const password = String(payload?.password || '').trim();
        const role = String(payload?.role || '').trim().toLowerCase();
        if (!username) throw new Error('Username is required.');
        if (password.length < 4) throw new Error('Password must be at least 4 characters.');
        if (!Object.prototype.hasOwnProperty.call(ROLE_RANK, role)) throw new Error('Invalid role.');

        const existing = db.prepare('SELECT username FROM Users WHERE LOWER(username) = ?').get(username);
        if (existing) throw new Error('Username already exists.');

        const now = new Date().toISOString();
        const name = String(payload?.name || '').trim();
        db.prepare(`
          INSERT INTO Users (username, name, role, password, active, createdAt, updatedAt)
          VALUES (?, ?, ?, ?, 'TRUE', ?, ?)
        `).run(username, name, role, password, now, now);

        audit(
          actor.username,
          'create_user',
          'user',
          username,
          { assignedTo: username },
          `Created user "${username}" (${name || 'No Name'}) with role "${role}".`
        );
        return res.json({ ok: true, data: buildAppState(actor) });
      }

      case 'changeUserPassword': {
        requireRole(actor, 'admin');
        const username = normalizeUsername(payload?.username);
        const newPassword = String(payload?.newPassword || '').trim();
        if (!username) throw new Error('Please select an active user.');
        if (newPassword.length < 4) throw new Error('New password must be at least 4 characters.');

        const targetUser = db.prepare('SELECT * FROM Users WHERE LOWER(username) = ?').get(username);
        if (!targetUser) throw new Error('User not found.');
        if (!isActive(targetUser)) throw new Error('Selected user is not active.');

        const now = new Date().toISOString();
        db.prepare('UPDATE Users SET password = ?, updatedAt = ? WHERE LOWER(username) = ?').run(
          newPassword,
          now,
          username
        );

        audit(
          actor.username,
          'change_user_password',
          'user',
          username,
          { assignedTo: username },
          `Changed password for user "${username}".`
        );
        return res.json({ ok: true, data: buildAppState(actor) });
      }

      default:
        throw new Error(`Unknown action: ${action}`);
    }
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message || String(err) });
  }
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`SAIMS ITAM running on http://0.0.0.0:${PORT}`);
});
