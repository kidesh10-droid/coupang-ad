// KPI 대시보드 저장소 (/api/kpi) — 여러 명이 각자 로그인, 사업부별로 보이는 범위를 서버에서 나눔
// 로그인: 아이디 'admin' + 사이트 관리자 비밀번호(sys:admin) → 사용자 계정을 만들 수 있음
// 저장(KV DB): kpi:users  kpi:tok:<토큰>  kpi:doc:<P|C|I><YYYY-MM>  kpi:src(구글 시트 연결)  kpi:log(접속 기록, 해시 체인)
// 문서 행 형식
//   P 이익  rows: [사업부, 사업부문, 품목그룹, 품목코드, 품목명, 거래처, 수량, 매출, 원가]
//   C 수금  rows: [사업부, 거래처, 담당자, 매출, 수금, 연체]
//   I 재고  rows: [사업부, 사업부문, 품목그룹, 품목코드, 품목명, 창고, 수량, 금액]
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });
const sha = async s => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map(b => b.toString(16).padStart(2, '0')).join('');
const rnd = n => [...crypto.getRandomValues(new Uint8Array(n))].map(b => b.toString(16).padStart(2, '0')).join('');
const body = async r => { try { return await r.json(); } catch { return null; } };
const okDoc = k => /^[PCI]\d{4}-(0[1-9]|1[0-2])$/.test(k);
const okUid = s => /^[a-z0-9][a-z0-9._-]{2,31}$/.test(s || '');
const TOK_TTL = 12 * 3600, KEEP = 30 * 86400;
const DIV = { P: 0, C: 0, I: 0 }; // 모든 문서에서 사업부는 첫 칸

async function log(env, id, op, note) {
  const L = (await env.DB.get('kpi:log', 'json')) || [];
  const prev = L.length ? L[L.length - 1].h : '0';
  const e = { t: Date.now(), id, op, note: String(note || '').slice(0, 120) };
  e.h = (await sha(prev + JSON.stringify(e))).slice(0, 16);
  L.push(e); while (L.length > 500) L.shift();
  await env.DB.put('kpi:log', JSON.stringify(L));
}
async function siteAdminOk(env, pw) { const a = await env.DB.get('sys:admin', 'json'); return !!(a && pw && await sha(a.salt + pw) === a.h); }
async function who(env, request) {
  const t = request.headers.get('x-kpi-token') || '';
  if (!/^[0-9a-f]{48}$/.test(t)) return null;
  const s = await env.DB.get('kpi:tok:' + t, 'json');
  if (!s) return null;
  if (s.id === 'admin') return { id: 'admin', name: '관리자', role: 'admin', divs: ['*'], t };
  const U = (await env.DB.get('kpi:users', 'json')) || {}, u = U[s.id];
  if (!u || u.off) return null; // 계정을 끄거나 지우면 바로 막힘
  return { id: s.id, name: u.name || s.id, role: u.role, divs: u.divs || [], t };
}
const allow = (u, div) => u.divs.includes('*') || u.divs.includes(div);

async function seed(env, url) {
  if (await env.DB.get('kpi:seeded')) return;
  await env.DB.put('kpi:seeded', '1');
  try {
    const r = await env.ASSETS.fetch(new URL('/kpi/seed.json', url.origin));
    if (!r.ok) return;
    const S = await r.json();
    for (const [k, v] of Object.entries(S.docs || {})) if (okDoc(k)) await env.DB.put('kpi:doc:' + k, JSON.stringify(v));
  } catch (e) { }
}

export async function onRequest({ request, env }) {
  const url = new URL(request.url), op = url.searchParams.get('op') || '';
  if (!env.DB) return json({ error: 'no_kv' }, 503);

  /* 로그인 */
  if (op === 'login') {
    if (request.method !== 'POST') return json({ error: 'method' }, 405);
    const b = await body(request) || {}, id = String(b.id || '').trim().toLowerCase(), pw = String(b.pw || '');
    let ok = false;
    if (id === 'admin') ok = await siteAdminOk(env, pw);
    else if (okUid(id)) {
      const U = (await env.DB.get('kpi:users', 'json')) || {}, u = U[id];
      if (u && !u.off && await sha(u.salt + pw) === u.h) { ok = true; u.last = Date.now(); await env.DB.put('kpi:users', JSON.stringify(U)); }
    }
    if (!ok) { await log(env, id || '?', 'login-fail', ''); return json({ error: 'login', msg: '아이디 또는 비밀번호가 맞지 않습니다' }, 401); }
    const t = rnd(24);
    await env.DB.put('kpi:tok:' + t, JSON.stringify({ id, at: Date.now() }), { expirationTtl: TOK_TTL });
    await log(env, id, 'login', '');
    return json({ ok: true, token: t });
  }

  const u = await who(env, request);
  if (!u) return json({ error: 'login', msg: '다시 로그인해 주세요' }, 401);
  const isAdm = u.role === 'admin';

  if (op === 'logout') { await env.DB.delete('kpi:tok:' + u.t); return json({ ok: true }); }

  /* 자료 읽기: 사업부 권한 밖의 행은 서버에서 빼고 보냄 */
  if (op === 'data' && request.method === 'GET') {
    if (env.ASSETS) await seed(env, url);
    const docs = {}; let cursor;
    do {
      const l = await env.DB.list({ prefix: 'kpi:doc:', cursor });
      await Promise.all(l.keys.map(async x => {
        const k = x.name.slice(8); if (!okDoc(k)) return;
        const v = await env.DB.get(x.name, 'json'); if (!v) return;
        const rows = (v.rows || []).filter(r => allow(u, r[DIV[k[0]]]));
        docs[k] = { ...v, rows };
      }));
      cursor = l.list_complete ? null : l.cursor;
    } while (cursor);
    const src = isAdm ? ((await env.DB.get('kpi:src', 'json')) || []) : undefined;
    return json({ me: { id: u.id, name: u.name, role: u.role, divs: u.divs }, docs, src, at: Date.now() });
  }

  if (!isAdm) return json({ error: 'admin', msg: '관리자만 할 수 있습니다' }, 403);
  if (request.method !== 'POST' && op !== 'users' && op !== 'log') return json({ error: 'method' }, 405);

  /* 자료 올리기·지우기 (문서 단위로 교체 → 같은 달을 다시 올려도 중복 없음) */
  if (op === 'put') {
    const b = await body(request); if (!b || !b.docs) return json({ error: 'bad' }, 400);
    const done = [];
    for (const [k, v] of Object.entries(b.docs)) {
      if (!okDoc(k)) continue;
      const cur = await env.DB.get('kpi:doc:' + k, 'json');
      if (cur) await env.DB.put('kpi:hist:' + String(Date.now()).padStart(14, '0') + ':' + k, JSON.stringify(cur), { expirationTtl: KEEP });
      if (v === null) await env.DB.delete('kpi:doc:' + k);
      else {
        if (!Array.isArray(v.rows)) continue;
        await env.DB.put('kpi:doc:' + k, JSON.stringify({ ...v, rows: v.rows.slice(0, 50000), at: Date.now(), by: u.id }));
      }
      done.push(k + (v === null ? ' 삭제' : ' ' + v.rows.length + '줄'));
    }
    await log(env, u.id, 'put', done.join(', '));
    return json({ ok: true, done });
  }
  /* 예시 자료 모두 지우기 */
  if (op === 'clearsample') {
    let cursor, n = 0;
    do {
      const l = await env.DB.list({ prefix: 'kpi:doc:', cursor });
      for (const x of l.keys) { const v = await env.DB.get(x.name, 'json'); if (v && v.sample) { await env.DB.delete(x.name); n++; } }
      cursor = l.list_complete ? null : l.cursor;
    } while (cursor);
    await log(env, u.id, 'clearsample', n + '개');
    return json({ ok: true, n });
  }

  /* 구글 시트: '웹에 게시'한 CSV 주소만 받아서 그대로 돌려줌(서버가 대신 받음 → 브라우저 CORS 문제 없음) */
  if (op === 'gsheet') {
    const b = await body(request) || {};
    let g; try { g = new URL(String(b.url || '')); } catch { return json({ error: 'url', msg: '주소가 올바르지 않습니다' }, 400); }
    if (g.protocol !== 'https:' || g.hostname !== 'docs.google.com' || !/^\/spreadsheets\//.test(g.pathname)) return json({ error: 'url', msg: 'docs.google.com 스프레드시트 주소만 됩니다' }, 400);
    if (!/output=csv|format=csv/.test(g.search)) return json({ error: 'url', msg: '파일 → 공유 → 웹에 게시 → CSV 로 만든 주소를 넣어 주세요' }, 400);
    const r = await fetch(g.toString(), { redirect: 'follow' });
    if (!r.ok) return json({ error: 'fetch', msg: '구글 시트를 못 받았습니다 (' + r.status + ')' }, 502);
    const text = await r.text();
    if (/^\s*<!DOCTYPE|<html/i.test(text.slice(0, 200))) return json({ error: 'fetch', msg: 'CSV가 아니라 웹 페이지가 왔습니다. 웹에 게시 설정을 확인해 주세요' }, 502);
    return json({ ok: true, csv: text.slice(0, 5e6) });
  }
  if (op === 'src') { // 구글 시트 연결 목록 저장
    const b = await body(request) || {};
    const L = (Array.isArray(b.src) ? b.src : []).slice(0, 30).map(x => ({ kind: /^[PCI]$/.test(x.kind) ? x.kind : 'P', url: String(x.url || '').slice(0, 500), div: String(x.div || '').slice(0, 40), name: String(x.name || '').slice(0, 60) }));
    await env.DB.put('kpi:src', JSON.stringify(L)); await log(env, u.id, 'src', L.length + '개');
    return json({ ok: true, src: L });
  }

  /* 사용자 관리 */
  if (op === 'users') {
    const U = (await env.DB.get('kpi:users', 'json')) || {};
    return json({ users: Object.entries(U).map(([id, x]) => ({ id, name: x.name, role: x.role, divs: x.divs, off: !!x.off, at: x.at, last: x.last || null })) });
  }
  if (op === 'user') {
    const b = await body(request) || {}, id = String(b.id || '').trim().toLowerCase();
    if (!okUid(id) || id === 'admin') return json({ error: 'bad', msg: '아이디는 영문 소문자·숫자 3~32자' }, 400);
    const U = (await env.DB.get('kpi:users', 'json')) || {}, cur = U[id] || { at: Date.now() };
    const divs = Array.isArray(b.divs) ? b.divs.map(String).filter(Boolean).slice(0, 30) : (cur.divs || []);
    const n = { ...cur, name: String(b.name ?? cur.name ?? id).slice(0, 40), role: b.role === 'admin' ? 'admin' : 'viewer', divs, off: !!b.off };
    if (b.pw) { if (String(b.pw).length < 6) return json({ error: 'short', msg: '비밀번호는 6자 이상' }, 400); n.salt = rnd(16); n.h = await sha(n.salt + b.pw); }
    if (!n.h) return json({ error: 'short', msg: '새 계정은 비밀번호가 필요합니다' }, 400);
    U[id] = n; await env.DB.put('kpi:users', JSON.stringify(U));
    await log(env, u.id, 'user', id + ' ' + n.role + ' ' + divs.join('/') + (n.off ? ' 정지' : ''));
    return json({ ok: true });
  }
  if (op === 'userdel') {
    const b = await body(request) || {}, id = String(b.id || '').toLowerCase();
    const U = (await env.DB.get('kpi:users', 'json')) || {};
    if (U[id]) { delete U[id]; await env.DB.put('kpi:users', JSON.stringify(U)); await log(env, u.id, 'userdel', id); }
    return json({ ok: true });
  }
  if (op === 'log') {
    const L = (await env.DB.get('kpi:log', 'json')) || [];
    let prev = '0', broken = -1; // 해시 체인 검사: 중간 기록을 고치면 그 뒤가 다 어긋남 (500줄 넘어 앞이 잘리면 첫 줄부터 다시 셈)
    for (let i = 0; i < L.length; i++) { const { h, ...e } = L[i]; const p = i ? prev : null; if (i && (await sha(p + JSON.stringify(e))).slice(0, 16) !== h) { broken = i; break; } prev = h; }
    return json({ log: L.slice(-200), broken });
  }
  return json({ error: 'op' }, 400);
}
