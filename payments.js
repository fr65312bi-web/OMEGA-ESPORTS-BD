'use strict';
// Core money logic. It only talks to the database through the Firebase Admin SDK style API,
// so it can be tested without a real database.
const { parseSms, normalizeSender, txKey } = require('./sms-parser');

const METHOD_NAME = { bkash: 'bKash', nagad: 'Nagad', rocket: 'Rocket' };
const num = (v, d) => { const n = Number(v); return isFinite(n) ? n : d; };
const dhakaDate = () => new Date().toLocaleString('en-GB', { timeZone: 'Asia/Dhaka' });

// ---------- 1) Incoming SMS from the SMS-forward app ----------
async function ingestSms(db, opts, body) {
    const from = String(body.from || '').trim();
    const text = String(body.text || '').trim();
    if (!from || !text) return { status: 400, body: { ok: false, error: 'from and text are required' } };

    if (!opts.allowedSenders.includes(normalizeSender(from))) {
        return { status: 200, body: { ok: true, ignored: 'sender not allowed' } };
    }

    const p = parseSms(from, text);
    const now = Date.now();
    if (!p.incoming || !p.trxId || !(p.amount > 0)) {
        await db.ref('sms_unparsed').push({
            from, text: text.slice(0, 500), receivedAt: now,
            reason: !p.incoming ? 'not a money-received SMS' : (!p.trxId ? 'no TrxID found' : 'no amount found')
        });
        return { status: 200, body: { ok: true, parsed: false } };
    }

    const key = txKey(p.trxId);
    const r = await db.ref('sms_inbox/' + key).transaction(cur => cur ? undefined : {
        txid: p.trxId, amount: p.amount, method: p.method, from: p.from || '',
        sender: from, text: text.slice(0, 500), receivedAt: now
    });
    return { status: 200, body: { ok: true, parsed: true, duplicate: !r.committed } };
}

// ---------- 2) A user claims a deposit with the TrxID ----------
async function claimDeposit(db, opts, { uid, decoded, trxId, method }) {
    const fail = (status, code, message) => ({ status, body: { ok: false, code, message } });

    trxId = String(trxId || '').trim().toUpperCase();
    method = String(method || '').toLowerCase();
    if (!/^[A-Z0-9]{6,20}$/.test(trxId)) return fail(400, 'bad_trx', 'সঠিক ট্রানজেকশন আইডি (TrxID) দিন।');
    if (!METHOD_NAME[method]) return fail(400, 'bad_method', 'পেমেন্ট মেথড সিলেক্ট করুন।');

    const userSnap = await db.ref('users/' + uid).get();
    const u = userSnap.val() || {};
    if (u.banned === true) return fail(403, 'banned', 'আপনার একাউন্ট ব্যান করা হয়েছে।');

    const key = txKey(trxId);
    const used = await db.ref('auto_pay/' + key).get();
    if (used.exists()) return fail(409, 'used', 'এই ট্রানজেকশন আইডিটি ইতিমধ্যে ব্যবহার করা হয়েছে।');

    const smsSnap = await db.ref('sms_inbox/' + key).get();
    if (!smsSnap.exists()) {
        return fail(404, 'not_found', 'এই ট্রানজেকশন আইডি এখনো পাওয়া যায়নি। আইডি ঠিক আছে কি না দেখে ১-২ মিনিট পর আবার চেষ্টা করুন।');
    }
    const sms = smsSnap.val();
    if (sms.method && sms.method !== method) {
        return fail(409, 'wrong_method', 'এই ট্রানজেকশনটি ' + METHOD_NAME[sms.method] + ' এর। সঠিক মেথড সিলেক্ট করুন।');
    }
    const amount = Number(sms.amount);
    if (!(amount > 0) || amount > opts.maxDeposit) {
        return fail(422, 'bad_amount', 'পেমেন্টের পরিমাণ যাচাই করা যায়নি। সাপোর্টে যোগাযোগ করুন।');
    }

    const date = dhakaDate();
    const claim = await db.ref('auto_pay/' + key).transaction(cur => cur ? undefined : {
        trxId, amount, method: METHOD_NAME[method], smsType: 'received', agent: sms.from || '',
        userId: uid, username: u.username || (decoded && decoded.name) || 'Player',
        email: u.email || (decoded && decoded.email) || '', date, timestamp: Date.now()
    });
    if (!claim.committed) return fail(409, 'used', 'এই ট্রানজেকশন আইডিটি ইতিমধ্যে ব্যবহার করা হয়েছে।');

    try {
        await db.ref('users/' + uid + '/deposit').transaction(cur => (Number(cur) || 0) + amount);
        await db.ref('transactions/' + uid).push({
            type: 'Add Money (' + METHOD_NAME[method] + ' Auto)', amount, method: METHOD_NAME[method],
            trxId, status: 'Success', date
        });
    } catch (e) {
        // money was not credited: free the TrxID so the user can try again
        await db.ref('auto_pay/' + key).remove().catch(() => {});
        throw e;
    }
    await db.ref('sms_inbox/' + key + '/usedBy').set(uid).catch(() => {});

    const bonus = await payReferral(db, uid, u, amount, date);
    return { status: 200, body: { ok: true, amount, referralBonus: bonus } };
}

// ---------- 3) Referral bonus: first deposit of at least the minimum pays the referrer ----------
async function payReferral(db, uid, u, amount, date) {
    try {
        const cfg = (await db.ref('app_settings').get()).val() || {};
        if (cfg.referral_enabled === false) return 0;
        const bonus = num(cfg.referral_bonus, 10);
        const min = num(cfg.referral_min_deposit, 100);
        if (!u.referredBy || u.referralBonusPaid || amount < min || bonus <= 0) return 0;

        const code = String(u.referredBy).trim().toUpperCase();
        const q = await db.ref('users').orderByChild('referCode').equalTo(code).limitToFirst(1).get();
        if (!q.exists()) return 0;
        let refUid = null;
        q.forEach(c => { refUid = c.key; });
        if (!refUid || refUid === uid) return 0;

        const flag = await db.ref('users/' + uid + '/referralBonusPaid').transaction(cur => cur ? undefined : true);
        if (!flag.committed) return 0;

        await db.ref('users/' + refUid + '/deposit').transaction(cur => (Number(cur) || 0) + bonus);
        await db.ref('transactions/' + refUid).push({
            type: 'Referral Bonus', amount: bonus, method: 'Referral', trxId: 'REF-' + uid.slice(0, 6).toUpperCase(),
            status: 'Success', date
        });
        await db.ref('referral_log').push({ referrer: refUid, referred: uid, bonus, deposit: amount, at: Date.now() });
        return bonus;
    } catch (e) {
        console.error('referral error:', e.message);
        return 0;
    }
}

module.exports = { ingestSms, claimDeposit, payReferral, METHOD_NAME };
