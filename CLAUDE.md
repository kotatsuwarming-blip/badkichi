# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Communication

Always communicate with the user in Japanese. CLAUDE.md itself must be written in English.

## Project

Badminton analytics app for team use. Built with Nuxt 4 (Vue 3) + Nuxt UI + TypeScript.

## Commands

- `pnpm dev` — Start dev server (http://localhost:3000)
- `pnpm build` — Production build
- `pnpm lint` — Run ESLint
- `pnpm typecheck` — Run TypeScript type checking
- `pnpm preview` — Preview production build

## Coding Conventions

- Vue SFC (Single File Component) with `<script setup lang="ts">`
- Composition API only (no Options API)
- TypeScript strict mode
- Use Nuxt UI components for UI elements
- ESLint config: 1tbs brace style, no comma dangle

## Branch & PR workflow

- `main` is the source of truth and the production branch (Vercel auto-deploys `main`).
- `dev` is an integration branch for verification only — never use it as a PR base. Vercel builds it as the fixed Preview `https://badkichi-git-dev-kotatsu-s-projects.vercel.app` (the verification environment, decided 2026-12-25 in #250).
- Always branch off `main`, named by purpose:
  - `feature/xxx` — new features
  - `fix/xxx` — bug fixes
  - `docs/xxx` — documentation additions/changes
- Flow for every change:
  1. Branch off `main`.
  2. Make the change.
  3. Merge the branch into `dev` (direct merge, no PR) and push.
  4. Verify the behavior on the `dev` Preview (`https://badkichi-git-dev-kotatsu-s-projects.vercel.app`, deployed automatically from the push in step 3; it points at the dev Supabase / dev R2 / Modal `dev`). Hosting `dev` locally is only an aid for quick HMR iteration, never the verification of record. Sign in to the Preview with the dev test user via `scripts/harness/dev-env.sh run node scripts/harness/dev-login.mjs --group <group id> --serve` and open the printed `http://127.0.0.1:…/go/…` URL in the agent's own browser tab (one-shot redirect to `/confirm?token_hash=…`), not with Google.
  5. Once it works, open a PR from the branch to `main`.
- Keep each PR to a single logical unit.
- The `dev` branch lives in a dedicated git worktree (a sibling `badkichi-dev/`), so switching branches in the main checkout never touches it. Do the step-3 merge from it: `git -C ../badkichi-dev merge <branch> && git -C ../badkichi-dev push` — the push is what triggers the Preview deployment.
- Vercel deploys only `main` (production) and `dev` (Preview); pushes to any other branch create no deployment (`vercel.json` `git.deploymentEnabled`, HARNESS-13 #356). Hobby allows 100 deployments per rolling 24 h, so one loop round costs 1 (dev push) + 1 (merge to main) = at most ~50 rounds a day. Wait for the Preview via the commit status of the `dev` merge commit (`scripts/harness/ghl api repos/<owner>/<repo>/commits/<sha>/status`), not via `gh pr checks` (no Vercel check appears on PRs any more).
- Optional local hosting: `scripts/harness/dev-env.sh run` in `badkichi-dev/` serves `dev` at `http://localhost:3000` with HMR, for fast iteration on UI details. Do not run heavy processing (video analysis, pose / TrackNet) on the Mac; analysis runs on Modal (`dev` environment) and is driven from the Preview. Analysis jobs (stage 1 / stage 2) cannot be started from localhost either: its `NUXT_ANALYSIS_PROVIDER_ENDPOINT` is the Mac receiver (127.0.0.1:8787), so `POST /api/analysis/jobs` fails with 502. While Vercel deployments are rate-limited the existing Preview keeps running, so sign in to it with `dev-login.mjs --serve` (no `--url`) and start jobs there; they run on Modal `dev` and call back to the Preview (HARNESS-14 #381).

## Directory Structure

- `app/` — Application source code
  - `pages/` — File-based routing
  - `components/` — Vue components
  - `assets/` — CSS and static assets
- `docs/` — Documentation (tsumiki convention)
  - `spec/{requirement-name}/` — Requirement definitions
  - `design/{requirement-name}/` — Technical design documents
  - `tasks/{requirement-name}/` — Task breakdowns
  - `implements/{requirement-name}/{task-id}/` — Implementation records
  - `rule/` — Project-specific rules for tsumiki commands
  - `decisions/` — Architecture Decision Records (ADR)
  - `backlog/` — Product backlog (business figures are kept outside this public repo)
- `public/` — Static files served as-is
