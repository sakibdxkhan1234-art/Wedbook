/**
 * Wedbook - Netlify Function: wallet
 * ---------------------------------------------------------------
 * Server-authoritative wallet mutations (P1 - WALLET INTEGRITY).
 *
 * Why this exists:
 *   The app is otherwise client-trusted. Wallet credits/debits that
 *   change balances (refunds, cross-account cancellation compensation,
 *   referral rewards) must NOT be computable/forgeable by the client.
 *   This function verifies the caller's Firebase ID token and performs
 *   the balance change + ledger entry atomically, server-side, deriving
 *   every amount from Firestore documents (never from the request body).
 *
 * REQUEST : POST /.netlify/functions/wallet
 *   Headers: Authorization: Bearer <Firebase ID token>
 *   Body   : { "op": "<operation>", ...operation params }
 * RESPONSE: { ok: true, ... } | { error: "..." }
 *
 * Operations (all booking-status-linked; the status change and the wallet
 * effect are committed in ONE Firestore transaction so they stay atomic):
 *   cancel_pending          caller=booking.userId   -> refund user, status cancelled_by_user
 *   cancel_confirmed        caller=booking.userId   -> compensate artist, status cancelled_by_user
 *   reject_booking          caller=booking.artistId -> refund user, status rejected
 *   artist_cancel_confirmed caller=booking.artistId -> refund user, status cancelled_by_artist
 *   complete_booking        caller=booking.artistId -> status completed + referral reward (if pending)
 *
 * Idempotency:
 *   Ledger docs use DETERMINISTIC ids (e.g. refund_<bookingId>). The
 *   transaction also re-reads the booking and only proceeds from the
 *   expected status, so a replay finds the wrong status and is a no-op.
 *
 * Required server env var (set in Netlify UI, never shipped to client):
 *   FIREBASE_SERVICE_ACCOUNT = the service-account JSON (as a string)
 */

const admin = require('firebase-admin');

if (!admin.apps.length) {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (raw) {
    admin.initializeApp({ credential: admin.credential.cert(JSON.parse(raw)) });
  }
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store'
};

function resp(code, obj) {
  return { statusCode: code, headers: CORS, body: JSON.stringify(obj) };
}

const db = admin.firestore();
const FieldValue = admin.firestore.FieldValue;

function fail(status, message) { const e = new Error(message); e.status = status; return e; }

// The single hardcoded admin account (see role model). Only this uid may settle
// referral rewards on behalf of another account (paid-plan approval flow).
const ADMIN_UID = 'ReLlRdgtctQ4eZCh27F6Qn1Wnuc2';

// A positive, finite amount only. Rejects NaN / Infinity / <= 0.
function posAmount(v) {
  const n = Number(v);
  return (isFinite(n) && n > 0) ? n : 0;
}

// Credit `amount` to an account (users/artists) and append a ledger entry,
// all inside the caller's transaction `tx`. Uses a DETERMINISTIC ledger id
// so a replayed request cannot create a second credit. Never lets balance
// go below zero (defensive; credits only increase it).
async function applyCredit(tx, opts) {
  const amount = posAmount(opts.amount);
  if (amount <= 0) { return null; }
  const acctRef = db.collection(opts.ownerType === 'artist' ? 'artists' : 'users').doc(opts.ownerId);
  const ledgerRef = db.collection('walletTransactions').doc(opts.ledgerId);

  const [acctSnap, ledgerSnap] = await Promise.all([tx.get(acctRef), tx.get(ledgerRef)]);
  if (ledgerSnap.exists) { return null; }            // idempotent: already credited
  if (!acctSnap.exists) { throw fail(404, 'Wallet owner not found.'); }

  const newBalance = Number(acctSnap.data().walletBalance || 0) + amount;
  tx.update(acctRef, { walletBalance: newBalance, updatedAt: FieldValue.serverTimestamp() });
  tx.set(ledgerRef, {
    ownerId: opts.ownerId,
    ownerType: opts.ownerType,
    type: 'credit',
    amount: amount,
    category: opts.category,
    description: opts.description,
    referenceId: opts.referenceId,
    balanceAfter: newBalance,
    createdAt: FieldValue.serverTimestamp()
  });
  return newBalance;
}

function notify(tx, n) { tx.set(db.collection('notifications').doc(), Object.assign({ isRead: false, createdAt: FieldValue.serverTimestamp() }, n)); }

/**
 * P3 - Referral integrity (server-authoritative payout).
 *
 * The `referrals` collection is client-writable under the current (frozen)
 * rules, so NOTHING on a referral doc is trusted for money. The payout is
 * validated and priced entirely server-side:
 *   - no self-referral            (referrerId !== referredId)
 *   - referrerId actually owns the referralCode recorded on the doc
 *     (a forged doc pointing at an arbitrary referrer/code is rejected)
 *   - reward is RE-PINNED from settings/referral by referredType, never from
 *     the doc's rewardAmount (prevents an inflated forged amount)
 *   - one reward per referred account per type via a DETERMINISTIC ledger id
 *     `refreward_<type>_<referredId>` (duplicate/forged referral docs for the
 *     same referred account can never pay twice)
 *
 * Split into a reads phase and a writes phase so callers can satisfy
 * Firestore's "all reads before all writes" rule when combined with other
 * reads/writes in the same transaction.
 */

// READS phase. Returns a plan describing the payout, or null when there is no
// pending referral for this referred account. `payable` is true only when the
// referral is valid, rewards are enabled, and the reward has not been paid yet.
async function prepareReferralReward(tx, referredId, referredType) {
  const refQuery = db.collection('referrals')
    .where('referredId', '==', referredId)
    .where('referredType', '==', referredType)
    .where('status', '==', 'pending')
    .limit(1);
  const refSnap = await tx.get(refQuery);
  if (refSnap.empty) { return null; }

  const rDoc = refSnap.docs[0];
  const r = rDoc.data();
  const referrerId = r.referrerId;

  const setRef = db.collection('settings').doc('referral');
  const referrerRef = referrerId ? db.collection('users').doc(referrerId) : null;
  const ledgerRef = db.collection('walletTransactions').doc('refreward_' + referredType + '_' + referredId);

  const [setSnap, referrerSnap, ledgerSnap] = await Promise.all([
    tx.get(setRef),
    referrerRef ? tx.get(referrerRef) : Promise.resolve(null),
    tx.get(ledgerRef)
  ]);

  const setData = setSnap.exists ? setSnap.data() : {};
  const enabled = setData.isEnabled !== false;
  const settingsReward = posAmount(referredType === 'artist' ? setData.userToArtistReward : setData.userToUserReward);

  // Anti-forgery + anti-self-referral: the recorded referrer must exist and
  // actually own the referralCode on the doc, and cannot be the referred user.
  const validReferrer =
    !!referrerId &&
    referrerId !== referredId &&
    !!referrerSnap && referrerSnap.exists &&
    !!r.referralCode &&
    referrerSnap.data().referralCode === r.referralCode;

  const alreadyPaid = ledgerSnap.exists;
  const reward = (enabled && validReferrer) ? settingsReward : 0;
  const payable = reward > 0 && !alreadyPaid;

  return {
    rDoc: rDoc,
    referrerId: referrerId,
    referredName: r.referredName || '',
    referrerRef: referrerRef,
    referrerSnap: referrerSnap,
    ledgerRef: ledgerRef,
    reward: reward,
    payable: payable
  };
}

// WRITES phase. Flips the referral to completed and, when payable, credits the
// referrer + writes the deterministic ledger entry + notifies. Safe to call
// with a null plan (no-op).
function writeReferralReward(tx, plan, contextMessage) {
  if (!plan) { return; }
  tx.update(plan.rDoc.ref, { status: 'completed', completedAt: FieldValue.serverTimestamp() });
  if (!plan.payable) { return; }

  const newBalance = Number(plan.referrerSnap.data().walletBalance || 0) + plan.reward;
  tx.update(plan.referrerRef, { walletBalance: newBalance, updatedAt: FieldValue.serverTimestamp() });
  tx.set(plan.ledgerRef, {
    ownerId: plan.referrerId,
    ownerType: 'user',
    type: 'credit',
    amount: plan.reward,
    category: 'referral_reward',
    description: contextMessage,
    referenceId: plan.rDoc.id,
    balanceAfter: newBalance,
    createdAt: FieldValue.serverTimestamp()
  });
  notify(tx, {
    recipientId: plan.referrerId, recipientType: 'user', type: 'referral', referenceId: plan.rDoc.id,
    title: 'Referral Reward Credited',
    message: 'You earned ' + plan.reward + ' - ' + (plan.referredName || 'someone you referred') + ' completed a qualifying action.'
  });
}

// User cancels their own PENDING booking -> full platform-fee refund to the user.
async function cancelPending(uid, bookingId) {
  const bookingRef = db.collection('bookings').doc(bookingId);
  await db.runTransaction(async function (tx) {
    const bSnap = await tx.get(bookingRef);
    if (!bSnap.exists) { throw fail(404, 'Booking not found.'); }
    const b = bSnap.data();
    if (b.userId !== uid) { throw fail(403, 'Not your booking.'); }
    if (b.status !== 'pending') { throw fail(409, 'Booking status has changed. Please refresh.'); }

    await applyCredit(tx, {
      ownerId: uid, ownerType: 'user', amount: b.platformFee,
      category: 'refund', ledgerId: 'refund_' + bookingId, referenceId: bookingId,
      description: 'Refund for cancelled booking ' + b.bookingCode
    });
    tx.update(bookingRef, { status: 'cancelled_by_user', cancelledAt: FieldValue.serverTimestamp() });
    notify(tx, {
      recipientId: b.artistId, recipientType: 'artist', type: 'booking', referenceId: bookingId,
      title: 'Booking Cancelled by Customer',
      message: 'Booking ' + b.bookingCode + ' (' + b.serviceTitle + ') was cancelled by the customer.'
    });
  });
  return resp(200, { ok: true });
}

// User cancels a CONFIRMED booking -> platform fee compensates the ARTIST (cross-account).
async function cancelConfirmed(uid, bookingId) {
  const bookingRef = db.collection('bookings').doc(bookingId);
  await db.runTransaction(async function (tx) {
    const bSnap = await tx.get(bookingRef);
    if (!bSnap.exists) { throw fail(404, 'Booking not found.'); }
    const b = bSnap.data();
    if (b.userId !== uid) { throw fail(403, 'Not your booking.'); }
    if (b.status !== 'confirmed') { throw fail(409, 'Booking status has changed. Please refresh.'); }

    await applyCredit(tx, {
      ownerId: b.artistId, ownerType: 'artist', amount: b.platformFee,
      category: 'cancellation_received', ledgerId: 'comp_' + bookingId, referenceId: bookingId,
      description: 'Cancellation compensation for booking ' + b.bookingCode
    });
    tx.update(bookingRef, { status: 'cancelled_by_user', cancelledAt: FieldValue.serverTimestamp() });
    notify(tx, {
      recipientId: b.artistId, recipientType: 'artist', type: 'booking', referenceId: bookingId,
      title: 'Confirmed Booking Cancelled by Customer',
      message: 'Booking ' + b.bookingCode + ' was cancelled by the customer. The platform fee has been credited to your wallet.'
    });
  });
  return resp(200, { ok: true });
}
// Artist rejects a PENDING booking -> full platform-fee refund to the user (cross-account).
async function rejectBooking(uid, bookingId, reason) {
  const bookingRef = db.collection('bookings').doc(bookingId);
  const note = (typeof reason === 'string' ? reason : '').slice(0, 500);
  await db.runTransaction(async function (tx) {
    const bSnap = await tx.get(bookingRef);
    if (!bSnap.exists) { throw fail(404, 'Booking not found.'); }
    const b = bSnap.data();
    if (b.artistId !== uid) { throw fail(403, 'Not your booking.'); }
    if (b.status !== 'pending') { throw fail(409, 'Booking status has changed. Please refresh.'); }

    await applyCredit(tx, {
      ownerId: b.userId, ownerType: 'user', amount: b.platformFee,
      category: 'refund', ledgerId: 'refund_' + bookingId, referenceId: bookingId,
      description: 'Refund for rejected booking ' + b.bookingCode
    });
    tx.update(bookingRef, { status: 'rejected', rejectionReason: note });
    notify(tx, {
      recipientId: b.userId, recipientType: 'user', type: 'booking', referenceId: bookingId,
      title: 'Booking Rejected',
      message: (b.artistName || 'The artist') + ' rejected your booking ' + b.bookingCode + '.' +
        (note ? (' Reason: ' + note) : '') + ' The platform fee has been refunded to your wallet.'
    });
  });
  return resp(200, { ok: true });
}

// Artist cancels a CONFIRMED booking -> full platform-fee refund to the user (cross-account).
async function artistCancelConfirmed(uid, bookingId) {
  const bookingRef = db.collection('bookings').doc(bookingId);
  await db.runTransaction(async function (tx) {
    const bSnap = await tx.get(bookingRef);
    if (!bSnap.exists) { throw fail(404, 'Booking not found.'); }
    const b = bSnap.data();
    if (b.artistId !== uid) { throw fail(403, 'Not your booking.'); }
    if (b.status !== 'confirmed') { throw fail(409, 'Booking status has changed. Please refresh.'); }

    await applyCredit(tx, {
      ownerId: b.userId, ownerType: 'user', amount: b.platformFee,
      category: 'refund', ledgerId: 'refund_' + bookingId, referenceId: bookingId,
      description: 'Refund for booking ' + b.bookingCode + ' cancelled by artist'
    });
    tx.update(bookingRef, { status: 'cancelled_by_artist', cancelledAt: FieldValue.serverTimestamp() });
    notify(tx, {
      recipientId: b.userId, recipientType: 'user', type: 'booking', referenceId: bookingId,
      title: 'Booking Cancelled by Artist',
      message: (b.artistName || 'The artist') + ' cancelled your booking ' + b.bookingCode + '. The full platform fee will be refunded to your wallet.'
    });
  });
  return resp(200, { ok: true });
}
// Artist marks a CONFIRMED booking as completed. If the customer has a pending
// referral, the referrer is rewarded (cross-account). Reward amount is taken from
// the referral doc, which is pinned to settings at creation and is admin-only to
// change, so it cannot be inflated by the client.
async function completeBooking(uid, bookingId, auto) {
  const bookingRef = db.collection('bookings').doc(bookingId);
  await db.runTransaction(async function (tx) {
    // ---- reads (all reads MUST precede all writes in a Firestore transaction) ----
    const bSnap = await tx.get(bookingRef);
    if (!bSnap.exists) { throw fail(404, 'Booking not found.'); }
    const b = bSnap.data();
    if (b.artistId !== uid) { throw fail(403, 'Not your booking.'); }
    if (b.status !== 'confirmed') { throw fail(409, 'Booking status has changed. Please refresh.'); }

    const plan = await prepareReferralReward(tx, b.userId, 'user');

    // ---- writes ----
    tx.update(bookingRef, { status: 'completed', completedAt: FieldValue.serverTimestamp(), autoCompleted: !!auto });
    notify(tx, {
      recipientId: b.userId, recipientType: 'user', type: 'booking', referenceId: bookingId,
      title: 'Service Completed',
      message: 'Your booking ' + b.bookingCode + ' for "' + b.serviceTitle + '" is complete. Tap to write a review.'
    });

    writeReferralReward(tx, plan, 'Referral reward - ' + (b.userName || 'a customer') + ' completed a booking');
  });
  return resp(200, { ok: true });
}

// Referred ARTIST activated a plan -> settle the pending artist referral reward.
// Called by the artist themselves (free plan) or by admin (paid-plan approval).
// hasPlan is re-verified server-side so a reward cannot be claimed before the
// plan is actually active.
async function completePlanReferral(uid, artistId) {
  if (uid !== artistId && uid !== ADMIN_UID) { throw fail(403, 'Not allowed to settle this referral.'); }
  const artistRef = db.collection('artists').doc(artistId);
  await db.runTransaction(async function (tx) {
    // ---- reads ----
    const aSnap = await tx.get(artistRef);
    if (!aSnap.exists) { throw fail(404, 'Artist not found.'); }
    if (aSnap.data().hasPlan !== true) { throw fail(409, 'Artist has no active plan.'); }

    const plan = await prepareReferralReward(tx, artistId, 'artist');
    if (!plan) { return; }

    // ---- writes ----
    writeReferralReward(tx, plan, 'Referral reward - ' + (plan.referredName || 'an artist') + ' activated a plan');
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

  const bookingId = typeof body.bookingId === 'string' ? body.bookingId.trim() : '';

  try {
    if (body.op === 'complete_plan_referral') {
      const artistId = typeof body.artistId === 'string' ? body.artistId.trim() : '';
      if (!artistId) { return resp(400, { error: 'artistId is required.' }); }
      return await completePlanReferral(uid, artistId);
    }

    if (!bookingId) { return resp(400, { error: 'bookingId is required.' }); }
    switch (body.op) {
      case 'cancel_pending':          return await cancelPending(uid, bookingId);
      case 'cancel_confirmed':        return await cancelConfirmed(uid, bookingId);
      case 'reject_booking':          return await rejectBooking(uid, bookingId, body.reason);
      case 'artist_cancel_confirmed': return await artistCancelConfirmed(uid, bookingId);
      case 'complete_booking':        return await completeBooking(uid, bookingId, body.auto === true);
      default:                        return resp(400, { error: 'Unknown op.' });
    }
  } catch (e) {
    const code = (e && e.status) ? e.status : 400;
    return resp(code, { error: (e && e.message) ? e.message : 'Wallet operation failed.' });
  }
};
