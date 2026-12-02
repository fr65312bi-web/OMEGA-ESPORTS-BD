'use strict';
// OMEGA ESPORTS BDserver: serves the website, receives forwarded SMS, credits deposits.
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const admin = require('firebase-admin');
const { normalizeSender, parseWebhookBody } = require('./sms-parser');
const { ingestSms, claimDeposit } = require('./payments');

const PORT = process.env.PORT || 3000;
const DB_URL = process.env.FIREBASE_DB_URL || 'https://game-zone-pro-909eb-default-rtdb.firebaseio.com';
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || '';
const OPTS = {
    allowedSenders: (process.env.ALLOWED_SENDERS || 'bkash,nagad,rocket,16216').split(',').map(normalizeSender).filter(Boolean),
    maxDeposit: Number(process.env.MAX_DEPOSIT) || 100000
};

// ---------- Firebase Admin ----------
let db = null, auth = null;
try {
    let raw = process.env.FIREBASE_SERVICE_ACCOUNT || '';
    if (!raw && process.env.FIREBASE_SERVICE_ACCOUNT_B64) raw = Buffer.from(process.env.FIREBASE_SERVICE_ACCOUNT_B64, 'base64').toString('utf8');
    if (!raw) throw new Error('FIREBASE_SERVICE_ACCOUNT is not set');
    const sa = JSON.parse(raw);
    if (sa.private_key) sa.private_key = sa.private_key.replace(/\\n/g, '\n');
    admin.initializeApp({ credential: admin.credential.cert(sa), databaseURL: DB_URL });
    db = admin.database();
    auth = admin.auth();
    console.log('Firebase Admin ready');
} catch (e) {
    console.error('Firebase Admin NOT ready:', e.message, '(the website still works, payments do not)');
}

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use((req, res, next) => { res.setHeader('X-Content-Type-Options', 'nosniff'); next(); });

const safeEqual = (a, b) => {
    const x = Buffer.from(String(a)), y = Buffer.from(String(b));
    return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const pick = (o, keys) => { for (const k of keys) if (o && o[k] != null && String(o[k]).trim() !== '') return String(o[k]); return ''; };
const looseBody = (b) => (b && typeof b === 'object' ? b : {});

app.get('/health', (req, res) => res.json({ ok: true, firebase: !!db }));

// ---------- SMS-forward webhook ----------
app.get('/api/sms-webhook', (req, res) => res.json({ ok: true, hint: 'send SMS data with POST' }));
app.post('/api/sms-webhook', express.text({ type: () => true, limit: '20kb' }), async (req, res) => {
    try {
        if (!db || !WEBHOOK_SECRET) return res.status(503).json({ ok: false, error: 'server not configured' });
        const body = parseWebhookBody(req.body, req.get('content-type'));
        const provided = req.query.key || req.get('x-webhook-secret') || body.key || '';
        if (!provided || !safeEqual(provided, WEBHOOK_SECRET)) return res.status(401).json({ ok: false });

        const from = pick(body, ['from', 'sender', 'address', 'number', 'phone', 'originatingAddress']);
        const text = pick(body, ['text', 'message', 'body', 'content', 'sms', 'msg']);
        const r = await ingestSms(db, OPTS, { from, text });
        res.status(r.status).json(r.body);
    } catch (e) {
        console.error('webhook error:', e.message);
        res.status(500).json({ ok: false });
    }
});

app.use(express.json({ limit: '20kb' }));
app.use(express.urlencoded({ extended: false, limit: '20kb' }));

// ---------- User claims a deposit ----------
const attempts = new Map();
function tooMany(uid) {
    const now = Date.now();
    const list = (attempts.get(uid) || []).filter(t => now - t < 60000);
    list.push(now);
    attempts.set(uid, list);
    if (attempts.size > 5000) attempts.clear();
    return list.length > 8;
}

app.post('/api/claim-deposit', async (req, res) => {
    try {
        if (!db || !auth) return res.status(503).json({ ok: false, code: 'down', message: 'সার্ভার এখন প্রস্তুত নয়। একটু পরে চেষ্টা করুন।' });
        const h = req.get('authorization') || '';
        const token = h.startsWith('Bearer ') ? h.slice(7) : '';
        let decoded;
        try { decoded = await auth.verifyIdToken(token); }
        catch (e) { return res.status(401).json({ ok: false, code: 'auth', message: 'লগইন যাচাই হয়নি। আবার লগইন করুন।' }); }

        if (tooMany(decoded.uid)) return res.status(429).json({ ok: false, code: 'rate', message: 'অনেকবার চেষ্টা করা হয়েছে। ১ মিনিট পর আবার চেষ্টা করুন।' });
        const b = looseBody(req.body);
        const r = await claimDeposit(db, OPTS, { uid: decoded.uid, decoded, trxId: b.trxId, method: b.method });
        res.status(r.status).json(r.body);
    } catch (e) {
        console.error('claim error:', e.message);
        res.status(500).json({ ok: false, code: 'server', message: 'সার্ভারে সমস্যা হয়েছে। আবার চেষ্টা করুন।' });
    }
});

app.use('/api', (req, res) => res.status(404).json({ ok: false }));

// ---------- Website files ----------
const BLOCKED = /^\/(server\.js|payments\.js|sms-parser\.js|package(-lock)?\.json|node_modules|\.git|render\.yaml|readme)/i;
app.use((req, res, next) => (BLOCKED.test(req.path) ? res.status(404).end() : next()));
app.use(express.static(__dirname, {
    index: 'index.html',
    extensions: ['html'],
    dotfiles: 'ignore',
    setHeaders(res, file) { if (/\.html$|sw\.js$|manifest\.json$/.test(file)) res.setHeader('Cache-Control', 'no-cache'); }
}));

// ---------- Push notifications: every new admin announcement is sent to all phones ----------
const START_TS = Date.now() - 60 * 1000;
async function sendPush(title, body) {
    const snap = await db.ref('fcm_tokens').once('value');
    const rows = Object.entries(snap.val() || {}).filter(([, v]) => v && v.token);
    for (let i = 0; i < rows.length; i += 500) {
        const chunk = rows.slice(i, i + 500);
        const resp = await admin.messaging().sendEachForMulticast({
            tokens: chunk.map(([, v]) => v.token),
            data: { title: String(title || 'OMEGA ESPORTS BD'), body: String(body || ''), url: '/' },
            android: { priority: 'high' },
            webpush: { headers: { Urgency: 'high', TTL: '86400' } }
        });
        const dead = [];
        resp.responses.forEach((r, idx) => {
            const code = r.error && r.error.code;
            if (code === 'messaging/registration-token-not-registered' || code === 'messaging/invalid-registration-token') dead.push(chunk[idx][0]);
        });
        await Promise.all(dead.map(uid => db.ref('fcm_tokens/' + uid).remove()));
    }
    return rows.length;
}
if (db) {
    db.ref('notifications').on('child_added', async (snap) => {
        try {
            const n = snap.val() || {};
            if (!n.ts || n.ts < START_TS) return;
            const tx = await snap.ref.child('pushed').transaction(cur => (cur ? undefined : true));
            if (!tx.committed) return;
            const sent = await sendPush(n.title, n.message);
            console.log('push sent to', sent, 'devices');
        } catch (e) { console.error('push failed', e.message); }
    });
}

app.listen(PORT, '0.0.0.0', () => console.log('OMEGA ESPORTS BD running on port ' + PORT));
