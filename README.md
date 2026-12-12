# SAIMS — IT Asset Management (ITAM)

SAIMS is a lightweight, self-hosted IT Asset Management (ITAM) web application built with Node.js, Express, and SQLite. Modeled after enterprise asset lifecycle workflows, it provides structured hardware inventory tracking, admin-governed lookup catalogs, role-based access control, and field-level audit logging.

---

## Key Features

- **Strict Asset Data Integrity:** Enforces unique, manually entered **Asset Tags** and **Serial Numbers (`S/N`)** with no auto-generated identifiers.
- **Admin-Controlled Lookup Lists:** Restricts **Category**, **Manufacturer**, and **Location** fields to administrator-approved dropdown options (with custom category creation reserved for Admins) and limits **Assigned To** selections to active system users.
- **Asset Lifecycle States & Separate Disposal Workflows:**
  - Tracks lifecycle states (`In Stock`, `In Use`, `Maintenance`, `Retired`).
  - Separates **Retire** (transitions an asset to `Retired` while retaining historical records) from permanent **Delete** (restricted strictly to Admins).
- **Role-Based Access Control (RBAC):**
  - **Viewer:** Read-only access to assets and audit logs.
  - **Technician:** Operational visibility across inventory and audit history.
  - **Manager:** Create, edit, and retire assets.
  - **Admin:** Full system control, including managing allowed catalog lists, user accounts/passwords, and permanent asset deletion.
- **Comprehensive Audit Trail:** Records every login, logout, user change, catalog update, and asset creation, edit, retirement, or deletion with actor attribution, timestamps, and field values.

---

## Tech Stack

- **Backend:** Node.js, Express
- **Database:** SQLite (`better-sqlite3` with WAL mode enabled)
- **Frontend:** Vanilla HTML, CSS, and JavaScript
- **Deployment:** Docker / Docker Compose or standalone Node.js

---

## Quick Start

### Option 1: Run with Docker Compose

1. Clone or download this repository:
   ```bash
   git clone [https://github.com/SavvyAlex/SAIMS.git](https://github.com/SavvyAlex/SAIMS.git)
   cd SAIMS
   ```
2. Start the container:
   ```bash
   docker compose up -d
   ```
3. Open your browser and navigate to `http://localhost:3005` (or the host port configured in `docker-compose.yml`).

### Option 2: Run Locally with Node.js

1. Install dependencies:
   ```bash
   npm install
   ```
2. Ensure a `data/` directory exists for the SQLite database file:
   ```bash
   mkdir -p data
   ```
3. Start the server:
   ```bash
   npm start
   ```
4. Open `http://localhost:3000` in your browser.

---

## Initial Login & Setup

- **Default Admin Credentials:** `admin` / `admin123` *(change this password immediately after your first login under **Users & Passwords**)*.
- **First-Time Configuration:** Log in as an Admin and populate your allowed **Categories**, **Manufacturers**, and **Locations** under **Admin Allowed Lists** before adding assets.

---

## Project Structure

```text
SAIMS/
├── public/
│   └── index.html        # Single-page ITAM web interface
├── server.js             # Express API, RBAC, SQLite schema, and audit logging
├── package.json          # Node.js dependencies and start script
├── docker-compose.yml    # Container deployment configuration
└── .gitignore            # Excludes local SQLite databases, .env, and node_modules
```
