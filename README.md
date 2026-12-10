# IOSIS Operations Hub

IOSIS Operations Hub is the group's IT Management course project. This repository starts the shared web foundation for manager and worker workflows.

Professor: Khurshidjon Khudoyberdiyev

Group members:
- Darya Tyan, student ID 261200
- Biybisara Elmuratova, student ID 261214
- Yuliya Drozdova, student ID 260602
- Irodakhon Ikromkhonova, student ID 260733

## Foundation

- Next.js App Router and TypeScript web application.
- PostgreSQL database with Prisma models for users, sessions, and audit events.
- Manager and worker roles, with role-specific starting workspaces.
- Telegram Mini App sign-in. The server verifies Telegram `initData`; only active Telegram accounts already provisioned in the database can sign in. The web app does not expose self-registration.
- Session tokens are random, stored in the database as SHA-256 hashes, and sent in `HttpOnly`, `SameSite=Lax` cookies.

The dashboards are a foundation shell only. Staff/events, equipment workflows, and Telegram bot account provisioning are intended to be integrated by the other project modules.

## Local setup

Requirements: Node.js 20.9 or later and a PostgreSQL database.

1. Install dependencies with `npm install`.
2. Copy `.env.example` to `.env`. For Supabase, set `DATABASE_URL` to the PostgreSQL transaction-pooler URI (port `6543`) and `DIRECT_URL` to the session-pooler URI (port `5432`). Set `TELEGRAM_BOT_TOKEN` for Telegram sign-in. Keep all credentials private and server-side.
3. Create/update the local database schema with `npm run db:push`.
4. Start the development server with `npm run dev`.

Useful checks: `npm run lint`, `npx tsc --noEmit`, and `npm run build`.

## Integration contract

The Telegram bot module should provision users in the shared PostgreSQL database before they can sign in. Each record requires a unique `telegramId`, `displayName`, and `role` (`MANAGER` or `WORKER`); set `isActive` to `true` to allow access. Deactivating an account blocks new requests and sessions.

The web app accepts Telegram Mini App `initData` at `POST /api/auth/telegram`, exposes the signed-in user's safe profile at `GET /api/auth/me`, and clears the current session at `POST /api/auth/logout`. Never trust a client-supplied role or Telegram ID; derive identity from verified `initData` and role from the database.

