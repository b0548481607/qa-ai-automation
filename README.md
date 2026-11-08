# QA AI Automation Platform

**An end-to-end QA platform built by a senior QA engineer:** Playwright + TypeScript test suites, a local web UI for
running them, a Hebrew test report written for humans, rule-based QA agents, Azure DevOps and Slack integration,
and AI features (Claude) for test plans, bug reports and turning recordings into tests.

> This is a generic version of a platform I built and used daily at work. Everything specific to the product I tested
> (its test suites, data, people, work items, credentials) was removed. Point it at any web app by setting its
> addresses and adding tests; the **demo suite runs out of the box**.

[עברית ↓](#עברית)

## Quick start

Requirements: Node.js 22+ and Google Chrome. Set the site under test with `SITE_URL_DEV` / `SITE_URL_PROD` (and `DASHBOARD_URL_*`).

```bash
npm install
npm run test:demo        # 3 demo tests against Playwright's public TodoMVC app (no settings needed)
npm run ui               # the run UI at http://localhost:4000
npm run autoqa           # AutoQA (the second app, see below) at http://localhost:4100
```

## What is inside

### 1. Test automation (Playwright + TypeScript)
- **Page Objects** for a site and a dashboard; one shared `test` fixture with environment, test data and reporting helpers.
- **Readable checks:** `goal()`, `check(label, expected, actual, ok)` and `note()` write annotations that the report turns into a "what was checked / expected / actual" table, instead of raw stack traces.
- **Areas by tags:** the run screen reads the `@tags` of the tests, so a new test area appears by itself.
- **Multi-language and multi-currency runs:** each run can be repeated per language (it, en, es, fr, ru, ar, he) and currency, each with its own report; `expectNoHebrew()` finds text left untranslated.
- **DEV and production** environments, a one-time login that is saved and re-used (with automatic sign-in from encrypted credentials), and a Vercel protection bypass for DEV.
- **Read-only by design:** no orders, payments or saves against real environments.

### 2. Run UI (`runner/`, plain Node, no framework)
- **Sign-in and user management:** one sign-in for the whole platform, shared with AutoQA (`runner/users.js` on top of `autoqa/server/auth.js`). The first visit creates the admin; admins add users, change roles, set a new password and delete users (there is always one admin left). Locked for 10 minutes after 5 wrong passwords.
- **Projects:** the main screen has only Projects, Tasks (all my Azure tasks), Users and Settings. Every site under test is a project with its own DEV / production addresses, dashboard, tests folder (a new one starts with a smoke test), saved site logins, Azure DevOps place, run history, agents and recordings (`runner/projects.js`; the UI sends the open project in an `X-Project` header). Inside a project: automated tests, page checks (AutoQA), tasks, open bug, check bug, recording, agents, reports and the project's settings.
- **Page checks tab:** AutoQA (section 7) runs inside each project at `/aq`, with the same users.
- Choose areas (test tags), languages and currency; runs go into a **queue** that survives a server restart.
- Live progress over Server-Sent Events, run history (last 60 reports kept), and a **Hebrew report** for every run.
- **Recorder:** record a flow in the browser (with screenshots on clicks) and turn it into a test file.
- **Automatic check of a work item:** opens the item's page read-only and checks load time, errors and broken links.
- Credentials are entered in the UI and encrypted with Windows DPAPI; they never go back to the browser.

### 3. AI features (`runner/ai.js`)
- Free text → **test plan**; short description → **full bug report**; recording → **test file**; screenshot comparison.
- Three providers in order, so it always answers: the Anthropic API → the local Claude Code CLI → keyword rules (no AI, no cost). Every answer says which one was used.

### 4. QA agents (`runner/agents.js`)
Multi-step jobs built from the platform's parts. They use rules, not AI, so they cost no tokens, and they **never write to Azure on their own**: they return a report, and the tester confirms each action.
- **Daily task sweep:** takes the tester's open tasks (by tag or no tag, any sprint), finds the developer's handoff for each one, runs all handoff tests in one run, and offers to mark the passed ones ("OK in DEV" + back to the developer, or close in production). Several presets, each with its own days and time.
- **Failure triage:** classifies each failure (product bug / environment / test), reruns once, and searches for similar open bugs.
- **Developer reminders:** a message per developer with the tasks waiting on her for more than 2 work days, created as **Slack drafts** (never sent automatically; the team lead is unticked by default).

### 5. Developer → QA handoff
A Claude Code command for developers (`handoff/qa-handoff/SKILL.md`, run as `/qa-handoff <id>`) reads their commits and adds a structured comment to the work item: what changed, where, how to test, risks, and a ready Playwright test. The platform parses it (`runner/handoff.js`), shows it in the bug-check screen and runs its test in one click.

### 6. Azure DevOps integration (`runner/azure.js`)
- "My tasks" split into tabs by what needs testing (DEV, production, already OK in DEV, waiting on developers for over 2 work days, other).
- Open a bug with sprint and assignee, linked to its task; verify a bug and reassign it; reports.
- Signs in through a real browser session (or a PAT); every write is confirmed in the UI first. Set your organization in `runner/azure-config.json`.

### 7. AutoQA (`autoqa/`) — a generic, multi-user QA app
- **Users and sign-in**: scrypt password hashes, lockout after 5 wrong attempts, HttpOnly + SameSite=Strict session cookie, CSRF header.
- **Encrypted credentials vault** per user (AES-256-GCM, the data key is wrapped with a key derived from the user's password).
- **Projects and environments** (DEV / Staging / Production…), automatic sign-in to the site under test.
- **Generic page checks** for any site: status and load time, still signed in, required / forbidden text, JavaScript errors, failed requests, broken links, full-page screenshots; run history. Hebrew and English UI.

### 8. Example project: Toolshop (`tests/toolshop/`)
A full suite against [practicesoftwaretesting.com](https://practicesoftwaretesting.com), a public web shop made for testers. Its twin, `with-bugs.practicesoftwaretesting.com`, has bugs planted on purpose, so it is set up as **DEV** (bugs to find) and the regular shop as **production** (should pass).

| Kind | What it covers |
|---|---|
| **API** (`@api`) | contract of every product, paging consistency, sorting, search (incl. special characters / injection strings), category and brand filters, 404s, sign-in and tokens, a protected endpoint, a full cart (create, add, update, total, remove), invoices of the signed-in customer only |
| **UI** (`@catalog`, `@checkout`, `@auth`) | product grid, sorting, filters, search, product page, cart math, a full checkout, sign-in / sign-out, negative sign-in, form validation |
| **Languages** (`@languages`) | each of the shop's 6 languages: menu, `html lang`, search box, kept after reload |
| **Accessibility** (`@a11y`) | page language, alt text, labels, named buttons, headings, keyboard-only sign-in |
| **Performance** (`@performance`) | load timings, requests, size, JS errors, failed requests, an API burst |
| **Mobile** (`@mobile`), **Security** (`@security`), **Cross-layer** (`@e2e`) | phone layout; HTTPS, error details, XSS in search; screen prices = API prices |

To try it: Projects → New project → DEV `https://with-bugs.practicesoftwaretesting.com`, production `https://practicesoftwaretesting.com`, API DEV `https://api-with-bugs.practicesoftwaretesting.com`, API production `https://api.practicesoftwaretesting.com`, tests folder `tests/toolshop`.

### 9. Hebrew and English
The whole run UI and the sign-in page switch between Hebrew (right-to-left) and English (left-to-right) with the עב / EN button (`runner/public/i18n.js`: a phrase dictionary applied to the page and to everything added later). AutoQA has its own Hebrew and English and follows the same choice.

## Project structure

```
config/        environments (addresses per DEV / production)
fixtures/      the shared test fixture and reporting helpers
tests/demo/    the demo suite (recorded and handoff tests are saved under tests/site/)
data/          test data read by the tests
runner/        the run UI server, agents, AI, Azure, Slack, recorder
handoff/       the developer handoff command
autoqa/        AutoQA, the multi-user QA app
```

`CLAUDE.md` describes the architecture in detail.

## Settings

| What | Where |
|---|---|
| Site / dashboard addresses | `SITE_URL_*` / `DASHBOARD_URL_*` (or `config/environments.ts`), `runner/azure-config.json` → `envs` |
| Azure DevOps organization, tags, people | `runner/azure-config.json` |
| Logins, keys, passwords | in the UI → Settings (saved encrypted in `.auth/`, never in git) |

---

## עברית

**פלטפורמת QA מלאה עם בינה מלאכותית**, שבניתי כבודקת תוכנה בכירה: בדיקות אוטומטיות ב-Playwright וב-TypeScript, ממשק הרצה בעברית, דוח בדיקות קריא, סוכני QA, חיבור לאז׳ור דבאופס ולסלאק, ויכולות AI עם Claude.

זו גרסה כללית של מערכת שבניתי והשתמשתי בה כל יום בעבודה. כל מה שקשור למוצר שבדקתי הוסר, והיא מתאימה לכל אפליקציית ווב. הבדיקות לדוגמה (`npm run test:demo`) רצות בלי שום הגדרה.

**מה יש במערכת:**
- **בדיקות אוטומטיות:** אזורים לפי תגיות, ריצות בכמה שפות ובכמה מטבעות עם דוח לכל שפה, בדיקה שלא נשארה עברית בגרסה בשפה אחרת, ושתי סביבות: DEV וייצור.
- **כניסה וניהול משתמשים:** כניסה אחת לכל המערכת. המנהל מוסיף משתמשים, משנה הרשאות, קובע סיסמה חדשה ומוחק משתמשים.
- **פרויקט לדוגמה, Toolshop:** חנות תרגול ציבורית עם כ-50 בדיקות: API, ממשק, קנייה מלאה, שפות, נגישות, ביצועים, טלפון, אבטחה והשוואה בין המסך ל-API. ה-DEV הוא גרסה עם באגים מכוונים, והייצור הוא הגרסה התקינה.
- **עברית ואנגלית:** כל המערכת עוברת בין עברית לאנגלית בכפתור עב / EN.
- **פרויקטים:** במסך הראשי יש רק פרויקטים, משימות, משתמשים והגדרות. כל אתר הוא פרויקט, ולכל פרויקט יש כתובות, התחברויות, בדיקות, חיבור לאז׳ור, היסטוריה, סוכנים והקלטות משלו. בתוך פרויקט נמצא כל השאר.
- **ממשק הרצה:** תור הרצות שלא הולך לאיבוד, התקדמות חיה, היסטוריה, דוח בעברית, הקלטה שהופכת לבדיקה, ובדיקה אוטומטית של משימה.
- **בינה מלאכותית:** תוכנית בדיקות מטקסט חופשי, באג מלא מתיאור קצר, בדיקה מהקלטה, והשוואת צילומי מסך. אם אין חיבור ל-AI, המערכת עובדת לפי כללים.
- **סוכנים:**
  - סוכן בוקר שבודק את המשימות שלי ומציע לסמן את מה שעבר;
  - סוכן שמנתח כישלונות;
  - סוכן תזכורות למפתחות, שיוצר טיוטות בסלאק.
  
  הסוכנים לא כותבים לאז׳ור בלי אישור.
- **מסירה מהמפתחת לבודקת:** פקודה שהמפתחת מריצה, והיא כותבת במשימה מה השתנה, איך בודקים, ומה הסיכונים. היא גם מצרפת בדיקה מוכנה, והמערכת מריצה אותה בלחיצה אחת.
- **אז׳ור:** המשימות שלי מחולקות ללשוניות לפי מה צריך לבדוק. פתיחת באג עם ספרינט ועם מי שהבאג משויך אליו, אימות באגים, ודוחות.
- **אוטו־קיו־איי:** אפליקציה לכמה משתמשים, עם כניסה מאובטחת, כספת סיסמאות מוצפנת, פרויקטים וסביבות, ובדיקות כלליות לכל אתר.

