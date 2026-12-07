'use strict';

/**
 * ntfy alerts for the service desk API (alert audit, 2026-12-07; Josh: "make sure that any major errors
 * aren't hidden and all notified through this system").
 *
 * Errors used to reach only the log (and Josh's inbox for new tickets). This sends them to the org's ntfy
 * server as well, in the one alert format every service uses (a CommonJS port of
 * command-center-test services/monday-gateway/alertFormat.mjs):
 *   title "<svc>: <what failed>", tags lvl-<level>, svc-<svc>, kind-<kind>, priority from the level
 *   (error 5, warn 4, info 2), body Impact / Check / detail / Ids / Runbook link.
 * Every `kind` has a `## <kind>` entry in docs/alerts.md (test/alerts.test.js checks it).
 *
 * NTFY_TOPIC unset: nothing is sent, the alert is logged instead (the service had no ntfy variables on
 * 2026-12-02; Josh decides the topic). Alerting never throws and never changes what the service does.
 * No patient data: ticket numbers only, error messages scrubbed (safeError).
 */

const HOUR = 60 * 60 * 1000;
const ALERT_REPO = 'josh-tec-requests';
const LEVEL_PRIORITY = { error: 5, warn: 4, info: 2 };
const KIND_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;
const SVC_RE = /^[a-z0-9][a-z0-9-]{1,59}$/;
const MAX_MESSAGE = 3800;

const alertSvc = () => process.env.RAILWAY_SERVICE_NAME || 'service-desk-api';

function asciiHeader(text) {
  return String(text ?? '')
    .replace(/[‒-―−‐‑]/g, '-')
    .replace(/[‘’‚′]/g, "'")
    .replace(/[“”„″]/g, '"')
    .replace(/…/g, '...')
    .replace(/→/g, '->')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanSvc(svc) {
  const s = String(svc ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return SVC_RE.test(s) ? s : 'unknown';
}

function cleanKind(kind) {
  const k = String(kind ?? '').trim().toLowerCase();
  return KIND_RE.test(k) ? k : 'unknown';
}

function runbookUrl(kind) {
  return `https://github.com/medically-modern/${ALERT_REPO}/blob/main/docs/alerts.md#${cleanKind(kind)}`;
}

/** The format (alertFormat.mjs): `{ title, message, priority, tags, click }`. Pure, never throws. */
function formatAlert({ svc, kind, level, what, impact, check, detail, ids, tags = [] } = {}) {
  const s = cleanSvc(svc);
  const k = cleanKind(kind);
  const lvl = LEVEL_PRIORITY[level] ? level : 'info';
  const title = `${s}: ${asciiHeader(what) || k}`.slice(0, 250);
  const lines = [];
  if (impact) lines.push(`Impact: ${String(impact).trim()}`);
  if (check) lines.push(`Check: ${String(check).trim()}`);
  if (detail != null && String(detail).trim()) lines.push(String(detail).trim());
  const idLine = Array.isArray(ids) ? ids.filter(Boolean).join(', ') : String(ids ?? '').trim();
  if (idLine) lines.push(`Ids: ${idLine}`);
  let message = lines.join('\n');
  if (message.length > MAX_MESSAGE) message = `${message.slice(0, MAX_MESSAGE - 1)}…`;
  const runbook = runbookUrl(k);
  message = message ? `${message}\nRunbook: ${runbook}` : `Runbook: ${runbook}`;
  const own = tags.map(asciiHeader).filter((t) => t && !/^(lvl|svc|kind)-/i.test(t) && t !== 'no-push');
  return { title, message, priority: LEVEL_PRIORITY[lvl], tags: [`lvl-${lvl}`, `svc-${s}`, `kind-${k}`, ...own], click: runbook };
}

/** An error message safe for a push: short, no emails, no formatted phone numbers. */
function safeError(error) {
  return String((error && error.message) ?? error ?? 'unknown error')
    .replace(/\S+@\S+\.\S+/g, '<email>')
    // Formatted phones and +1 numbers only: a bare 10/11-digit run is an id, kept.
    .replace(/(?<!\d)(?:\+1[\s.-]?)?(?:\(\d{3}\)\s?|\d{3}[\s.-])\d{3}[\s.-]\d{4}(?!\d)/g, '<phone>')
    .replace(/\+1\d{10}(?!\d)/g, '<phone>')
    .slice(0, 200);
}

/**
 * Send one alert. Never throws. Returns `{ sent, reason? }`.
 * @param {string} what   what failed (the title after "<svc>: ")
 * @param {string} detail the detail a human needs
 * @param {{ kind: string, level?: 'error'|'warn'|'info', impact?: string, check?: string, ids?: string[], tags?: string[] }} opts
 */
async function alert(what, detail, { kind, level = 'error', impact, check, ids, tags = ['rotating_light'] } = {}) {
  const a = formatAlert({ svc: alertSvc(), kind, level, what, impact, check, detail, ids, tags });
  const topic = (process.env.NTFY_TOPIC || '').trim();
  if (!topic) {
    console.warn(`Alert not sent (NTFY_TOPIC is not set): ${a.title} | ${a.message.replace(/\n/g, ' | ')}`);
    return { sent: false, reason: 'no-topic' };
  }
  const base = (process.env.NTFY_URL || 'https://ntfy-production-d31f.up.railway.app').replace(/\/+$/, '');
  const headers = {
    'Content-Type': 'text/plain; charset=utf-8',
    Title: asciiHeader(a.title),
    Tags: asciiHeader(a.tags.join(',')),
    Priority: String(a.priority),
    Click: a.click,
  };
  if (process.env.NTFY_TOKEN) headers.Authorization = `Bearer ${process.env.NTFY_TOKEN}`;
  try {
    const res = await fetch(`${base}/${encodeURIComponent(topic)}`, {
      method: 'POST', headers, body: a.message, signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`ntfy ${res.status}`);
    return { sent: true };
  } catch (err) {
    console.error(`Alert failed to send: ${a.title}: ${err.message}`);
    return { sent: false, reason: err.message };
  }
}

/** true the first time a key is seen in each window: a per-request alert fires once an hour. */
function onceEvery(windowMs = HOUR, now = Date.now) {
  const last = new Map();
  return (key) => {
    const t = now();
    const prev = last.get(key);
    if (prev != null && t - prev < windowMs) return false;
    last.set(key, t);
    return true;
  };
}

/** The route of a request without ids: "/api/admin", "/api/requests". */
function routeShape(url) {
  try {
    const parts = new URL(url, 'http://localhost').pathname.split('/').filter(Boolean);
    return `/${parts.slice(0, 2).map((p) => p.replace(/[^a-z0-9-]/gi, '')).join('/')}`;
  } catch {
    return '/?';
  }
}

async function safeSend(send, what, detail, opts) {
  try { await send(what, detail, opts); } catch (err) { console.error(`Alert failed: ${what}: ${err.message}`); }
}

/**
 * Wrap a timer pass: it alerts after 3 failures in a row, again every 6 h while failing, and once when it
 * works again. Returns the function for setInterval/setTimeout; it never throws.
 */
function watchedPass(name, fn, { impact, check, failsBeforeAlert = 3, remindMs = 6 * HOUR, send = alert, now = Date.now } = {}) {
  const state = { fails: 0, firstFailAt: null, alertedAt: null };
  const run = async () => {
    let result;
    try {
      result = await fn();
    } catch (err) {
      state.fails += 1;
      console.error(`${name} pass failed (${state.fails} in a row): ${err && err.message}`);
      if (state.firstFailAt == null) state.firstFailAt = now();
      if (state.fails >= failsBeforeAlert && (state.alertedAt == null || now() - state.alertedAt >= remindMs)) {
        state.alertedAt = now();
        await safeSend(send, `${name} is failing`,
          `${state.fails} passes in a row failed since ${new Date(state.firstFailAt).toISOString()}.\nLast error: ${safeError(err)}`,
          { kind: 'timer-pass-failing', level: 'error', impact, check, tags: ['warning'] });
      }
      return undefined;
    }
    if (state.alertedAt != null) {
      const minutes = Math.round((now() - state.firstFailAt) / 60000);
      await safeSend(send, `${name} is working again`, `It failed for about ${minutes} min; this pass succeeded.`, {
        kind: 'timer-pass-recovered', level: 'info', impact: 'None now.', check: 'Nothing, unless it starts failing again',
        tags: ['white_check_mark'],
      });
    }
    state.fails = 0; state.firstFailAt = null; state.alertedAt = null;
    return result;
  };
  run.state = state;
  return run;
}

/** An uncaught exception / unhandled rejection pushes one alert, then exits 1 exactly as Node would. */
function installCrashAlerts({ send = alert, exit = (code) => process.exit(code), timeoutMs = 4000, proc = process } = {}) {
  let crashing = false;
  const onCrash = (what) => async (err) => {
    console.error(`Process crashed (${what}):`, err);
    if (crashing) return;
    crashing = true;
    await Promise.race([
      safeSend(send, `crashed (${what})`, `The process is exiting; Railway restarts it.\nError: ${safeError(err)}`, {
        kind: 'process-crashed', level: 'error',
        impact: 'Requests in flight were dropped (a ticket being submitted, an email being sent).',
        check: 'Railway logs for service-desk-api just before the alert (the stack), then GET /api/health',
      }),
      new Promise((resolve) => { const t = setTimeout(resolve, timeoutMs); if (t.unref) t.unref(); }),
    ]);
    exit(1);
  };
  proc.on('uncaughtException', onCrash('uncaught exception'));
  proc.on('unhandledRejection', onCrash('unhandled promise rejection'));
}

/** Startup cannot go on (config missing, database unreachable): alert, then exit 1 as before. */
async function startupFailed(what, detail, { exit = (code) => process.exit(code), send = alert, timeoutMs = 4000 } = {}) {
  await Promise.race([
    safeSend(send, what, detail, {
      kind: 'startup-failed', level: 'error',
      impact: 'The service desk API is down: no ticket can be submitted, read or updated.',
      check: 'Railway deploy logs for service-desk-api and its variables (names only)',
    }),
    new Promise((resolve) => { const t = setTimeout(resolve, timeoutMs); if (t.unref) t.unref(); }),
  ]);
  exit(1);
}

module.exports = {
  ALERT_REPO, formatAlert, alert, safeError, onceEvery, routeShape, watchedPass, installCrashAlerts, startupFailed,
};
