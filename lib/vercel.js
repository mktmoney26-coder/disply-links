// Acesso à API da Vercel (domínios do projeto principal). Precisa da variável VERCEL_TOKEN.
const API = 'https://api.vercel.com';

function config() {
  const owner = process.env.VERCEL_GIT_REPO_OWNER;
  const slug = process.env.VERCEL_GIT_REPO_SLUG;
  return {
    token: process.env.VERCEL_TOKEN,
    team: process.env.VERCEL_TEAM_SLUG || 'mkt-money',
    project: process.env.VERCEL_PROJECT_ID || 'disply-links',
    repo: process.env.VERCEL_REPO || (owner && slug ? `${owner}/${slug}` : 'mktmoney26-coder/disply-links'),
    branch: process.env.VERCEL_GIT_COMMIT_REF || 'main',
    dbUrl: process.env.DATABASE_URL || process.env.POSTGRES_URL
  };
}

async function vercel(cfg, path, options = {}) {
  const sep = path.includes('?') ? '&' : '?';
  const r = await fetch(`${API}${path}${sep}slug=${encodeURIComponent(cfg.team)}`, {
    ...options,
    headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' }
  });
  let data = {};
  try { data = await r.json(); } catch {}
  if (!r.ok) {
    const err = new Error((data.error && data.error.message) || `Erro ${r.status} na Vercel`);
    err.status = r.status;
    err.code = data.error && data.error.code;
    throw err;
  }
  return data;
}

// Domínios que já estão no projeto principal (com a situação de verificação de cada um).
async function projectDomains(cfg = config()) {
  const out = [];
  let until = null;
  for (let i = 0; i < 20; i++) {
    const d = await vercel(cfg, `/v9/projects/${encodeURIComponent(cfg.project)}/domains?limit=100${until ? '&until=' + until : ''}`);
    out.push(...(d.domains || []));
    until = d.pagination && d.pagination.next;
    if (!until) break;
  }
  return out;
}

// Coloca o domínio no projeto principal. Se já estiver lá, não faz nada.
// Domínio próprio (não .vercel.app) precisa de DNS: devolve o que configurar.
async function addDomain(host, cfg = config()) {
  try {
    const d = await vercel(cfg, `/v10/projects/${encodeURIComponent(cfg.project)}/domains`, { method: 'POST', body: JSON.stringify({ name: host }) });
    return { ok: true, added: true, verified: d.verified !== false, verification: d.verification || null };
  } catch (err) {
    if (err.status === 409 || /in use|already|taken|not available/i.test(err.message)) {
      // Pode estar no próprio projeto (ok) ou em outro projeto da Vercel (erro).
      try {
        const mine = (await projectDomains(cfg)).find((x) => String(x.name).toLowerCase() === host);
        if (mine) return { ok: true, added: false, verified: mine.verified !== false, verification: mine.verification || null };
      } catch {}
      return { ok: false, erro: `O endereço ${host} já está em uso em outro projeto da Vercel.` };
    }
    if (err.status === 401 || err.status === 403) return { ok: false, erro: 'O VERCEL_TOKEN não tem permissão. Confira o token e o escopo do time.' };
    return { ok: false, erro: err.message };
  }
}

module.exports = { config, vercel, projectDomains, addDomain };
