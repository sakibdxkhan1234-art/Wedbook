/**
 * Wedbook - Netlify Function: booking
 * ---------------------------------------------------------------
 * Server-authoritative booking creation (P2 - BOOKING FEE CHARGE).
 *
 * Why this exists:
 *   The platform fee for a booking must actually be charged and must NOT be
 *   forgeable by the client. This function verifies the caller's Firebase ID
 *   token, reads the LIVE platform fee, re-validates slot/date availability
 *   server-side (prevents double booking), and in ONE atomic Firestore
 *   transaction: debits the user's wallet, writes the walletTransactions
 *   ledger entry, creates the booking, and notifies the artist. No client
 *   financial value (fee / balance) is trusted.
 *
 * REQUEST : POST /.netlify/functions/booking
 *   Headers: Authorization: Bearer <Firebase ID token>
 *   Body   : { serviceId, bookingDate: "YYYY-MM-DD", timeSlot, requestId }
 * RESPONSE: { ok: true, bookingId } | { error: "..." }
 *
 * Idempotency:
 *   The client supplies a requestId; the booking doc id == requestId. A replay
 *   with the same requestId finds the existing booking (owned by the same uid)
 *   and returns it WITHOUT charging again.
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


const SLOT_IDS = ['morning', 'afternoon', 'evening', 'night'];
const CODE_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const REQID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function makeCode() {
  let c = '';
  for (let i = 0; i < 6; i++) { c += CODE_CHARS.charAt(Math.floor(Math.random() * CODE_CHARS.length)); }
  return c;
}

// True if the ISO date is before yesterday (UTC) - tolerates client/server TZ skew.
function isPastDate(iso) {
  const t = new Date();
  t.setUTCDate(t.getUTCDate() - 1);
  const floor = t.toISOString().slice(0, 10);
  return iso < floor;
}

// Best-effort unique 6-char code (uses the existing bookingCode index). Runs
// OUTSIDE the transaction; collision odds across 36^6 are negligible.
async function uniqueCode() {
  for (let i = 0; i < 5; i++) {
    const code = makeCode();
    const q = await db.collection('bookings').where('bookingCode', '==', code).limit(1).get();
    if (q.empty) { return code; }
  }
  return makeCode();
}

async function createBooking(uid, body) {
  const serviceId = typeof body.serviceId === 'string' ? body.serviceId.trim() : '';
  const bookingDate = typeof body.bookingDate === 'string' ? body.bookingDate.trim() : '';
  const timeSlot = typeof body.timeSlot === 'string' ? body.timeSlot.trim() : '';
  const requestId = typeof body.requestId === 'string' ? body.requestId.trim() : '';

  if (!serviceId) { throw fail(400, 'serviceId is required.'); }
  if (!DATE_RE.test(bookingDate)) { throw fail(400, 'Invalid bookingDate.'); }
  if (SLOT_IDS.indexOf(timeSlot) === -1) { throw fail(400, 'Invalid timeSlot.'); }
  if (!REQID_RE.test(requestId)) { throw fail(400, 'Invalid requestId.'); }
  if (isPastDate(bookingDate)) { throw fail(400, 'Cannot book a past date.'); }

  // ---- authoritative reads (outside the transaction) ----
  const svcSnap = await db.collection('services').doc(serviceId).get();
  if (!svcSnap.exists || svcSnap.data().isActive === false) { throw fail(404, 'This service is not available right now.'); }
  const svc = svcSnap.data();
  const artistId = svc.artistId;
  if (!artistId) { throw fail(409, 'Service has no artist.'); }

  const artSnap = await db.collection('artists').doc(artistId).get();
  if (!artSnap.exists) { throw fail(404, 'Artist not found.'); }
  const art = artSnap.data();
  if (art.isBlocked === true) { throw fail(403, 'This artist is not accepting bookings.'); }

  const setSnap = await db.collection('settings').doc('platform').get();
  const fee = Number((setSnap.exists ? setSnap.data().platformFee : 0) || 0);
  if (!(isFinite(fee) && fee >= 0)) { throw fail(500, 'Platform fee is misconfigured.'); }

  const avSnap = await db.collection('artists').doc(artistId).collection('availability').doc(bookingDate).get();
  if (avSnap.exists && avSnap.data().isUnavailable === true) { throw fail(409, 'The artist is unavailable on this date.'); }

  const bookingCode = await uniqueCode();
  return await runCreate(uid, { svc, serviceId, art, artistId, fee, bookingDate, timeSlot, requestId, bookingCode });
}

async function runCreate(uid, ctx) {
  const bookingRef = db.collection('bookings').doc(ctx.requestId);
  const userRef = db.collection('users').doc(uid);
  let resultId = bookingRef.id;

  await db.runTransaction(async function (tx) {
    // ---- reads (all reads MUST precede all writes) ----
    const [existingSnap, uSnap] = await Promise.all([tx.get(bookingRef), tx.get(userRef)]);

    // idempotent replay: same requestId already booked by this user -> no re-charge
    if (existingSnap.exists) {
      if (existingSnap.data().userId !== uid) { throw fail(400, 'Invalid requestId.'); }
      return;
    }
    if (!uSnap.exists) { throw fail(404, 'Account not found. Please login again.'); }
    const u = uSnap.data();
    if (u.isBlocked === true) { throw fail(403, 'Your account is blocked.'); }

    let doubleBooked = false;
    if (ctx.art.allowMultipleBookings === false) {
      const clash = await tx.get(
        db.collection('bookings')
          .where('artistId', '==', ctx.artistId)
          .where('bookingDate', '==', ctx.bookingDate)
          .where('status', 'in', ['pending', 'confirmed'])
          .limit(1)
      );
      doubleBooked = !clash.empty;
    }
    if (doubleBooked) { throw fail(409, 'This date is already booked. Please choose another.'); }

    const balance = Number(u.walletBalance || 0);
    if (ctx.fee > 0 && balance < ctx.fee) { throw fail(402, 'Insufficient wallet balance. Please add money and try again.'); }
    const newBalance = ctx.fee > 0 ? balance - ctx.fee : balance;

    // ---- writes ----
    if (ctx.fee > 0) {
      tx.update(userRef, { walletBalance: newBalance, updatedAt: FieldValue.serverTimestamp() });
    }

    tx.set(bookingRef, {
      bookingCode: ctx.bookingCode,
      userId: uid,
      userName: u.fullName || u.displayName || '',
      userPhone: u.phone || '',
      userLatitude: (typeof u.latitude === 'number') ? u.latitude : 0,
      userLongitude: (typeof u.longitude === 'number') ? u.longitude : 0,
      artistId: ctx.artistId,
      artistName: ctx.svc.artistName || (ctx.art.fullName || ''),
      artistPhone: ctx.art.phone || '',
      artistWhatsapp: ctx.art.whatsapp || ctx.art.phone || '',
      artistLatitude: (typeof ctx.svc.artistLatitude === 'number') ? ctx.svc.artistLatitude : (ctx.art.latitude || 0),
      artistLongitude: (typeof ctx.svc.artistLongitude === 'number') ? ctx.svc.artistLongitude : (ctx.art.longitude || 0),
      serviceId: ctx.serviceId,
      serviceTitle: ctx.svc.title || '',
      serviceImage: (ctx.svc.images && ctx.svc.images.length) ? ctx.svc.images[0].url : '',
      bookingDate: ctx.bookingDate,
      timeSlot: ctx.timeSlot,
      platformFee: ctx.fee,
      status: 'pending',
      rejectionReason: '',
      autoCompleted: false,
      createdAt: FieldValue.serverTimestamp(),
      confirmedAt: null,
      completedAt: null,
      cancelledAt: null
    });

    if (ctx.fee > 0) {
      tx.set(db.collection('walletTransactions').doc(), {
        ownerId: uid,
        ownerType: 'user',
        type: 'debit',
        amount: ctx.fee,
        category: 'booking_fee',
        description: 'Platform fee for "' + (ctx.svc.title || 'service') + '"',
        referenceId: bookingRef.id,
        balanceAfter: newBalance,
        createdAt: FieldValue.serverTimestamp()
      });
    }

    tx.set(db.collection('notifications').doc(), {
      recipientId: ctx.artistId,
      recipientType: 'artist',
      title: 'New Booking Request',
      message: (u.fullName || 'A customer') + ' requested "' + (ctx.svc.title || 'a service') +
        '" on ' + ctx.bookingDate + ' (' + ctx.timeSlot + '). Code: ' + ctx.bookingCode,
      type: 'booking',
      referenceId: bookingRef.id,
      isRead: false,
      createdAt: FieldValue.serverTimestamp()
    });
  });

  return resp(200, { ok: true, bookingId: resultId });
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
    return await createBooking(uid, body);
  } catch (e) {
    const code = (e && e.status) ? e.status : 400;
    return resp(code, { error: (e && e.message) ? e.message : 'Booking failed.' });
  }
};

