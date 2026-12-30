'use strict';
// Alert helper and wiring. Usage: node --test server/test/alerts.test.js (no database, no network).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { formatAlert, alert, safeError, onceEvery, routeShape, watchedPass, installCrashAlerts, startupFailed } = require('../src/alerts');

function recorder() {
  const sent = [];
  return { sent, send: async (what, detail, opts) => { sent.push({ what, detail, opts }); } };
}

test('format: title, tags, priority, runbook', () => {
  const a = formatAlert({ svc: 'service-desk-api', kind: 'email-send-failed', level: 'error', what: 'email not sent — smtp', impact: 'i', check: 'c', detail: 'd' });
  assert.equal(a.title, 'service-desk-api: email not sent - smtp');
  assert.deepEqual(a.tags.slice(0, 3), ['lvl-error', 'svc-service-desk-api', 'kind-email-send-failed']);
  assert.equal(a.priority, 5);
  assert.match(a.message, /^Impact: i\nCheck: c\nd\nRunbook: https:\/\/github.com\/medically-modern\/josh-tec-requests\/blob\/main\/docs\/alerts.md#email-send-failed$/);
  assert.equal(formatAlert({ kind: 'Bad Kind!', level: 'nope' }).tags[0], 'lvl-info');
});

test('no topic: logged, not sent, never throws', async () => {
  delete process.env.NTFY_TOPIC;
  assert.deepEqual(await alert('x', 'y', { kind: 'request-failed' }), { sent: false, reason: 'no-topic' });
});

test('safeError blanks emails and phones, keeps ids, cuts to 200', () => {
  const s = safeError(new Error('to jo@x.com (555) 123-4567 +15551234567 item 1234567890'));
  assert.equal(s, 'to <email> <phone> <phone> item 1234567890');
  assert.equal(safeError('a'.repeat(500)).length, 200);
});

test('onceEvery and routeShape', () => {
  let t = 0;
  const once = onceEvery(1000, () => t);
  assert.equal(once('a'), true); assert.equal(once('a'), false); t = 1000; assert.equal(once('a'), true);
  assert.equal(routeShape('/api/admin/requests/9f1c?key=secret'), '/api/admin');
});

test('a timer pass alerts after 3 failures, reminds after 6 h, recovers once', async () => {
  const r = recorder();
  let t = 0; let fail = true;
  const pass = watchedPass('Inbox reply sync', async () => { if (fail) throw new Error('IMAP auth'); return 'ok'; }, { impact: 'i', check: 'c', send: r.send, now: () => t });
  await pass(); await pass(); assert.equal(r.sent.length, 0);
  await pass(); assert.equal(r.sent.length, 1); assert.equal(r.sent[0].opts.kind, 'timer-pass-failing');
  t += 3600e3; await pass(); assert.equal(r.sent.length, 1);
  t += 6 * 3600e3; await pass(); assert.equal(r.sent.length, 2);
  fail = false; assert.equal(await pass(), 'ok'); assert.equal(r.sent[2].opts.kind, 'timer-pass-recovered');
  await pass(); assert.equal(r.sent.length, 3);
});

test('a pass never throws even if the alert throws', async () => {
  const pass = watchedPass('x', async () => { throw new Error('boom'); }, { failsBeforeAlert: 1, send: async () => { throw new Error('ntfy down'); } });
  assert.equal(await pass(), undefined);
});

test('a crash alerts once then exits 1; a hanging alert still exits', async () => {
  const r = recorder(); const proc = new EventEmitter(); const exits = [];
  installCrashAlerts({ send: r.send, exit: (c) => exits.push(c), proc, timeoutMs: 50 });
  proc.emit('unhandledRejection', new Error('boom'));
  await new Promise((res) => setTimeout(res, 10));
  proc.emit('uncaughtException', new Error('again'));
  await new Promise((res) => setTimeout(res, 10));
  assert.deepEqual(exits, [1]); assert.equal(r.sent.length, 1); assert.equal(r.sent[0].opts.kind, 'process-crashed');
  const proc2 = new EventEmitter(); const exits2 = [];
  installCrashAlerts({ send: () => new Promise(() => {}), exit: (c) => exits2.push(c), proc: proc2, timeoutMs: 20 });
  proc2.emit('uncaughtException', new Error('x'));
  await new Promise((res) => setTimeout(res, 60));
  assert.deepEqual(exits2, [1]);
});

test('startupFailed alerts then exits 1', async () => {
  const r = recorder(); const exits = [];
  await startupFailed('refusing to start', 'Not set: ADMIN_KEY', { send: r.send, exit: (c) => exits.push(c), timeoutMs: 20 });
  assert.deepEqual(exits, [1]); assert.equal(r.sent[0].opts.kind, 'startup-failed');
});

test('every kind sent from src has a runbook entry with all six parts', () => {
  const src = ['alerts.js', 'index.js', 'email.js'].map((f) => fs.readFileSync(path.join(__dirname, '../src', f), 'utf8')).join('\n');
  const kinds = [...new Set([...src.matchAll(/kind: '([a-z0-9-]+)'/g)].map((m) => m[1]))];
  assert.ok(kinds.length >= 6);
  const doc = fs.readFileSync(path.join(__dirname, '../../docs/alerts.md'), 'utf8');
  for (const k of kinds) {
    const sec = doc.split(/^## /m).find((s) => s.startsWith(`${k}\n`));
    assert.ok(sec, `docs/alerts.md has no ## ${k}`);
    for (const part of ['What it means', 'Impact', 'Is it us?', 'Do', 'Escalate when', 'Claude Code']) {
      assert.ok(sec.includes(`**${part}`), `${k} lacks ${part}`);
    }
  }
});

test('the inbox alert waits 10 passes, and a shorter drop says nothing', async () => {
  const r = recorder(); let fail = true;
  const pass = watchedPass('Inbox reply sync', async () => { if (fail) throw new Error('x'); return 'ok'; }, { failsBeforeAlert: 10, send: r.send });
  for (let i = 0; i < 9; i++) await pass();
  fail = false; await pass(); assert.equal(r.sent.length, 0);
  fail = true; for (let i = 0; i < 10; i++) await pass();
  assert.equal(r.sent.length, 1);
});

test('imapReason says what the mail server answered', () => {
  const { imapReason } = require('../src/imap');
  assert.equal(imapReason(Object.assign(new Error('Command failed'), { serverResponseCode: 'UNAVAILABLE', responseText: 'Try later' })), 'Command failed (UNAVAILABLE Try later)');
  assert.equal(imapReason(Object.assign(new Error('Command failed'), { authenticationFailed: true })), 'Command failed [login refused]');
  assert.equal(imapReason(new Error('timeout')), 'timeout');
});
