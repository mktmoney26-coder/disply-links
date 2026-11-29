// BM matriz: o robô (usuário do sistema) da matriz envia pelos números das BMs parceiras e recebe os relatórios.
// O token do robô não expira e não depende de perfil: se o perfil cair, o disparo e o relatório continuam.
const { decrypt } = require('./secrets');
const { graph } = require('./meta');

// Token para enviar por um número: o do robô da matriz, quando a BM está ligada a uma; senão o da própria instância.
async function sendTokenFor(sql, inst) {
  const own = inst && inst.token_enc ? decrypt(inst.token_enc) : null;
  try {
    const [m] = await sql`select m.token_enc from as_numbers n join as_bms b on b.id = n.bm_ref join as_bms m on m.id = b.via_matriz
      where n.phone_number_id = ${inst.phone_number_id} and m.active and m.matriz limit 1`;
    if (m && m.token_enc) return { token: decrypt(m.token_enc), fallback: own };
  } catch (e) {}
  return { token: own, fallback: null };
}

// Liga à matriz as contas que o robô dela consegue acessar e mantém o webhook (relatório) sempre ativo nelas.
async function linkMatriz(sql, matrizId) {
  const [mz] = await sql`select * from as_bms where id = ${matrizId} and matriz`;
  if (!mz) return { error: 'BM matriz não encontrada.' };
  const token = decrypt(mz.token_enc);
  let appId = null;
  try { appId = String(((await graph(`/debug_token?input_token=${encodeURIComponent(token)}`, token)).data || {}).app_id || ''); } catch (e) {}
  const wabas = await sql`select w.waba_id, w.bm_ref, b.name from as_wabas w join as_bms b on b.id = w.bm_ref
    where b.active and not b.matriz and b.id <> ${mz.id} and coalesce(b.profile, '') = coalesce(${mz.profile}, '')`;
  const out = [];
  const linked = new Set();
  for (const w of wabas) {
    const it = { bm: w.name, waba: w.waba_id };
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
  for (const id of linked) await sql`update as_bms set via_matriz = ${mz.id} where id = ${id}`;
  return { matriz: mz.name, ligadas: linked.size, contas: out };
}

// Todas as matrizes ativas (chamado na rodada periódica de conferência).
async function linkAllMatrizes(sql) {
  const ms = await sql`select id from as_bms where active and matriz`;
  const res = [];
  for (const m of ms) { try { res.push(await linkMatriz(sql, m.id)); } catch (e) { res.push({ error: e.message }); } }
  return res;
}

module.exports = { sendTokenFor, linkMatriz, linkAllMatrizes };
