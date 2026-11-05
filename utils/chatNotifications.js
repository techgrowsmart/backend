// Saves a bell notification when a chat message arrives: for students when a
// teacher messages them (Teachers tab) or posts in one of their broadcast groups
// (Broadcast tab), and for teachers when a student messages them (Chats tab).
//
// Rows go into the existing `notifications` table, so they also show on the
// student's notifications page and survive the student being offline. The
// message text itself is never stored: only who sent it and where. Extra
// details for the navbar dropdown (teacher email, broadcast group, ...) are kept
// as JSON in the `metadata` column, and the same row is pushed live over the
// socket as `notification_new`.

const cassandra = require('cassandra-driver');
const client = require('../config/db');

const DEFAULT_AVATAR = 'https://cdn-icons-png.flaticon.com/512/3135/3135715.png';
const CHAT_NOTIFICATION_TYPES = ['teacher_message', 'student_message', 'broadcast_message'];

// A teacher often sends several chat messages in a row. One notification per
// burst is enough, so repeats for the same chat inside this window are skipped.
const MESSAGE_THROTTLE_MS = 60 * 1000;
const recentMessageNotifications = new Map();

// Older databases were created without the `metadata` column.
let metadataColumnPromise = null;
const ensureMetadataColumn = () => {
  if (!metadataColumnPromise) {
    metadataColumnPromise = client
      .execute('ALTER TABLE notifications ADD metadata text')
      .then(() => true)
      .catch((error) => {
        if (/conflicts with an existing column|already exist/i.test(error.message)) return true;
        console.warn('⚠️ chatNotifications: could not add metadata column:', error.message);
        metadataColumnPromise = null; // try again next time
        return false;
      });
  }
  return metadataColumnPromise;
};

const getUser = async (email) => {
  try {
    const result = await client.execute(
      'SELECT name, role, profileimage FROM users WHERE email = ? ALLOW FILTERING',
      [email],
      { prepare: true }
    );
    return result.rows && result.rows[0] ? result.rows[0] : null;
  } catch (error) {
    console.warn('⚠️ chatNotifications: user lookup failed:', error.message);
    return null;
  }
};

const joinParts = (...parts) =>
  parts
    .map((part) => (part == null ? '' : String(part).trim()))
    .filter((part) => part && part !== 'All Classes')
    .join(' - ');

// Insert one notification row and push it to the student's open tabs.
const saveAndPush = async ({ targetEmail, targetType, senderName, avatarUrl, message, metadata }) => {
  const id = cassandra.types.Uuid.random();
  const createdAt = new Date();
  const hasMetadata = await ensureMetadataColumn();

  if (hasMetadata) {
    await client.execute(
      `INSERT INTO notifications (id, sender_name, avatar_url, message, created_at, target_user_email, target_type, metadata)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, senderName, avatarUrl || DEFAULT_AVATAR, message, createdAt, targetEmail, targetType, JSON.stringify(metadata)],
      { prepare: true }
    );
  } else {
    await client.execute(
      `INSERT INTO notifications (id, sender_name, avatar_url, message, created_at, target_user_email, target_type)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [id, senderName, avatarUrl || DEFAULT_AVATAR, message, createdAt, targetEmail, targetType],
      { prepare: true }
    );
  }

  try {
    const { getIO } = require('../socket');
    const io = getIO();
    if (io) {
      io.to(`user:${targetEmail}`).emit('notification_new', {
        id: id.toString(),
        sender_name: senderName,
        avatar_url: avatarUrl || DEFAULT_AVATAR,
        message,
        created_at: createdAt.toISOString(),
        target_type: targetType,
        is_read: false,
        metadata,
      });
    }
  } catch (error) {
    // Socket not ready; the student still sees it on the next fetch.
  }
};

/**
 * One-to-one chat message.
 *  - teacher -> student: `teacher_message` for the student (Teachers tab)
 *  - student -> teacher: `student_message` for the teacher (Chats tab)
 * Anything else (same role, unknown users) is ignored.
 */
async function notifyChatMessage({ senderEmail, recipientEmail, senderName, subject, className, boardOrUniversity, contactTitle }) {
  try {
    if (!senderEmail || !recipientEmail || senderEmail === recipientEmail) return;

    const throttleKey = `${senderEmail}|${recipientEmail}|${contactTitle || subject || ''}|${className || ''}`;
    const last = recentMessageNotifications.get(throttleKey);
    if (last && Date.now() - last < MESSAGE_THROTTLE_MS) return;

    const [sender, recipient] = await Promise.all([getUser(senderEmail), getUser(recipientEmail)]);
    if (!sender || !recipient) return;

    let targetType;
    if (sender.role === 'teacher' && recipient.role === 'student') targetType = 'teacher_message';
    else if (sender.role === 'student' && recipient.role === 'teacher') targetType = 'student_message';
    else return;

    recentMessageNotifications.set(throttleKey, Date.now());
    if (recentMessageNotifications.size > 5000) recentMessageNotifications.clear();

    const name = sender.name || senderName || senderEmail.split('@')[0];
    const source = contactTitle || joinParts(subject, className, boardOrUniversity);
    const common = {
      kind: 'chat',
      source: source || 'Direct message',
      subject: subject || null,
      className: className || null,
      boardOrUniversity: boardOrUniversity || null,
      contactTitle: contactTitle || null,
    };
    const metadata = targetType === 'teacher_message'
      ? { ...common, teacherName: name, teacherEmail: senderEmail }
      : { ...common, studentName: name, studentEmail: senderEmail };

    await saveAndPush({
      targetEmail: recipientEmail,
      targetType,
      senderName: name,
      avatarUrl: sender.profileimage,
      message: source ? `${name} sent you a message (${source})` : `${name} sent you a message`,
      metadata,
    });
  } catch (error) {
    console.warn('⚠️ chatNotifications: chat message notification failed:', error.message);
  }
}

// Older name, kept so existing callers keep working.
const notifyTeacherMessage = notifyChatMessage;

/**
 * Broadcast post from a teacher to every subscribed student (Broadcast tab).
 */
async function notifyBroadcast({ teacherEmail, teacherName, subject, className, boardOrUniversity, groupId, studentEmails }) {
  try {
    const recipients = Array.from(new Set((studentEmails || []).filter(Boolean)));
    if (!teacherEmail || recipients.length === 0) return;

    const teacher = await getUser(teacherEmail);
    const name = (teacher && teacher.name) || teacherName || teacherEmail.split('@')[0];
    const source = joinParts(subject, className) || 'Broadcast';
    const metadata = {
      kind: 'broadcast',
      teacherName: name,
      teacherEmail,
      source,
      groupId: groupId || null,
      subject: subject || null,
      className: className || null,
      boardOrUniversity: boardOrUniversity || null,
    };

    await Promise.all(recipients.map((email) =>
      saveAndPush({
        targetEmail: email,
        targetType: 'broadcast_message',
        senderName: name,
        avatarUrl: teacher && teacher.profileimage,
        message: `${name} sent a message in the ${source} broadcast`,
        metadata,
      }).catch((error) => {
        console.warn(`⚠️ chatNotifications: broadcast notification failed for ${email}:`, error.message);
      })
    ));
  } catch (error) {
    console.warn('⚠️ chatNotifications: broadcast notification failed:', error.message);
  }
}

module.exports = { notifyChatMessage, notifyTeacherMessage, notifyBroadcast, ensureMetadataColumn, CHAT_NOTIFICATION_TYPES };
