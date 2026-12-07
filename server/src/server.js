import { createServer } from 'node:http';
import { createApp, defaults } from './app.js';
import { openDb, purgeExpiredBooks } from './db.js';
import { runReminders } from './reminders.js';
import { ensureVapid } from './vapid.js';

const env = process.env;
const MB = 1024 * 1024;
const config = {
  allowedOrigin: env.ALLOWED_ORIGIN || '*',
  allowRegistration: env.ALLOW_REGISTRATION !== 'false',
  inviteCode: env.INVITE_CODE || '',
  quotaBytes: Number(env.QUOTA_MB || 200) * MB,
  maxBookBytes: Number(env.MAX_BOOK_MB || 60) * MB,
  maxStateBytes: defaults.maxStateBytes,
  transferHours: Number(env.TRANSFER_HOURS || 24)
};
const port = Number(env.PORT || 8787);
const trustProxy = env.TRUST_PROXY === 'true'; // behind Caddy/nginx: take the client IP from X-Forwarded-For

const db = openDb(env.DB_PATH || './bookling.db');
const vapid = await ensureVapid(db, env.VAPID_SUBJECT || 'mailto:admin@example.com');
const app = createApp({ db, vapid, config });

const server = createServer(async (req, res) => {
  const limit = Math.max(config.maxBookBytes, config.maxStateBytes) + 1024;
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      res.writeHead(413).end();
      req.destroy();
      return;
    }
    chunks.push(chunk);
  }
  const forwarded = trustProxy ? String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() : '';
  const out = await app.handle({
    method: req.method,
    path: req.url,
    headers: req.headers,
    body: Buffer.concat(chunks),
    ip: forwarded || req.socket.remoteAddress || ''
  });
  res.writeHead(out.status, out.headers).end(out.body);
});

server.listen(port, () => console.log(`Bookling server listening on :${port}`));

setInterval(() => {
  runReminders(db, vapid).catch((e) => console.error('reminders failed', e));
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
  purgeExpiredBooks(db);
}, 60_000).unref();

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => server.close(() => process.exit(0)));
