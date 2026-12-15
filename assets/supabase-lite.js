/**
 * CleanHeart lightweight zero-dependency Supabase Auth & Account client.
 * Connects directly to CleanHeart's production Supabase Auth (GoTrue) + PostgREST + Edge Functions
 * without shipping a ~200KB client bundle.
 */
const SUPABASE_URL = 'https://kkxefzeeeykgnguvuibi.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_i6uTZzRWjRcmEngUG7NfLg_loRtwqbp';
const SESSION_KEY = 'cleanheart_web_session_v1';

const baseHeaders = (token) => {
  const h = {
    apikey: SUPABASE_ANON_KEY,
    'Content-Type': 'application/json',
  };
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
};

async function requestJson(path, { method = 'GET', body, token, prefer } = {}) {
  const headers = baseHeaders(token);
  if (prefer) headers.Prefer = prefer;
  const res = await fetch(`${SUPABASE_URL}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  const text = await res.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { message: text };
    }
  }
  if (!res.ok) {
    const msg =
      data?.error_description ||
      data?.msg ||
      data?.message ||
      data?.error ||
      `Request failed (${res.status})`;
    return { ok: false, status: res.status, error: msg, data };
  }
  return { ok: true, status: res.status, data };
}

function saveSession(session) {
  if (!session || !session.access_token) return;
  const expiresAt =
    session.expires_at ||
    Math.floor(Date.now() / 1000) + Number(session.expires_in || 3600);
  const stored = {
    access_token: session.access_token,
    refresh_token: session.refresh_token,
    expires_at: expiresAt,
    user: session.user || null,
  };
  try {
    localStorage.setItem(SESSION_KEY, JSON.stringify(stored));
  } catch {
    // storage blocked
  }
}

export function clearSession() {
  try {
    localStorage.removeItem(SESSION_KEY);
  } catch {
    // ignore
  }
}

export function getStoredSession() {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function getActiveSession() {
  const s = getStoredSession();
  if (!s?.access_token) return null;
  const now = Math.floor(Date.now() / 1000);
  if (s.expires_at && s.expires_at - now > 60) {
    if (!s.user) {
      const u = await requestJson('/auth/v1/user', { token: s.access_token });
      if (u.ok && u.data) {
        s.user = u.data;
        saveSession(s);
      } else {
        clearSession();
        return null;
      }
    }
    return s;
  }
  if (!s.refresh_token) {
    clearSession();
    return null;
  }
  const refreshed = await requestJson('/auth/v1/token?grant_type=refresh_token', {
    method: 'POST',
    body: { refresh_token: s.refresh_token },
  });
  if (refreshed.ok && refreshed.data?.access_token) {
    saveSession(refreshed.data);
    return getStoredSession();
  }
  clearSession();
  return null;
}

export async function signInWithEmail(email, password) {
  const cleanEmail = email.trim().toLowerCase();
  const res = await requestJson('/auth/v1/token?grant_type=password', {
    method: 'POST',
    body: { email: cleanEmail, password },
  });
  if (!res.ok) return res;
  saveSession(res.data);
  return { ok: true, session: getStoredSession() };
}

export async function signUpWithEmail({ email, password, firstName, source = 'web_setup' }) {
  const cleanEmail = email.trim().toLowerCase();
  const cleanName = (firstName || '').trim() || null;

  const res = await requestJson('/auth/v1/signup', {
    method: 'POST',
    body: {
      email: cleanEmail,
      password,
      data: cleanName ? { first_name: cleanName } : undefined,
    },
  });

  if (!res.ok) {
    // If account already exists, try signing in directly for returning users
    if (String(res.error || '').toLowerCase().includes('already')) {
      const login = await signInWithEmail(cleanEmail, password);
      if (login.ok) {
        await syncUserRecords(login.session, { email: cleanEmail, firstName: cleanName, source });
        return { ok: true, session: login.session, needsConfirmation: false, existing: true };
      }
    }
    return res;
  }

  const hasToken = Boolean(res.data?.access_token);
  if (hasToken) {
    saveSession(res.data);
    const session = getStoredSession();
    await syncUserRecords(session, { email: cleanEmail, firstName: cleanName, source });
    return { ok: true, session, needsConfirmation: false };
  }

  return { ok: true, session: null, needsConfirmation: true };
}

export async function syncUserRecords(session, { email, firstName, source = 'web_setup' }) {
  if (!session?.access_token || !session?.user?.id) return;
  const uid = session.user.id;
  const cleanEmail = (email || session.user.email || '').trim().toLowerCase();
  const cleanName = (firstName || '').trim() || null;

  await Promise.allSettled([
    requestJson('/rest/v1/profiles?on_conflict=id', {
      method: 'POST',
      token: session.access_token,
      prefer: 'resolution=merge-duplicates,return=minimal',
      body: {
        id: uid,
        email: cleanEmail || undefined,
        display_name: cleanName || undefined,
        email_opt_in: true,
      },
    }),
    requestJson('/rest/v1/email_leads?on_conflict=user_id', {
      method: 'POST',
      token: session.access_token,
      prefer: 'resolution=merge-duplicates,return=minimal',
      body: {
        user_id: uid,
        email: cleanEmail,
        first_name: cleanName,
        source,
        opt_in: true,
        updated_at: new Date().toISOString(),
      },
    }),
  ]);
}

export async function sendPasswordReset(email) {
  const cleanEmail = email.trim().toLowerCase();
  const redirectTo = `${window.location.origin}/account.html#recovery`;
  return requestJson('/auth/v1/recover', {
    method: 'POST',
    body: { email: cleanEmail, redirect_to: redirectTo },
  });
}

export async function updatePasswordWithRecoveryToken(accessToken, newPassword) {
  return requestJson('/auth/v1/user', {
    method: 'PUT',
    token: accessToken,
    body: { password: newPassword },
  });
}

export async function fetchUserSummary(session) {
  if (!session?.access_token || !session?.user?.id) return null;
  const uid = encodeURIComponent(session.user.id);
  const [profRes, handleRes, milesRes] = await Promise.allSettled([
    requestJson(`/rest/v1/profiles?id=eq.${uid}&select=display_name,email,streak_start_date,created_at&limit=1`, {
      token: session.access_token,
    }),
    requestJson(`/rest/v1/community_handles?user_id=eq.${uid}&select=handle&limit=1`, {
      token: session.access_token,
    }),
    requestJson(`/rest/v1/user_milestones?user_id=eq.${uid}&select=milestone_id,unlocked_at`, {
      token: session.access_token,
    }),
  ]);

  const profile =
    profRes.status === 'fulfilled' && profRes.value.ok && Array.isArray(profRes.value.data)
      ? profRes.value.data[0] || null
      : null;
  const handleRow =
    handleRes.status === 'fulfilled' && handleRes.value.ok && Array.isArray(handleRes.value.data)
      ? handleRes.value.data[0] || null
      : null;
  const milestones =
    milesRes.status === 'fulfilled' && milesRes.value.ok && Array.isArray(milesRes.value.data)
      ? milesRes.value.data
      : [];

  return { profile, handle: handleRow?.handle || null, milestones };
}

export async function signOutWeb() {
  const s = getStoredSession();
  if (s?.access_token) {
    await requestJson('/auth/v1/logout', { method: 'POST', token: s.access_token }).catch(() => {});
  }
  clearSession();
}

export async function saveLaunchLead(email, platform = 'ios') {
  const cleanEmail = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    return { ok: false, error: 'Please enter a valid email address.' };
  }
  try {
    // 1. Obtain anonymous authenticated session (matches CleanHeart mobile app RLS policy)
    const anon = await requestJson('/auth/v1/signup', {
      method: 'POST',
      body: {},
    });
    if (!anon.ok || !anon.data?.access_token || !anon.data?.user?.id) {
      return { ok: false, fallback: true };
    }
    const token = anon.data.access_token;
    const uid = anon.data.user.id;
    const lead = await requestJson('/rest/v1/email_leads?on_conflict=user_id', {
      method: 'POST',
      token,
      prefer: 'resolution=merge-duplicates,return=minimal',
      body: {
        user_id: uid,
        email: cleanEmail,
        source: `web_launch_${platform}`,
        opt_in: true,
        updated_at: new Date().toISOString(),
      },
    });
    if (!lead.ok) return { ok: false, fallback: true };
    return { ok: true };
  } catch {
    return { ok: false, fallback: true };
  }
}

export async function deleteAccountPermanently() {
  const s = await getActiveSession();
  if (!s?.access_token) {
    return { ok: false, error: 'Please sign in first to delete your account.' };
  }

  // 1. Primary path: CleanHeart delete-account Edge Function (wipes rows + storage + auth.users)
  const fnRes = await requestJson('/functions/v1/delete-account', {
    method: 'POST',
    token: s.access_token,
  });
  if (fnRes.ok && fnRes.data?.deleted) {
    clearSession();
    return { ok: true, method: 'edge_function' };
  }

  // 2. Fallback path: delete_my_account_data() RPC
  const rpcRes = await requestJson('/rest/v1/rpc/delete_my_account_data', {
    method: 'POST',
    token: s.access_token,
    body: {},
  });
  if (rpcRes.ok) {
    clearSession();
    return { ok: true, method: 'rpc' };
  }

  return {
    ok: false,
    error: fnRes.error || rpcRes.error || 'Unable to complete account deletion right now. Please delete inside the CleanHeart app or email cleanheartapp@gmail.com.',
  };
}
