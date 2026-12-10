# IOSIS Operations Hub: team onboarding

## Project links

- **Live app:** https://i-tmgmt101.vercel.app/
- **Source repository:** https://github.com/daryanew/ITmgmt101
- **Vercel deployments:** https://vercel.com/diyb-est/i-tmgmt101/deployments
- **Supabase development project:** https://supabase.com/dashboard/project/tcbkruwunvwmmeulmsee
- **Telegram BotFather:** https://t.me/BotFather

The GitHub repository is private. Ask the repository owner to invite you using
your GitHub account before cloning it. Vercel and Supabase links also require
the appropriate account permissions.

## For team members using the app

1. Open the live app or launch it from the team's Telegram bot.
2. Sign in with the Telegram account that a manager has added to the app.
   Accounts must be active and provisioned before sign-in; there is no public
   self-registration.
3. When using Telegram, open the app from the bot's Mini App/menu button. The
   Mini App should sign you in automatically. The live website also supports
   Telegram browser sign-in.

App users do not need GitHub, Vercel, or Supabase access. Managers can add
workers from the Team & assignments page using each worker's numeric Telegram
ID. The initial manager account must be provisioned by an administrator.

## For developers setting up another laptop

Install Git and Node.js 20.9 or later, then open PowerShell:

```powershell
git clone https://github.com/daryanew/ITmgmt101.git
Set-Location ITmgmt101
npm install
Copy-Item .env.example .env
```

Ask the project maintainer for approved **development-only** environment
values through a secure channel. Keep them in your local `.env`; it is ignored
by Git. Never commit or post `.env`, database passwords, the Telegram bot token,
or Telegram Login client secrets.

### Environment setup

The `.env.example` file lists the required variable names. For Supabase:

- `DATABASE_URL` must be a PostgreSQL connection URI using the transaction
  pooler (usually port `6543`), not the `https://<project>.supabase.co` project
  URL.
- `DIRECT_URL` must be a PostgreSQL connection URI using the session pooler
  (usually port `5432`).
- Copy the URI values from Supabase **Connect → ORMs**. Do not copy the
  Supabase project/API URL into either database variable.
- `TELEGRAM_BOT_TOKEN` is used for Mini App sign-in. Browser sign-in also needs
  `TELEGRAM_LOGIN_CLIENT_ID`, `TELEGRAM_LOGIN_CLIENT_SECRET`, and
  `TELEGRAM_LOGIN_REDIRECT_URI`.
- For local browser sign-in, register `http://localhost:3000` and
  `http://localhost:3000/api/auth/telegram/callback` with the Telegram Login
  Widget, then set `TELEGRAM_LOGIN_REDIRECT_URI` to that local callback URL.
- Keep `SESSION_COOKIE_SECURE="false"` for local HTTP development. Production
  uses secure cookies automatically.

Only run `npm run db:push` when `.env` points to an approved development
database. It changes the database schema; do not point it at production.

Start and validate the app:

```powershell
npm run dev
npm run lint
npx tsc --noEmit
npm run build
```

Use the local URL printed by `npm run dev` (normally
`http://localhost:3000`).

## Team code workflow

1. Create a feature branch: `git switch -c feature/short-description`.
2. Make and test your changes locally.
3. Commit and push the branch, then open a pull request against `main`.
4. Do not commit `.env` or other credentials. Keep production access limited
   to maintainers who need it.

The source repository and deployment/database dashboards have different
permissions. Request only the access needed for your role; most team members
only need access to the live app.
