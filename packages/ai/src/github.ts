import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { db, ensureColumns, newId, nowIso, safeJson } from './db.js';

/**
 * GitHub como fonte de contexto: o projeto se liga ao repositório (pelo `git remote` da
 * pasta ou escolhido da lista), e README, issues, PRs, commits e CI entram no contexto.
 * Também dá pra ler e buscar em qualquer repo sem clonar.
 *
 * Tudo passa pelo `gh` já logado na máquina: o Teko não guarda token. Leitura não pergunta;
 * escrever (comentar, criar issue) sempre pergunta, em qualquer modo.
 */

ensureColumns('projects', { github: 'TEXT' });
db.exec(`
CREATE TABLE IF NOT EXISTS github_cache (
  repo       TEXT PRIMARY KEY,
  data       TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`);

const TTL_MS = Number(process.env.TEKO_GITHUB_TTL_MIN || 15) * 60_000;

/** O app aberto pelo Finder não tem o PATH do terminal: procura o gh nos lugares comuns. */
export function ghBin() {
  if (process.env.GH_BIN) return process.env.GH_BIN;
  return ['/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh'].find((p) => fs.existsSync(p)) || 'gh';
}

export const ghInstalado = () => Boolean(process.env.GH_BIN) || ['/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh'].some((p) => fs.existsSync(p));

type Runner = (args: string[], opts?: { timeout?: number; input?: string }) => Promise<string>;

const runnerPadrao: Runner = (args, { timeout = 20_000, input } = {}) => new Promise((resolve, reject) => {
  const filho = execFile(ghBin(), args, { timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
    if (err) reject(new Error(String(stderr || err.message).trim().split('\n')[0] || 'gh falhou'));
    else resolve(String(stdout));
  });
  if (input !== undefined) { filho.stdin?.end(input); }
});

let rodarGh: Runner = runnerPadrao;

/** Só pros testes: troca o executor do gh. */
export function definirGh(r: Runner | null) {
  rodarGh = r || runnerPadrao;
  login = null;
  listaCache = null;
}

/** gh com o executor atual (o de verdade ou o dos testes). */
export const executarGh: Runner = (args, opts) => rodarGh(args, opts);

const ghJson = async (args: string[], opts?) => {
  const out = await rodarGh(args, opts);
  return out.trim() ? JSON.parse(out) : null;
};

// ---------- repositório ----------

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** "dono/repo" a partir de URL https, ssh ou do próprio "dono/repo". */
export function repoDeUrl(url: string | null | undefined) {
  const s = String(url || '').trim();
  if (!s) return null;
  if (REPO.test(s)) return s.replace(/\.git$/, '');
  const m = /github\.com[/:]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(s);
  return m ? `${m[1]}/${m[2]}` : null;
}

/** Repositório do GitHub da pasta (remote origin, ou o primeiro remote do GitHub). */
export function repoDaPasta(pasta: string | null): Promise<string | null> {
  if (!pasta || !fs.existsSync(pasta)) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile('git', ['-C', pasta, 'remote', '-v'], { timeout: 5000 }, (err, stdout) => {
      if (err) return resolve(null);
      const linhas = String(stdout).split('\n').filter(Boolean);
      const origin = linhas.find((l) => l.startsWith('origin\t'));
      for (const l of origin ? [origin, ...linhas] : linhas) {
        const r = repoDeUrl(l.split(/\s+/)[1]);
        if (r) return resolve(r);
      }
      resolve(null);
    });
  });
}

let login: string | null = null;

export async function quemSou() {
  if (login) return login;
  login = String(await rodarGh(['api', 'user', '--jq', '.login'])).trim() || null;
  return login;
}

export async function status() {
  if (!ghInstalado()) return { gh: false, login: null, erro: 'gh não instalado (brew install gh)' };
  try {
    return { gh: true, login: await quemSou(), erro: null };
  } catch (err) {
    return { gh: true, login: null, erro: `gh sem login: rode gh auth login (${err.message})` };
  }
}

let listaCache: { em: number; repos: any[] } | null = null;

/** Teus repositórios: os teus, os que você colabora e os das tuas organizações. */
export async function listarRepos({ novo = false } = {}) {
  if (!novo && listaCache && Date.now() - listaCache.em < 10 * 60_000) return listaCache.repos;
  const linhas = await rodarGh([
    'api', '--paginate', 'user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member',
    '--jq', '.[] | {repo: .full_name, descricao: .description, privado: .private, linguagem: .language, atualizado: .pushed_at, url: .html_url, arquivado: .archived}',
  ], { timeout: 30_000 });
  const repos = linhas.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  listaCache = { em: Date.now(), repos };
  return repos;
}

// ---------- foto do repositório (contexto) ----------

export interface FotoRepo {
  repo: string; descricao: string; url: string; privado: boolean; branchPadrao: string; linguagens: string[];
  readme: string; issues: any[]; prs: any[]; commits: any[]; ci: any[]; erros: string[]; em: string;
}

const README_MAX = 3000;

/** Busca no GitHub o que vira contexto. Cada parte é independente: uma falha não derruba as outras. */
export async function fotografar(repo: string): Promise<FotoRepo> {
  if (!REPO.test(repo)) throw new Error(`repositório inválido: ${repo}`);
  const partes = await Promise.allSettled([
    ghJson(['repo', 'view', repo, '--json', 'description,url,isPrivate,defaultBranchRef,languages']),
    rodarGh(['api', `repos/${repo}/readme`, '-H', 'Accept: application/vnd.github.raw']),
    ghJson(['issue', 'list', '-R', repo, '--state', 'open', '--limit', '15', '--json', 'number,title,labels,updatedAt']),
    ghJson(['pr', 'list', '-R', repo, '--state', 'open', '--limit', '10', '--json', 'number,title,headRefName,isDraft,reviewDecision,updatedAt']),
    ghJson(['api', `repos/${repo}/commits?per_page=8`, '--jq', '[.[] | {sha: .sha[0:7], msg: (.commit.message | split("\\n")[0]), autor: .commit.author.name, data: .commit.author.date}]']),
    ghJson(['run', 'list', '-R', repo, '--limit', '5', '--json', 'workflowName,status,conclusion,headBranch,createdAt,displayTitle']),
  ]);
  const [info, readme, issues, prs, commits, ci] = partes.map((p) => (p.status === 'fulfilled' ? p.value : null));
  const erros = partes.flatMap((p, i) => (p.status === 'rejected' ? [`${['repo', 'readme', 'issues', 'prs', 'commits', 'ci'][i]}: ${p.reason?.message || p.reason}`] : []));
  if (!info) throw new Error(erros[0] || `não consegui ler ${repo}`);
  const foto: FotoRepo = {
    repo,
    descricao: String(info.description || ''),
    url: String(info.url || `https://github.com/${repo}`),
    privado: Boolean(info.isPrivate),
    branchPadrao: String(info.defaultBranchRef?.name || 'main'),
    linguagens: (info.languages || []).slice(0, 5).map((l) => l?.node?.name || l?.name).filter(Boolean),
    readme: String(readme || '').slice(0, README_MAX),
    issues: (issues || []).map((i) => ({ numero: i.number, titulo: i.title, labels: (i.labels || []).map((l) => l.name), atualizado: i.updatedAt })),
    prs: (prs || []).map((p) => ({ numero: p.number, titulo: p.title, branch: p.headRefName, rascunho: p.isDraft, revisao: p.reviewDecision || '', atualizado: p.updatedAt })),
    commits: commits || [],
    ci: (ci || []).map((r) => ({ workflow: r.workflowName, status: r.status, conclusao: r.conclusion, branch: r.headBranch, titulo: r.displayTitle, em: r.createdAt })),
    erros,
    em: nowIso(),
  };
  db.prepare('INSERT INTO github_cache (repo, data, updated_at) VALUES (?, ?, ?) ON CONFLICT(repo) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at')
    .run(repo, JSON.stringify(foto), foto.em);
  return foto;
}

export function fotoEmCache(repo: string): FotoRepo | null {
  const row = db.prepare('SELECT data FROM github_cache WHERE repo = ?').get(repo);
  return row ? safeJson(row.data, null) : null;
}

const atualizando = new Set<string>();

/** Foto do cache; se estiver velha (ou não existir), atualiza em segundo plano. */
export function fotoAtual(repo: string) {
  const foto = fotoEmCache(repo);
  const velha = !foto || Date.now() - new Date(foto.em).getTime() > TTL_MS;
  if (velha && !atualizando.has(repo) && ghInstalado()) {
    atualizando.add(repo);
    fotografar(repo).catch(() => {}).finally(() => atualizando.delete(repo));
  }
  return foto;
}

const dia = (iso: string) => (iso ? new Date(iso).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' }) : '');
const curto = (t: string, n: number) => { const s = String(t || '').replace(/\s+/g, ' ').trim(); return s.length > n ? `${s.slice(0, n)}…` : s; };

/** Contexto do projeto: o que está acontecendo no repositório, em poucas linhas. */
export function contextoGithub(foto: FotoRepo | null) {
  if (!foto) return '';
  const linhas = [`## GitHub (${foto.repo}, ${foto.privado ? 'privado' : 'público'}, foto de ${dia(foto.em)} ${new Date(foto.em).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })})`];
  const sobre = [foto.descricao, foto.linguagens.length ? `linguagens: ${foto.linguagens.join(', ')}` : '', `branch padrão: ${foto.branchPadrao}`].filter(Boolean);
  linhas.push(sobre.join(' · '));
  const ciPadrao = foto.ci.find((r) => r.branch === foto.branchPadrao) || foto.ci[0];
  if (ciPadrao) linhas.push(`CI (${ciPadrao.branch}): ${ciPadrao.conclusao || ciPadrao.status} em "${curto(ciPadrao.titulo, 60)}" (${ciPadrao.workflow}, ${dia(ciPadrao.em)})`);
  if (foto.prs.length) {
    linhas.push(`PRs abertos (${foto.prs.length}):`);
    for (const p of foto.prs.slice(0, 5)) linhas.push(`- #${p.numero} ${curto(p.titulo, 80)}${p.rascunho ? ' [rascunho]' : ''}${p.revisao ? ` [${p.revisao.toLowerCase()}]` : ''}`);
  }
  if (foto.issues.length) {
    linhas.push(`Issues abertas (${foto.issues.length}${foto.issues.length >= 15 ? '+' : ''}):`);
    for (const i of foto.issues.slice(0, 8)) linhas.push(`- #${i.numero} ${curto(i.titulo, 80)}${i.labels.length ? ` [${i.labels.slice(0, 2).join(', ')}]` : ''}`);
  }
  if (foto.commits.length) {
    linhas.push('Últimos commits:');
    for (const c of foto.commits.slice(0, 5)) linhas.push(`- ${c.sha} ${curto(c.msg, 70)} (${dia(c.data)})`);
  }
  if (foto.readme) linhas.push(`README (início): ${curto(foto.readme.replace(/<[^>]+>/g, ' '), 700)}`);
  return linhas.join('\n');
}

// ---------- projetos ----------

/** Liga cada projeto com pasta ao repositório do GitHub dela (só preenche quem está sem). */
export async function ligarProjetos() {
  const projetos = db.prepare("SELECT id, path FROM projects WHERE (github IS NULL OR github = '') AND path IS NOT NULL").all();
  const ligados = [];
  for (const p of projetos) {
    const repo = await repoDaPasta(p.path);
    if (!repo) continue;
    db.prepare('UPDATE projects SET github = ? WHERE id = ?').run(repo, p.id);
    ligados.push({ id: p.id, repo });
  }
  return ligados;
}

/** Repo do GitHub vira projeto (sem clone). Se já existir projeto com ele, devolve esse. */
export function importarRepo(repo: string, { nome = '', descricao = '' } = {}) {
  const r = repoDeUrl(repo);
  if (!r) throw new Error('repositório inválido: use dono/repo ou a URL do GitHub');
  const existente = db.prepare('SELECT * FROM projects WHERE github = ?').get(r);
  if (existente) return { projeto: existente, novo: false };
  const base = (nome || r.split('/')[1]).trim();
  let slug = base.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'repo';
  if (db.prepare('SELECT 1 FROM projects WHERE slug = ?').get(slug)) slug = `${slug}-${r.split('/')[0].toLowerCase()}`;
  const id = newId('prj');
  db.prepare('INSERT INTO projects (id, name, slug, path, description, stack, github, created_at) VALUES (?, ?, ?, NULL, ?, ?, ?, ?)')
    .run(id, base, slug, descricao || null, '[]', r, nowIso());
  return { projeto: db.prepare('SELECT * FROM projects WHERE id = ?').get(id), novo: true };
}

export const repoDoProjeto = (projectId: string | null) =>
  projectId ? db.prepare('SELECT github FROM projects WHERE id = ?').get(projectId)?.github || null : null;

// ---------- ferramentas ----------

const MAX_ARQUIVO = 20_000;

/** Lê arquivo (ou lista pasta) de qualquer repo/branch, sem clonar. */
export async function lerNoRepo({ repo, caminho = '', ref = '' }: { repo: string; caminho?: string; ref?: string }) {
  if (!REPO.test(repo)) throw new Error('diga o repositório (dono/repo)');
  const limpo = String(caminho || '').replace(/^\/+/, '').split('/').map(encodeURIComponent).join('/');
  const q = ref ? `?ref=${encodeURIComponent(ref)}` : '';
  const dados = await ghJson(['api', `repos/${repo}/contents/${limpo}${q}`]);
  if (Array.isArray(dados)) {
    return `${repo}/${caminho || ''} (${dados.length} itens)\n${dados.map((d) => `${d.type === 'dir' ? 'pasta' : 'arquivo'} ${d.path}`).join('\n')}`;
  }
  if (dados?.type !== 'file') return `${caminho}: não é arquivo nem pasta (${dados?.type || 'desconhecido'})`;
  const texto = Buffer.from(String(dados.content || ''), 'base64').toString('utf8');
  if (/\u0000/.test(texto.slice(0, 2000))) return `${caminho}: arquivo binário (${dados.size} bytes)`;
  return texto.length > MAX_ARQUIVO ? `${texto.slice(0, MAX_ARQUIVO)}\n[cortado: ${texto.length} caracteres]` : texto;
}

/** Busca código, issues ou PRs num repo (ou em todos os teus, sem repo). */
export async function buscarNoGithub({ consulta, tipo = 'codigo', repo = '' }: { consulta: string; tipo?: string; repo?: string }) {
  const q = String(consulta || '').trim();
  if (!q) throw new Error('diga o que buscar');
  const onde = repo ? ['--repo', repo] : ['--owner', await quemSou()];
  if (tipo === 'codigo') {
    const r = await ghJson(['search', 'code', q, ...onde, '--limit', '15', '--json', 'path,repository,textMatches']);
    // A busca de código da API do GitHub não indexa todo repositório e às vezes volta vazia.
    if (!r?.length) return 'A busca de código do GitHub não achou nada (ela não cobre todo repositório). Se o repo estiver clonado, use grep ou search_project; se não, navegue com github_read.';
    return r.map((x) => `${x.repository?.nameWithOwner || ''}:${x.path}\n${(x.textMatches || []).slice(0, 2).map((m) => `  ${curto(m.fragment, 160)}`).join('\n')}`).join('\n');
  }
  const sub = tipo === 'prs' ? 'prs' : 'issues';
  const r = await ghJson(['search', sub, q, ...onde, '--limit', '15', '--json', 'number,title,state,repository,updatedAt']);
  if (!r?.length) return `Nenhum ${sub === 'prs' ? 'PR' : 'issue'} encontrado.`;
  return r.map((x) => `${x.repository?.nameWithOwner || ''}#${x.number} [${x.state}] ${x.title} (${dia(x.updatedAt)})`).join('\n');
}

/** Comentar em issue/PR ou criar issue. A ferramenta que chama isso sempre pede aprovação. */
export async function escreverNoGithub({ acao, repo, numero, titulo = '', corpo = '' }: { acao: string; repo: string; numero?: number; titulo?: string; corpo?: string }) {
  if (!REPO.test(repo)) throw new Error('diga o repositório (dono/repo)');
  if (!String(corpo).trim() && acao === 'comentar') throw new Error('o comentário está vazio');
  if (acao === 'comentar') {
    if (!numero) throw new Error('diga o número da issue ou PR');
    const out = await rodarGh(['issue', 'comment', String(numero), '-R', repo, '--body-file', '-'], { input: String(corpo) });
    return `Comentei em ${repo}#${numero}. ${out.trim()}`;
  }
  if (acao === 'criar_issue') {
    if (!String(titulo).trim()) throw new Error('a issue precisa de título');
    const out = await rodarGh(['issue', 'create', '-R', repo, '--title', String(titulo), '--body-file', '-'], { input: String(corpo || '') });
    return `Issue criada: ${out.trim()}`;
  }
  throw new Error(`ação desconhecida: ${acao} (use comentar ou criar_issue)`);
}

// ---------- local x GitHub ----------

export interface Sincronia {
  branch: string;
  estado: 'em-dia' | 'a-frente' | 'atras' | 'divergiu' | 'so-local' | 'sem-git';
  naoCommitados: number;
  aFrente: number | null;
  atras: number | null;
  pr: { numero: number; titulo: string } | null;
  em: string;
}

function gitLocal(pasta: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('git', ['-C', pasta, ...args], { timeout: 8000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => resolve(err ? null : String(stdout).trim()));
  });
}

/**
 * Compara a pasta com o GitHub sem `git fetch` (não mexe em nada da pasta): o lado
 * do GitHub vem pela API. Diz o que não foi commitado, o que não subiu e o que você não baixou.
 */
export async function sincronia(pasta: string, repo: string): Promise<Sincronia> {
  const em = nowIso();
  const base = { naoCommitados: 0, aFrente: null, atras: null, pr: null, em };
  const branch = await gitLocal(pasta, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const local = await gitLocal(pasta, ['rev-parse', 'HEAD']);
  if (!branch || !local) return { ...base, branch: '', estado: 'sem-git' };
  const status = await gitLocal(pasta, ['status', '--porcelain']);
  const naoCommitados = status ? status.split('\n').filter(Boolean).length : 0;
  const foto = fotoEmCache(repo);
  const prAberto = foto?.prs.find((p) => p.branch === branch);
  const pr = prAberto ? { numero: prAberto.numero, titulo: prAberto.titulo } : null;
  const comum = { branch, naoCommitados, pr, em };

  let remoto: string | null = null;
  try {
    remoto = String(await rodarGh(['api', `repos/${repo}/branches/${encodeURIComponent(branch)}`, '--jq', '.commit.sha'])).trim() || null;
  } catch (err) {
    if (/404|Not Found|Branch not found/i.test(err.message)) return { ...comum, estado: 'so-local', aFrente: null, atras: null };
    throw err;
  }
  if (remoto === local) return { ...comum, estado: 'em-dia', aFrente: 0, atras: 0 };

  // O commit do GitHub já existe aqui: conta direto no git local.
  if (await gitLocal(pasta, ['cat-file', '-e', `${remoto}^{commit}`]) !== null) {
    const contas = await gitLocal(pasta, ['rev-list', '--left-right', '--count', `${remoto}...HEAD`]);
    const [atras, aFrente] = String(contas || '0 0').split(/\s+/).map(Number);
    const estado = aFrente && atras ? 'divergiu' : aFrente ? 'a-frente' : atras ? 'atras' : 'em-dia';
    return { ...comum, estado, aFrente, atras };
  }
  // Não existe aqui: o GitHub tem commits que você não baixou. Pergunta ao GitHub quanto.
  try {
    const c = await ghJson(['api', `repos/${repo}/compare/${local}...${remoto}`, '--jq', '{s: .status, a: .ahead_by, b: .behind_by}']);
    // compare base...head: "ahead" = o GitHub está à frente do teu commit.
    const atras = Number(c?.a || 0);
    const aFrente = Number(c?.b || 0);
    return { ...comum, estado: aFrente ? 'divergiu' : 'atras', aFrente, atras };
  } catch {
    // Teu commit não está no GitHub e o GitHub tem coisa nova: os dois andaram.
    return { ...comum, estado: 'divergiu', aFrente: null, atras: null };
  }
}

const sincronias = new Map<string, Sincronia>();
const SINC_TTL_MS = 2 * 60_000;

/** Do cache em memória; se velha, recalcula em segundo plano (o prompt nunca espera). */
export function sincroniaAtual(pasta: string, repo: string) {
  const chave = `${pasta}|${repo}`;
  const s = sincronias.get(chave) || null;
  if ((!s || Date.now() - new Date(s.em).getTime() > SINC_TTL_MS) && !atualizando.has(chave) && ghInstalado()) {
    atualizando.add(chave);
    sincronia(pasta, repo).then((n) => sincronias.set(chave, n)).catch(() => {}).finally(() => atualizando.delete(chave));
  }
  return s;
}

export function guardarSincronia(pasta: string, repo: string, s: Sincronia) {
  sincronias.set(`${pasta}|${repo}`, s);
}

const plural = (n: number, um: string, varios: string) => `${n} ${n === 1 ? um : varios}`;

/** Uma linha pro contexto e pro painel. */
export function textoSincronia(s: Sincronia | null) {
  if (!s || s.estado === 'sem-git') return '';
  const partes: string[] = [];
  if (s.estado === 'em-dia') partes.push('em dia com o GitHub');
  if (s.estado === 'so-local') partes.push('branch só local (nunca foi enviada)');
  if (s.aFrente) partes.push(`${plural(s.aFrente, 'commit', 'commits')} não ${s.aFrente === 1 ? 'enviado' : 'enviados'}`);
  if (s.atras) partes.push(`${plural(s.atras, 'commit', 'commits')} no GitHub que não ${s.atras === 1 ? 'está' : 'estão'} aqui`);
  if (s.estado === 'divergiu' && s.aFrente == null) partes.push('local e GitHub andaram cada um pro seu lado');
  if (s.naoCommitados) partes.push(`${plural(s.naoCommitados, 'arquivo', 'arquivos')} com mudança não commitada`);
  if (s.pr) partes.push(`PR #${s.pr.numero} aberto desta branch`);
  return `Local x GitHub (branch ${s.branch}): ${partes.join(', ')}`;
}
