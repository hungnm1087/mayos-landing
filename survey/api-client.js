// Client nhẹ thay cho @supabase/supabase-js, gọi Cloudflare Worker + D1 tại survey-api.mayos.app.
// Giữ nguyên giao diện lập trình mà survey/app.js đang dùng để không phải sửa logic hiển thị/phân tích.
const STORAGE_KEY = 'mayos-survey-session-v1';

function readStored() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeStored(val) {
  try {
    if (val) localStorage.setItem(STORAGE_KEY, JSON.stringify(val));
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* bộ nhớ trình duyệt bị chặn */
  }
}

export function createSurveyClient(baseUrl) {
  const api = baseUrl.replace(/\/+$/, '');
  let memSession = readStored();

  const getToken = () => memSession?.token || null;

  async function request(method, path, body) {
    const headers = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const tok = getToken();
    if (tok) headers.Authorization = `Bearer ${tok}`;
    const res = await fetch(`${api}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && path !== '/auth/login') {
      memSession = null;
      writeStored(null);
    }
    if (!res.ok) return { ok: false, status: res.status, error: { message: data.error || 'Lỗi máy chủ' }, data: null };
    return { ok: true, status: res.status, error: null, data };
  }

  function from(table) {
    const state = { op: 'select', filters: {}, payload: null };

    async function exec(mode = 'many') {
      if (table === 'profiles') {
        if (state.filters.user_id) {
          const r = await request('GET', '/auth/me');
          if (!r.ok) return { data: null, error: r.error };
          return { data: r.data?.user ?? null, error: null };
        }
        const r = await request('GET', '/admin/overview');
        if (!r.ok) return { data: null, error: r.error };
        return { data: r.data?.profiles ?? [], error: null };
      }

      if (table === 'survey_responses') {
        if (state.op === 'insert') {
          const r = await request('POST', '/survey/me', {});
          return { data: r.data?.response ?? null, error: r.error };
        }
        if (state.op === 'update') {
          const targetId = state.filters.user_id;
          const isAdminPatch =
            memSession?.user?.role === 'admin' &&
            (targetId !== memSession?.user?.user_id ||
              'admin_notes' in (state.payload || {}) ||
              'admin_data' in (state.payload || {}));
          const r = isAdminPatch
            ? await request('PATCH', `/admin/responses/${encodeURIComponent(targetId)}`, state.payload)
            : await request('PATCH', '/survey/me', state.payload);
          return { data: r.data?.response ?? null, error: r.error };
        }
        if (state.filters.user_id) {
          const r = await request('GET', '/survey/me');
          return { data: r.data?.response ?? null, error: r.error };
        }
        const r = await request('GET', '/admin/overview');
        if (!r.ok) return { data: null, error: r.error };
        const rows = r.data?.responses ?? [];
        return { data: mode === 'single' ? rows[0] ?? null : rows, error: null };
      }

      return { data: null, error: { message: `Bảng không hỗ trợ: ${table}` } };
    }

    const chain = {
      select() { return chain; },
      eq(col, val) { state.filters[col] = val; return chain; },
      insert(val) { state.op = 'insert'; state.payload = val; return chain; },
      update(val) { state.op = 'update'; state.payload = val; return chain; },
      order() { return exec('many'); },
      maybeSingle() { return exec('single'); },
      single() { return exec('single'); },
      then(onFulfilled, onRejected) { return exec('many').then(onFulfilled, onRejected); },
    };
    return chain;
  }

  return {
    auth: {
      async getSession() {
        if (!memSession?.token || !memSession?.user?.user_id) return { data: { session: null } };
        return {
          data: {
            session: {
              user: { id: memSession.user.user_id },
              access_token: memSession.token,
            },
          },
        };
      },
      async signInWithPassword({ email, username, password }) {
        const r = await request('POST', '/auth/login', { username: username ?? email, password });
        if (!r.ok) return { error: r.error };
        memSession = { token: r.data.token, user: r.data.user };
        writeStored(memSession);
        return { error: null };
      },
      async signOut() {
        memSession = null;
        writeStored(null);
      },
      async updateUser({ password }) {
        const r = await request('POST', '/auth/password', { password });
        return { error: r.error };
      },
    },
    from,
    async adminCall(body) {
      const r = await request('POST', '/admin/users', body);
      if (!r.ok) throw new Error(r.error?.message || 'Lỗi');
      return r.data;
    },
  };
}
