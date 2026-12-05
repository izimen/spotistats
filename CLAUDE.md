# SpotiStats — notes for Claude

Personal Spotify stats app. Owner talks Polish; UI copy is Polish and gender-neutral.

## Where things are

- Backend: `backend/` (Node 22, Express, Prisma 5, Postgres on Supabase). Frontend: `frontend/` (React 18, Vite 5, Tailwind 3).
- Live state, URLs, costs, Spotify dev-mode limits, collection, alerts, caching, rollback: `docs/OPERATIONS.md`.
- Design system and logo: `UI_DESIGN_SYSTEM.md`, `docs/brand/`. History of decisions: `AUDIT/INDEX.md` (latest: 16, 17).
- Roadmap / open items: `AUDIT/13_ROADMAP.md`.

## How to ship

- Runs on the home server since 2026-12-05: laptop-01 `/opt/stacks/spotistats` (local Postgres 17, public at
  `https://laptop-01.tail9e15c3.ts.net:10000` via Tailscale Funnel). Cloud Run is internal-only; Supabase is a copy.
- Commit and push straight to `main` (no PR needed; force push and deleting `main` are blocked).
  The Cloud Run deploy workflow is disabled.
- Deploy: `git archive main | ssh laptop-01 'cd /opt/stacks/spotistats && rm -rf src && mkdir src && tar -x -C src && docker compose up -d --build'`.
- Migrations: `ssh laptop-01 'docker exec spotistats-backend npx prisma migrate deploy'`.
- Lockfiles: regenerate with npm 10 (`npx -y npm@10 install --package-lock-only`), verify `npx -y npm@10 ci`.
- Never commit the unrelated `Projektowanie*` files in the repo root (use `':!Projektowanie*'`).

## Checks

- Backend: `cd backend && npm test` (105). Frontend: `cd frontend && npx vitest run` (33), `npx tsc --noEmit -p tsconfig.app.json`, `npm run build`.
- UI without backend: `VITE_PREVIEW_MODE=true npx vite --port 5199` in `frontend/` (mock data).
- Screenshots: Playwright via `playwright-core` with the local Chromium (`%LOCALAPPDATA%/ms-playwright/chromium-*/chrome-win64/chrome.exe`).
  In Git Bash set `MSYS_NO_PATHCONV=1` when passing URL paths like `/`.

## Facts worth remembering

- Spotify `played_at` (and GDPR `ts`) is the END of playback; real `msPlayed` = min(track length, gap to previous play).
- recently-played returns max 50 items; the hourly Cloud Scheduler job `spotistats-sync-history` is the only way to keep history.
- Logout must not clear the Spotify refresh token; PKCE refresh tokens rotate and must be saved.
- Files in `frontend/public/` are cached 1 day; when replacing one under the same name, bump `?v=` in `index.html`.
- Previous look is on branch `archive/old-look`.
