const client = require("../config/db");

// Students & teachers with their signup date and state.
// Role comes from `users.role`, falling back to profile tables when it is missing.
// Students get state from `student.state`, teachers from `tutors.state` (teachers1 has no state column).
// Shared by the admin Executive Overview and the tutor dashboard's Enrollment Growth chart,
// so both always show the same student numbers.
// Result is cached in memory to avoid repeated full-table scans.
const USER_ANALYTICS_TTL_MS = 5 * 60 * 1000;
const cache = { data: null, expiresAt: 0, pending: null };

const normEmail = (e) => (e || "").trim().toLowerCase();
const normState = (s) => (s && s.trim() ? s.trim() : null);
const normRole = (r) => {
    const v = (r || "").trim().toLowerCase();
    if (v === "student") return "student";
    if (v === "teacher" || v === "tutor") return "teacher";
    return null;
};

const fetchAll = async (query) => {
    const rows = [];
    let pageState;
    do {
        const result = await client.execute(query, [], { prepare: true, fetchSize: 1000, pageState });
        rows.push(...result.rows);
        pageState = result.pageState;
    } while (pageState);
    return rows;
};

const buildUserAnalytics = async () => {
    const [userRows, studentRows, tutorRows, teacherRows] = await Promise.all([
        fetchAll("SELECT email, role, created_at FROM users"),
        fetchAll("SELECT email, state FROM student"),
        fetchAll("SELECT email, state FROM tutors"),
        fetchAll("SELECT email FROM teachers1"),
    ]);

    const studentState = new Map();
    studentRows.forEach(r => studentState.set(normEmail(r.email), normState(r.state)));
    const tutorState = new Map();
    tutorRows.forEach(r => {
        const email = normEmail(r.email);
        const st = normState(r.state);
        if (st || !tutorState.has(email)) tutorState.set(email, st);
    });
    const teacherProfiles = new Set(teacherRows.map(r => normEmail(r.email)));

    const users = [];
    const counts = { student: 0, teacher: 0 };
    userRows.forEach(row => {
        const email = normEmail(row.email);
        let role = normRole(row.role);
        if (!role && !row.role) {
            // Role not saved on the users row - infer it from the profile tables
            if (studentState.has(email)) role = "student";
            else if (teacherProfiles.has(email) || tutorState.has(email)) role = "teacher";
        }
        if (!role) return; // admins and incomplete signups are not part of the analytics

        counts[role] += 1;
        users.push({
            role,
            created_at: row.created_at ? row.created_at.toISOString() : null,
            state: (role === "student" ? studentState.get(email) : tutorState.get(email)) || null,
        });
    });

    return {
        users,
        totals: { users: users.length, students: counts.student, teachers: counts.teacher },
        generated_at: new Date().toISOString(),
    };
};

const getUserAnalytics = async ({ refresh = false } = {}) => {
    if (refresh || !cache.data || Date.now() >= cache.expiresAt) {
        // Share one in-flight build between concurrent requests
        if (!cache.pending) {
            cache.pending = buildUserAnalytics()
                .then(data => {
                    cache.data = data;
                    cache.expiresAt = Date.now() + USER_ANALYTICS_TTL_MS;
                    return data;
                })
                .finally(() => { cache.pending = null; });
        }
        await cache.pending;
    }
    return cache.data;
};

module.exports = { getUserAnalytics };
