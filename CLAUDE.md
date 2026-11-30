# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Working with the user

- The UI and the reports are in Hebrew. Keep new UI text in Hebrew.
- Before restarting the run server, run `curl -s localhost:4000/api/queue` and make sure `current` is null. Killing the server kills the Playwright run that is going on.
- Never put credentials in code, chat or git. Users enter them in the UI, under Settings (see "Secrets" below).

## Commands

```bash
npm install
npm run test:demo                # the demo suite (tests/demo), runs with no settings
npm run ui                       # run server + UI at http://localhost:4000 (node --use-system-ca runner/server.js; opens a browser unless QA_NO_OPEN=1)
npm run autoqa                   # AutoQA (autoqa/) at http://localhost:4100
npm run login:dev | login:prod   # one-time login per environment, saves .auth/<env>.json
npm run test:site:dev            # Playwright project "site" (tests/site); :prod / test:dashboard:* / test:all:* likewise
npm run typecheck                # tsc --noEmit (there is no linter)
npm run report                   # open reports/html
```

- Running a single area: `TEST_ENV=dev npx playwright test --grep "@demo"`, or grep on part of a test title.
- Run parameters (env vars):
  - `TEST_ENV` is `dev` or `prod`. `SITE_URL_DEV`, `DASHBOARD_URL_DEV`, `SITE_URL_PROD`, `DASHBOARD_URL_PROD` set the addresses.
  - `TEST_LANG`, for example `it`, overrides `defaults.expectedLanguage`. `TEST_CURRENCY` is `GBP`, `USD`, `EUR` or `ILS`.
  - `PW_CHANNEL=chromium` uses Playwright's bundled browser instead of installed Chrome. `PW_VIDEO=on` records video.
  - `SITE_AUTH_API_DEV` / `SITE_AUTH_API_PROD` (optional): a "who am I" address the run screen uses to check the saved login.
- `npx playwright test --list` is safe: the config switches to the list reporter only, so it does not overwrite `reports/results.json`.
- Behind SSL inspection, Node processes need `--use-system-ca` (the server passes it to tests through `NODE_OPTIONS`).

## Architecture

There are two halves. They connect only through processes and files.

**1. Playwright tests (TypeScript)**
- `config/environments.ts` holds the DEV and PROD addresses (site, dashboard) and the saved login file of each.
- `fixtures/test.ts` is the base `test` every spec must import, not the one from `@playwright/test`. It provides:
  - the `env` and `data` fixtures (`data/test-data.json`, with the `TEST_LANG`/`TEST_CURRENCY` overrides);
  - auto fixtures that apply the Vercel bypass header on DEV (`runner/vercel.js`) and set the language (`NEXT_LOCALE` cookie) and currency (`currency` cookie); adapt `setSiteLanguage` to the site under test.
  - reporting helpers that write **test annotations**, which the Hebrew report parses:
    - `goal()` writes `מטרה`;
    - `check(label, expected, actual, ok)` writes `בדיקה` (a JSON entry) and soft-asserts;
    - `note()` writes `הערה`;
    - recorded tests write `צעד` entries for their steps.
  - `expectNoHebrew`.
- Areas are the **@tags in describe/test titles**. The server reads them from `tests/**/*.spec.ts` (`refreshScopes()`), so a new tag shows up in the run screen by itself.
- Tests are read-only against real environments: no orders, payments or saves.
- `tests/site/recorded/*.spec.ts` are generated from UI recordings (`@recorded`); `tests/site/tasks/task-<id>.spec.ts` come from developer handoffs (`@task-<id>`).

**2. Runner (plain Node CommonJS, no framework, no build step)**
- `runner/server.js` is one HTTP server. It serves static files from `runner/public/`, has JSON routes under `/api/*`, and streams live events over SSE at `/api/stream`.
- Runs go through a queue:
  - `enqueue()` splits a request into one item per language, plus one dashboard item. Each item carries its own copy of the test data.
  - `runNext()` writes that data to `data/test-data.json` (which is why that file is often modified in git), then spawns `npx playwright test --grep <tags or chosen test names>` with `TEST_ENV`, `TEST_LANG` and `TEST_CURRENCY`.
  - When a run ends, `reports/html` is copied to `reports/runs/<id>/` (the latest 60 are kept), and an entry is added to `history/runs.json`.
  - The queue and the running item are saved to `history/queue.json`. On startup, `resumeQueue()` kills the old process tree and resumes from there.
- `runner/public/index.html` is the whole UI: a single file of about 2.5k lines with inline JS.
  - `he-report.html` builds the Hebrew report from `reports/results.json` and the annotations.
  - `he-titles.js` maps test titles to Hebrew names.
- `runner/ai.js` handles Claude features: test plan from free text, quick bug, test from recording, screenshot comparison. It tries three providers in order:
  1. the Anthropic SDK, with a key from `ANTHROPIC_API_KEY` or `.auth/anthropic.json`;
  2. local `claude -p`;
  3. the keyword rules in `runner/rules.js`.

  Every answer carries `via` and `warning`. `QA_AI_MODE=api|local|rules` forces one provider.
  - When changing a prompt's output contract, keep `rules.js` in step with it. Both produce the same shapes.
- `runner/recorder.js` records with Playwright's recorder and saves to `reports/recordings/<id>/`, with screenshots taken on clicks.
- `runner/azure.js` and `runner/azure-config.json` connect to Azure DevOps: tasks, bugs, bug verification, reports.
  - `workspaces` in `azure-config.json` lists the organizations/projects to switch between. The current choice is saved in `.auth/azure-workspace.json`.
  - Every write to Azure is confirmed in the UI first.
- `runner/autocheck.js` checks a work item's page automatically, read-only.
- **Developer handoff.** Developers run the `/qa-handoff <id>` command, whose source is `handoff/qa-handoff/SKILL.md` (it is sent to them; it is not used here). The command adds a comment to the Azure item that starts with `🧪 לבדיקת QA` and has fixed Hebrew headings and a test file.
  - `runner/handoff.js` parses the newest such comment into `item.handoff`, in `azure.getItem`.
  - The "בדיקת באג" view shows it.
  - `/api/handoff/test` saves the test as `tests/site/tasks/task-<id>.spec.ts` and checks that it loads, then the UI runs it through `/api/run`.
  - Bugs opened from a task, or from a `task-<id>` test, get a "Related" link to that task (`related` in `createBug`).
  - If you change the headings, change the skill and the parser together.
- **Agents** (`runner/agents.js`, the "🤖 סוכנים" tab) are multi-step jobs built from the runner's parts. They use rules, not Claude, so they cost no tokens.
  - They never write to Azure. They return a report, and the user acts on it from the screen.
  - They run tests with `runTests()` in `server.js`. It enqueues a run like any other, and resolves when that run's batch ends (`batchWaiters`).
  - Runs are saved in `history/agents.json`, together with the task-agent presets (`presets`). While the server is on, each preset runs at its own daily time.
  - A preset sets which tasks the `sweep` agent takes. It takes only tasks assigned to the user (`azure.mineOpen`, any sprint), and then filters them: tasks with no tag (`untagged`) and/or tasks with one of the chosen tags. Task numbers in `extra` are added as typed. A preset also sets DEV or production, and site, dashboard or both.
  - The defaults follow a typical QA routine:
    - a morning DEV preset: no tag or the tag "dev". Anything that passed is marked "תקין ב DEV" and handed back to `returnTo`, the developer who sent it.
    - a production preset: the tag "prod". Anything that passed is closed.
  - Marking in the report goes through `/api/azure/verify`, after one confirmation. `verify` now also reassigns on pass.
- **"המשימות שלי" tabs** (`autoGroup` in `azure.js`):
  - `prod`: the tag "prod".
  - `devOk`: already OK in DEV, found by `looksDevOk()`. That means the "תקין ב DEV" tag, a release-date tag such as "8.11" or "14.9.26", or a title that says "תקין בדב" or "מוכן/לעלות לפרוד".
  - `dev`: no tag, or the tag "dev".
  - `other`: other tags.
  - `stale`: tasks that are not the user's but that the user opened or passed on (`waitingOnOthers`), with no update for more than 2 work days (Friday and Saturday are not counted).
  - The sweep agent also skips tasks that `looksDevOk()` matches.
  - Azure does not record whether a task is for the site or the dashboard, so `taskArea()` decides, in this order: what the user set (saved in `history/task-places.json`), the "site" or "dashboard" tag, the handoff, links in the task, and a word guess. A task whose place is unknown is always kept.
  - The agents are:
    - `sweep`: the tasks in "לבדוק ב-DEV" → their handoffs → all the handoff tests in one run.
    - `task`: the same, for task numbers the user types.
    - `nudge`: for each developer, a reminder listing the tasks the user opened or passed on that are waiting on that developer. Tasks marked "Resolved" are left out. The wording and the first names are fixed in `azure-config.json` → `slack`. The team lead (`askFirst`) is unticked by default.
      - Clicking the button calls `/api/slack/drafts` → `runner/slack.js`.
      - `slack.js` runs `claude -p --model haiku` with only the claude.ai Slack connector tools allowed, and creates DRAFTS ONLY. This means no Slack app and no token are needed.
      - Slack ids are cached in `history/slack-users.json`.
    - `triage`: the failures of the last run → a rule-based cause (`classify`) → one rerun → a search for similar open bugs (`azure.findSimilar`).

## Secrets and local state (all gitignored)

- `.auth/` holds login sessions (`dev.json`, `prod.json`) and the Azure PAT. It also holds the Claude key, the Vercel bypass secret, and the per-environment email and password (`creds-<env>.json`). The password is encrypted with Windows DPAPI through PowerShell over stdin (`runner/secrets.js`) and is never sent back to the browser.
- `scripts/login.js` fills the login form automatically from those saved credentials.
- `history/` holds the run history, saved plans, the queue, the board and test-to-bug links.
- `reports/` holds the Playwright output, saved run reports and recordings.

## Talking to the user

Every message to the user (replies, progress updates, questions) is in simple Hebrew only, with no English words at all (write פיתוח, קלוד, אז׳ור, not DEV/Claude/Azure). See ~/.claude/CLAUDE.md.
