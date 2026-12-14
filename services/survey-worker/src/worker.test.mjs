import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import bcrypt from 'bcryptjs';
import worker, { hashPassword, verifyPassword, signToken, verifyToken } from './index.mjs';

function createFakeD1() {
  const users = new Map();
  const responses = new Map();
  return {
    users,
    responses,
    prepare(sql) {
      let params = [];
      const stmt = {
        bind(...args) {
          params = args;
          return stmt;
        },
        async first() {
          if (sql.includes('FROM users WHERE username = ?')) {
            return [...users.values()].find((u) => u.username === params[0]) ?? null;
          }
          if (sql.includes('FROM users WHERE user_id = ?')) {
            return users.get(params[0]) ?? null;
          }
          if (sql.includes('FROM survey_responses WHERE user_id = ?')) {
            return responses.get(params[0]) ?? null;
          }
          return null;
        },
        async all() {
          if (sql.includes("FROM users WHERE role = 'partner'")) {
            return {
              results: [...users.values()]
                .filter((u) => u.role === 'partner')
                .sort((a, b) => b.created_at.localeCompare(a.created_at)),
            };
          }
          if (sql.includes('FROM survey_responses')) {
            return { results: [...responses.values()] };
          }
          return { results: [] };
        },
        async run() {
          if (sql.startsWith('INSERT INTO users')) {
            const [user_id, username, role, org_name, contact_name, password_hash, created_at] = params;
            users.set(user_id, { user_id, username, role, org_name, contact_name, password_hash, created_at });
          } else if (sql.startsWith('UPDATE users SET password_hash')) {
            const [password_hash, user_id] = params;
            const u = users.get(user_id);
            if (u) u.password_hash = password_hash;
          } else if (sql.startsWith('DELETE FROM users')) {
            users.delete(params[0]);
          } else if (sql.startsWith('DELETE FROM survey_responses')) {
            responses.delete(params[0]);
          } else if (sql.includes('INSERT OR IGNORE INTO survey_responses')) {
            const [user_id, updated_at] = params;
            if (!responses.has(user_id)) {
              responses.set(user_id, {
                user_id,
                answers: '{}',
                status: 'draft',
                admin_notes: null,
                admin_data: '{}',
                updated_at,
                submitted_at: null,
              });
            }
          } else if (sql.startsWith('UPDATE survey_responses SET answers')) {
            const [answers, status, updated_at, submitted_at, user_id] = params;
            const r = responses.get(user_id);
            if (r) Object.assign(r, { answers, status, updated_at, submitted_at });
          } else if (sql.startsWith('UPDATE survey_responses SET admin_notes')) {
            const [admin_notes, admin_data, status, updated_at, user_id] = params;
            const r = responses.get(user_id);
            if (r) Object.assign(r, { admin_notes, admin_data, status, updated_at });
          }
          return { success: true };
        },
      };
      return stmt;
    },
  };
}

describe('mayos-survey worker', () => {
  const SECRET = 'test-secret-key-for-unit-tests-only-123456';

  it('xác thực cả bcrypt cũ và pbkdf2 mới, nâng cấp hash sau đăng nhập', async () => {
    const bcryptHash = bcrypt.hashSync('MatKhauTest123', 6);
    const r1 = await verifyPassword('MatKhauTest123', bcryptHash);
    assert.deepEqual(r1, { ok: true, needsUpgrade: true });
    assert.deepEqual(await verifyPassword('SaiMatKhau', bcryptHash), { ok: false, needsUpgrade: false });

    const pbkdfHash = await hashPassword('MatKhauMoi123');
    assert.ok(pbkdfHash.startsWith('pbkdf2$100000$'));
    assert.deepEqual(await verifyPassword('MatKhauMoi123', pbkdfHash), { ok: true, needsUpgrade: false });
  });

  it('ký và kiểm tra JWT HS256 (hợp lệ, hết hạn, giả mạo)', async () => {
    const now = 1_800_000_000;
    const tok = await signToken({ sub: 'u1', role: 'admin', exp: now + 60 }, SECRET);
    const ok = await verifyToken(tok, SECRET, now + 10);
    assert.equal(ok?.sub, 'u1');
    assert.equal(await verifyToken(tok, SECRET, now + 120), null);
    assert.equal(await verifyToken(tok + 'x', SECRET, now + 10), null);
  });

  it('luồng đầy đủ: admin đăng nhập bcrypt -> tự nâng cấp hash -> tạo đối tác -> đối tác điền & nộp -> admin xem & mở lại', async () => {
    const db = createFakeD1();
    db.users.set('admin-1', {
      user_id: 'admin-1',
      username: 'qa_admin',
      role: 'admin',
      org_name: 'MayOS',
      contact_name: null,
      password_hash: bcrypt.hashSync('AdminPass1234', 6),
      created_at: '2026-12-01T00:00:00.000Z',
    });
    const env = { DB: db, SESSION_SECRET: SECRET };
    const call = (method, p, body, token) =>
      worker.fetch(
        new Request(`https://survey-api.mayos.app${p}`, {
          method,
          headers: {
            Origin: 'https://getmayos.com',
            ...(body ? { 'Content-Type': 'application/json' } : {}),
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
        }),
        env,
      );

    // 1. Admin login with bcrypt hash -> upgraded to pbkdf2
    const loginRes = await call('POST', '/auth/login', { username: 'qa_admin', password: 'AdminPass1234' });
    assert.equal(loginRes.status, 200);
    const { token: adminToken, user: adminUser } = await loginRes.json();
    assert.equal(adminUser.role, 'admin');
    assert.ok(db.users.get('admin-1').password_hash.startsWith('pbkdf2$'));

    // 2. Admin creates a fake partner
    const createRes = await call(
      'POST',
      '/admin/users',
      { action: 'create', username: 'qa_hotel', password: 'PartnerPass99', org_name: 'QA Hotel', contact_name: 'QA' },
      adminToken,
    );
    assert.equal(createRes.status, 200);
    const { user_id: partnerId } = await createRes.json();

    // 3. Partner logs in, creates draft, saves answers, submits
    const pLogin = await (await call('POST', '/auth/login', { username: 'qa_hotel', password: 'PartnerPass99' })).json();
    assert.equal((await call('POST', '/survey/me', {}, pLogin.token)).status, 200);
    const submitRes = await call('PATCH', '/survey/me', { answers: { a_name: 'QA Hotel' }, status: 'submitted' }, pLogin.token);
    assert.equal(submitRes.status, 200);
    assert.equal((await submitRes.json()).response.status, 'submitted');

    // 4. Partner cannot edit after submit
    const blocked = await call('PATCH', '/survey/me', { answers: { a_name: 'Changed' } }, pLogin.token);
    assert.equal(blocked.status, 403);

    // 5. Partner cannot access admin endpoints
    assert.equal((await call('GET', '/admin/overview', null, pLogin.token)).status, 403);

    // 6. Admin views overview, adds notes, reopens to draft
    const ov = await (await call('GET', '/admin/overview', null, adminToken)).json();
    assert.equal(ov.profiles.length, 1);
    assert.equal(ov.responses[0].answers.a_name, 'QA Hotel');

    const reopen = await call('PATCH', `/admin/responses/${partnerId}`, { admin_notes: 'OK', status: 'draft' }, adminToken);
    assert.equal(reopen.status, 200);
    assert.equal((await reopen.json()).response.status, 'draft');
  });
});
