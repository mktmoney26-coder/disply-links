// BM matriz: o robô (usuário do sistema) da matriz envia pelos números das BMs parceiras e recebe os relatórios.
// Cada lote tem a central A (principal) e a central B (espera), com apps assinados por perfis diferentes.
// Se o developers do perfil da A pedir verificação, a Meta bloqueia o app ("API access blocked") e a Disply
// passa sozinha para o robô da B; quando a A volta a responder, a Disply volta para ela.
const { decrypt } = require('./secrets');
const { graph } = require('./meta');

const PAUSE_MIN = 30; // depois de um bloqueio no envio, a matriz fica de fora até a conferência confirmar que voltou

// Erro de token/app (não do contato): vale tentar o próximo robô.
const isTokenError = (err) => [10, 190, 200].includes(Number(err && err.code))
  || (Number(err && err.code) === 100 && /does not exist|missing permission|cannot be loaded/i.test(String(err && err.message)));
// Bloqueio do app pela Meta (developers do perfil pediu verificação) ou token inválido.
const isAppBlocked = (err) => Number(err && err.code) === 190 || (Number(err && err.code) === 200 && /blocked|bloquead/i.test(String(err && err.message)))
  || Number(err && (err.error_subcode || err.subcode)) === 5258005;

// Robô B na mesma BM matriz: app criado por outro perfil (DEV2) dentro da própria matriz. Ele fica guardado em
// token_b_enc da matriz e é identificado pelo id negativo (-id) nas pausas e na cadeia de envio.
let colsReady = false;
async function ensureCols(sql) {
  if (colsReady) return;
  await sql`alter table as_bms add column if not exists token_b_enc text`;
  await sql`alter table as_bms add column if not exists matriz_b_paused_until timestamptz`;
  await sql`alter table as_bms add column if not exists matriz_b_pause_reason text`;
  colsReady = true;
}

// Tokens para enviar por um número, em ordem: robôs A, robôs B (se não estiverem pausados) e o da própria instância.
async function sendTokenFor(sql, inst) {
  const own = inst && inst.token_enc ? decrypt(inst.token_enc) : null;
  const chain = [];
  try {
    await ensureCols(sql);
    const rows = await sql`select m.id, m.name, m.token_enc, m.token_b_enc, coalesce(m.matriz_role, 'A') as role,
        (m.matriz_paused_until is null or m.matriz_paused_until < now()) as a_ok,
        (m.matriz_b_paused_until is null or m.matriz_b_paused_until < now()) as b_ok
      from as_numbers n join as_bms b on b.id = n.bm_ref
      join as_bms m on m.id in (b.via_matriz, b.via_matriz_b)
      where n.phone_number_id = ${inst.phone_number_id} and m.active and m.matriz and m.token_enc is not null
      order by (coalesce(m.matriz_role, 'A') = 'B'), m.id`;
    const a = []; const b = [];
    for (const m of rows) {
      if (m.a_ok) (m.role === 'B' ? b : a).push({ token: decrypt(m.token_enc), matriz: m.id, name: m.name, role: m.role });
      if (m.token_b_enc && m.b_ok) b.push({ token: decrypt(m.token_b_enc), matriz: -m.id, name: m.name + ' (robô B)', role: 'B' });
    }
    chain.push(...a, ...b);
  } catch (e) {}
  if (own) chain.push({ token: own, matriz: null, name: 'token da BM', role: 'BM' });
  const first = chain.shift() || { token: own };
  return { token: first.token, matriz: first.matriz || null, chain, fallback: chain.length ? chain[0].token : null };
}

// Pausa uma matriz (app bloqueado) e registra o alerta. id negativo = robô B da matriz -id.
async function pauseMatriz(sql, id, reason) {
  if (Number(id) < 0) {
    await ensureCols(sql);
    const [mb] = await sql`update as_bms set matriz_b_paused_until = now() + (${PAUSE_MIN} || ' minutes')::interval, matriz_b_pause_reason = ${String(reason || '').slice(0, 300)}
      where id = ${-Number(id)} and (matriz_b_paused_until is null or matriz_b_paused_until < now()) returning name`;
    if (mb) await sql`insert into as_alerts (bm_ref, level, title, detail) values (${-Number(id)}, 'bad', ${'Robô B pausado: ' + mb.name},
      ${'A Meta bloqueou o app B (DEV2) desta matriz (' + String(reason || '').slice(0, 200) + '). Confirme a conta do perfil DEV2 em developers.facebook.com.'})`.catch(() => {});
    return;
  }
  const [m] = await sql`update as_bms set matriz_paused_until = now() + (${PAUSE_MIN} || ' minutes')::interval, matriz_pause_reason = ${String(reason || '').slice(0, 300)}
    where id = ${id} and (matriz_paused_until is null or matriz_paused_until < now()) returning name, profile`;
  if (m) {
    await sql`insert into as_alerts (bm_ref, level, title, detail) values (${id}, 'bad', ${'Matriz pausada: ' + m.name},
      ${'A Meta bloqueou o app desta matriz (' + String(reason || '').slice(0, 200) + '). Normalmente é o developers do perfil pedindo verificação: confirme a conta em developers.facebook.com. Enquanto isso, os disparos seguem pela central de espera.'})`.catch(() => {});
  }
}

// Confere o crachá de cada robô: pausa quem está bloqueado e libera quem voltou.
async function checkMatrizes(sql) {
  await ensureCols(sql);
  const ms = await sql`select id, name, token_enc, token_b_enc, matriz_paused_until, matriz_b_paused_until from as_bms where active and matriz and token_enc is not null`;
  const out = [];
  for (const m of ms) {
    if (m.token_b_enc) {
      try {
        await graph('/me?fields=id', decrypt(m.token_b_enc));
        if (m.matriz_b_paused_until) await sql`update as_bms set matriz_b_paused_until = null, matriz_b_pause_reason = null where id = ${m.id}`;
        out.push({ matriz: m.name + ' (robô B)', ok: true });
      } catch (e) {
        if (isAppBlocked(e)) await pauseMatriz(sql, -m.id, e.message);
        out.push({ matriz: m.name + ' (robô B)', ok: false, erro: String(e.message).slice(0, 120) });
      }
    }
    try {
      await graph('/me?fields=id', decrypt(m.token_enc));
      if (m.matriz_paused_until) {
        await sql`update as_bms set matriz_paused_until = null, matriz_pause_reason = null where id = ${m.id}`;
        await sql`insert into as_alerts (bm_ref, level, title, detail) values (${m.id}, 'ok', ${'Matriz liberada: ' + m.name}, 'O app voltou a responder. Os disparos voltam a sair por esta central.')`.catch(() => {});
      }
      out.push({ matriz: m.name, ok: true });
    } catch (e) {
      if (isAppBlocked(e)) { await pauseMatriz(sql, m.id, e.message); await sql`update as_bms set matriz_paused_until = now() + interval '30 minutes' where id = ${m.id}`; }
      out.push({ matriz: m.name, ok: false, erro: String(e.message).slice(0, 120) });
    }
  }
  return out;
}

// Liga à matriz as contas que o robô dela consegue acessar e mantém o webhook (relatório) sempre ativo nelas.
async function linkMatriz(sql, matrizId) {
  const [mz] = await sql`select * from as_bms where id = ${matrizId} and matriz`;
  if (!mz) return { error: 'BM matriz não encontrada.' };
  const role = mz.matriz_role === 'B' ? 'B' : 'A';
  const token = decrypt(mz.token_enc);
  let appId = null;
  try { appId = String(((await graph(`/debug_token?input_token=${encodeURIComponent(token)}`, token)).data || {}).app_id || ''); } catch (e) {}
  const wabas = await sql`select w.waba_id, w.bm_ref, b.name from as_wabas w join as_bms b on b.id = w.bm_ref
    where b.active and not b.matriz and b.id <> ${mz.id} and coalesce(b.profile, '') = coalesce(${mz.profile}, '')`;
  // Robô B na mesma matriz: o app dele também fica assinado nas contas, para o relatório continuar chegando
  // se o app A for bloqueado (a Disply ignora o evento repetido).
  await ensureCols(sql);
  let tokenB = null; let appB = null;
  if (mz.token_b_enc) {
    tokenB = decrypt(mz.token_b_enc);
    try { appB = String(((await graph(`/debug_token?input_token=${encodeURIComponent(tokenB)}`, tokenB)).data || {}).app_id || ''); } catch (e) { tokenB = null; }
  }
  const out = [];
  const linked = new Set();
  for (const w of wabas) {
    const it = { bm: w.name, waba: w.waba_id };
    if (tokenB && appB) {
      try {
        const appsB = ((await graph(`/${w.waba_id}/subscribed_apps`, tokenB)).data || []).map((x) => String((x.whatsapp_business_api_data || {}).id || ''));
        if (!appsB.includes(appB)) { await graph(`/${w.waba_id}/subscribed_apps`, tokenB, { method: 'POST', body: '{}' }); it.webhook_b = 'ligado agora'; }
        else it.webhook_b = 'ativo';
      } catch (e) { it.webhook_b = 'erro: ' + String(e.message).slice(0, 100); }
    }
    try {
      const apps = ((await graph(`/${w.waba_id}/subscribed_apps`, token)).data || []).map((x) => String((x.whatsapp_business_api_data || {}).id || ''));
      it.acesso = true;
      if (appId && !apps.includes(appId)) {
        try { await graph(`/${w.waba_id}/subscribed_apps`, token, { method: 'POST', body: '{}' }); it.webhook = 'ligado agora'; }
        catch (e) { it.webhook = 'erro: ' + String(e.message).slice(0, 100); }
      } else it.webhook = 'ativo';
      linked.add(w.bm_ref);
    } catch (e) { it.acesso = false; it.erro = String(e.message).slice(0, 120); }
    out.push(it);
  }
  for (const id of linked) {
    if (role === 'B') await sql`update as_bms set via_matriz_b = ${mz.id} where id = ${id}`;
    else await sql`update as_bms set via_matriz = ${mz.id} where id = ${id}`;
  }
  return { matriz: mz.name, central: role, ligadas: linked.size, contas: out };
}

// Rodada periódica: confere os robôs e mantém as ligações e o webhook das matrizes que estão respondendo.
async function linkAllMatrizes(sql) {
  let saude = []; try { saude = await checkMatrizes(sql); } catch (e) {}
  const ms = await sql`select id from as_bms where active and matriz and (matriz_paused_until is null or matriz_paused_until < now())`;
  const res = [];
  for (const m of ms) { try { res.push(await linkMatriz(sql, m.id)); } catch (e) { res.push({ error: e.message }); } }
  return res.map((r) => ({ ...r, saude }));
}

// Contas do WhatsApp que as BMs parceiras compartilharam com a matriz, agrupadas pela BM dona.
async function partnerWabas(sql, matrizId) {
  const [mz] = await sql`select * from as_bms where id = ${matrizId} and matriz`;
  if (!mz) throw Object.assign(new Error('BM matriz não encontrada.'), { status: 404, expose: true });
  const token = decrypt(mz.token_enc);
  const all = [];
  let path = `/${mz.bm_id}/client_whatsapp_business_accounts?fields=id,name,owner_business_info&limit=100`;
  for (let page = 0; page < 20 && path; page++) {
    const d = await graph(path, token);
    all.push(...(d.data || []));
    const next = d.paging && d.paging.next;
    path = next ? next.replace(/^https:\/\/graph\.facebook\.com\/v[\d.]+/, '') : null;
  }
  const owners = new Map();
  for (const w of all) {
    const o = w.owner_business_info || {};
    if (!o.id || String(o.id) === String(mz.bm_id)) continue;
    if (!owners.has(o.id)) owners.set(o.id, { bm_id: String(o.id), name: o.name || String(o.id), wabas: [] });
    owners.get(o.id).wabas.push({ id: String(w.id), name: w.name || '' });
  }
  const rows = await sql`select id, bm_id, name, profile, active, removed_at from as_bms`;
  const byBm = new Map(rows.map((r) => [String(r.bm_id), r]));
  // Perfil do Facebook que administra cada BM: pergunta a cada perfil do lote (token do perfil) quais BMs ele vê.
  const fbOf = new Map();
  let profs = [];
  try { profs = await sql`select id, name, token_enc from as_profiles where active and token_enc is not null order by name`; } catch {}
  await Promise.all(profs.map(async (p) => {
    try {
      const tk = decrypt(p.token_enc);
      let path = '/me/businesses?fields=id&limit=200';
      for (let page = 0; page < 20 && path; page++) {
        const d = await graph(path, tk);
        for (const b of d.data || []) { const k = String(b.id); if (!fbOf.has(k)) fbOf.set(k, []); fbOf.get(k).push(p.name); }
        const next = d.paging && d.paging.next;
        path = next ? next.replace(/^https:\/\/graph\.facebook\.com\/v[\d.]+/, '') : null;
      }
    } catch {}
  }));
  const list = [...owners.values()].map((o) => {
    const r = byBm.get(o.bm_id);
    return { ...o, disply_id: r ? r.id : null, profile: r ? r.profile : null, active: r ? Boolean(r.active) && !r.removed_at : false, fb_perfis: fbOf.get(o.bm_id) || [] };
  }).sort((a, b) => a.name.localeCompare(b.name));
  return { mz, token, list };
}

// Importa pela matriz as BMs escolhidas: cadastra (ou atualiza) cada uma com o robô da matriz como token,
// as contas compartilhadas e o perfil da matriz; depois consulta e liga o webhook. Sem app por BM.
async function importPartners(sql, matrizId, bmIds) {
  const { runCheck, logActivity } = require('./assets-monitor');
  const { mz, token, list } = await partnerWabas(sql, matrizId);
  const want = new Set((bmIds || []).map((x) => String(x).replace(/\D/g, '')).filter(Boolean));
  const out = [];
  for (const o of list) {
    if (!want.has(o.bm_id)) continue;
    const wabaIds = o.wabas.map((w) => w.id).join(',');
    const it = { bm: o.name, bm_id: o.bm_id, contas: o.wabas.length };
    try {
      const [cur] = await sql`select * from as_bms where bm_id = ${o.bm_id}`;
      if (cur) {
        // Mantém o token próprio se ele ainda funciona; senão passa a usar o robô da matriz.
        let tokenEnc = cur.token_enc;
        let own = false;
        if (cur.token_enc) { try { await graph(`/${o.wabas[0].id}?fields=id`, decrypt(cur.token_enc)); own = true; } catch (e) {} }
        if (!own) tokenEnc = mz.token_enc;
        await sql`update as_bms set profile = ${mz.profile}, waba_ids = ${wabaIds}, token_enc = ${tokenEnc}, active = true,
          removed_at = null, last_error = null where id = ${cur.id}`;
        it.id = cur.id; it.acao = own ? 'atualizada (token próprio)' : 'atualizada (robô da matriz)';
      } else {
        const [row] = await sql`insert into as_bms (profile, name, bm_id, waba_ids, launched_at, token_enc)
          values (${mz.profile}, ${o.name}, ${o.bm_id}, ${wabaIds}, ${new Date().toISOString().slice(0, 10)}, ${mz.token_enc}) returning id`;
        it.id = row.id; it.acao = 'cadastrada';
      }
      try { await runCheck(sql, it.id); } catch (e) { it.consulta = String(e.message).slice(0, 120); }
      const [b] = await sql`select last_error from as_bms where id = ${it.id}`;
      if (b && b.last_error) it.erro = String(b.last_error).slice(0, 160);
    } catch (e) { it.erro = String(e.message).slice(0, 160); }
    out.push(it);
  }
  const link = await linkMatriz(sql, mz.id);
  await logActivity(sql, `Importação pela matriz ${mz.name}: ${out.filter((x) => !x.erro).length} de ${out.length} BM(s)`);
  return { matriz: mz.name, importadas: out, ligadas: link.ligadas };
}

module.exports = { sendTokenFor, linkMatriz, linkAllMatrizes, checkMatrizes, pauseMatriz, isTokenError, isAppBlocked, partnerWabas, importPartners };
