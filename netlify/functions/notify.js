/**
 * Wedbook - Netlify Function: notify
 * ---------------------------------------------------------------
 * Server-authoritative cross-user notifications (P4 - NOTIFICATION ABUSE).
 *
 * Why this exists:
 *   Client code could create notification docs with an arbitrary recipientId,
 *   title, message and type - enabling spam and impersonation (fake "Payment
 *   Approved", admin-looking messages, phishing). This function is the trusted
 *   creator for the app's remaining cross-user notification triggers: the
 *   caller is authorized against the referenced entity, and BOTH the recipient
 *   and the message text are derived SERVER-SIDE from Firestore (never from the
 *   request body). Deterministic notification doc ids make each event fire at
 *   most once, so replays / rapid clicks cannot spam the recipient.
 *
 * REQUEST : POST /.netlify/functions/notify
 *   Headers: Authorization: Bearer <Firebase ID token>
 *   Body   : { "op": "booking_confirmed", bookingId }
 *          | { "op": "review_created",   reviewId }
 * RESPONSE: { ok: true } | { error: "..." }
 *
 * Required server env var (Netlify UI, never shipped to client):
 *   FIREBASE_SERVICE_ACCOUNT = the service-account JSON (as a string)
 */

const admin = require('firebase-admin');

if (!admin.apps.length) {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (raw) { admin.initializeApp({ credential: admin.credential.cert(JSON.parse(raw)) }); }
}

const db = admin.firestore();
const FieldValue = admin.firestore.FieldValue;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store'
};

function resp(code, obj) { return { statusCode: code, headers: CORS, body: JSON.stringify(obj) }; }
function fail(status, message) { const e = new Error(message); e.status = status; return e; }

const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

// Idempotent notification write: a fixed doc id per event means a replay
// overwrites the same doc instead of spamming a second copy.
function putNotification(id, n) {
  return db.collection('notifications').doc(id).set(Object.assign(
    { isRead: false, createdAt: FieldValue.serverTimestamp() }, n
  ));
}

// Artist accepted a pending booking -> tell the customer. Authorized only for
// the booking's artist, and only once the booking is actually confirmed.
async function bookingConfirmed(uid, bookingId) {
  const bSnap = await db.collection('bookings').doc(bookingId).get();
  if (!bSnap.exists) { throw fail(404, 'Booking not found.'); }
  const b = bSnap.data();
  if (b.artistId !== uid) { throw fail(403, 'Not your booking.'); }
  if (b.status !== 'confirmed') { throw fail(409, 'Booking is not confirmed.'); }

  await putNotification('bnote_confirmed_' + bookingId, {
    recipientId: b.userId,
    recipientType: 'user',
    title: 'Booking Confirmed',
    message: (b.artistName || 'The artist') + ' confirmed your booking ' + b.bookingCode +
      ' for "' + (b.serviceTitle || 'a service') + '". Contact and location details are now unlocked.',
    type: 'booking',
    referenceId: bookingId
  });
  return resp(200, { ok: true });
}

// Customer left a review -> tell the artist. Authorized only for the review's
// author; rating / names / service come from the stored review, not the client.
async function reviewCreated(uid, reviewId) {
  const rSnap = await db.collection('reviews').doc(reviewId).get();
  if (!rSnap.exists) { throw fail(404, 'Review not found.'); }
  const r = rSnap.data();
  if (r.userId !== uid) { throw fail(403, 'Not your review.'); }
  if (!r.artistId) { throw fail(409, 'Review has no artist.'); }

  const rating = Math.max(1, Math.min(5, Math.round(Number(r.rating) || 0)));
  await putNotification('bnote_review_' + reviewId, {
    recipientId: r.artistId,
    recipientType: 'artist',
    title: 'New Review Received',
    message: (r.userName || 'A customer') + ' rated "' + (r.serviceTitle || 'your service') + '" ' +
      rating + ' star' + (rating > 1 ? 's' : '') + '.',
    type: 'system',
    referenceId: reviewId
  });
  return resp(200, { ok: true });
}

exports.handler = async function (event) {
  if (event.httpMethod === 'OPTIONS') { return { statusCode: 204, headers: CORS, body: '' }; }
  if (event.httpMethod !== 'POST') { return resp(405, { error: 'Method not allowed. Use POST.' }); }

  if (!admin.apps.length) {
    return resp(500, { error: 'FIREBASE_SERVICE_ACCOUNT is not configured on the server.' });
  }

  const authz = event.headers.authorization || event.headers.Authorization || '';
  const m = /^Bearer\s+(.+)$/.exec(authz);
  if (!m) { return resp(401, { error: 'Missing bearer token.' }); }

  let uid;
  try {
    const decoded = await admin.auth().verifyIdToken(m[1]);
    uid = decoded.uid;
  } catch (e) {
    return resp(401, { error: 'Invalid or expired token.' });
  }

  let body;
  try { body = JSON.parse(event.body || '{}'); } catch (e) { return resp(400, { error: 'Malformed JSON body.' }); }

  try {
    switch (body.op) {
      case 'booking_confirmed': {
        const bookingId = typeof body.bookingId === 'string' ? body.bookingId.trim() : '';
        if (!ID_RE.test(bookingId)) { return resp(400, { error: 'Invalid bookingId.' }); }
        return await bookingConfirmed(uid, bookingId);
      }
      case 'review_created': {
        const reviewId = typeof body.reviewId === 'string' ? body.reviewId.trim() : '';
        if (!ID_RE.test(reviewId)) { return resp(400, { error: 'Invalid reviewId.' }); }
        return await reviewCreated(uid, reviewId);
      }
      default:
        return resp(400, { error: 'Unknown op.' });
    }
  } catch (e) {
    const code = (e && e.status) ? e.status : 400;
    return resp(code, { error: (e && e.message) ? e.message : 'Notification failed.' });
  }
};
