# AutoQA

Automated website QA for any site: projects, environments (DEV / Staging / Production…), an encrypted credentials
vault for automatic sign-in, test runs with a clear checks table, screenshots and run history. Hebrew and English UI.

## Run

Requirements: Node.js 22+ and Google Chrome.

```
npm install
npm start
```

Open http://localhost:4100. The first screen creates the first user (the administrator).

## What it checks on every page

- The page loads (HTTP status below 400) within the maximum load time
- Stayed signed in (for environments with sign-in)
- Text that must / must not be shown
- JavaScript errors, failed requests (400+), broken links (up to 20 per page; logout/delete links are skipped)
- Full-page screenshot

It is read-only: apart from the sign-in form it never submits forms.

## Security

- Listens on this computer only (127.0.0.1) and accepts only `localhost` host headers.
- Login passwords are stored only as scrypt hashes. Five wrong attempts lock the username for 10 minutes.
- Every user has a random 256-bit data key; vault usernames and passwords are encrypted with it (AES-256-GCM).
  The data key is stored only encrypted with a key derived from the user's password, so the vault cannot be read
  from the data files without that password. Changing the password re-wraps the key (the vault stays readable).
- Session cookie: HttpOnly, SameSite=Strict. Every POST must carry the `X-AutoQA` header (blocks cross-site requests).
- A vault password is never returned by the API, never shown, and masked in the run log.
- All data is in `data/` (ignored by git). Back it up; if a user forgets the password, that user's vault cannot be recovered.

## Roadmap

1. ✅ Users, projects, environments, encrypted vault, generic checks, results, history
2. Read a specification document and write test scenarios to Azure DevOps / Jira / Excel
3. Run the scenarios, report, open bugs, assign developers, re-test after fixes, promote to production
