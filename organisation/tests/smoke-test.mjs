import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import jwt from 'jsonwebtoken';

// Run the real API in an isolated temporary store; never modify the user's demo.
const root = path.resolve(import.meta.dirname, '../..');
const testDirectory = await mkdtemp(path.join(os.tmpdir(), 'growsmart-test-'));
const store = path.join(testDirectory, '.local-data');
const port = 33000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${port}/api/org`;
const teacherBase = `http://127.0.0.1:${port}/api/teacher-organisations`;
const teacherSecret = 'organisation-portal-test-teacher-secret';
let server, token, output = '';
let checks = 0;
function ok(condition, message) { assert.ok(condition, message); checks++; }
async function start() {
  server = spawn(process.execPath, ['organisation/tests/server.js'], { cwd: root, env: { ...process.env, PORT: String(port), ORG_PORTAL_DATA_DIR: store, JWT_SECRET_KEY: teacherSecret, ORG_JWT_SECRET: 'organisation-portal-test-org-secret',BANNER_RAZORPAY_KEY_ID: '', BANNER_RAZORPAY_KEY_SECRET: '', RAZORPAY_KEY_ID: '', RAZORPAY_KEY_SECRET: '', ORG_RAZORPAY_KEY_ID: '', ORG_RAZORPAY_KEY_SECRET: '' }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stdout.on('data', b => { output += b; }); server.stderr.on('data', b => { output += b; });
  for (let i = 0; i < 100; i++) { try { if ((await fetch(`${base}/health`)).ok) return; } catch {} if (server.exitCode !== null) throw Error(output); await new Promise(r => setTimeout(r, 100)); }
  throw Error('API did not start: ' + output);
}
async function stop() { if (server && server.exitCode === null && server.signalCode === null) { const exited = once(server, 'exit'); server.kill(); await exited; } }
async function api(endpoint, { method = 'GET', body, auth = token, status = 200 } = {}) {
  const headers = auth ? { Authorization: `Bearer ${auth}` } : {};
  if (body && !(body instanceof FormData)) headers['Content-Type'] = 'application/json';
  const response = await fetch(base + endpoint, { method, headers, body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined });
  assert.equal(response.status, status, `${method} ${endpoint}: ${await response.clone().text()}`); checks++;
  return response.headers.get('content-type')?.includes('application/json') ? response.json() : response.arrayBuffer();
}
async function teacherApi(endpoint, { method = 'GET', body, auth, status = 200 } = {}) {
  const headers = auth ? { Authorization: `Bearer ${auth}` } : {};
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch(teacherBase + endpoint, { method, headers, body: body ? JSON.stringify(body) : undefined });
  assert.equal(response.status, status, `${method} ${teacherBase + endpoint}: ${await response.clone().text()}`); checks++;
  return response.json();
}
try {
  await start();
  const credentials = { email: 'demo@growsmart.example', password: 'GrowSmart@123' };
  token = (await api('/auth/login', { method: 'POST', body: credentials, auth: null })).token;
  ok(Boolean(token), 'Demo login returns a token');
  await api('/organisations/1/workspace', { auth: null, status: 401 });
  let workspace = await api('/organisations/1/workspace');
  ok(workspace.profile_completion === 75, 'Seeded profile has three completed sections');
  await api('/organisations/1/publish', { method: 'POST', body: { publish: true }, status: 400 });
  await api('/organisations/1/go-live', { method: 'POST', body: {}, status: 400 });
  await api('/organisations/1', { method: 'PUT', body: { ...workspace.organisation, description: 'An updated demo academy description.' } });
  workspace = await api('/organisations/1/workspace');
  ok(workspace.organisation.description.includes('updated'), 'Organisation edits persist');
  await api('/organisations/1/location', { method: 'PUT', body: { ...workspace.location, latitude: 999 }, status: 400 });
  await api('/organisations/1/location', { method: 'PUT', body: workspace.location });
  await api('/organisations/1/contacts', { method: 'PUT', body: workspace.contacts });
  await api('/organisations/1/social', { method: 'PUT', body: { links: [{ platform: 'Other', url: 'javascript:alert(1)' }] }, status: 400 });
  await api('/organisations/1/social', { method: 'PUT', body: { links: [{ platform: 'Other', url: 'https://example.com/demo' }] } });
  const file = await readFile(path.join(root, 'organisation/tools/demo-campus.png'));
  const form = new FormData(); form.append('file', new Blob([file], { type: 'image/png' }), 'test-campus.png');
  workspace = await api('/organisations/1/media', { method: 'POST', body: form, status: 201 });
  const media = workspace.media[0];
  ok(workspace.profile_completion === 100, 'Image upload completes the profile');
  const image = await api(`/organisations/1/media/${media.id}/content`);
  ok(image.byteLength === file.byteLength, 'Authenticated media round trip');
  const bad = new FormData(); bad.append('file', new Blob(['<script/>'], { type: 'text/html' }), 'bad.html');
  await api('/organisations/1/media', { method: 'POST', body: bad, status: 400 });
  await api('/organisations/1/subscription', { method: 'POST', body: { plan_id: 99 }, status: 400 });
  await api('/organisations/1/subscription', { method: 'POST', body: { plan_id: 3 } });
  workspace = await api('/organisations/1/go-live', { method: 'POST', body: {} });
  ok(workspace.organisation.publication_status === 'pending_payment', 'Go Live is a preparation step before payment');
  await api('/public/organisations/1', { auth: null, status: 404 });
  // Simulated payments no longer exist; without Razorpay keys checkout refuses instead of faking success.
  // Real Razorpay order/verify/reconcile flows are covered by subscription-payment-test.mjs.
  await api('/organisations/1/payment/demo', { method: 'POST', body: { confirm_demo: true }, status: 404 });
  await api('/organisations/1/payment/order', { method: 'POST', body: {}, status: 503 });
  workspace = await api('/organisations/1/workspace');
  ok(workspace.subscription.status === 'pending_payment' && workspace.organisation.publication_status === 'pending_payment' && workspace.gateway.enabled === false, 'No payment, no activation');
  await api('/organisations/1/publish', { method: 'POST', body: { publish: true }, status: 400 });
  // Fixture: an already-paid active plan, written straight into the isolated test store.
  { const originalToken = token; await stop();
    const file = path.join(store, 'portal.json'); const data = JSON.parse(await readFile(file, 'utf8'));
    const ws = data.find(w => w.organisation?.id === 1); const end = new Date(Date.now() + 365 * 86400000).toISOString();
    ws.subscription = { ...ws.subscription, status: 'active', start_date: new Date().toISOString(), end_date: end }; ws.organisation.publication_status = 'live';
    await writeFile(file, JSON.stringify(data)); await start(); token = originalToken; }
  workspace = await api('/organisations/1/workspace');
  ok(workspace.subscription.status === 'active' && workspace.organisation.publication_status === 'live', 'Paid plan keeps the listing live');
  const originalExpiry = workspace.subscription.end_date;
  await api('/organisations/1/renewal', { method: 'POST', body: { plan_id: 999 }, status: 400 });
  workspace = await api('/organisations/1/renewal', { method: 'POST', body: { plan_id: 1 } });
  ok(workspace.subscription.status === 'active' && workspace.subscription.end_date === originalExpiry && workspace.checkout_plan.id === 1, 'Selecting renewal preserves paid access and uses the selected checkout plan');
  workspace = await api('/organisations/1/renewal', { method: 'DELETE' });
  ok(workspace.subscription.end_date === originalExpiry && workspace.subscription.status === 'active' && workspace.pending_subscription === null, 'Cancelling renewal preserves the current subscription');
  await api('/organisations/1/publish', { method: 'POST', body: { publish: true } });
  await api('/public/organisations/1', { auth: null });
  await api(`/public/organisations/1/media/${media.id}`, { auth: null });
  await api('/organisations/1/settings', { method: 'PUT', body: { show_phone: false, show_email: false } });
  const publicData = await api('/public/organisations/1', { auth: null });
  ok(publicData.contacts.email === null && publicData.contacts.phone === null && !JSON.stringify(publicData).includes('password_hash'), 'Public listing respects privacy');
  await api('/organisations/1/comments', { method: 'POST', body: { body: '  ' }, status: 400 });
  await api('/organisations/1/comments', { method: 'POST', body: { body: 'x'.repeat(2001) }, status: 400 });
  workspace = await api('/organisations/1/comments', { method: 'POST', body: { body: 'First private comment', author_name: 'Forged name' }, status: 201 });
  const firstComment = workspace.comments[0].id;
  ok(workspace.comments[0].author_name === 'Aarav Sharma', 'Comment attribution comes from the authenticated account');
  workspace = await api('/organisations/1/comments', { method: 'POST', body: { body: 'Keep this second comment' }, status: 201 });
  const keepComment = workspace.comments[0].id;
  await api(`/organisations/1/comments/${firstComment}`, { method: 'PUT', body: { body: 'Edited private comment' } });
  const comments = await api('/organisations/1/comments');
  ok(comments.some(c => c.id === firstComment && c.body === 'Edited private comment' && c.updated_at), 'Comments can be read and edited');
  workspace = await api(`/organisations/1/comments/${firstComment}`, { method: 'DELETE' });
  ok(workspace.comments.length === 1 && workspace.comments[0].id === keepComment, 'Deleting one comment preserves the others');
  await api(`/organisations/1/comments/${firstComment}`, { method: 'DELETE', status: 404 });
  ok(!JSON.stringify(await api('/public/organisations/1', { auth: null })).includes('Keep this second comment'), 'Private comments never appear publicly');
  const roleAttempt = await api('/auth/register', { method: 'POST', body: { name: 'Role Attempt', email: 'role-attempt@example.com', phone: '0000000033', password: 'RoleAttempt@123', role: 'teacher' }, auth: null, status: 201 });
  ok(roleAttempt.user.role === 'organisation_owner', 'Registration always creates organisation owner accounts');
  // ── Teacher ↔ organisation collaboration ──
  const teacherOne = jwt.sign({ userId: 901, email: 'Teacher.One@Example.com', role: 'teacher', name: 'Teacher One' }, teacherSecret);
  const teacherTwo = jwt.sign({ userId: 902, email: 'teacher.two@example.com', role: 'teacher', name: 'Teacher Two' }, teacherSecret);
  const student = jwt.sign({ userId: 903, email: 'student@example.com', role: 'student', name: 'Student' }, teacherSecret);
  await teacherApi('/organisations', { auth: null, status: 401 });
  await teacherApi('/organisations', { auth: student, status: 403 });
  await teacherApi('/organisations', { auth: token, status: 403 }); // organisation tokens are not teacher tokens
  const directory = await teacherApi('/organisations', { auth: teacherOne });
  ok(directory.organisations.some(o => o.id === 1 && o.link_status === null), 'Teachers see the organisation directory');
  const asked = await teacherApi('/organisations/1/request', { method: 'POST', auth: teacherOne, status: 201 });
  ok(asked.link.status === 'pending' && asked.link.initiated_by === 'teacher' && asked.link.teacher_email === 'teacher.one@example.com', 'Teacher request starts pending');
  ok((await teacherApi('/mine', { auth: teacherOne })).accepted.length === 0, 'Pending requests are not shown as collaborations');
  await teacherApi(`/links/${asked.link.id}/accept`, { method: 'POST', auth: teacherOne, status: 403 });
  let orgTeachers = await api('/organisations/1/teachers');
  ok(orgTeachers.links.length === 1 && orgTeachers.links[0].status === 'pending', 'Organisation sees the incoming request');
  await api(`/organisations/1/teachers/${asked.link.id}/accept`, { method: 'POST' });
  const teacherOneMine = await teacherApi('/mine', { auth: teacherOne });
  ok(teacherOneMine.accepted.length === 1 && teacherOneMine.accepted[0].organisation.id === 1, 'Accepted collaboration appears for the teacher');
  await teacherApi('/organisations/1/request', { method: 'POST', auth: teacherOne, status: 409 });
  const invited = await api('/organisations/1/teachers', { method: 'POST', body: { email: 'Teacher.Two@example.com' }, status: 201 });
  ok(invited.link.status === 'pending' && invited.link.initiated_by === 'organisation', 'Organisation invitation starts pending');
  await api(`/organisations/1/teachers/${invited.link.id}/accept`, { method: 'POST', status: 403 });
  await api('/organisations/1/teachers', { method: 'POST', body: { email: 'not-an-email' }, status: 400 });
  await teacherApi(`/links/${invited.link.id}/accept`, { method: 'POST', auth: teacherOne, status: 404 }); // not their invitation
  await teacherApi(`/links/${invited.link.id}/accept`, { method: 'POST', auth: teacherTwo });
  await api(`/organisations/1/teachers/${asked.link.id}`, { method: 'DELETE' });
  ok((await teacherApi('/mine', { auth: teacherOne })).accepted.length === 0, 'Removed teachers lose the collaboration');
  orgTeachers = await api('/organisations/1/teachers');
  ok(orgTeachers.links.length === 1 && orgTeachers.links[0].teacher_email === 'teacher.two@example.com' && orgTeachers.links[0].status === 'accepted', 'Organisation keeps its accepted teachers');
  const originalToken = token;
  await stop(); await start(); token = originalToken;
  workspace = await api('/organisations/1/workspace');
  ok(workspace.organisation.publication_status === 'live' && workspace.media.length === 1 && workspace.subscription.end_date === originalExpiry && workspace.comments.length === 1 && !('teacher_links' in workspace), 'Workspace, files, renewals, comments and sessions survive restart');
  ok((await teacherApi('/mine', { auth: teacherTwo })).accepted.some(l => l.organisation.id === 1), 'Teacher collaborations survive restart');
  const newUser = { name: 'Test Owner', email: 'test@example.com', phone: '0000000022', password: 'TestPassword@123', role: 'organisation_owner' };
  const account = await api('/auth/register', { method: 'POST', body: newUser, auth: null, status: 201 });
  ok(!('password_hash' in account.user), 'Registration never exposes password hash');
  ok((await api('/auth/register', { method: 'POST', body: newUser, auth: null, status: 409 })).code === 'EMAIL_EXISTS', 'Duplicate email is reported as an existing account');
  ok((await api('/auth/register', { method: 'POST', body: { ...newUser, email: 'other@example.com' }, auth: null, status: 409 })).code === 'PHONE_EXISTS', 'Duplicate phone is reported');
  let check = await api('/auth/check-account', { method: 'POST', body: { email: ' TEST@Example.com ' }, auth: null });
  ok(check.exists && check.emailExists && check.canSignIn, 'check-account finds an existing email (case-insensitive)');
  check = await api('/auth/check-account', { method: 'POST', body: { email: 'nobody@example.com', phone: '0000000099' }, auth: null });
  ok(!check.exists && !check.emailExists && !check.phoneExists, 'check-account reports unknown accounts');
  await api('/auth/check-account', { method: 'POST', body: {}, auth: null, status: 400 });
  ok((await api('/auth/login', { method: 'POST', body: { email: 'nobody@example.com', password: 'whatever123' }, auth: null, status: 404 })).code === 'ACCOUNT_NOT_FOUND', 'Login with an unknown email asks to sign up');
  ok((await api('/auth/login', { method: 'POST', body: { email: newUser.email, password: 'WrongPassword1' }, auth: null, status: 401 })).code === 'INVALID_PASSWORD', 'Login with a wrong password says so');
  ok(Boolean((await api('/auth/login', { method: 'POST', body: { ...newUser, email: 'Test@Example.COM' }, auth: null })).token), 'Login email is case-insensitive');
  const anotherToken = (await api('/auth/login', { method: 'POST', body: newUser, auth: null })).token;
  await api('/organisations/1/workspace', { auth: anotherToken, status: 403 });
  await api('/organisations/1/comments', { auth: anotherToken, status: 403 });
  await api(`/organisations/1/comments/${keepComment}`, { method: 'DELETE', auth: anotherToken, status: 403 });
  const anotherOrg = await api('/organisations', { method: 'POST', auth: anotherToken, body: { organisation_name: 'New Academy', description: 'A test organisation', category: 'coaching_institute', city: 'Pune' }, status: 201 });
  await api(`/organisations/${anotherOrg.id}/workspace`, { status: 403 });
  // Banner advertising: isolated global inventory shared across advertisers.
  const adBase = '/organisations/1/advertising';
  const rivalBase = `/organisations/${anotherOrg.id}/advertising`;
  const adDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(Date.now() + 86400000));
  let ads = await api(adBase);
  ok(ads.placements.length === 11 && ads.can_manage_rates, 'Advertising has distinct mobile, web and app positions and demo rate management');
  ok(ads.placements.filter(p => p.side === 'teacher').length === 2 && ads.placements.filter(p => p.side === 'student').length === 3, 'Teacher side has 2 app points and Student side has 3');
  await api(adBase, { auth: anotherToken, status: 403 });
  await api(rivalBase + '/rates', { method: 'PUT', auth: anotherToken, body: { rates: ads.placements }, status: 403 });
  const rates = ads.placements.map(p => ({ ...p, rate: p.id === 'mobile_home_top' ? 175 : p.rate }));
  ads = await api(adBase + '/rates', { method: 'PUT', body: { rates } });
  ok(ads.placements.find(p => p.id === 'mobile_home_top').rate === 175, 'Demo base rates are editable');
  await api(adBase + '/availability?placement_id=invalid&date=' + adDate + '&hour=10&duration=1', { status: 400 });
  await api(adBase + '/availability?placement_id=mobile_home_top&date=2026-99-99&hour=10&duration=1', { status: 400 });
  await api(adBase + '/availability?placement_id=mobile_home_top&date=2020-01-01&hour=10&duration=1', { status: 400 });
  const schedule = { placement_id: 'mobile_home_top', date: adDate, hour: 10, duration: 2 };
  const availabilityPath = '/availability?' + new URLSearchParams(schedule);
  let availability = await api(adBase + availabilityPath);
  const midnightQuote = await api(adBase + '/availability?' + new URLSearchParams({ ...schedule, hour: 23, duration: 3 }));
  ok(midnightQuote.slots.length === 3 && Date.parse(midnightQuote.slots[2].starts_at) - Date.parse(midnightQuote.slots[0].starts_at) === 7200000, 'Schedules can span midnight without duplicate or missing hourly slots');
  ok(availability.slots.length === 2 && availability.available && availability.rate === 175 && availability.total === 350 && availability.slots[0].starts_at.endsWith('04:30:00.000Z'), 'Hourly inventory uses India time and edited rates');
  const adPayload = { ...schedule, name: 'Owner banner booking', media_id: media.id, target_url: 'https://example.com/admissions', expected_total: 350 };
  await api(adBase + '/campaigns', { method: 'POST', body: { ...adPayload, target_url: 'javascript:alert(1)' }, status: 400 });
  await api(adBase + '/campaigns', { method: 'POST', body: { ...adPayload, expected_total: 300 }, status: 409 });
  ads = await api(adBase + '/campaigns', { method: 'POST', body: adPayload, status: 201 });
  const ownerCampaign = ads.campaigns.find(c => c.id === ads.created_id);
  ok(ownerCampaign.status === 'pending_payment' && ownerCampaign.total === 350 && ownerCampaign.hour_list.length === 2 && ownerCampaign.hold_seconds_left > 0, 'Booking holds its hours at the fixed price until payment');
  await api(adBase + '/rates', { method: 'PUT', body: { rates: ads.placements.map(p => p.id === 'mobile_home_top' ? { ...p, rate: 500 } : p) } });
  ok((await api(adBase)).campaigns.find(c => c.id === ownerCampaign.id).total === 350, 'Rate changes never reprice an existing booking');
  const copiedCreative = await api(adBase + `/campaigns/${ownerCampaign.id}/creative`);
  ok(copiedCreative.byteLength === file.byteLength, 'Booking snapshots its image independently from the media library');
  await api(rivalBase + `/campaigns/${ownerCampaign.id}/creative`, { auth: anotherToken, status: 404 });
  await api(adBase + '/campaigns', { method: 'POST', body: { ...adPayload, expected_total: 1000 }, status: 409 });
  const rivalUpload = new FormData(); rivalUpload.append('file', new Blob([file], { type: 'image/png' }), 'rival-banner.png');
  const rivalWorkspace = await api(`/organisations/${anotherOrg.id}/media`, { method: 'POST', auth: anotherToken, body: rivalUpload, status: 201 });
  availability = await api(rivalBase + availabilityPath, { auth: anotherToken });
  ok(!availability.available && availability.slots.every(s => !s.available && !s.mine && s.held_until) && !JSON.stringify(availability).includes('organisation_id'), 'Held hours are unavailable to others without revealing who holds them');
  const rivalPayload = { ...adPayload, name: 'Competing banner', media_id: rivalWorkspace.media[0].id, expected_total: 1000 };
  await api(rivalBase + '/campaigns', { method: 'POST', auth: anotherToken, body: rivalPayload, status: 409 });
  const rivalAds = await api(rivalBase + '/campaigns', { method: 'POST', auth: anotherToken, body: { ...rivalPayload, hour: 12 }, status: 201 });
  const rivalCampaign = rivalAds.campaigns.find(c => c.id === rivalAds.created_id);
  ads = await api(adBase);
  ok(ads.campaigns.every(c => c.organisation_id === 1), 'Bookings of other organisations stay private');
  const publicAd = await api('/public/advertising/active?placement_id=mobile_home_top', { auth: null });
  ok(publicAd.banner === null, 'Future bookings are not served before their start time');
  await api(`/public/advertising/creative/${ownerCampaign.id}`, { auth: null, status: 404 });
  // Different platform, same date/hour: no inventory conflict.
  const webSchedule = { placement_id: 'web_home_top', date: adDate, hour: 10, duration: 1 };
  const webQuote = await api(adBase + '/availability?' + new URLSearchParams(webSchedule));
  ok(webQuote.available, 'Web and mobile placements have independent inventory');
  const webAds = await api(adBase + '/campaigns', { method: 'POST', body: { ...adPayload, ...webSchedule, name: 'Web banner', audience: 'teacher', targeting: { state: 'Karnataka', city: 'Bengaluru', town: 'Whitefield', keywords: ['NEET', 'Maths'] }, expected_total: webQuote.total }, status: 201 });
  const targeted = webAds.campaigns.find(c => c.id === webAds.created_id);
  ok(targeted.audience === 'teacher' && targeted.targeting.keywords.includes('neet') && targeted.targeting.town === 'Whitefield', 'Audience and normalized keywords persist with a posted banner');
  await api(adBase + '/campaigns', { method: 'POST', body: { ...adPayload, targeting: { state: '', city: 'Bengaluru', town: '', keywords: [] } }, status: 400 });
  await api(adBase + '/campaigns', { method: 'POST', body: { ...adPayload, audience: 'invalid' }, status: 400 });
  for (const targeting of [
    { state: 'Karnataka', city: 'Bengaluru', town: '', keywords: ['maths'] },
    { state: 'Karnataka', city: 'Bengaluru', town: 'Whitefield', keywords: [] },
  ]) await api(adBase + '/campaigns', { method: 'POST', body: { ...adPayload, targeting }, status: 400 });
  await api(adBase + `/campaigns/${rivalCampaign.id}/cancel`, { method: 'POST', body: {}, status: 404 });
  const cancelledRival = (await api(rivalBase + `/campaigns/${rivalCampaign.id}/cancel`, { method: 'POST', auth: anotherToken, body: {} })).campaigns.find(c => c.id === rivalCampaign.id);
  ok(cancelledRival.status === 'cancelled' && (await api(rivalBase + '/availability?' + new URLSearchParams({ ...schedule, hour: 12 }), { auth: anotherToken })).available, 'Cancelling an unpaid booking releases its hours');
  // Isolated persisted fixture: both bookings are running now, and the web one has a verified payment.
  await stop();
  const adStoreFile = path.join(store, 'advertising.json');
  const adStore = JSON.parse(await readFile(adStoreFile, 'utf8'));
  for (const c of adStore.campaigns.filter(c => [ownerCampaign.id, targeted.id].includes(c.id))) { c.starts_at = new Date(Date.now() - 1000).toISOString(); c.ends_at = new Date(Date.now() + 3600000).toISOString(); c.hours = 1; }
  Object.assign(adStore.campaigns.find(c => c.id === targeted.id), { status: 'confirmed', order_id: 'order_fixture', payment_id: 'pay_fixture', paid_at: new Date().toISOString() });
  await writeFile(adStoreFile, JSON.stringify(adStore));
  await start();
  ads = await api(adBase);
  const persistedTarget = ads.campaigns.find(c => c.id === targeted.id);
  ok(persistedTarget.status === 'confirmed' && persistedTarget.showing_now && ads.campaigns.find(c => c.id === ownerCampaign.id).status === 'pending_payment', 'Bookings survive restart and paid bookings show during their hours');
  const activeAd = await api('/public/advertising/active?placement_id=mobile_home_top', { auth: null });
  ok(activeAd.banner === null, 'An unpaid booking is never served publicly');
  await api(`/public/advertising/creative/${ownerCampaign.id}`, { auth: null, status: 404 });
  const matchingAudience = await api('/public/advertising/active?placement_id=web_home_top&audience=teacher&state=karnataka&city=bengaluru&town=whitefield&keywords=neet', { auth: null });
  ok(matchingAudience.banner?.id === targeted.id && matchingAudience.banner.image_url.endsWith(`/public/advertising/creative/${targeted.id}`), 'Location and any selected keyword match without case sensitivity');
  ok((await api(`/public/advertising/creative/${targeted.id}`, { auth: null })).byteLength === file.byteLength, 'The paid banner image is served publicly while it is showing');
  for (const query of ['', '&state=Karnataka&city=Mysuru&town=Whitefield&keywords=neet', '&state=Karnataka&city=Bengaluru&town=Whitefield&keywords=music']) {
    const result = await api('/public/advertising/active?placement_id=web_home_top&audience=teacher' + query, { auth: null });
    ok(result.banner === null, 'Targeted banner stays hidden for missing or mismatched audience');
  }
  const wrongSide = await api('/public/advertising/active?placement_id=web_home_top&audience=student&state=karnataka&city=bengaluru&town=whitefield&keywords=neet', { auth: null });
  ok(wrongSide.banner === null, 'Teacher-only banner never appears on the student side');
  await api('/public/advertising/active?placement_id=web_home_top&audience=invalid', { auth: null, status: 400 });
  const bannerTariff = await api(adBase + `/campaigns/${targeted.id}/tariff`);
  ok(bannerTariff.total === targeted.total && bannerTariff.items.length === 1 && bannerTariff.campaign.status === 'confirmed', 'Checkout summary uses the booking total');
  ok(bannerTariff.gateway.enabled === false && !JSON.stringify(bannerTariff).includes('key_secret'), 'Missing gateway keys never create fake paid orders or expose secrets');
  await api(adBase + `/campaigns/${ownerCampaign.id}/order`, { method: 'POST', body: {}, status: 503 });
  await api(rivalBase + `/campaigns/${ownerCampaign.id}/tariff`, { auth: anotherToken, status: 404 });
  await api(adBase + `/campaigns/${ownerCampaign.id}/verify`, { method: 'POST', body: { razorpay_order_id: 'made-up', razorpay_payment_id: 'fake', razorpay_signature: 'fake' }, status: 404 });
  await api(adBase + `/campaigns/${targeted.id}/cancel`, { method: 'POST', body: {}, status: 409 });
  await api(adBase + `/campaigns/${ownerCampaign.id}/cancel`, { method: 'POST', body: {} });
  await api('/public/advertising/razorpay-webhook', { method: 'POST', auth: null, body: { event: 'payment.captured' }, status: 503 });
  await api('/organisations/1/publish', { method: 'POST', body: { publish: false } });
  await api('/public/organisations/1', { auth: null, status: 404 });
  workspace = await api(`/organisations/1/media/${media.id}`, { method: 'DELETE' });
  ok(workspace.media.length === 0 && workspace.profile_completion === 75, 'Deleting media updates completion');
  await api('/auth/logout', { method: 'POST' });
  await api('/organisations/1/workspace', { status: 401 });
  console.log(`PASS: ${checks} integration assertions (prepaid banner bookings and serving, Go Live, renewal, comments, uploads, privacy, ownership and persistence).`);
} finally { await stop(); await rm(testDirectory, { recursive: true, force: true }); }
