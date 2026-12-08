// API do painel: listar e cadastrar os domínios (um por BM).
// Com VERCEL_TOKEN configurado, todo domínio cadastrado é colocado também no projeto principal da Vercel,
// então os links dele funcionam na hora, sem passo manual.
//   GET  /api/domains            -> { domains: [{ host, label, links, vercel }], vercel_enabled }
//   POST /api/domains {host,label} -> cadastra e coloca na Vercel
//   POST /api/domains?a=sync     -> coloca na Vercel todos os domínios cadastrados que ainda não estão lá
const { getDb } = require('../lib/db');
const { guard } = require('../lib/auth');
const vc = require('../lib/vercel');

const HOST_RE = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;

// Situação de cada domínio na Vercel: no projeto principal (verificado ou aguardando DNS) ou fora dele.
function statusOf(host, projMap) {
  const d = projMap.get(host);
  if (!d) return { in_project: false };
  return { in_project: true, verified: d.verified !== false, verification: d.verified === false ? (d.verification || null) : null };
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!guard(req, res)) return;

  const sql = await getDb();
  if (!sql) {
    res.status(500).json({ erro: 'Banco de dados não conectado ao projeto.' });
    return;
  }
  const cfg = vc.config();
  const enabled = Boolean(cfg.token);
  const projMap = async () => {
    const m = new Map();
    for (const d of await vc.projectDomains(cfg)) m.set(String(d.name).toLowerCase(), d);
    return m;
  };

  if (req.method === 'GET') {
    const rows = await sql`
      select d.host, d.label, d.created_at, count(l.slug)::int as links
      from domains d
      left join links l on l.host = d.host
      group by d.host, d.label, d.created_at
      order by d.created_at`;
    let vercel_error = null;
    if (enabled) {
      try { const m = await projMap(); for (const r of rows) r.vercel = statusOf(r.host, m); }
      catch (e) { vercel_error = e.message; }
    }
    res.status(200).json({ domains: rows, vercel_enabled: enabled, vercel_error });
    return;
  }

  const body = req.body && typeof req.body === 'object' ? req.body : {};

  // Sincroniza: coloca na Vercel os domínios cadastrados que ainda não estão no projeto principal.
  if (req.method === 'POST' && req.query.a === 'sync') {
    if (!enabled) { res.status(400).json({ erro: 'Crie a variável VERCEL_TOKEN no projeto principal para sincronizar com a Vercel.' }); return; }
    const m = await projMap();
    const rows = await sql`select host from domains order by created_at`;
    const result = [];
    for (const { host } of rows) {
      if (m.has(host)) continue;
      const r = await vc.addDomain(host, cfg);
      result.push({ host, ...r });
    }
    res.status(200).json({ ok: true, adicionados: result.filter((r) => r.ok && r.added).length, resultado: result });
    return;
  }

  const host = String(body.host || '').trim().toLowerCase()
    .replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  const label = typeof body.label === 'string' ? body.label.trim().slice(0, 80) : null;

  if (req.method === 'POST') {
    if (!HOST_RE.test(host)) {
      res.status(400).json({ erro: 'Domínio inválido. Exemplo: aurora-ofertas.vercel.app' });
      return;
    }
    // Primeiro a Vercel: se o endereço for de outro projeto/conta, avisa sem cadastrar.
    let vercel = null;
    if (enabled) {
      vercel = await vc.addDomain(host, cfg);
      if (!vercel.ok && /outro projeto/.test(vercel.erro || '') && host.endsWith('.vercel.app')) {
        // nome.vercel.app de outro projeto (BM antiga com projeto próprio): cadastra mesmo assim, ele já responde por lá.
        vercel = { ok: true, added: false, other_project: true };
      } else if (!vercel.ok) {
        res.status(400).json({ erro: vercel.erro });
        return;
      }
    }
    const rows = await sql`
      insert into domains (host, label) values (${host}, ${label})
      on conflict (host) do update set label = coalesce(excluded.label, domains.label)
      returning host`;
    res.status(201).json({ host: rows[0].host, vercel, vercel_enabled: enabled });
    return;
  }

  res.setHeader('Allow', 'GET, POST');
  res.status(405).json({ erro: 'Método não permitido.' });
};
