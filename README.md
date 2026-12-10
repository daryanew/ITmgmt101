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
- Manager and worker roles, with role-specific starting workspaces.
- Telegram Mini App sign-in and Telegram Login/OIDC for regular browsers. Both flows verify Telegram identity on the server; only active, provisioned accounts can sign in.
- Manager tools for adding/deactivating workers and creating assignments. Workers can view their assignments and update their status.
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

## Integration contract

Managers can add workers from the Team & assignments page using the worker’s numeric Telegram ID. Existing managers still need to be provisioned once in the database. Each account requires a unique `telegramId`, `displayName`, and `role` (`MANAGER` or `WORKER`); set `isActive` to `true` to allow access. Deactivating an account blocks new sign-ins and sessions.

Assignments are created by managers and assigned to an active worker. Workers can update their own assignment status (`TODO`, `IN_PROGRESS`, `DONE`). Never trust a client-supplied role or Telegram ID; derive identity from verified Telegram data and role from the database.

The app accepts Mini App `initData` at `POST /api/auth/telegram`, browser OIDC callbacks at `/api/auth/telegram/callback`, exposes the signed-in user's safe profile at `GET /api/auth/me`, and clears the current session at `POST /api/auth/logout`.

