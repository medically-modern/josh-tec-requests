# Alerts runbook: service-desk-api

Every ntfy alert this repo sends ends with a `Runbook:` link to one heading below (§5.134 step 2 in
command-center-test). Each entry has the same six parts, so a person on alert duty can follow it, or paste its
**Claude Code** line into a Claude Code session that has the `ntfy` skill.

Service: Railway service **service-desk-api** (this repo, folder `server/`), the API behind the service desk
(tickets `MM-1001`…, Postgres `service-desk-db`). `GET /api/health` is open. Alerts are sent by
`server/src/alerts.js` when `NTFY_TOPIC` is set (otherwise they are only logged). They carry ticket numbers at
most: never a submitter's name, email or a patient.

**Never, without Josh:** read the admin key or database URL off Railway, or change tickets by hand.

---

## process-crashed
- **What it means:** an uncaught exception or unhandled promise rejection; the process exited 1 and Railway restarts it.
- **Impact:** requests in flight were dropped (a submission, an email being sent).
- **Is it us?** Yes, a bug, unless the database vanished at that moment.
- **Do:** read the Railway logs just before the alert (the stack), then `GET /api/health`.
- **Escalate when:** it repeats, or the service does not come back healthy.
- **Claude Code:** "Read the last process-crashed alert from service-desk-api (ntfy skill), find the stack in the Railway logs and tell me the cause."

## startup-failed
- **What it means:** the API refused to start: a required variable (`DATABASE_URL`, `ADMIN_KEY`) is not set, or the database could not be reached / migrated after 30 tries.
- **Impact:** the service desk is down; no ticket can be submitted or read.
- **Is it us?** Config: a variable removed or renamed on Railway. Database: `service-desk-db` down.
- **Do:** check the variable names on Railway (`rkey "service-desk-api"`, names only) and the `service-desk-db` status; redeploy once fixed.
- **Escalate when:** the variables are there and the database is up.
- **Claude Code:** "Read the last startup-failed alert from service-desk-api and its Railway deploy logs; what is missing or unreachable?"

## request-failed
- **What it means:** an API request answered 500 (an error our code did not expect). Sent once per route an hour.
- **Impact:** the person saw "Something went wrong"; what they did (submit a ticket, update it) was not saved.
- **Is it us?** Usually a bug or the database refusing; check `/api/health`.
- **Do:** find the stack in the Railway logs at the alert's time; if a submission was lost, ask the person to resubmit.
- **Escalate when:** the same route keeps failing.
- **Claude Code:** "Read the last request-failed alerts from service-desk-api and the Railway logs around them; which route fails and why?"

## email-send-failed
- **What it means:** Resend or SMTP refused a ticket email. Sent once per send mode an hour.
- **Impact:** a receipt, new-ticket notice, follow-up or completion email did not go out; nothing retries it (a completion shows "failed" in the dashboard and can be re-sent).
- **Is it us?** Usually the email provider: a key revoked, a domain not verified, a quota.
- **Do:** read the error in the alert, fix the account, then re-send completions from the dashboard.
- **Escalate when:** the provider account looks fine.
- **Claude Code:** "Read the last email-send-failed alert from service-desk-api and the Railway logs for 'Email send failed'; why is email failing?"

## timer-pass-failing
- **What it means:** the inbox reply sync (every 3 min) failed 10 times in a row (about 30 min; shorter drops recover by themselves and only log); it says so again every 6 h while it keeps failing.
- **Impact:** submitter replies to ticket emails are not reaching the tickets.
- **Is it us?** Usually the mailbox login (IMAP password, app password) or the mail host.
- **Do:** read "Last error" in the alert and the Railway logs for "IMAP sync failed"; fix the login.
- **Escalate when:** the login works by hand but the sync still fails.
- **Claude Code:** "Read the last timer-pass-failing alert from service-desk-api and the Railway logs; why does the IMAP sync fail?"

## timer-pass-recovered
- **What it means:** the inbox reply sync works again after a timer-pass-failing alert.
- **Impact:** none now; replies that arrived while it failed are picked up (it scans 45 days back).
- **Is it us?** No action needed.
- **Do:** nothing, unless it starts failing again.
- **Escalate when:** it flaps (fails and recovers over and over).
- **Claude Code:** "Show me the timer-pass-failing and timer-pass-recovered alerts from service-desk-api this week; is it flapping?"
