# IOSIS Operations Hub

IOSIS Operations Hub is the group's IT Management course project. This repository starts the shared web foundation for manager and worker workflows.

Professor: Khurshidjon Khudoyberdiyev

Group members:
- Darya Tyan, student ID 261200
- Biybisara Elmuratova, student ID 261214
- Yuliya Drozdova, student ID 260602
- Irodakhon Ikromkhonova, student ID 260733

## Project links and onboarding

- [Live app](https://i-tmgmt101.vercel.app/)
- [GitHub repository](https://github.com/daryanew/ITmgmt101) (private; request access from the repository owner)
- [Team onboarding guide](./docs/TEAM_ONBOARDING.md)

## Foundation

- Next.js App Router and TypeScript web application.
- PostgreSQL database with Prisma models for users, sessions, and audit events.
- Manager and worker roles, with role-specific starting workspaces. Accounts with an unknown role get no workspace (deny by default).
- Centralized role-based permissions with server-side enforcement — see [docs/ROLES_AND_PERMISSIONS.md](docs/ROLES_AND_PERMISSIONS.md).
- Telegram Mini App sign-in and Telegram Login/OIDC for regular browsers. Both flows verify Telegram identity on the server; only active, provisioned accounts can sign in. The web app does not expose self-registration.
- Team & assignments (`/team`): managers add workers by Telegram ID, deactivate/reactivate workers and create assignments. Workers can view their assignments and update their status.
- Employee Management (`/employees`): directory, profiles, professional information and account status — see [docs/EMPLOYEE_MANAGEMENT.md](docs/EMPLOYEE_MANAGEMENT.md).
- Session tokens are random, stored in the database as SHA-256 hashes, and sent in `HttpOnly`, `SameSite=Lax` cookies.

Equipment and operations overview remain placeholders for later work.

## Local setup

Requirements: Node.js 20.9 or later and a PostgreSQL database.

1. Install dependencies with `npm install`.
2. Copy `.env.example` to `.env`. For Supabase, set `DATABASE_URL` to the PostgreSQL transaction-pooler URI (port `6543`) and `DIRECT_URL` to the session-pooler URI (port `5432`). Set `TELEGRAM_BOT_TOKEN` for Mini App sign-in. For browser sign-in, configure the three `TELEGRAM_LOGIN_*` values below. Keep all credentials private and server-side.
3. Create/update the local database schema with `npm run db:push`.
4. Start the development server with `npm run dev`.

Useful checks: `npm run lint`, `npx tsc --noEmit`, and `npm run build`.

## Telegram browser sign-in setup

1. In `@BotFather`, open your bot's **Login Widget** settings and register `https://i-tmgmt101.vercel.app` and the callback URL `https://i-tmgmt101.vercel.app/api/auth/telegram/callback` as allowed URLs.
2. Copy the Login Widget **Client ID** and **Client Secret** into the Vercel project environment variables `TELEGRAM_LOGIN_CLIENT_ID` and `TELEGRAM_LOGIN_CLIENT_SECRET`. Set `TELEGRAM_LOGIN_REDIRECT_URI` to the callback URL above, then redeploy.
3. Use Telegram's default **RS256** signing algorithm. The Mini App continues to use `TELEGRAM_BOT_TOKEN`; the Login Widget credentials are separate.
4. For local sign-in testing, register `http://localhost:3000` and `http://localhost:3000/api/auth/telegram/callback` as allowed URLs and use the local callback as `TELEGRAM_LOGIN_REDIRECT_URI`.

The browser sign-in uses OIDC authorization code flow with state, nonce, and PKCE. The server verifies the ID token against Telegram’s JWKS, issuer, audience, and expiry before looking up the provisioned account.

## Local development & testing

On Windows PowerShell use `npm.cmd` / `npx.cmd` instead of `npm` / `npx`.

Development sign-in lets you test the Manager and Worker workspaces without Telegram, using fictional demo users only. It is available only when **all** of these hold:

- `NODE_ENV=development` (never in `next build` / `next start` / hosting);
- `DEV_AUTH_ENABLED="true"` in `.env`;
- the server was started with `npm run dev:local` (bound to `127.0.0.1`, so other computers cannot connect);
- `DATABASE_URL` points at the Supabase project named by `DEV_DATABASE_PROJECT_REF`;
- the request is a same-origin request from the local machine.

Otherwise the panel is not rendered and `POST /api/auth/dev-login` answers 404. The client sends only an allowlisted persona key (`manager-01`, `manager-02`, `worker-01` … `worker-20`); the server maps it to a `dev-…` Telegram ID and checks the role and active status in the database before calling the normal session code. Real Telegram IDs are numeric, so real users can never be used this way.

1. In `.env`, set `DEV_AUTH_ENABLED="true"` and `DEV_DATABASE_PROJECT_REF` (see `.env.example`).
2. `npm run db:seed` — creates or updates 22 demo users: 2 managers and 20 workers (repeatable, never deletes, refuses to run against any other database). These numbers apply to demo data only; the application does not limit the number of managers or workers.
3. `npm run dev:local`, open http://127.0.0.1:3000 (or http://localhost:3000) and use the **Development only** panel: choose Manager 01 or Manager 02 and press **Sign in as Manager**, or choose one of the 20 workers and press **Sign in as Worker**. Each demo user is a separate account with its own sessions and audit history.
4. `npm run verify:dev-auth -- --url http://127.0.0.1:3000` checks the guards against the running server.
5. `npm run verify:permissions` checks the permission matrix and `npm run verify:assignments` checks assignment validation and status rules (Node.js 22.18+).

Database security (development database): `prisma/sql/secure-data-api.sql` enables RLS and removes Supabase Data API (`anon`, `authenticated`) privileges from the internal tables; `prisma/sql/rollback-secure-data-api.sql` reverts it. Apply with `npx prisma db execute --file prisma/sql/secure-data-api.sql --schema prisma/schema.prisma`, then run `npm run db:verify-security`.

## Integration contract

Managers can add workers from the Team & assignments page using the worker’s numeric Telegram ID; the Telegram bot module may also provision users in the shared PostgreSQL database. Existing managers still need to be provisioned once in the database. Each account requires a unique `telegramId`, `displayName`, and `role` (`MANAGER` or `WORKER`); set `isActive` to `true` to allow access. Deactivating an account blocks new sign-ins and sessions. Roles are assigned only by an authorized server-side process (`users.manage`); users can never choose or raise their own role.

`displayName` is the employee's working display name: the bot sets it when creating the user and must not overwrite it (or `role`) on later synchronisation; afterwards only managers change it through the Employee Management API. Telegram sign-in never writes to `User`. Details: [docs/EMPLOYEE_MANAGEMENT.md](docs/EMPLOYEE_MANAGEMENT.md).

Every business API endpoint must enforce permissions on the server with `requirePermission` / `requireRecordAccess` from `src/lib/auth/authorize.ts` and write audit records with the real actor. See [docs/ROLES_AND_PERMISSIONS.md](docs/ROLES_AND_PERMISSIONS.md). The `/api/team` and `/api/assignments` routes use the same central helpers and shared services (`src/lib/employees/service.ts`, `src/lib/assignments/service.ts`); see the route table in [docs/ROLES_AND_PERMISSIONS.md](docs/ROLES_AND_PERMISSIONS.md).

Assignments are created by managers and assigned to an active worker. Workers can update their own assignment status (`TODO`, `IN_PROGRESS`, `DONE`). Never trust a client-supplied role or Telegram ID; derive identity from verified Telegram data and role from the database.

The app accepts Mini App `initData` at `POST /api/auth/telegram`, browser OIDC callbacks at `/api/auth/telegram/callback`, exposes the signed-in user's safe profile at `GET /api/auth/me`, and clears the current session at `POST /api/auth/logout`.

