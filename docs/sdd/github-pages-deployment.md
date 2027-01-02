# SDD Contract — Deploy UberMensch Web Frontend to GitHub Pages

- **Status:** shipped 2027-01-02
- **Date:** 2027-01-02
- **Repo:** `maverickreal/UberMensch`
- **Work branch:** `web/github-pages-run`
- **Worktree:** `/tmp/um-web-pages`
- **Base commit:** `8473f7d` (`feat(web): use relative base for Pages and Tauri`)
- **Executor:** command-code 1.100.4

## 1. Goal

Publish the existing Vite frontend as a static site at `https://maverickreal.github.io/UberMensch/` using GitHub Pages and GitHub Actions. The desktop Tauri app, its release workflow, and its signing setup must remain unchanged.

## 2. Non-goals

- No backend, server, database, authentication, or analytics.
- No desktop rebuild, release, tag, or notarization work in this contract.
- No changes to `.github/workflows/release.yml`, `src-tauri/**`, `Cargo.lock`, the signing script, or signing config.
- No custom domain, PWA/service worker, or separate web codebase.
- No merge to `main` or enabling Pages by the executor; the orchestrator handles rollout after the branch is pushed.

## 3. Current context (verified)

- Node `v26.15.1`, Bun `1.4.5`, Git `2.54.0`.
- `gh` authenticated as `maverickreal` with `repo` scope.
- `command-code` `1.100.4` authenticated as `maverickreal` (plan Go).
- Repository is public. GitHub Pages is **not enabled** (`GET /repos/maverickreal/UberMensch/pages` returns 404).
- `main` includes `8649efb`; branch `web/github-pages` includes `8473f7d`.
- Web fixes are already committed in `8473f7d`:
  - `vite.config.ts` uses `base: './'` (relative).
  - `index.html` uses relative `logo.png`.
  - `src/main.ts` computes the YouTube player base from `new URL('.', location.href).href`; Tauri still uses the loopback origin from `invoke('player_port')`.
  - `src/vite-env.d.ts` provides Vite client types.
- Local verification already passed:
  - `bun run build` exits 0; `dist/index.html` references `./assets/...` and `./logo.png`.
  - `bun tauri build` exits 0 and ad-hoc signs the app/DMG.
  - Serving `dist` under `/UberMensch/` returns 200 for the page, JS, CSS, logo, and `yt-player.html`.
  - Browser smoke: page loads with no console errors; timer starts (90:00 → 89:59); a saved YouTube stream creates the iframe at `/UberMensch/yt-player.html?...`, hides the API banner, and reports “YouTube player connected” with no errors.
- The main working tree also has unrelated signing changes; the executor must not touch them.

## 4. Locked decisions

1. Static SPA deployment via GitHub Actions with Pages source set to **GitHub Actions**.
2. Vite `base: './'` (relative). This works under the `/UberMensch/` project path and keeps the shared `dist` valid for Tauri. Do not switch to `/UberMensch/`.
3. The YouTube iframe base is computed at runtime from the page URL (`new URL('.', location.href).href`) for web; Tauri keeps its loopback origin.
4. Build: `bun install --frozen-lockfile` then `bun run build`.
5. Deploy artifact: `dist`.
6. New workflow `.github/workflows/pages.yml`; triggers on push to `main` and `workflow_dispatch`.
7. Permissions: `contents: read`, `pages: write`, `id-token: write`. Environment: `github-pages`. Concurrency group `pages`, cancel in progress.
8. Pin actions to these commit SHAs:
   - `actions/checkout` `11d5960a326750d5838078e36cf38b85af677262` (v4)
   - `oven-sh/setup-bun` `0c5077e51419868618aeaa5fe8019c62421857d6` (v2)
   - `actions/configure-pages` `983d7736d9b0ae728b81ab479565c72886d7745b` (v5)
   - `actions/upload-pages-artifact` `56afc609e74202658d3ffba0e8f6dda462b719fa` (v3)
   - `actions/deploy-pages` `d6db90164ac5ed86f2b6aed7e0febac5b3c0c03e` (v4)
9. Add `public/.nojekyll` (empty) as a safeguard against Jekyll processing if the source ever changes.
10. Add a README “Web app (GitHub Pages)” section with the public URL and the browser-only caveats.
11. Do not modify any file listed in Non-goals.

### Workflow shape

```yaml
name: Deploy web app to GitHub Pages

on:
  push:
    branches: [main]
  workflow_dispatch:

permissions:
  contents: read
  pages: write
  id-token: write

concurrency:
  group: pages
  cancel-in-progress: true

jobs:
  deploy:
    environment:
      name: github-pages
      url: ${{ steps.deployment.outputs.page_url }}
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4
      - name: Setup Bun
        uses: oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6 # v2
        with:
          bun-version: latest
      - name: Install dependencies
        run: bun install --frozen-lockfile
      - name: Build
        run: bun run build
      - name: Configure Pages
        uses: actions/configure-pages@983d7736d9b0ae728b81ab479565c72886d7745b # v5
      - name: Upload artifact
        uses: actions/upload-pages-artifact@56afc609e74202658d3ffba0e8f6dda462b719fa # v3
        with:
          path: dist
      - name: Deploy
        id: deployment
        uses: actions/deploy-pages@d6db90164ac5ed86f2b6aed7e0febac5b3c0c03e # v4
```

If a pinned SHA is unavailable, use the matching major tag and record the substitution in the execution log; do not silently use a different major version.

## 5. Implementation phases

### Phase 0 — Preflight (about 2 minutes)

- Worktree: `/tmp/um-web-pages`, branch `web/github-pages-run`, clean `git status --short`.
- Record `bun -v`, `node -v`, `git --version`, `gh auth status`, and `gh api repos/maverickreal/UberMensch/pages` (expect 404).
- Confirm `8473f7d` is the base and the web fixes are present (`vite.config.ts` `base: './'`, `src/main.ts` uses `new URL('.', location.href)`).
- **Exit check:** all commands run; no unexpected modifications.

### Phase 1 — Add deployment assets (about 5–10 minutes)

- Create `public/.nojekyll` as an empty file.
- Create `.github/workflows/pages.yml` using the locked workflow shape and pinned SHAs.
- Add a “Web app (GitHub Pages)” section to `README.md` after the manual-install instructions. Include:
  - Public URL: `https://maverickreal.github.io/UberMensch/`.
  - It is the frontend only; no desktop/Tauri backend.
  - Audio and saved streams live in IndexedDB per browser/origin; they do not sync with the desktop app and are cleared with site data.
  - Notifications use the browser Notification API; permission/behavior varies by browser, and iOS Safari is limited.
  - Audio imports use the file picker; very large libraries may hit browser storage quotas.
  - YouTube embedding restrictions still apply.
- Update this contract’s execution log with the files added.
- **Exit check:** the three file changes exist; excluded paths are untouched.

### Phase 2 — Build and static verification (about 5–10 minutes)

- `bun install --frozen-lockfile`
- `bun run build`
- Assert:
  - `dist/index.html` references `./assets/...` and `./logo.png`, not `/assets/...` or `/logo.png`.
  - `dist/yt-player.html`, `dist/logo.png`, and `dist/.nojekyll` exist.
- Serve the parent directory with `dist` at `UberMensch` (for example `python3 -m http.server` from a temp directory containing a symlink/copy), then curl:
  - `/UberMensch/` → 200
  - `/UberMensch/<built-js>` → 200
  - `/UberMensch/<built-css>` → 200
  - `/UberMensch/logo.png` → 200
  - `/UberMensch/yt-player.html` → 200
- If a browser automation tool is available, run the smoke test: load `/UberMensch/`, check for console errors, start the timer, add a YouTube stream, and confirm the iframe is `/UberMensch/yt-player.html?...` and the tab dot says “YouTube player connected.” If no browser tool is available, record that the browser smoke was previously verified and leave the build/curl checks as the executable evidence.
- **Exit check:** build and all curl checks pass; no 404s.

### Phase 3 — Validate, commit, and push (about 5 minutes)

- Validate `.github/workflows/pages.yml` with `actionlint` if available; otherwise parse it with Ruby/Python YAML and inspect permissions, triggers, and pinned SHAs.
- Run `git diff --check`.
- Confirm only intended files are changed: `.github/workflows/pages.yml`, `public/.nojekyll`, `README.md`, `docs/sdd/github-pages-deployment.md`.
- Commit with message: `feat(web): deploy frontend to GitHub Pages`.
- Push `web/github-pages-run` to `origin`.
- **Exit check:** clean commit pushed; `git status` clean; no excluded files in the commit.

### Phase 4 — Report (about 2 minutes)

Return the branch, commit SHA, workflow path, build/test results, any substitutions, and any blockers. Do not merge to `main`, enable Pages, create tags, or modify releases unless the orchestrator explicitly asks.

## 6. Acceptance criteria (MVP)

- [ ] `bun run build` exits 0.
- [ ] `dist/index.html` uses relative asset URLs and resolves under `/UberMensch/`.
- [ ] `dist/yt-player.html`, `dist/logo.png`, and `dist/.nojekyll` exist.
- [ ] Local subpath server returns 200 for the page and core assets.
- [ ] Browser smoke (if tooling is available): page loads, no console errors, timer starts, YouTube iframe loads and connects.
- [ ] `pages.yml` is valid, uses the pinned actions, correct permissions/triggers, and uploads `dist`.
- [ ] Branch is pushed with one focused commit; no excluded files.
- [ ] README documents the public URL and browser-only limitations.

## 7. Risks and mitigations

- **Relative base vs absolute base:** locked to `./`; Tauri build was verified. If a future route/deep link is added, revisit.
- **GitHub Pages project path:** relative base avoids hardcoding; still test `/UberMensch/`.
- **Pages disabled:** enable after merge with `gh api -X PUT repos/maverickreal/UberMensch/pages -f build_type=workflow`; the first workflow run deploys.
- **Actions SHA drift:** pinned SHAs; if unavailable, use the major tag and document it.
- **Web-only differences:** IndexedDB per origin, web notifications, no Tauri APIs; documented, not blockers.
- **Executor blast radius:** worktree + `--yolo`; scoped commit/push; no main, tags, releases, or signing files.

## 8. Open questions and defaults

- Custom domain: none; use the default project URL.
- Deploy trigger: push to `main` plus manual dispatch.
- Private repo: not applicable (public); if the repo becomes private, free Pages requires a paid plan.
- Preview deployments: out of scope.

## 9. Excluded scope

Desktop releases/sign/notarization, Homebrew cask updates, backend, analytics, service worker/PWA, custom domain, and internationalization.

## 10. Rollout (orchestrator, not executor)

1. Merge `web/github-pages-run` into `main` (direct merge or PR merge after review).
2. Enable Pages: `gh api -X POST repos/maverickreal/UberMensch/pages -f build_type=workflow`.
3. Watch the `Deploy web app to GitHub Pages` workflow with `gh run watch` / `gh run list`.
4. Verify `https://maverickreal.github.io/UberMensch/` returns 200 and core assets load.
5. Browser smoke at the public URL (no console errors, timer, YouTube player).
6. Rollback: disable Pages or revert the merge commit; the static site is disposable.

## 11. Execution log

| Phase | Result | Commit / notes |
| --- | --- | --- |
| 0 Preflight | Pass — branch `web/github-pages-run` at base `8473f7d`; bun 1.4.5, node v26.15.1, git 2.54.0; `gh` authed as maverickreal (repo scope); Pages API returns 404 (not enabled); `vite.config.ts` has `base: './'`, `src/main.ts` uses `new URL('.', location.href)` | 2027-01-02 |
| 1 Deployment assets | Added `.github/workflows/pages.yml` (locked shape, all 5 pinned SHAs verified resolvable via `gh api` — no substitutions), `public/.nojekyll` (empty), README “Web app (GitHub Pages)” section after manual-install instructions | 2027-01-02 |
| 2 Build/static verification | Pass — `bun install --frozen-lockfile` and `bun run build` exit 0; `dist/index.html` references `./assets/...` and `logo.png` with no absolute `/assets/...` or `/logo.png`; `dist/yt-player.html`, `dist/logo.png`, `dist/.nojekyll` present; subpath server (`python3 -m http.server` with `dist` symlinked as `UberMensch`) returned 200 for `/UberMensch/`, built JS, built CSS, `logo.png`, `yt-player.html`, `.nojekyll`. Browser smoke not re-run (no browser tool invoked); previously verified per contract §3 | 2027-01-02 |
| 3 Validate/commit/push | `actionlint` unavailable; validated with Ruby YAML parse (triggers, permissions, concurrency, environment, pinned SHAs all correct); `git diff --check` clean; only intended files changed (`.github/workflows/pages.yml`, `public/.nojekyll`, `README.md`, this contract). Commit `feat(web): deploy frontend to GitHub Pages`, pushed to `origin/web/github-pages-run` | 2027-01-02 |
| 4 Report | Done — merged as `8c9de38`, Pages enabled, run `53315598678` succeeded, public smoke passed | 2027-01-02 |

## 12. Rollout record

- **Merge:** `8c9de38` (`merge(web): deploy frontend to GitHub Pages`) fast-forwarded to `main` and pushed.
- **Pages:** enabled via `gh api -X POST repos/maverickreal/UberMensch/pages -f build_type=workflow`; source `main` / `/`, public, HTTPS enforced.
- **Workflow:** run `53315598678` succeeded; `deploy` job completed in 20s.
- **Public smoke:** `https://maverickreal.github.io/UberMensch/` returns 200; JS/CSS/logo/`yt-player.html` return 200; page loads with no console errors; timer starts; YouTube iframe loads at `.../UberMensch/yt-player.html?...`, banner hides, tab dot reads “YouTube player connected.”
- **Non-blocking annotation:** Node.js 20 deprecation notice on some actions; they ran on Node.js 24.
- **Rollback:** disable Pages or revert `8c9de38`; the static site is disposable.