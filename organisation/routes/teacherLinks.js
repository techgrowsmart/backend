const express = require('express');
const crypto = require('crypto');

// Teacher ↔ organisation collaboration.
//
// Either side can start a link:
//   • a teacher requests to join an organisation (from the teacher app Settings), or
//   • an organisation adds a teacher (from the portal's Teachers page).
// The link stays 'pending' until the OTHER side accepts it. Only 'accepted' links are
// shown on profiles. A teacher can be linked to any number of organisations and an
// organisation to any number of teachers. If both sides ask for the same link, it is
// accepted straight away.
//
// Two routers are returned:
//   orgRouter      mounted at /api/org/organisations/:id/teachers (organisation token,
//                  workspace already loaded into res.locals.workspace)
//   teacherRouter  mounted at /api/teacher-organisations (main GrowSmart teacher token)

const PENDING = 'pending', ACCEPTED = 'accepted', DECLINED = 'declined';

function fail(message, status = 400) { throw Object.assign(new Error(message), { status }); }
const normaliseEmail = value => (typeof value === 'string' ? value.trim().toLowerCase() : '');
const validEmail = value => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
const linkId = (organisationId, email) => crypto.createHash('sha256').update(`${Number(organisationId)}:${email}`).digest('hex').slice(0, 32);

// Reads teacher profiles from the main GrowSmart database. In file-fallback mode (local
// tests) there is no main database, so lookups return null and search returns nothing.
function createTeacherDirectory() {
  const disabled = process.env.ORG_STORE_FALLBACK === 'true' || process.env.NODE_ENV === 'test';
  let client = null;
  const db = () => { if (!client) client = require('../../config/db'); return client; };
  let cache = { at: 0, rows: [] };
  const toTeacher = r => ({ email: normaliseEmail(r.email), name: r.name || '', profile_pic: r.profilepic || '', city: r.city || '', state: r.statename || '' });

  return {
    async lookup(email) {
      if (disabled) return null;
      try {
        const { rows } = await db().execute('SELECT email, name, profilepic, city, statename FROM teachers1 WHERE email = ?', [email], { prepare: true });
        if (rows[0]) return toTeacher(rows[0]);
        const users = await db().execute('SELECT email, name, role, profileimage FROM users WHERE email = ?', [email], { prepare: true });
        const u = users.rows[0];
        if (u && u.role === 'teacher') return { email, name: u.name || '', profile_pic: u.profileimage || '', city: '', state: '' };
        return null;
      } catch (error) {
        console.error('Teacher lookup failed:', error.message);
        return null;
      }
    },
    async search(query, limit = 25) {
      if (disabled) return [];
      // teachers1 is small enough to scan; cache it briefly so typing in the search box stays fast.
      if (Date.now() - cache.at > 2 * 60 * 1000) {
        const rows = [];
        let pageState;
        do {
          const result = await db().execute('SELECT email, name, profilepic, city, statename FROM teachers1', [], { prepare: true, fetchSize: 1000, pageState });
          rows.push(...result.rows.map(toTeacher));
          pageState = result.pageState;
        } while (pageState && rows.length < 50000);
        cache = { at: Date.now(), rows: rows.filter(t => t.email) };
      }
      const q = query.trim().toLowerCase();
      const matches = q
        ? cache.rows.filter(t => t.name.toLowerCase().includes(q) || t.email.includes(q) || t.city.toLowerCase().includes(q))
        : cache.rows;
      return matches.slice(0, limit);
    },
  };
}

function createTeacherLinks({ store, basePath, record, teacherDirectory = createTeacherDirectory() }) {
  const links = store.teacherLinks;
  const workspaces = store.workspaces;

  const orgSummary = w => {
    const o = w.organisation;
    const photo = o.publication_status === 'live' ? (w.media || []).find(m => m.mime_type?.startsWith('image/')) : null;
    return {
      id: o.id,
      organisation_name: o.organisation_name,
      category: o.category,
      city: w.location?.city || o.city || '',
      state: w.location?.state || o.state || '',
      publication_status: o.publication_status,
      photo_url: photo ? `${basePath}/public/organisations/${o.id}/media/${photo.id}` : null,
    };
  };

  const publicLink = l => ({
    id: l.id, organisation_id: l.organisation_id, teacher_email: l.teacher_email, teacher_name: l.teacher_name,
    teacher_profile_pic: l.teacher_profile_pic, teacher_city: l.teacher_city, teacher_state: l.teacher_state,
    status: l.status, initiated_by: l.initiated_by, created_at: l.created_at, updated_at: l.updated_at, responded_at: l.responded_at || null,
  });

  // Create (or move forward) the link between one organisation and one teacher.
  // `by` is 'teacher' or 'organisation'.
  async function requestLink(by, w, teacher) {
    const id = linkId(w.organisation.id, teacher.email);
    const now = new Date().toISOString();
    const existing = await links.findById(id);
    if (existing?.status === ACCEPTED) fail(by === 'teacher' ? 'You already collaborate with this organisation.' : 'This teacher is already part of your organisation.', 409);
    if (existing?.status === PENDING && existing.initiated_by === by) return existing; // already asked; nothing to do
    const link = {
      ...(existing || { created_at: now }),
      id, organisation_id: Number(w.organisation.id), teacher_email: teacher.email,
      teacher_name: teacher.name || existing?.teacher_name || teacher.email.split('@')[0],
      teacher_profile_pic: teacher.profile_pic || existing?.teacher_profile_pic || '',
      teacher_city: teacher.city || existing?.teacher_city || '', teacher_state: teacher.state || existing?.teacher_state || '',
      updated_at: now,
    };
    if (existing?.status === PENDING) {
      // The other side already asked for this link, so asking back is agreeing to it.
      Object.assign(link, { status: ACCEPTED, responded_at: now });
    } else {
      Object.assign(link, { status: PENDING, initiated_by: by, created_at: existing ? now : link.created_at, responded_at: null });
    }
    await links.save(link);
    const name = link.teacher_name;
    if (link.status === ACCEPTED) await record(w, `${name} is now collaborating with ${w.organisation.organisation_name}`);
    else if (by === 'teacher') await record(w, `${name} asked to join ${w.organisation.organisation_name}`);
    else await record(w, `Invitation sent to ${name}`);
    return link;
  }

  // The side that did NOT start a pending link accepts or declines it.
  async function respond(by, link, accept, w) {
    if (link.status !== PENDING) fail(link.status === ACCEPTED ? 'This collaboration is already active.' : 'This request is no longer pending.', 409);
    if (link.initiated_by === by) fail('Waiting for the other side to respond to this request.', 403);
    const now = new Date().toISOString();
    Object.assign(link, { status: accept ? ACCEPTED : DECLINED, responded_at: now, updated_at: now });
    await links.save(link);
    if (w) await record(w, accept ? `${link.teacher_name} is now collaborating with ${w.organisation.organisation_name}` : `${by === 'organisation' ? 'Request from' : 'Invitation to'} ${link.teacher_name} was declined`);
    return link;
  }

  const wrap = handler => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
  // eslint-disable-next-line no-unused-vars
  const errors = (error, _req, res, _next) => {
    if (!error.status) console.error('Teacher collaboration error:', error);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Something went wrong. Please try again.' });
  };

  // ── Organisation side ───────────────────────────────────────────────────────
  const orgRouter = express.Router();

  orgRouter.get('/', wrap(async (_req, res) => {
    const w = res.locals.workspace;
    const all = await links.findByOrganisation(w.organisation.id);
    res.json({ links: all.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at))).map(publicLink) });
  }));

  orgRouter.get('/search', wrap(async (req, res) => {
    const w = res.locals.workspace;
    const q = typeof req.query.q === 'string' ? req.query.q.slice(0, 100) : '';
    const [found, existing] = await Promise.all([teacherDirectory.search(q), links.findByOrganisation(w.organisation.id)]);
    const byEmail = new Map(existing.map(l => [l.teacher_email, l]));
    res.json({
      teachers: found.map(t => {
        const l = byEmail.get(t.email);
        return { ...t, link_id: l?.id || null, link_status: l?.status || null, initiated_by: l?.initiated_by || null };
      }),
    });
  }));

  orgRouter.post('/', wrap(async (req, res) => {
    const w = res.locals.workspace;
    const email = normaliseEmail(req.body?.email);
    if (!validEmail(email)) fail('Enter the teacher’s GrowSmart email address.');
    const teacher = await teacherDirectory.lookup(email);
    // Without the main database (local fallback) we cannot verify the account, so accept the email as given.
    const fallback = process.env.ORG_STORE_FALLBACK === 'true' || process.env.NODE_ENV === 'test';
    if (!teacher && !fallback) fail('No GrowSmart teacher account uses this email address.', 404);
    const link = await requestLink('organisation', w, teacher || { email, name: text(req.body?.name) });
    res.status(201).json({ link: publicLink(link) });
  }));

  const orgLink = async (req, res) => {
    const link = await links.findById(req.params.linkId);
    if (!link || link.organisation_id !== Number(res.locals.workspace.organisation.id)) fail('Teacher request not found.', 404);
    return link;
  };

  orgRouter.post('/:linkId/accept', wrap(async (req, res) => {
    const link = await respond('organisation', await orgLink(req, res), true, res.locals.workspace);
    res.json({ link: publicLink(link) });
  }));

  orgRouter.post('/:linkId/decline', wrap(async (req, res) => {
    const link = await respond('organisation', await orgLink(req, res), false, res.locals.workspace);
    res.json({ link: publicLink(link) });
  }));

  orgRouter.delete('/:linkId', wrap(async (req, res) => {
    const link = await orgLink(req, res);
    await links.delete(link.id);
    const w = res.locals.workspace;
    await record(w, link.status === ACCEPTED ? `${link.teacher_name} was removed from ${w.organisation.organisation_name}` : `Request for ${link.teacher_name} was withdrawn`);
    res.json({ removed: link.id });
  }));

  orgRouter.use(errors);

  // ── Teacher side (main GrowSmart token; req.user = { email, role, name, ... }) ──
  const teacherRouter = express.Router();
  teacherRouter.use(express.json({ limit: '100kb' }));

  // Any logged-in user (e.g. a student on a teacher's profile) can see the organisations a
  // teacher collaborates with. Only accepted links, and only public organisation details.
  teacherRouter.get('/of/:email', wrap(async (req, res) => {
    const email = normaliseEmail(req.params.email);
    if (!validEmail(email)) fail('Invalid teacher email.');
    const accepted = (await links.findByTeacher(email)).filter(l => l.status === ACCEPTED);
    const organisations = (await Promise.all(accepted.map(async l => {
      const w = await workspaces.findById(l.organisation_id);
      return w ? orgSummary(w) : null;
    }))).filter(Boolean).sort((a, b) => a.organisation_name.localeCompare(b.organisation_name));
    res.json({ organisations });
  }));

  // Everything below is for the teacher's own account only.
  teacherRouter.use((req, res, next) => {
    if (req.user?.role !== 'teacher') return res.status(403).json({ error: 'Only teacher accounts can collaborate with organisations.' });
    req.teacherEmail = normaliseEmail(req.user.email);
    if (!req.teacherEmail) return res.status(401).json({ error: 'Please log in again.' });
    next();
  });

  const teacherProfile = async req => (await teacherDirectory.lookup(String(req.user.email).trim())) ||{ email: req.teacherEmail, name: req.user.name || '', profile_pic: '', city: '', state: '' };
  const withOrganisation = async l => {
    const w = await workspaces.findById(l.organisation_id);
    return w ? { ...publicLink(l), organisation: orgSummary(w) } : null;
  };

  // Every registered organisation, with this teacher's link status for each.
  teacherRouter.get('/organisations', wrap(async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase().slice(0, 100) : '';
    const [all, mine] = await Promise.all([workspaces.findAll(), links.findByTeacher(req.teacherEmail)]);
    const byOrg = new Map(mine.map(l => [l.organisation_id, l]));
    const list = all
      .filter(w => w.organisation?.organisation_name)
      .map(w => {
        const l = byOrg.get(Number(w.organisation.id));
        return { ...orgSummary(w), link_id: l?.id || null, link_status: l?.status || null, initiated_by: l?.initiated_by || null };
      })
      .filter(o => !q || [o.organisation_name, o.city, o.state, o.category].some(v => String(v || '').toLowerCase().includes(q)))
      .sort((a, b) => (a.publication_status === 'live' ? 0 : 1) - (b.publication_status === 'live' ? 0 : 1) || a.organisation_name.localeCompare(b.organisation_name));
    res.json({ organisations: list });
  }));

  // This teacher's links (all statuses) with organisation details.
  teacherRouter.get('/mine', wrap(async (req, res) => {
    const mine = await links.findByTeacher(req.teacherEmail);
    const detailed = (await Promise.all(mine.map(withOrganisation))).filter(Boolean)
      .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
    res.json({ links: detailed, accepted: detailed.filter(l => l.status === ACCEPTED) });
  }));

  teacherRouter.post('/organisations/:orgId/request', wrap(async (req, res) => {
    const w = await workspaces.findById(Number(req.params.orgId));
    if (!w) fail('Organisation not found.', 404);
    const link = await requestLink('teacher', w, await teacherProfile(req));
    res.status(201).json({ link: await withOrganisation(link) });
  }));

  const teacherLink = async req => {
    const link = await links.findById(req.params.linkId);
    if (!link || link.teacher_email !== req.teacherEmail) fail('Request not found.', 404);
    return link;
  };

  teacherRouter.post('/links/:linkId/accept', wrap(async (req, res) => {
    const link = await teacherLink(req);
    const w = await workspaces.findById(link.organisation_id);
    if (!w) fail('Organisation not found.', 404);
    await respond('teacher', link, true, w);
    res.json({ link: await withOrganisation(link) });
  }));

  teacherRouter.post('/links/:linkId/decline', wrap(async (req, res) => {
    const link = await teacherLink(req);
    const w = await workspaces.findById(link.organisation_id);
    await respond('teacher', link, false, w);
    res.json({ link: w ? await withOrganisation(link) : publicLink(link) });
  }));

  // Cancel a pending request, or leave an organisation.
  teacherRouter.delete('/links/:linkId', wrap(async (req, res) => {
    const link = await teacherLink(req);
    await links.delete(link.id);
    const w = await workspaces.findById(link.organisation_id);
    if (w) await record(w, link.status === ACCEPTED ? `${link.teacher_name} left ${w.organisation.organisation_name}` : `${link.teacher_name} withdrew their request`);
    res.json({ removed: link.id });
  }));

  teacherRouter.use(errors);

  return { orgRouter, teacherRouter };
}

function text(value, max = 200) { return typeof value === 'string' ? value.trim().slice(0, max) : ''; }

module.exports = { createTeacherLinks, createTeacherDirectory };
