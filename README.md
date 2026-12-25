# Sameer Distributors — Inventory & ERP System

Full-stack inventory, invoicing, purchasing, returns, customer/supplier ledger, and general ledger (GL) management system built with **Node.js / Express / Prisma / PostgreSQL** (backend) and **React / Vite / Tailwind CSS** (frontend).

---

## Tech Stack

- **Backend:** Node.js, Express 5, Prisma 7 (`@prisma/adapter-pg`), PostgreSQL, JWT (httpOnly cookies), Zod, bcrypt
- **Frontend:** React 19, Vite 8, Tailwind CSS 4, React Router 7, Axios, Lucide Icons, Recharts

---

## Project Structure

```text
.
├── backend/
│   ├── app.js                  # Express server entry point (also serves client/dist in production)
│   ├── config/                 # Env, Prisma client, GL seed accounts, doc numbering, validation schemas
│   ├── controllers/            # HTTP request handlers
│   ├── middlewares/            # Auth & error handling middleware
│   ├── models/                 # Business logic & atomic Prisma transactions
│   ├── prisma/
│   │   ├── schema.prisma       # PostgreSQL database schema
│   │   └── seed.js             # Seeds GL accounts, initial admin user, and sample catalog
│   ├── routes/                 # Express API route definitions
│   ├── .env.example            # Environment variable template
│   └── package.json
├── client/
│   ├── src/
│   │   ├── components/         # Shared UI & invoice print modal
│   │   ├── context/            # Auth context
│   │   ├── pages/              # Application views
│   │   ├── services/           # Axios API client
│   │   └── utils/              # Formatting & date helpers
│   └── package.json
├── run-backend.cmd             # Convenience launcher for Windows (development mode)
└── README.md
```

---

## Prerequisites

Install the following on the target machine before starting:

- **Node.js** `v20+` (includes `npm`)
- **PostgreSQL** `v14+` (running locally or accessible via network)
- **Git** (optional, if cloning/pulling updates)

---

## 1. Environment Configuration

Copy the backend environment template and fill in your values:

```powershell
# Windows PowerShell
Copy-Item backend\.env.example backend\.env
```

```bash
# macOS / Linux
cp backend/.env.example backend/.env
```

Edit `backend/.env`:

```env
# Server Configuration
PORT=3000
NODE_ENV=production
CLIENT_URL=http://localhost:3000

# Database URL (PostgreSQL Connection String)
DATABASE_URL=postgresql://<DB_USER>:<DB_PASSWORD>@localhost:5432/<DB_NAME>?schema=public

# Security Secrets (replace with strong random strings before going live)
COOKIE_SECRET=replace_with_a_long_random_string
JWT_SECRET=replace_with_a_long_random_string
REGISTRATION_SECRET=replace_with_a_long_random_string
SUPERADMINKEY=replace_with_a_long_random_string
```

> **Note:** In **development mode** (running Vite dev server separately), set `NODE_ENV=development` and `CLIENT_URL=http://localhost:5173`. In **production mode** (backend serving the built `client/dist`), set `CLIENT_URL` to the exact URL users open in their browser (e.g., `http://localhost:3000`).

---

## 2. Database Setup

1. Create an empty PostgreSQL database matching `<DB_NAME>` in `DATABASE_URL` (e.g., using `psql` or pgAdmin):

   ```sql
   CREATE DATABASE ims;
   ```

2. Install backend dependencies, generate the Prisma client, and push the schema:

   ```bash
   cd backend
   npm install
   npx prisma generate
   npx prisma db push
   ```

3. *(New/empty database only)* Seed the Chart of Accounts (GL Accounts), initial admin user, and sample catalog:

   ```bash
   node prisma/seed.js
   ```

   Default seeded login (change the password immediately after first login):
   - **Username:** `test`
   - **Password:** `admin123`

> **Existing database:** Do **not** run `seed.js` if you are restoring a production backup. Restore your backup first, then run `npx prisma generate` and `npx prisma db push` to ensure the schema is up to date.

---

## 3. Build & Run (Production — Recommended for Client Deployment)

The backend automatically serves the compiled frontend from `client/dist/` when present.

1. Build the frontend:

   ```bash
   cd client
   npm install
   npm run build
   ```

2. Start the backend server:

   ```bash
   cd ../backend
   npm start
   ```

3. Open **http://localhost:3000** (or the `PORT` configured in `backend/.env`).

---

## 4. Development Mode

Run backend and frontend in two separate terminals:

**Terminal 1 — Backend:**
```bash
cd backend
npm install
npx prisma generate
npm run dev
```
*(On Windows you can also double-click `run-backend.cmd`.)*

**Terminal 2 — Frontend:**
```bash
cd client
npm install
npm run dev
```

Frontend runs at **http://localhost:5173** and communicates with the backend at `http://localhost:3000`.

---

## 5. Updating an Existing Installation

```bash
git pull
cd backend
npm install
npx prisma generate
npx prisma db push

cd ../client
npm install
npm run build
```

Then restart the backend server (`npm start`).

---

## Troubleshooting

- **PowerShell script error (`npx.ps1 cannot be loaded`):** Run `npx.cmd` / `npm.cmd` instead of `npx` / `npm`, or run in Command Prompt (`cmd`).
- **Prisma `P1001: Can't reach database server`:** Confirm the PostgreSQL service is running and that `DATABASE_URL` host, port, username, password, and database name are correct.
- **CORS / Login cookie issues:** Ensure `CLIENT_URL` in `backend/.env` matches the exact origin (protocol + host + port) shown in the browser address bar.
- **Missing `generated/prisma` errors after pulling updates:** Run `npx prisma generate` inside `backend/`.
