import bcrypt from 'bcryptjs';

const ALLOWED_ORIGINS = new Set([
  'https://getmayos.com',
  'https://www.getmayos.com',
  'https://partner.getmayos.com',
  'https://mayos.app',
]);

const SESSION_TTL_SEC = 30 * 24 * 60 * 60;
const PBKDF2_ITERATIONS = 100000;
const DOMAIN = 'partner.mayos.app';

const validUser = (u) => typeof u === 'string' && /^[a-z0-9._-]{3,40}$/.test(u);
const validPw = (p) => typeof p === 'string' && p.length >= 10 && p.length <= 72;

function corsHeaders(req) {
  const origin = req.headers.get('Origin') || '';
  const allow =
    ALLOWED_ORIGINS.has(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)
      ? origin
      : 'https://getmayos.com';
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Headers': 'authorization, content-type',
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
    Vary: 'Origin',
  };
}

function json(req, body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders(req), 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function b64urlEncode(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64urlDecode(str) {
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
  const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    key,
    256,
  );
  return `pbkdf2$${PBKDF2_ITERATIONS}$${b64urlEncode(salt)}$${b64urlEncode(new Uint8Array(bits))}`;
}

export async function verifyPassword(password, storedHash) {
  if (!storedHash || typeof password !== 'string') return { ok: false, needsUpgrade: false };
  if (storedHash.startsWith('pbkdf2$')) {
    const [, iterStr, saltB64, hashB64] = storedHash.split('$');
    const iterations = Number(iterStr);
    if (!Number.isFinite(iterations) || iterations < 10000) return { ok: false, needsUpgrade: false };
    const salt = b64urlDecode(saltB64);
    const expected = b64urlDecode(hashB64);
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(password),
      'PBKDF2',
      false,
      ['deriveBits'],
    );
    const bits = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
      key,
      expected.length * 8,
    );
    return { ok: timingSafeEqual(new Uint8Array(bits), expected), needsUpgrade: false };
  }
  if (/^\$2[aby]\$/.test(storedHash)) {
    const ok = bcrypt.compareSync(password, storedHash);
    return { ok, needsUpgrade: ok };
  }
  return { ok: false, needsUpgrade: false };
}

async function hmacKey(secret) {
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify'],
  );
}

export async function signToken(payload, secret) {
  const header = b64urlEncode(new TextEncoder().encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const body = b64urlEncode(new TextEncoder().encode(JSON.stringify(payload)));
  const data = `${header}.${body}`;
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret), new TextEncoder().encode(data));
  return `${data}.${b64urlEncode(new Uint8Array(sig))}`;
}

export async function verifyToken(token, secret, nowSec = Math.floor(Date.now() / 1000)) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  const ok = await crypto.subtle.verify(
    'HMAC',
    await hmacKey(secret),
    b64urlDecode(sig),
    new TextEncoder().encode(`${header}.${body}`),
  );
  if (!ok) return null;
  try {
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(body)));
    if (!payload?.sub || typeof payload.exp !== 'number' || payload.exp < nowSec) return null;
    return payload;
  } catch {
    return null;
  }
}

function publicUser(row) {
  if (!row) return null;
  return {
    user_id: row.user_id,
    role: row.role,
    username: row.username,
    org_name: row.org_name ?? null,
    contact_name: row.contact_name ?? null,
    created_at: row.created_at,
  };
}

function parseResponseRow(row) {
  if (!row) return null;
  const safeParse = (s) => {
    if (s && typeof s === 'object') return s;
    try { return JSON.parse(s || '{}'); } catch { return {}; }
  };
  return {
    user_id: row.user_id,
    answers: safeParse(row.answers),
    status: row.status,
    admin_notes: row.admin_notes ?? null,
    admin_data: safeParse(row.admin_data),
    updated_at: row.updated_at,
    submitted_at: row.submitted_at ?? null,
  };
}

async function requireAuth(req, env) {
  const hdr = req.headers.get('Authorization') || '';
  const token = hdr.startsWith('Bearer ') ? hdr.slice(7).trim() : '';
  const payload = await verifyToken(token, env.SESSION_SECRET);
  if (!payload) return null;
  const user = await env.DB.prepare(
    'SELECT user_id, username, role, org_name, contact_name, created_at FROM users WHERE user_id = ?',
  ).bind(payload.sub).first();
  return user || null;
}

async function readJson(req) {
  try { return await req.json(); } catch { return null; }
}

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(req) });
    const url = new URL(req.url);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';

    if (req.method === 'GET' && pathname === '/health') {
      return json(req, { ok: true, service: 'mayos-survey' });
    }

    if (req.method === 'POST' && pathname === '/auth/login') {
      const body = await readJson(req);
      if (!body) return json(req, { error: 'Dữ liệu không hợp lệ' }, 400);
      let rawUser = String(body.username ?? body.email ?? '').trim().toLowerCase();
      if (rawUser.endsWith(`@${DOMAIN}`)) rawUser = rawUser.slice(0, -(DOMAIN.length + 1));
      const password = String(body.password ?? '');
      if (!rawUser || !password) return json(req, { error: 'Sai tên đăng nhập hoặc mật khẩu.' }, 401);

      const user = await env.DB.prepare(
        'SELECT user_id, username, role, org_name, contact_name, password_hash, created_at FROM users WHERE username = ?',
      ).bind(rawUser).first();
      if (!user) return json(req, { error: 'Sai tên đăng nhập hoặc mật khẩu.' }, 401);

      const check = await verifyPassword(password, user.password_hash);
      if (!check.ok) return json(req, { error: 'Sai tên đăng nhập hoặc mật khẩu.' }, 401);

      if (check.needsUpgrade) {
        const upgraded = await hashPassword(password);
        await env.DB.prepare('UPDATE users SET password_hash = ? WHERE user_id = ?')
          .bind(upgraded, user.user_id)
          .run();
      }

      const nowSec = Math.floor(Date.now() / 1000);
      const token = await signToken(
        { sub: user.user_id, role: user.role, username: user.username, exp: nowSec + SESSION_TTL_SEC },
        env.SESSION_SECRET,
      );
      return json(req, { token, user: publicUser(user) });
    }

    const me = await requireAuth(req, env);
    if (!me) return json(req, { error: 'Chưa đăng nhập' }, 401);

    if (req.method === 'GET' && pathname === '/auth/me') {
      return json(req, { user: publicUser(me) });
    }

    if (req.method === 'POST' && pathname === '/auth/password') {
      const body = await readJson(req);
      if (!body || !validPw(body.password)) {
        return json(req, { error: 'Mật khẩu tối thiểu 10 ký tự' }, 400);
      }
      const nextHash = await hashPassword(body.password);
      await env.DB.prepare('UPDATE users SET password_hash = ? WHERE user_id = ?')
        .bind(nextHash, me.user_id)
        .run();
      return json(req, { ok: true });
    }

    if (req.method === 'GET' && pathname === '/survey/me') {
      const row = await env.DB.prepare('SELECT * FROM survey_responses WHERE user_id = ?')
        .bind(me.user_id)
        .first();
      return json(req, { response: parseResponseRow(row) });
    }

    if (req.method === 'POST' && pathname === '/survey/me') {
      const now = new Date().toISOString();
      await env.DB.prepare(
        `INSERT OR IGNORE INTO survey_responses (user_id, answers, status, admin_notes, admin_data, updated_at, submitted_at)
         VALUES (?, '{}', 'draft', NULL, '{}', ?, NULL)`,
      ).bind(me.user_id, now).run();
      const row = await env.DB.prepare('SELECT * FROM survey_responses WHERE user_id = ?')
        .bind(me.user_id)
        .first();
      return json(req, { response: parseResponseRow(row) });
    }

    if (req.method === 'PATCH' && pathname === '/survey/me') {
      const body = await readJson(req);
      if (!body) return json(req, { error: 'Dữ liệu không hợp lệ' }, 400);
      const existing = await env.DB.prepare('SELECT * FROM survey_responses WHERE user_id = ?')
        .bind(me.user_id)
        .first();
      if (!existing) return json(req, { error: 'Chưa có bài khảo sát' }, 404);
      if (existing.status === 'submitted') {
        return json(req, { error: 'Bài khảo sát đã gửi, không thể tự sửa' }, 403);
      }
      const nextAnswers = body.answers !== undefined ? JSON.stringify(body.answers) : existing.answers;
      const nextStatus = body.status === 'submitted' ? 'submitted' : 'draft';
      const now = new Date().toISOString();
      const submittedAt = nextStatus === 'submitted' ? now : existing.submitted_at;
      await env.DB.prepare(
        'UPDATE survey_responses SET answers = ?, status = ?, updated_at = ?, submitted_at = ? WHERE user_id = ?',
      ).bind(nextAnswers, nextStatus, now, submittedAt, me.user_id).run();
      const updated = await env.DB.prepare('SELECT * FROM survey_responses WHERE user_id = ?')
        .bind(me.user_id)
        .first();
      return json(req, { response: parseResponseRow(updated) });
    }

    if (pathname.startsWith('/admin/')) {
      if (me.role !== 'admin') return json(req, { error: 'Không có quyền' }, 403);

      if (req.method === 'GET' && pathname === '/admin/overview') {
        const profRes = await env.DB.prepare(
          "SELECT user_id, username, role, org_name, contact_name, created_at FROM users WHERE role = 'partner' ORDER BY created_at DESC",
        ).all();
        const respRes = await env.DB.prepare('SELECT * FROM survey_responses').all();
        return json(req, {
          profiles: (profRes.results || []).map(publicUser),
          responses: (respRes.results || []).map(parseResponseRow),
        });
      }

      const respMatch = pathname.match(/^\/admin\/responses\/([a-zA-Z0-9_-]+)$/);
      if (req.method === 'PATCH' && respMatch) {
        const targetId = respMatch[1];
        const body = await readJson(req);
        if (!body) return json(req, { error: 'Dữ liệu không hợp lệ' }, 400);
        const existing = await env.DB.prepare('SELECT * FROM survey_responses WHERE user_id = ?')
          .bind(targetId)
          .first();
        if (!existing) return json(req, { error: 'Không tìm thấy' }, 404);
        const nextNotes = body.admin_notes !== undefined ? body.admin_notes : existing.admin_notes;
        const nextAdminData = body.admin_data !== undefined ? JSON.stringify(body.admin_data) : existing.admin_data;
        const nextStatus = body.status === 'draft' || body.status === 'submitted' ? body.status : existing.status;
        const now = new Date().toISOString();
        await env.DB.prepare(
          'UPDATE survey_responses SET admin_notes = ?, admin_data = ?, status = ?, updated_at = ? WHERE user_id = ?',
        ).bind(nextNotes, nextAdminData, nextStatus, now, targetId).run();
        const updated = await env.DB.prepare('SELECT * FROM survey_responses WHERE user_id = ?')
          .bind(targetId)
          .first();
        return json(req, { response: parseResponseRow(updated) });
      }

      if (req.method === 'POST' && pathname === '/admin/users') {
        const body = await readJson(req);
        if (!body) return json(req, { error: 'Dữ liệu không hợp lệ' }, 400);

        if (body.action === 'create') {
          const username = String(body.username ?? '').trim().toLowerCase();
          if (!validUser(username)) return json(req, { error: 'Tên đăng nhập 3–40 ký tự: chữ thường, số, . _ -' }, 400);
          if (!validPw(body.password)) return json(req, { error: 'Mật khẩu tối thiểu 10 ký tự' }, 400);
          const dup = await env.DB.prepare('SELECT user_id FROM users WHERE username = ?').bind(username).first();
          if (dup) return json(req, { error: 'Tên đăng nhập đã tồn tại' }, 400);
          const id = crypto.randomUUID();
          const hash = await hashPassword(body.password);
          const now = new Date().toISOString();
          await env.DB.prepare(
            'INSERT INTO users (user_id, username, role, org_name, contact_name, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
          ).bind(
            id,
            username,
            'partner',
            String(body.org_name ?? '').slice(0, 200),
            String(body.contact_name ?? '').slice(0, 200),
            hash,
            now,
          ).run();
          return json(req, { ok: true, user_id: id });
        }

        if (body.action === 'reset_password') {
          if (!validPw(body.password)) return json(req, { error: 'Mật khẩu tối thiểu 10 ký tự' }, 400);
          const p = await env.DB.prepare('SELECT user_id, role FROM users WHERE user_id = ?').bind(body.user_id).first();
          if (!p || p.role !== 'partner') return json(req, { error: 'Không tìm thấy' }, 404);
          const hash = await hashPassword(body.password);
          await env.DB.prepare('UPDATE users SET password_hash = ? WHERE user_id = ?').bind(hash, p.user_id).run();
          return json(req, { ok: true });
        }

        if (body.action === 'delete') {
          const p = await env.DB.prepare('SELECT user_id, role FROM users WHERE user_id = ?').bind(body.user_id).first();
          if (!p || p.role !== 'partner') return json(req, { error: 'Không tìm thấy' }, 404);
          await env.DB.prepare('DELETE FROM survey_responses WHERE user_id = ?').bind(p.user_id).run();
          await env.DB.prepare('DELETE FROM users WHERE user_id = ?').bind(p.user_id).run();
          return json(req, { ok: true });
        }

        return json(req, { error: 'Hành động không hợp lệ' }, 400);
      }
    }

    return json(req, { error: 'Không tìm thấy' }, 404);
  },
};
