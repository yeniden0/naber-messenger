import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import { Pool } from 'pg';
import argon2 from 'argon2';
import { randomBytes, createHash, createHmac, randomUUID } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { z } from 'zod';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { PART_BYTES, DOCUMENT_MAX_BYTES, PART_FORMAT, AUTH_BYTES, partCount, partLength } from './mobile/lib/media-parts.mjs';

const app = express();
const PORT = Number(process.env.PORT || 3000);
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL ortam değişkeni gerekli.');
const db = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PGSSL === 'disable' ? false : { rejectUnauthorized: false },
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});
const hash = value => createHash('sha256').update(value).digest('hex');

const newToken = () => randomBytes(32).toString('base64url');
const awsEncode = value => encodeURIComponent(value).replace(/[!'()*]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase());
const awsHmac = (key, value, encoding) => createHmac('sha256', key).update(value).digest(encoding);
function presignMediaUrl(method, objectKey, expires = 900) {
  const endpoint = process.env.S3_ENDPOINT;
  const bucket = process.env.S3_BUCKET;
  const accessKey = process.env.S3_ACCESS_KEY_ID;
  const secretKey = process.env.S3_SECRET_ACCESS_KEY;
  const region = process.env.S3_REGION || 'auto';
  if (!endpoint || !bucket || !accessKey || !secretKey) throw Object.assign(new Error('Medya depolama henüz yapılandırılmadı.'), { status: 503 });
  const base = new URL(endpoint);
  const host = process.env.S3_URL_STYLE === 'virtual-host' ? bucket + '.' + base.host : base.host;
  const path = (process.env.S3_URL_STYLE === 'virtual-host' ? '' : '/' + awsEncode(bucket)) + '/' + objectKey.split('/').map(awsEncode).join('/');
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const scope = dateStamp + '/' + region + '/s3/aws4_request';
  const params = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': accessKey + '/' + scope,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expires),
    'X-Amz-SignedHeaders': 'host'
  };
  const canonicalQuery = Object.keys(params).sort().map(k => awsEncode(k) + '=' + awsEncode(params[k])).join('&');
  const canonicalRequest = method + '\n' + path + '\n' + canonicalQuery + '\nhost:' + host + '\n\nhost\nUNSIGNED-PAYLOAD';
  const stringToSign = 'AWS4-HMAC-SHA256\n' + amzDate + '\n' + scope + '\n' + createHash('sha256').update(canonicalRequest).digest('hex');
  const kDate = awsHmac('AWS4' + secretKey, dateStamp);
  const kRegion = awsHmac(kDate, region);
  const kService = awsHmac(kRegion, 's3');
  const kSigning = awsHmac(kService, 'aws4_request');
  const signature = awsHmac(kSigning, stringToSign, 'hex');
  return 'https://' + host + path + '?' + canonicalQuery + '&X-Amz-Signature=' + signature;
}
const sockets = new Map();
const usernameSchema = z.string().trim().min(3).max(24).regex(/^[a-zA-Z0-9_]+$/);
const uuidSchema = z.string().uuid();
const passwordSchema = z.string().min(6).max(200);
const publicKeySchema = z.string().min(40).max(5000);
const encryptedVaultSchema = z.string().min(40).max(10000);
const asyncRoute = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

app.set('trust proxy', 1);
// API responses must never be served from stale browser caches (especially on mobile Safari).
app.set('etag', false);
app.use('/api', (_req, res, next) => { res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private'); res.set('Pragma', 'no-cache'); next(); });
app.use(helmet({ contentSecurityPolicy: false }));
const allowedOrigins = (process.env.ALLOWED_ORIGIN || '').split(',').map(x => x.trim()).filter(Boolean);
app.use(cors({ origin: allowedOrigins.length ? allowedOrigins : false }));
app.use('/api/media/:id/parts/:index',rateLimit({windowMs:60_000,limit:1800,standardHeaders:true,legacyHeaders:false}));
app.use('/api/media/:id/parts/:index',(req,res,next)=>req.method==='PUT'&&!req.is('application/octet-stream')?res.status(415).json({error:'Parça ikili dosya olmalıdır.'}):next());
app.use(express.json({ limit: '30mb' }));
app.use('/api', rateLimit({ windowMs: 60_000, limit: 100, standardHeaders: true, legacyHeaders: false, skip:req=>/^\/media\/[0-9a-f-]{36}\/parts\/\d+$/i.test(req.path) }));
const mediaPartLimiter=rateLimit({windowMs:60_000,limit:600,standardHeaders:true,legacyHeaders:false,keyGenerator:req=>req.user.id});
app.get('/media-parts.mjs',(_req,res)=>res.type('text/javascript').sendFile('mobile/lib/media-parts.mjs',{root:process.cwd()}));
// Keep authentication limits separate so a login attempt cannot consume
// the registration or recovery allowance for the same browser/IP.
const loginLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 20, standardHeaders: true, legacyHeaders: false, message: { error: 'Çok fazla giriş denemesi. Lütfen biraz bekleyip tekrar deneyin.' } });
const registerLimiter = rateLimit({ windowMs: 60 * 60_000, limit: 5, standardHeaders: true, legacyHeaders: false, message: { error: 'Çok fazla hesap oluşturma denemesi. Daha sonra tekrar deneyin.' } });
const recoveryLimiter = rateLimit({ windowMs: 15 * 60_000, limit: 12, standardHeaders: true, legacyHeaders: false, message: { error: 'Çok fazla kurtarma denemesi. Lütfen biraz bekleyip tekrar deneyin.' } });
app.get('/', (req, res) => {

  res.sendFile('index.html', {

    root: process.cwd()

  });

});
app.param('id', (_req, _res, next, id) => {
  const result = uuidSchema.safeParse(id);
  next(result.success ? undefined : result.error);
});

async function init() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS users (
      id UUID PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      public_key TEXT NOT NULL,
      recovery_hash TEXT,
      recovery_vault TEXT,
      password_vault TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE users ADD COLUMN IF NOT EXISTS recovery_hash TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS recovery_vault TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS password_vault TEXT;
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at TIMESTAMPTZ NOT NULL
    );
    CREATE TABLE IF NOT EXISTS messages (
      id UUID PRIMARY KEY,
      sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      recipient_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      ciphertext TEXT NOT NULL,
      sender_ciphertext TEXT,
      delivered_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS sender_ciphertext TEXT;
    ALTER TABLE messages ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ;
    CREATE INDEX IF NOT EXISTS messages_recipient_idx ON messages(recipient_id, created_at);
    CREATE INDEX IF NOT EXISTS messages_sender_idx ON messages(sender_id, created_at);
    CREATE TABLE IF NOT EXISTS media_attachments (
      id UUID PRIMARY KEY,
      sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      recipient_id UUID REFERENCES users(id) ON DELETE CASCADE,
      is_public BOOLEAN NOT NULL DEFAULT false,
      object_key TEXT UNIQUE NOT NULL,
      file_name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      media_type TEXT NOT NULL CHECK (media_type IN ('image','video','audio','document')),
      size_bytes BIGINT NOT NULL,
      duration_seconds DOUBLE PRECISION,
      completed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    ALTER TABLE media_attachments ALTER COLUMN recipient_id DROP NOT NULL;
    ALTER TABLE media_attachments ADD COLUMN IF NOT EXISTS is_public BOOLEAN NOT NULL DEFAULT false;
    ALTER TABLE media_attachments ADD COLUMN IF NOT EXISTS part_bytes INTEGER;
    ALTER TABLE media_attachments ADD COLUMN IF NOT EXISTS part_count INTEGER;
    ALTER TABLE media_attachments ADD COLUMN IF NOT EXISTS target_room_type TEXT;
    ALTER TABLE media_attachments ADD COLUMN IF NOT EXISTS target_room_id UUID;
    CREATE TABLE IF NOT EXISTS media_parts (
      media_id UUID NOT NULL REFERENCES media_attachments(id) ON DELETE CASCADE,
      part_index INTEGER NOT NULL CHECK (part_index BETWEEN 0 AND 511),
      cipher_bytes INTEGER NOT NULL CHECK (cipher_bytes BETWEEN 17 AND 4194320),
      cipher_hash TEXT NOT NULL,
      PRIMARY KEY(media_id,part_index)
    );

    DO $media_type_migration$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'media_attachments'::regclass
          AND conname = 'media_attachments_media_type_check'
          AND pg_get_constraintdef(oid) NOT LIKE '%document%'
      ) THEN
        ALTER TABLE media_attachments DROP CONSTRAINT media_attachments_media_type_check;
        ALTER TABLE media_attachments ADD CONSTRAINT media_attachments_media_type_check
          CHECK (media_type IN ('image', 'video', 'audio', 'document'));
      END IF;
    END
    $media_type_migration$;
    CREATE TABLE IF NOT EXISTS media_attachment_recipients (
      media_id UUID NOT NULL REFERENCES media_attachments(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      PRIMARY KEY(media_id,user_id)
    );
    CREATE INDEX IF NOT EXISTS media_attachment_recipients_user_idx ON media_attachment_recipients(user_id,media_id);
    CREATE INDEX IF NOT EXISTS media_attachments_recipient_idx ON media_attachments(recipient_id,created_at);
    CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions(expires_at);
    CREATE TABLE IF NOT EXISTS chat_groups (
      id UUID PRIMARY KEY,
      name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
      created_by UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS group_members (
      group_id UUID NOT NULL REFERENCES chat_groups(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (group_id,user_id)
    );
    CREATE TABLE IF NOT EXISTS group_messages (
      id UUID PRIMARY KEY,
      group_id UUID NOT NULL REFERENCES chat_groups(id) ON DELETE CASCADE,
      sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      ciphertexts JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS group_messages_created_idx ON group_messages(group_id,created_at);
    CREATE TABLE IF NOT EXISTS topics (
      id UUID PRIMARY KEY,
      title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
      created_by UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS topic_members (
      topic_id UUID NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (topic_id,user_id)
    );
    CREATE TABLE IF NOT EXISTS topic_messages (
      id UUID PRIMARY KEY,
      topic_id UUID NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
      sender_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      ciphertexts JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS topic_messages_created_idx ON topic_messages(topic_id,created_at);
    CREATE TABLE IF NOT EXISTS statuses (
      id UUID PRIMARY KEY,
      owner_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      ciphertexts JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      expires_at TIMESTAMPTZ NOT NULL
    );
    CREATE INDEX IF NOT EXISTS statuses_expiry_idx ON statuses(expires_at);
    CREATE TABLE IF NOT EXISTS discover_posts (
      id UUID PRIMARY KEY,
      author_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      caption TEXT NOT NULL DEFAULT '',
      media_data TEXT NOT NULL,
      media_type TEXT NOT NULL CHECK (media_type IN ('image','video')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS discover_posts_created_idx ON discover_posts(created_at DESC);
    CREATE TABLE IF NOT EXISTS discover_likes (
      post_id UUID NOT NULL REFERENCES discover_posts(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY(post_id,user_id)
    );
    CREATE TABLE IF NOT EXISTS discover_boosts (
      post_id UUID NOT NULL REFERENCES discover_posts(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY(post_id,user_id)
    );
    CREATE TABLE IF NOT EXISTS discover_comments (
      id UUID PRIMARY KEY,
      post_id UUID NOT NULL REFERENCES discover_posts(id) ON DELETE CASCADE,
      user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      body TEXT NOT NULL CHECK (char_length(body) BETWEEN 1 AND 1000),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS discover_comments_post_idx ON discover_comments(post_id,created_at);
  `);
}

async function auth(req, res, next) {
  try {
    const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!token) return res.status(401).json({ error: 'Oturum gerekli.' });
    const q = await db.query(
      `SELECT u.id,u.username,u.public_key AS "publicKey" FROM sessions s JOIN users u ON u.id=s.user_id
       WHERE s.token_hash=$1 AND s.expires_at>now()`, [hash(token)]
    );
    if (!q.rowCount) return res.status(401).json({ error: 'Oturum geçersiz veya süresi dolmuş.' });
    req.user = q.rows[0];
    req.token = token;
    next();
  } catch (error) { next(error); }
}

app.get('/api/health', asyncRoute(async (_req, res) => {
  await db.query('SELECT 1');
  res.json({ ok: true, service: 'naber-api', database: 'connected' });
}));

app.post('/api/register', registerLimiter, asyncRoute(async (req, res) => {
  const data = z.object({
    username: usernameSchema,
    password: passwordSchema,
    publicKey: publicKeySchema,
    recoveryKey: z.string().min(35).max(100),
    recoveryVault: encryptedVaultSchema,
    passwordVault: encryptedVaultSchema
  }).parse(req.body);
  const id = randomUUID();
  const passwordHash = await argon2.hash(data.password, { type: argon2.argon2id });
  const recoveryHash = await argon2.hash(data.recoveryKey, { type: argon2.argon2id });
  const token = newToken();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO users(id,username,password_hash,public_key,recovery_hash,recovery_vault,password_vault)
       VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [id, data.username.toLowerCase(), passwordHash, data.publicKey, recoveryHash, data.recoveryVault, data.passwordVault]
    );
    await client.query('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+interval \'30 days\')', [hash(token), id]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    if (error.code === '23505') return res.status(409).json({ error: 'Bu kullanıcı adı alınmış.' });
    throw error;
  } finally { client.release(); }
  res.status(201).json({ token, user: { id, username: data.username.toLowerCase(), publicKey: data.publicKey } });
}));

app.post('/api/login', loginLimiter, asyncRoute(async (req, res) => {
  const data = z.object({ username: usernameSchema, password: z.string().min(1).max(200) }).parse(req.body);
  const q = await db.query('SELECT * FROM users WHERE username=$1', [data.username.toLowerCase()]);
  if (!q.rowCount || !(await argon2.verify(q.rows[0].password_hash, data.password))) {
    return res.status(401).json({ error: 'Kullanıcı adı veya şifre hatalı.' });
  }
  const user = q.rows[0];
  const token = newToken();
  await db.query('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+interval \'30 days\')', [hash(token), user.id]);
  res.json({ token, user: { id: user.id, username: user.username, publicKey: user.public_key }, passwordVault: user.password_vault });
}));

app.get('/api/recovery-vault/:username', recoveryLimiter, asyncRoute(async (req, res) => {
  const username = usernameSchema.parse(req.params.username).toLowerCase();
  const q = await db.query('SELECT recovery_vault FROM users WHERE username=$1', [username]);
  if (!q.rowCount || !q.rows[0].recovery_vault) return res.status(404).json({ error: 'Kurtarma kaydı bulunamadı.' });
  res.json({ recoveryVault: q.rows[0].recovery_vault });
}));

app.post('/api/recover', recoveryLimiter, asyncRoute(async (req, res) => {
  const data = z.object({
    username: usernameSchema,
    recoveryKey: z.string().min(35).max(100),
    newPassword: passwordSchema,
    passwordVault: encryptedVaultSchema
  }).parse(req.body);
  const q = await db.query('SELECT * FROM users WHERE username=$1', [data.username.toLowerCase()]);
  if (!q.rowCount || !q.rows[0].recovery_hash || !(await argon2.verify(q.rows[0].recovery_hash, data.recoveryKey))) {
    return res.status(401).json({ error: 'Kurtarma anahtarı doğrulanamadı.' });
  }
  const user = q.rows[0];
  const passwordHash = await argon2.hash(data.newPassword, { type: argon2.argon2id });
  const token = newToken();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query('UPDATE users SET password_hash=$1,password_vault=$2 WHERE id=$3', [passwordHash, data.passwordVault, user.id]);
    await client.query('DELETE FROM sessions WHERE user_id=$1', [user.id]);
    await client.query('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+interval \'30 days\')', [hash(token), user.id]);
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
  res.json({ token, user: { id: user.id, username: user.username, publicKey: user.public_key }, recoveryVault: user.recovery_vault, passwordVault: data.passwordVault });
}));

app.get('/api/me', auth, (req, res) => res.json(req.user));
app.get('/api/keys/password-vault', auth, asyncRoute(async (req, res) => {
  const q = await db.query('SELECT password_vault FROM users WHERE id=$1', [req.user.id]);
  res.json({ passwordVault: q.rows[0]?.password_vault || null });
}));
app.post('/api/keys/password-vault', auth, asyncRoute(async (req, res) => {
  const data = z.object({ passwordVault: encryptedVaultSchema }).parse(req.body);
  await db.query('UPDATE users SET password_vault=$1 WHERE id=$2', [data.passwordVault, req.user.id]);
  res.json({ ok: true });
}));
app.post('/api/logout', auth, asyncRoute(async (req, res) => {
  await db.query('DELETE FROM sessions WHERE token_hash=$1', [hash(req.token)]);
  res.json({ ok: true });
}));
app.get('/api/users', auth, asyncRoute(async (req, res) => {
  const raw = String(req.query.search || '').trim().toLowerCase();
  if (raw.length < 2) return res.json({ users: [] });
  if (!/^[a-z0-9_]{2,24}$/.test(raw)) return res.status(400).json({ error: 'Arama 2–24 karakter olmalı.' });
  const q = await db.query(
    'SELECT username FROM users WHERE left(username, char_length($1))=$1 AND id <> $2 ORDER BY username LIMIT 20',
    [raw, req.user.id]
  );
  res.json({ users: q.rows });
}));
app.get('/api/users/:username', auth, asyncRoute(async (req, res) => {
  const username = usernameSchema.parse(req.params.username).toLowerCase();
  const q = await db.query('SELECT username,public_key AS "publicKey" FROM users WHERE username=$1', [username]);
  if (!q.rowCount) return res.status(404).json({ error: 'Kullanıcı bulunamadı.' });
  res.json(q.rows[0]);
}));

app.post('/api/media/init', auth, asyncRoute(async (req, res) => {
  const data = z.object({
    to: usernameSchema.optional(),
    groupId: z.string().uuid().optional(),
    topicId: z.string().uuid().optional(),
    purpose: z.enum(['chat','discover']).default('chat'),
    fileName: z.string().trim().min(1).max(255),
    mimeType: z.string().min(3).max(120),
    mediaType: z.enum(['image','video','audio','document']),
    sizeBytes: z.number().int().positive(),
    format: z.literal(PART_FORMAT).optional(),
    durationSeconds: z.number().finite().positive().optional()
  }).parse(req.body);
  const chunked=data.format===PART_FORMAT;
  if(chunked&&(data.purpose!=='chat'||data.mediaType!=='document'))return res.status(400).json({error:'Parçalı aktarım yalnızca özel sohbet belgeleri içindir.'});
  const maxMB = chunked ? 2048 : { image: 25, video: 100, audio: 25, document: 100 }[data.mediaType];
  const maxBytes = chunked ? DOCUMENT_MAX_BYTES : maxMB === 100 ? 100 * 1024 * 1024 : 25 * 1024 * 1024;
  if (data.sizeBytes > maxBytes) {
    return res.status(413).json({ error: `Dosya en fazla ${maxMB} MB olabilir.` });
  }
  const allowedMime = {
    video: /^video\/(mp4|quicktime|webm|3gpp|x-m4v)$/i,
    image: /^image\/(jpeg|png|webp|heic|heif|avif)$/i,
    audio: /^audio\/(mp4|m4a|x-m4a|aac|mpeg|ogg|webm|wav|x-wav|3gpp)$/i,
    document: /^application\/octet-stream$/i
  };
  if (!allowedMime[data.mediaType].test(data.mimeType)) return res.status(400).json({ error: 'Desteklenmeyen medya biçimi.' });
  if (data.purpose === 'discover' && !['image', 'video'].includes(data.mediaType)) {
    return res.status(400).json({ error: 'Keşfet yalnızca fotoğraf ve video kabul eder.' });
  }
  if (data.purpose === 'discover' && (data.to || data.groupId || data.topicId)) return res.status(400).json({error:'Keşfet paylaşımında sohbet hedefi belirtilmez.'});
  if (data.purpose === 'chat' && [data.to, data.groupId, data.topicId].filter(Boolean).length !== 1) return res.status(400).json({error:'Bir sohbet alıcısı, grup veya konu belirtilmeli.'});
  let recipientIds = [];
  let recipientId = null;
  if (data.to) {
    const recipient = await db.query('SELECT id FROM users WHERE username=$1',[data.to.toLowerCase()]);
    if (!recipient.rowCount) return res.status(404).json({error:'Alıcı bulunamadı.'});
    if (recipient.rows[0].id === req.user.id) return res.status(400).json({error:'Kendinize medya gönderemezsiniz.'});
    recipientId = recipient.rows[0].id;
    recipientIds = [recipientId];
  } else if (data.groupId) {
    const membership = await db.query('SELECT user_id FROM group_members WHERE group_id=$1',[data.groupId]);
    if (!membership.rowCount || !membership.rows.some(x=>x.user_id===req.user.id)) return res.status(403).json({error:'Bu grubun üyesi değilsiniz.'});
    recipientIds = membership.rows.map(x=>x.user_id).filter(x=>x!==req.user.id);
  } else if (data.topicId) {
    const membership = await db.query('SELECT user_id FROM topic_members WHERE topic_id=$1',[data.topicId]);
    if (!membership.rowCount || !membership.rows.some(x=>x.user_id===req.user.id)) return res.status(403).json({error:'Bu konunun katılımcısı değilsiniz.'});
    recipientIds = membership.rows.map(x=>x.user_id).filter(x=>x!==req.user.id);
  }
  const id = randomUUID();
  const objectKey = 'media/' + id + '.bin';
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    if(chunked){
      // Serialize reservations per account; leave old single-object uploads compatible.
      await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[req.user.id]);
      const pending=await client.query('SELECT count(*)::int AS total FROM media_attachments WHERE sender_id=$1 AND part_count IS NOT NULL AND completed_at IS NULL',[req.user.id]);
      if(pending.rows[0].total>=2)throw Object.assign(new Error('Önce bekleyen büyük dosya yüklemesini tamamlayın veya iptal edin.'),{status:409});
    }
    await client.query(
      'INSERT INTO media_attachments(id,sender_id,recipient_id,is_public,object_key,file_name,mime_type,media_type,size_bytes,duration_seconds,part_bytes,part_count,target_room_type,target_room_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)',
      [id,req.user.id,recipientId,data.purpose==='discover',objectKey,data.fileName,data.mimeType,data.mediaType,data.sizeBytes,data.durationSeconds || null,chunked?PART_BYTES:null,chunked?partCount(data.sizeBytes):null,chunked?(data.groupId?'groups':data.topicId?'topics':null):null,chunked?(data.groupId||data.topicId||null):null]
    );
    if (recipientIds.length) {
      for (const userId of recipientIds) await client.query('INSERT INTO media_attachment_recipients(media_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[id,userId]);
    }
    await client.query('COMMIT');
  } catch(error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
  res.status(201).json(chunked?{id,format:PART_FORMAT,partBytes:PART_BYTES,partCount:partCount(data.sizeBytes),recipientIds}:{id, uploadPath: '/media/' + id + '/content', objectKey});
}));
app.put('/api/media/:id/content', auth, express.raw({ type:'application/octet-stream', limit:'105mb' }), asyncRoute(async(req,res) => {
  const q=await db.query('SELECT object_key,size_bytes,is_public FROM media_attachments WHERE id=$1 AND sender_id=$2 AND completed_at IS NULL AND part_count IS NULL',[req.params.id,req.user.id]);
  if(!q.rowCount)return res.status(404).json({error:'Medya yüklemesi bulunamadı.'});
  const expectedBytes=Number(q.rows[0].size_bytes)+(q.rows[0].is_public?0:16);
  if(!Buffer.isBuffer(req.body)||req.body.length!==expectedBytes)return res.status(400).json({error:'Medya boyutu doğrulanamadı.'});
  const uploaded=await fetch(presignMediaUrl('PUT',q.rows[0].object_key,300),{method:'PUT',headers:{'Content-Type':'application/octet-stream'},body:req.body});
  if(!uploaded.ok)return res.status(502).json({error:'Medya depolamaya aktarılamadı.'});
  res.json({ok:true});
}));
const mediaPartObjectKey=(media,index)=>media.object_key+'.part-'+index;
const withOwnedMedia = async(id,actor,fn)=>{
  const client=await db.connect();
  try{
    await client.query('BEGIN');
    const q=await client.query('SELECT * FROM media_attachments WHERE id=$1 AND sender_id=$2 FOR UPDATE',[id,actor]);
    if(!q.rowCount)throw Object.assign(new Error('Medya yüklemesi bulunamadı.'),{status:404});
    const result=await fn(client,q.rows[0]);
    await client.query('COMMIT');return result;
  }catch(error){await client.query('ROLLBACK');throw error;}
  finally{client.release();}
};
app.put('/api/media/:id/parts/:index',auth,mediaPartLimiter,express.raw({type:'application/octet-stream',limit:'5mb'}),asyncRoute(async(req,res)=>{
  const id=uuidSchema.parse(req.params.id),index=z.coerce.number().int().min(0).max(511).parse(req.params.index);
  await withOwnedMedia(id,req.user.id,async(client,media)=>{
    if(!media.part_count||media.completed_at||index>=media.part_count)throw Object.assign(new Error('Bu parça yüklenemez.'),{status:409});
    const expected=partLength(Number(media.size_bytes),index)+AUTH_BYTES;
    if(!Buffer.isBuffer(req.body)||req.body.length!==expected)throw Object.assign(new Error('Parça boyutu doğrulanamadı.'),{status:400});
    const digest=createHash('sha256').update(req.body).digest('hex');
    const existing=await client.query('SELECT cipher_hash FROM media_parts WHERE media_id=$1 AND part_index=$2',[id,index]);
    if(existing.rowCount){
      if(existing.rows[0].cipher_hash!==digest)throw Object.assign(new Error('Parça değiştirilemez.'),{status:409});
      return; // Idempotent retry of exactly the same ciphertext only.
    }
    const previous=await client.query('SELECT count(*)::int AS total FROM media_parts WHERE media_id=$1',[id]);
    if(previous.rows[0].total!==index)throw Object.assign(new Error('Parçaları sırasıyla yükleyin.'),{status:409});
    const key=mediaPartObjectKey(media,index);
    const uploaded=await fetch(presignMediaUrl('PUT',key,300),{method:'PUT',headers:{'Content-Type':'application/octet-stream'},body:req.body,signal:AbortSignal.timeout(60000)});
    if(!uploaded.ok)throw Object.assign(new Error('Parça depolamaya aktarılamadı.'),{status:502});
    const stored=await fetch(presignMediaUrl('HEAD',key,60),{method:'HEAD',signal:AbortSignal.timeout(15000)});
    if(!stored.ok||Number(stored.headers.get('content-length'))!==expected)throw Object.assign(new Error('Parça depolama boyutu doğrulanamadı.'),{status:502});
    await client.query('INSERT INTO media_parts(media_id,part_index,cipher_bytes,cipher_hash) VALUES($1,$2,$3,$4)',[id,index,expected,digest]);
  });
  res.json({ok:true});
}));
app.post('/api/media/:id/complete', auth, asyncRoute(async (req,res) => {
  const id=uuidSchema.parse(req.params.id);
  await withOwnedMedia(id,req.user.id,async(client,media)=>{
    if(media.completed_at)return;
    if(media.part_count){
      const parts=await client.query('SELECT part_index,cipher_bytes FROM media_parts WHERE media_id=$1 ORDER BY part_index',[id]);
      if(parts.rowCount!==media.part_count||parts.rows.some((p,i)=>p.part_index!==i||p.cipher_bytes!==partLength(Number(media.size_bytes),i)+AUTH_BYTES))
        throw Object.assign(new Error('Eksik veya geçersiz parçalar var.'),{status:400});
      if(media.target_room_id){
        const t=roomTables[media.target_room_type];
        if(!t)throw Object.assign(new Error('Sohbet bulunamadı.'),{status:404});
        const locked=await client.query(`SELECT id FROM ${t.room} WHERE id=$1 FOR SHARE`,[media.target_room_id]);
        if(!locked.rowCount)throw Object.assign(new Error('Sohbet bulunamadı.'),{status:404});
        const actual=await client.query(`SELECT user_id FROM ${t.members} WHERE ${t.key}=$1`,[media.target_room_id]);
        const expected=await client.query('SELECT user_id FROM media_attachment_recipients WHERE media_id=$1',[id]);
        const allowed=new Set(expected.rows.map(x=>x.user_id));
        if(!actual.rows.some(x=>x.user_id===req.user.id)||actual.rowCount!==allowed.size+1||actual.rows.some(x=>x.user_id!==req.user.id&&!allowed.has(x.user_id)))
          throw Object.assign(new Error('Sohbet üyeleri değişti; dosyayı yeniden gönderin.'),{status:409});
      }
    }else{
      const check=await fetch(presignMediaUrl('HEAD',media.object_key,60),{method:'HEAD'});
      if(!check.ok)throw Object.assign(new Error('Medya dosyası depolamaya ulaşmadı.'),{status:400});
      const expectedBytes=Number(media.size_bytes)+(media.is_public?0:16);
      if (Number(check.headers.get('content-length')) !== expectedBytes)throw Object.assign(new Error('Depolanan medya boyutu doğrulanamadı.'),{status:400});
    }
    await client.query('UPDATE media_attachments SET completed_at=COALESCE(completed_at,now()) WHERE id=$1 AND sender_id=$2',[id,req.user.id]);
  });
  res.json({ok:true});
}));
const findReadableMedia = (id, userId) => db.query(
    `SELECT ma.object_key,ma.file_name AS "fileName",ma.mime_type AS "mimeType",ma.media_type AS "mediaType",ma.size_bytes AS "sizeBytes",ma.duration_seconds AS "durationSeconds",ma.part_bytes AS "partBytes",ma.part_count AS "partCount"
     FROM media_attachments ma
     WHERE ma.id=$1 AND (ma.sender_id=$2 OR ma.recipient_id=$2 OR ma.is_public=true OR EXISTS(SELECT 1 FROM media_attachment_recipients mar WHERE mar.media_id=ma.id AND mar.user_id=$2)) AND ma.completed_at IS NOT NULL`,
    [id,userId]
  );
app.get('/api/media/pending-uploads',auth,asyncRoute(async(req,res)=>{
 const rows=await db.query('SELECT id,file_name AS "fileName",size_bytes AS "sizeBytes",created_at AS "createdAt" FROM media_attachments WHERE sender_id=$1 AND part_count IS NOT NULL AND completed_at IS NULL ORDER BY created_at',[req.user.id]);
 res.json({uploads:rows.rows});
}));
app.get('/api/media/:id', auth, asyncRoute(async (req,res) => {
  const q=await findReadableMedia(uuidSchema.parse(req.params.id),req.user.id);
  if(!q.rowCount)return res.status(404).json({error:'Medya bulunamadı veya henüz hazır değil.'});
  const item=q.rows[0];
  if(item.partCount){
    const {object_key,...metadata}=item;
    return res.json({...metadata,format:PART_FORMAT});
  }
  res.json({...item,downloadPath:'/api/media/'+req.params.id+'/content',downloadUrl:presignMediaUrl('GET',item.object_key,900)});
}));
app.get('/api/media/:id/content', auth, asyncRoute(async (req,res) => {
  const q=await findReadableMedia(uuidSchema.parse(req.params.id),req.user.id);
  if(!q.rowCount)return res.status(404).json({error:'Medya bulunamadı veya henüz hazır değil.'});
  if(q.rows[0].partCount)return res.status(409).json({error:'Bu dosya için Naber’in yeni sürümü gerekir.'});
  const abort=new AbortController();
  res.once('close',()=>abort.abort());
  const response=await fetch(presignMediaUrl('GET',q.rows[0].object_key,900),{signal:abort.signal});
  if(!response.ok || !response.body){
    await response.body?.cancel();
    return res.status(502).json({error:'Medya depolamadan okunamadı.'});
  }
  res.setHeader('Content-Type','application/octet-stream');
  res.setHeader('Cache-Control','private, no-store');
  res.setHeader('Content-Disposition','attachment');
  const length=response.headers.get('content-length');
  if(length)res.setHeader('Content-Length',length);
  try{await pipeline(Readable.fromWeb(response.body),res);}
  catch(error){if(!res.destroyed)res.destroy(error);}
}));
app.get('/api/media/:id/parts/:index',auth,mediaPartLimiter,asyncRoute(async(req,res)=>{
  const id=uuidSchema.parse(req.params.id),index=z.coerce.number().int().min(0).max(511).parse(req.params.index);
  const q=await findReadableMedia(id,req.user.id);
  if(!q.rowCount||!q.rows[0].partCount||index>=q.rows[0].partCount)return res.status(404).json({error:'Dosya parçası bulunamadı.'});
  const media=q.rows[0];
  const part=await db.query('SELECT cipher_bytes FROM media_parts WHERE media_id=$1 AND part_index=$2',[id,index]);
  if(!part.rowCount)return res.status(404).json({error:'Dosya parçası bulunamadı.'});
  const abort=new AbortController();res.once('close',()=>abort.abort());
  const upstream=await fetch(presignMediaUrl('GET',mediaPartObjectKey(media,index),900),{signal:abort.signal});
  const length=part.rows[0].cipher_bytes;
  if(!upstream.ok||!upstream.body||Number(upstream.headers.get('content-length'))!==length){
    await upstream.body?.cancel();return res.status(502).json({error:'Dosya parçası okunamadı veya eksik.'});
  }
  res.setHeader('Content-Type','application/octet-stream');res.setHeader('Cache-Control','private, no-store');res.setHeader('Content-Length',length);
  try{await pipeline(Readable.fromWeb(upstream.body),res);}catch(error){if(!res.destroyed)res.destroy(error);}
}));
app.delete('/api/media/:id', auth, asyncRoute(async (req,res) => {
  const id=uuidSchema.parse(req.params.id);
  try{
    await withOwnedMedia(id,req.user.id,async(client,media)=>{
      if(req.query.pendingOnly==='1'&&(media.completed_at||!media.part_count))throw Object.assign(new Error('Yükleme artık beklemede değil.'),{status:409});
      let keys=[media.object_key];
      if(media.part_count){
        const parts=await client.query('SELECT part_index FROM media_parts WHERE media_id=$1 ORDER BY part_index',[id]);
        keys=parts.rows.map(p=>mediaPartObjectKey(media,p.part_index));
        // A PUT may have reached storage immediately before a database/network failure.
        if(!media.completed_at&&parts.rowCount<media.part_count)keys.push(mediaPartObjectKey(media,parts.rowCount));
      }
      for(let offset=0;offset<keys.length;offset+=8){
        const results=await Promise.all(keys.slice(offset,offset+8).map(key=>fetch(presignMediaUrl('DELETE',key,60),{method:'DELETE'})));
        if(results.some(r=>!r.ok&&r.status!==404))throw Object.assign(new Error('Medya depolamadan silinemedi.'),{status:502});
      }
      await client.query('DELETE FROM media_attachments WHERE id=$1 AND sender_id=$2',[id,req.user.id]);
    });
  }catch(error){if(error.status!==404)throw error;}
  res.json({ok:true});
}));

app.get('/api/conversations', auth, asyncRoute(async (req, res) => {
  const q = await db.query(
    `SELECT peer.id AS "peerId", peer.username AS "username", latest.created_at AS "createdAt",
            CASE WHEN latest.sender_id=$1 THEN latest.sender_ciphertext ELSE latest.ciphertext END AS ciphertext,
            CASE WHEN latest.sender_id=$1 THEN true ELSE false END AS mine,
            COALESCE(unread.count,0)::int AS unread
     FROM (
       SELECT DISTINCT CASE WHEN sender_id=$1 THEN recipient_id ELSE sender_id END AS peer_id
       FROM messages WHERE sender_id=$1 OR recipient_id=$1
     ) peers
     JOIN users peer ON peer.id=peers.peer_id
     JOIN LATERAL (
       SELECT id,sender_id,ciphertext,sender_ciphertext,created_at
       FROM messages
       WHERE (sender_id=$1 AND recipient_id=peers.peer_id) OR (sender_id=peers.peer_id AND recipient_id=$1)
       ORDER BY created_at DESC LIMIT 1
     ) latest ON true
     LEFT JOIN LATERAL (
       SELECT count(*) AS count FROM messages
       WHERE sender_id=peers.peer_id AND recipient_id=$1 AND delivered_at IS NULL
     ) unread ON true
     ORDER BY latest.created_at DESC LIMIT 100`, [req.user.id]
  );
  const conversations = q.rows.map(({ peerId, ...conversation }) => ({
    ...conversation,
    isOnline: sockets.get(peerId)?.readyState === WebSocket.OPEN
  }));
  res.json({ conversations });
}));
app.get('/api/conversations/:username/messages', auth, asyncRoute(async (req, res) => {
  const username = usernameSchema.parse(req.params.username).toLowerCase();
  const peer = await db.query('SELECT id FROM users WHERE username=$1', [username]);
  if (!peer.rowCount) return res.status(404).json({ error: 'Kullanıcı bulunamadı.' });
  const q = await db.query(
    `SELECT m.id, CASE WHEN m.sender_id=$1 THEN m.sender_ciphertext ELSE m.ciphertext END AS ciphertext,
            CASE WHEN m.sender_id=$1 THEN true ELSE false END AS mine,
            CASE WHEN m.sender_id=$1 THEN $2 ELSE $3 END AS "from",
            m.created_at AS "createdAt", m.delivered_at AS "deliveredAt"
     FROM messages m
     WHERE (m.sender_id=$1 AND m.recipient_id=$4) OR (m.sender_id=$4 AND m.recipient_id=$1)
     ORDER BY m.created_at DESC LIMIT 200`,
    [req.user.id, req.user.username, username, peer.rows[0].id]
  );
  res.json({ messages: q.rows.reverse() });
}));
app.get('/api/messages/pending', auth, asyncRoute(async (req, res) => {
  const q = await db.query(
    `SELECT m.id,u.username AS sender,m.ciphertext,m.created_at AS "createdAt"
     FROM messages m JOIN users u ON u.id=m.sender_id
     WHERE m.recipient_id=$1 AND m.delivered_at IS NULL
     ORDER BY m.created_at ASC LIMIT 200`, [req.user.id]
  );
  res.json({ messages: q.rows });
}));
app.post('/api/messages', auth, asyncRoute(async (req, res) => {
  const data = z.object({ to: usernameSchema, ciphertext: z.string().min(20).max(13000000), senderCiphertext: z.string().min(20).max(13000000) }).parse(req.body);
  const recipient = await db.query('SELECT id FROM users WHERE username=$1', [data.to.toLowerCase()]);
  if (!recipient.rowCount) return res.status(404).json({ error: 'Alıcı bulunamadı.' });
  if (recipient.rows[0].id === req.user.id) return res.status(400).json({ error: 'Kendinize mesaj gönderemezsiniz.' });
  const id = randomUUID();
  const saved = await db.query(
    'INSERT INTO messages(id,sender_id,recipient_id,ciphertext,sender_ciphertext) VALUES($1,$2,$3,$4,$5) RETURNING created_at',
    [id, req.user.id, recipient.rows[0].id, data.ciphertext, data.senderCiphertext || null]
  );
  const packet = { type: 'message', id, from: req.user.username, ciphertext: data.ciphertext, createdAt: saved.rows[0].created_at };
  const peer = sockets.get(recipient.rows[0].id);
  if (peer?.readyState === WebSocket.OPEN) { try { peer.send(JSON.stringify(packet)); } catch { /* Mesaj veritabanında bekler. */ } }
  res.status(201).json({ id, createdAt: saved.rows[0].created_at });
}));
app.post('/api/messages/:id/ack', auth, asyncRoute(async (req, res) => {
  await db.query('UPDATE messages SET delivered_at=COALESCE(delivered_at,now()) WHERE id=$1 AND recipient_id=$2', [req.params.id, req.user.id]);
  res.json({ ok: true });
}));



const roomTables = {
  groups: { room:'chat_groups', members:'group_members', key:'group_id', messages:'group_messages' },
  topics: { room:'topics', members:'topic_members', key:'topic_id', messages:'topic_messages' }
};
const withRoomLock = async (mode, id, fn) => {
  const tables=roomTables[mode], client=await db.connect();
  try {
    await client.query('BEGIN');
    const room=await client.query(`SELECT created_by FROM ${tables.room} WHERE id=$1 FOR UPDATE`,[id]);
    if(!room.rowCount)throw Object.assign(new Error('Sohbet bulunamadı.'),{status:404});
    const result=await fn(client,tables,room.rows[0].created_by);
    await client.query('COMMIT');
    return result;
  } catch(error) { await client.query('ROLLBACK'); throw error; }
  finally {client.release();}
};
const requireRoomOwner = (actor, creator) => {
  if(actor!==creator)throw Object.assign(new Error('Bu işlemi yalnızca sohbetin kurucusu yapabilir.'),{status:403});
};
for(const mode of ['groups','topics']){
  app.post('/api/'+mode+'/:id/members',auth,asyncRoute(async(req,res)=>{
    const id=uuidSchema.parse(req.params.id);
    const {members}=z.object({members:z.array(usernameSchema).min(1).max(99)}).parse(req.body);
    const names=[...new Set(members.map(x=>x.toLowerCase()).filter(x=>x!==req.user.username))];
    if(!names.length)return res.status(400).json({error:'Eklenecek kullanıcı adı girin.'});
    const result=await withRoomLock(mode,id,async(client,tables,creator)=>{
      requireRoomOwner(req.user.id,creator);
      const found=await client.query('SELECT id,username FROM users WHERE username=ANY($1::text[])',[names]);
      if(found.rowCount!==names.length)throw Object.assign(new Error('Kullanıcılardan biri bulunamadı.'),{status:400});
      const current=await client.query(`SELECT user_id FROM ${tables.members} WHERE ${tables.key}=$1`,[id]);
      const ids=new Set(current.rows.map(x=>x.user_id));
      const added=found.rows.filter(x=>!ids.has(x.id));
      if(current.rowCount+added.length>100)throw Object.assign(new Error('En fazla 100 kişi eklenebilir.'),{status:400});
      for(const member of added)await client.query(`INSERT INTO ${tables.members}(${tables.key},user_id) VALUES($1,$2)`,[id,member.id]);
      const result=await client.query(`SELECT u.id,u.username,u.public_key AS "publicKey" FROM ${tables.members} m JOIN users u ON u.id=m.user_id WHERE m.${tables.key}=$1 ORDER BY m.joined_at`,[id]);
      return {members:result.rows,added:added.map(x=>x.username)};
    });
    res.status(201).json(result);
  }));
  app.delete('/api/'+mode+'/:id/members/:userId',auth,asyncRoute(async(req,res)=>{
    const id=uuidSchema.parse(req.params.id), userId=uuidSchema.parse(req.params.userId);
    const result=await withRoomLock(mode,id,async(client,tables,creator)=>{
      requireRoomOwner(req.user.id,creator);
      if(userId===creator)throw Object.assign(new Error('Kurucu çıkarılamaz.'),{status:400});
      await client.query(`DELETE FROM ${tables.members} WHERE ${tables.key}=$1 AND user_id=$2`,[id,userId]);
      const rows=await client.query(`SELECT u.id,u.username,u.public_key AS "publicKey" FROM ${tables.members} m JOIN users u ON u.id=m.user_id WHERE m.${tables.key}=$1 ORDER BY m.joined_at`,[id]);
      return {members:rows.rows};
    });
    res.json(result);
  }));
  app.delete('/api/'+mode+'/:id',auth,asyncRoute(async(req,res)=>{
    const id=uuidSchema.parse(req.params.id);
    await withRoomLock(mode,id,async(client,tables,creator)=>{
      requireRoomOwner(req.user.id,creator);
      // Room history and membership cascade; accounts and independently authorized media are untouched.
      await client.query(`DELETE FROM ${tables.room} WHERE id=$1`,[id]);
    });
    res.json({ok:true});
  }));
}
const saveRoomCiphertexts = (mode,id,actor,ciphertexts) => withRoomLock(mode,id,async(client,tables)=>{
  const members=await client.query(`SELECT user_id FROM ${tables.members} WHERE ${tables.key}=$1`,[id]);
  const allowed=new Set(members.rows.map(x=>x.user_id));
  if(!allowed.has(actor))throw Object.assign(new Error('Bu sohbetin üyesi değilsiniz.'),{status:403});
  if(Object.keys(ciphertexts).length!==allowed.size||Object.keys(ciphertexts).some(x=>!allowed.has(x)))
    throw Object.assign(new Error('Üye listesi değişti; yeniden deneyin.'),{status:409});
  const messageId=randomUUID();
  const saved=await client.query(`INSERT INTO ${tables.messages}(id,${tables.key},sender_id,ciphertexts) VALUES($1,$2,$3,$4::jsonb) RETURNING created_at`,[messageId,id,actor,JSON.stringify(ciphertexts)]);
  return {id:messageId,createdAt:saved.rows[0].created_at};
});

app.get('/api/groups', auth, asyncRoute(async (req, res) => {
  const q = await db.query(
    `SELECT g.id,g.name,g.created_at AS "createdAt",u.username AS "createdBy",
            (SELECT count(*)::int FROM group_members gm2 WHERE gm2.group_id=g.id) AS "memberCount"
     FROM chat_groups g JOIN group_members gm ON gm.group_id=g.id
     JOIN users u ON u.id=g.created_by
     WHERE gm.user_id=$1 ORDER BY g.created_at DESC`, [req.user.id]
  );
  res.json({ groups: q.rows });
}));
app.post('/api/groups', auth, asyncRoute(async (req, res) => {
  const data = z.object({
    name: z.string().trim().min(1).max(80),
    members: z.array(usernameSchema).min(1).max(99)
  }).parse(req.body);
  const names = [...new Set([req.user.username, ...data.members.map(x => x.toLowerCase())])];
  const found = await db.query('SELECT id,username FROM users WHERE username=ANY($1::text[])', [names]);
  if (found.rowCount !== names.length) return res.status(400).json({ error: 'Üyelerden biri bulunamadı.' });
  const id = randomUUID();
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query('INSERT INTO chat_groups(id,name,created_by) VALUES($1,$2,$3)', [id,data.name,req.user.id]);
    for (const member of found.rows) await client.query('INSERT INTO group_members(group_id,user_id) VALUES($1,$2)', [id,member.id]);
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
  res.status(201).json({ id,name:data.name,members:found.rows.map(x=>x.username) });
}));
app.get('/api/groups/:id/members', auth, asyncRoute(async (req,res)=>{
 const membership=await db.query('SELECT u.username AS creator FROM group_members m JOIN chat_groups r ON r.id=m.group_id JOIN users u ON u.id=r.created_by WHERE m.group_id=$1 AND m.user_id=$2',[req.params.id,req.user.id]);
 if(!membership.rowCount)return res.status(404).json({error:'Grup bulunamadı.'});
 const q=await db.query('SELECT u.id,u.username,u.public_key AS "publicKey" FROM group_members gm JOIN users u ON u.id=gm.user_id WHERE gm.group_id=$1 ORDER BY gm.joined_at',[req.params.id]);
 res.json({members:q.rows,createdBy:membership.rows[0].creator});
}));
app.get('/api/groups/:id/messages', auth, asyncRoute(async (req, res) => {
  const membership = await db.query('SELECT 1 FROM group_members WHERE group_id=$1 AND user_id=$2', [req.params.id,req.user.id]);
  if (!membership.rowCount) return res.status(404).json({ error: 'Grup bulunamadı.' });
  const q = await db.query(
    `SELECT gm.id,u.username AS sender,gm.ciphertexts->>$2 AS ciphertext,gm.created_at AS "createdAt"
     FROM group_messages gm JOIN users u ON u.id=gm.sender_id
     WHERE gm.group_id=$1 AND gm.ciphertexts ? $2 ORDER BY gm.created_at DESC LIMIT 200`,
    [req.params.id,req.user.id]
  );
  res.json({ messages:q.rows.reverse() });
}));
app.post('/api/groups/:id/messages', auth, asyncRoute(async (req, res) => {
  const data = z.object({ ciphertexts:z.record(z.string(), z.string().min(20).max(13000000)).refine(x=>Object.keys(x).length<=100) }).parse(req.body);
  const saved=await saveRoomCiphertexts('groups',uuidSchema.parse(req.params.id),req.user.id,data.ciphertexts);
  const id=saved.id;
  for (const [userId,ciphertext] of Object.entries(data.ciphertexts)) {
    const socket=sockets.get(userId);
    if (socket?.readyState===WebSocket.OPEN) {
      try { socket.send(JSON.stringify({type:'group_message',id,groupId:req.params.id,from:req.user.username,ciphertext,createdAt:saved.createdAt})); } catch {}
    }
  }
  res.status(201).json({id,createdAt:saved.createdAt});
}));
// Topic-based conversations: each topic is a named case/event with its own E2E-encrypted thread.
app.get('/api/topics', auth, asyncRoute(async (req,res)=>{
 const q=await db.query(
  `SELECT t.id,t.title,t.created_at AS "createdAt",u.username AS "createdBy",
   (SELECT count(*)::int FROM topic_members tm2 WHERE tm2.topic_id=t.id) AS "memberCount"
   FROM topics t JOIN topic_members tm ON tm.topic_id=t.id JOIN users u ON u.id=t.created_by
   WHERE tm.user_id=$1 ORDER BY t.title COLLATE "C" ASC`,[req.user.id]);
 res.json({topics:q.rows});
}));
app.post('/api/topics', auth, asyncRoute(async (req,res)=>{
 const data=z.object({title:z.string().trim().min(1).max(120),members:z.array(usernameSchema).max(99).default([])}).parse(req.body);
 const names=[...new Set([req.user.username,...data.members.map(x=>x.toLowerCase())])];
 const found=await db.query('SELECT id,username FROM users WHERE username=ANY($1::text[])',[names]);
 if(found.rowCount!==names.length)return res.status(400).json({error:'Katılımcılardan biri bulunamadı.'});
 const id=randomUUID(),client=await db.connect();
 try{
  await client.query('BEGIN');
  await client.query('INSERT INTO topics(id,title,created_by) VALUES($1,$2,$3)',[id,data.title,req.user.id]);
  for(const member of found.rows)await client.query('INSERT INTO topic_members(topic_id,user_id) VALUES($1,$2)',[id,member.id]);
  await client.query('COMMIT');
 }catch(error){await client.query('ROLLBACK');throw error}finally{client.release()}
 res.status(201).json({id,title:data.title,members:found.rows.map(x=>x.username)});
}));
app.get('/api/topics/:id/members', auth, asyncRoute(async(req,res)=>{
 const membership=await db.query('SELECT u.username AS creator FROM topic_members m JOIN topics r ON r.id=m.topic_id JOIN users u ON u.id=r.created_by WHERE m.topic_id=$1 AND m.user_id=$2',[req.params.id,req.user.id]);
 if(!membership.rowCount)return res.status(404).json({error:'Konu bulunamadı.'});
 const q=await db.query('SELECT u.id,u.username,u.public_key AS "publicKey" FROM topic_members tm JOIN users u ON u.id=tm.user_id WHERE tm.topic_id=$1 ORDER BY tm.joined_at',[req.params.id]);
 res.json({members:q.rows,createdBy:membership.rows[0].creator});
}));
app.get('/api/topics/:id/messages', auth, asyncRoute(async(req,res)=>{
 const membership=await db.query('SELECT 1 FROM topic_members WHERE topic_id=$1 AND user_id=$2',[req.params.id,req.user.id]);
 if(!membership.rowCount)return res.status(404).json({error:'Konu bulunamadı.'});
 const q=await db.query(
  `SELECT tm.id,u.username AS sender,tm.ciphertexts->>$2 AS ciphertext,tm.created_at AS "createdAt"
   FROM topic_messages tm JOIN users u ON u.id=tm.sender_id
   WHERE tm.topic_id=$1 AND tm.ciphertexts ? $2 ORDER BY tm.created_at DESC LIMIT 300`,
  [req.params.id,req.user.id]);
 res.json({messages:q.rows.reverse()});
}));
app.post('/api/topics/:id/messages', auth, asyncRoute(async(req,res)=>{
 const data=z.object({ciphertexts:z.record(z.string(), z.string().min(20).max(13000000))}).parse(req.body);
 const saved=await saveRoomCiphertexts('topics',uuidSchema.parse(req.params.id),req.user.id,data.ciphertexts);
 res.status(201).json(saved);
}));

app.get('/api/statuses', auth, asyncRoute(async (req, res) => {
  await db.query('DELETE FROM statuses WHERE expires_at<=now()');
  const q=await db.query(
    `SELECT s.id,u.username AS owner,s.ciphertexts->>$1 AS ciphertext,
            s.created_at AS "createdAt",s.expires_at AS "expiresAt"
     FROM statuses s JOIN users u ON u.id=s.owner_id
     WHERE s.expires_at>now() AND s.ciphertexts ? $1
     ORDER BY s.created_at DESC LIMIT 500`,[req.user.id]
  );
  res.json({statuses:q.rows});
}));
app.post('/api/statuses', auth, asyncRoute(async (req, res) => {
  const data=z.object({
    ciphertexts:z.record(z.string(), z.string().min(20).max(13000000)).refine(x=>Object.keys(x).length>0&&Object.keys(x).length<=500),
    durationHours:z.number().int().min(1).max(24).default(24)
  }).parse(req.body);
  const recipients=Object.keys(data.ciphertexts);
  const found=await db.query('SELECT id FROM users WHERE id=ANY($1::uuid[])',[recipients]);
  if(found.rowCount!==recipients.length) return res.status(400).json({error:'Durum alıcılarından biri bulunamadı.'});
  const id=randomUUID();
  const q=await db.query(
    `INSERT INTO statuses(id,owner_id,ciphertexts,expires_at)
     VALUES($1,$2,$3::jsonb,now()+($4::text||' hours')::interval)
     RETURNING created_at,expires_at`,
    [id,req.user.id,JSON.stringify(data.ciphertexts),data.durationHours]
  );
  res.status(201).json({id,createdAt:q.rows[0].created_at,expiresAt:q.rows[0].expires_at});
}));
app.delete('/api/statuses/:id', auth, asyncRoute(async (req, res) => {
  const q=await db.query('DELETE FROM statuses WHERE id=$1 AND owner_id=$2 RETURNING id',[req.params.id,req.user.id]);
  if(!q.rowCount) return res.status(404).json({error:'Durum bulunamadı.'});
  res.json({ok:true});
}));

// Naber Keşfet: public-feed posts with independent like and eye-support toggles.
app.get('/api/discover/posts', auth, asyncRoute(async(req,res)=>{
 const filter=z.object({q:z.string().trim().max(120).default(''),author:usernameSchema.optional(),id:uuidSchema.optional(),offset:z.coerce.number().int().min(0).max(10000).default(0)}).parse(req.query);
 const q=await db.query(`
  SELECT p.id,p.caption,p.media_data AS "mediaData",p.media_type AS "mediaType",ma.id AS "storedMediaId",ma.object_key AS "storedObjectKey",
         p.created_at AS "createdAt",u.username AS author,
         (SELECT count(*)::int FROM discover_likes l WHERE l.post_id=p.id) AS "likeCount",
         (SELECT count(*)::int FROM discover_boosts b WHERE b.post_id=p.id) AS "boostCount",
         (SELECT count(*)::int FROM discover_comments c WHERE c.post_id=p.id) AS "commentCount",
         EXISTS(SELECT 1 FROM discover_likes l WHERE l.post_id=p.id AND l.user_id=$1) AS "liked",
         EXISTS(SELECT 1 FROM discover_boosts b WHERE b.post_id=p.id AND b.user_id=$1) AS "boosted"
  FROM discover_posts p JOIN users u ON u.id=p.author_id LEFT JOIN media_attachments ma ON p.media_data='media:'||ma.id::text AND ma.is_public=true AND ma.completed_at IS NOT NULL
  WHERE ($2='' OR strpos(lower(p.caption),lower($2))>0 OR strpos(lower(u.username),lower($2))>0) AND ($3='' OR u.username=$3) AND ($5::uuid IS NULL OR p.id=$5::uuid)
  ORDER BY ((SELECT count(*) FROM discover_boosts b WHERE b.post_id=p.id)*3 +
            (SELECT count(*) FROM discover_likes l WHERE l.post_id=p.id)) DESC,
           p.created_at DESC,p.id DESC LIMIT 100 OFFSET $4`,[req.user.id,filter.q.replace(/^@/,''),filter.author?.toLowerCase()||'',filter.offset,filter.id||null]);
 const ids=q.rows.map(x=>x.id);
 let comments=[];
 if(ids.length) comments=(await db.query(`
  SELECT c.id,c.post_id AS "postId",c.body,u.username AS author,c.created_at AS "createdAt"
  FROM discover_comments c JOIN users u ON u.id=c.user_id
  WHERE c.post_id=ANY($1::uuid[]) ORDER BY c.created_at ASC`,[ids])).rows;
 res.json({posts:q.rows.map(p=>{const {storedObjectKey,...post}=p;return {...post,mediaPath:storedObjectKey?'/api/discover/posts/'+p.id+'/media':null,mediaData:storedObjectKey?presignMediaUrl('GET',storedObjectKey,900):p.mediaData,comments:comments.filter(c=>c.postId===p.id)}})});
}));
app.get('/api/discover/posts/:id/media',auth,asyncRoute(async(req,res)=>{
 const q=await db.query(`SELECT ma.object_key,ma.mime_type FROM discover_posts p JOIN media_attachments ma ON p.media_data='media:'||ma.id::text WHERE p.id=$1 AND ma.is_public=true AND ma.completed_at IS NOT NULL AND ma.media_type=p.media_type`,[uuidSchema.parse(req.params.id)]);
 if(!q.rowCount)return res.status(404).json({error:'Paylaşım bulunamadı.'});
 const range=req.headers.range;
 if(range&&!/^bytes=(?:[0-9]+-[0-9]*|-[0-9]+)$/.test(range))return res.status(416).end();
 const abort=new AbortController();res.once('close',()=>abort.abort());
 const upstream=await fetch(presignMediaUrl('GET',q.rows[0].object_key,900),{signal:abort.signal,headers:range?{Range:range}:{}});
 if(upstream.status===416){await upstream.body?.cancel();const contentRange=upstream.headers.get('content-range');if(contentRange)res.setHeader('Content-Range',contentRange);return res.status(416).end();}
 if(!upstream.ok||!upstream.body){await upstream.body?.cancel();return res.status(502).json({error:'Paylaşım medyası okunamadı.'});}
 res.status(upstream.status);
 res.setHeader('Content-Type',q.rows[0].mime_type);
 res.setHeader('Cache-Control','private, no-store');
 for(const header of ['content-length','content-range','accept-ranges']){const value=upstream.headers.get(header);if(value)res.setHeader(header,value);}
 try{await pipeline(Readable.fromWeb(upstream.body),res);}catch(error){if(!res.destroyed)res.destroy(error);}

}));
app.post('/api/discover/posts', auth, asyncRoute(async(req,res)=>{
 const data=z.object({
  caption:z.string().max(2000).default(''),
  mediaId:z.string().uuid(),
  mediaType:z.enum(['image','video'])
 }).parse(req.body);
 const media=await db.query('SELECT id FROM media_attachments WHERE id=$1 AND sender_id=$2 AND is_public=true AND completed_at IS NOT NULL AND media_type=$3',[data.mediaId,req.user.id,data.mediaType]);
 if(!media.rowCount)return res.status(400).json({error:'Yüklenen medya bulunamadı veya hazır değil.'});
 const id=randomUUID();
 const q=await db.query('INSERT INTO discover_posts(id,author_id,caption,media_data,media_type) VALUES($1,$2,$3,$4,$5) RETURNING created_at',[id,req.user.id,data.caption,'media:'+data.mediaId,data.mediaType]);
 res.status(201).json({id,createdAt:q.rows[0].created_at});
}));
app.post('/api/discover/posts/:id/like', auth, asyncRoute(async(req,res)=>{
 const exists=await db.query('SELECT 1 FROM discover_posts WHERE id=$1',[req.params.id]);
 if(!exists.rowCount)return res.status(404).json({error:'Paylaşım bulunamadı.'});
 const q=await db.query('DELETE FROM discover_likes WHERE post_id=$1 AND user_id=$2 RETURNING post_id',[req.params.id,req.user.id]);
 const active=!q.rowCount;
 if(active)await db.query('INSERT INTO discover_likes(post_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[req.params.id,req.user.id]);
 const count=await db.query('SELECT count(*)::int AS count FROM discover_likes WHERE post_id=$1',[req.params.id]);
 res.json({active,count:count.rows[0].count});
}));
app.post('/api/discover/posts/:id/boost', auth, asyncRoute(async(req,res)=>{
 const exists=await db.query('SELECT 1 FROM discover_posts WHERE id=$1',[req.params.id]);
 if(!exists.rowCount)return res.status(404).json({error:'Paylaşım bulunamadı.'});
 const q=await db.query('DELETE FROM discover_boosts WHERE post_id=$1 AND user_id=$2 RETURNING post_id',[req.params.id,req.user.id]);
 const active=!q.rowCount;
 if(active)await db.query('INSERT INTO discover_boosts(post_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[req.params.id,req.user.id]);
 const count=await db.query('SELECT count(*)::int AS count FROM discover_boosts WHERE post_id=$1',[req.params.id]);
 res.json({active,count:count.rows[0].count});
}));
app.post('/api/discover/posts/:id/comments', auth, asyncRoute(async(req,res)=>{
 const data=z.object({body:z.string().trim().min(1).max(1000)}).parse(req.body);
 const exists=await db.query('SELECT 1 FROM discover_posts WHERE id=$1',[req.params.id]);
 if(!exists.rowCount)return res.status(404).json({error:'Paylaşım bulunamadı.'});
 const id=randomUUID();
 const q=await db.query('INSERT INTO discover_comments(id,post_id,user_id,body) VALUES($1,$2,$3,$4) RETURNING created_at',[id,req.params.id,req.user.id,data.body]);
 res.status(201).json({id,body:data.body,author:req.user.username,createdAt:q.rows[0].created_at});
}));

// Public profile link: browser fallback that opens the installed mobile app.
app.get('/u/:username', asyncRoute(async (req, res) => {
  const username = usernameSchema.parse(req.params.username).toLowerCase();
  const q = await db.query('SELECT username FROM users WHERE username=$1', [username]);
  if (!q.rowCount) return res.status(404).type('html').send('<!doctype html><meta charset=\"utf-8\"><title>Naber</title><h1>Kullanıcı bulunamadı</h1>');
  const safeName = q.rows[0].username;
  const deepLink = `naber://user/${encodeURIComponent(safeName)}`;
  res.set('Cache-Control', 'no-store');
  res.type('html').send(`<!doctype html><html lang=\"tr\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><meta name=\"robots\" content=\"noindex\"><title>Naber — @${safeName}</title><style>body{font:16px system-ui;background:#f5f6fa;color:#202438;display:grid;place-items:center;min-height:90vh;margin:0}.card{background:white;padding:28px;border-radius:18px;max-width:360px;text-align:center}a{display:inline-block;background:#5268ee;color:white;text-decoration:none;padding:14px 22px;border-radius:12px;font-weight:700}</style></head><body><main class=\"card\"><h1 aria-label=\"Naber\">NBR</h1><p><b>@${safeName}</b> ile sohbet başlat</p><a href=\"${deepLink}\">Naber uygulamasında aç</a><p>Uygulama yüklü değilse önce Naber’i yükleyin.</p></main><script>setTimeout(()=>{location.href=${JSON.stringify(deepLink)}},350)</script></body></html>`);
}));

app.use((error, _req, res, _next) => {
  if (error instanceof z.ZodError) return res.status(400).json({ error: 'Girilen bilgiler geçersiz.' });
  if (error.status) return res.status(error.status).json({ error: error.message });
  console.error(error);
  res.status(500).json({ error: 'Sunucu hatası.' });
});

await init();
const server = app.listen(PORT, () => console.log(`Naber API ${PORT} portunda çalışıyor.`));
const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', async (req, socket, head) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const token = url.searchParams.get('token');
    if (url.pathname !== '/ws' || !token) return socket.destroy();
    const q = await db.query('SELECT user_id FROM sessions WHERE token_hash=$1 AND expires_at>now()', [hash(token)]);
    if (!q.rowCount) return socket.destroy();
    wss.handleUpgrade(req, socket, head, ws => {
      ws.userId = q.rows[0].user_id;
      wss.emit('connection', ws);
    });
  } catch { socket.destroy(); }
});
wss.on('connection', ws => {
  const previous = sockets.get(ws.userId);
  if (previous) previous.close();
  sockets.set(ws.userId, ws);
  ws.on('message', async raw => {
    try {
      const message = JSON.parse(raw.toString());
      if (message.type === 'ack' && typeof message.id === 'string') {
        await db.query('UPDATE messages SET delivered_at=COALESCE(delivered_at,now()) WHERE id=$1 AND recipient_id=$2', [message.id, ws.userId]);
      }
      if (message.type === 'call_signal' && typeof message.to === 'string' && message.signal && typeof message.signal === 'object') {
        const rawSignal = JSON.stringify(message.signal);
        if (rawSignal.length > 64000) return;
        const signalType = message.signal.type;
        if (!['offer','answer','ice','hangup','decline','busy'].includes(signalType)) return;
        const target = await db.query('SELECT id, username FROM users WHERE username=$1', [message.to.toLowerCase()]);
        if (!target.rowCount || target.rows[0].id === ws.userId) return;
        const recipientSocket = sockets.get(target.rows[0].id);
        if (recipientSocket?.readyState === WebSocket.OPEN) {
          recipientSocket.send(JSON.stringify({ type: 'call_signal', from: (await db.query('SELECT username FROM users WHERE id=$1',[ws.userId])).rows[0]?.username || '', signal: message.signal }));
        } else if (signalType === 'offer') {
          ws.send(JSON.stringify({ type: 'call_signal', from: target.rows[0].username, signal: { type: 'unavailable' } }));
        }
      }
      if (message.type === 'ping') ws.send(JSON.stringify({ type: 'pong' }));
    } catch { /* Geçersiz WS paketi yok sayılır. */ }
  });
  ws.on('close', () => { if (sockets.get(ws.userId) === ws) sockets.delete(ws.userId); });
});

async function shutdown() {
  server.close();
  for (const socket of sockets.values()) socket.close();
  await db.end();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
