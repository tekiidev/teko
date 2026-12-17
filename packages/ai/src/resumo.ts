import { ghBin } from './github.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { db, getSetting } from './db.js';

/**
 * Resumo do dia: o Teko puxa a conversa. Cumprimenta pelo horário e pelo apelido,
 * diz o que está pendente e sugere por onde começar. Sem IA: regras fixas, na hora
 * e sem custo. Cada fonte tem tempo limite; se uma falhar, o resumo sai sem ela.
 */

const run = promisify(execFile);

export type Periodo = 'madrugada' | 'manha' | 'tarde' | 'noite';

export function periodo(agora = new Date()): Periodo {
  const h = agora.getHours();
  if (h < 5) return 'madrugada';
  if (h < 12) return 'manha';
  if (h < 18) return 'tarde';
  return 'noite';
}

export function saudacao(agora = new Date()) {
  const p = periodo(agora);
  return p === 'manha' ? 'Bom dia' : p === 'tarde' ? 'Boa tarde' : 'Boa noite';
}

/** Como o Teko chama a pessoa (Configurações no painel). Vazio = sem apelido. */
export function apelido(): string {
  return String(getSetting('apelido', '') || '').trim().slice(0, 40);
}

export function resumoAutomatico(): boolean {
  return getSetting('resumoAutomatico', true) !== false;
}

export type Item = {
  tipo: 'revisao' | 'pr' | 'bug' | 'issue' | 'missao';
  titulo: string;
  onde: string;
  url?: string;
  quando?: string;
  severidade?: string;
  /** Missão: pronta (entregou), proposta (espera aprovação) ou parou (falhou ou interrompida). */
  estado?: 'pronta' | 'proposta' | 'parou' | 'nuvem';
};

export type Fontes = {
  revisoes: Item[];
  prs: Item[];
  bugs: Item[];
  issues: Item[];
  missoes?: Item[];
  ultimaConversa: string | null;
  github: boolean;
};

/** "feat(voz): voz clonada na chamada" -> "voz clonada na chamada" (é pra falar). */
export function tituloFalado(titulo: string) {
  return titulo.replace(/^\w+(\([^)]*\))?!?:\s*/, '').trim();
}

const repo = (r: any) => String(r?.name || r?.nameWithOwner || '').split('/').pop();


async function gh(args: string[]) {
  const { stdout } = await run(ghBin(), args, { timeout: 8000, maxBuffer: 2 * 1024 * 1024 });
  return JSON.parse(stdout || '[]');
}

async function doGithub() {
  const campos = 'repository,number,title,url,updatedAt';
  const [minhas, revisar, issues] = await Promise.all([
    gh(['search', 'prs', '--author=@me', '--state=open', '--limit', '20', '--json', campos]),
    gh(['search', 'prs', '--review-requested=@me', '--state=open', '--limit', '20', '--json', campos]),
    gh(['search', 'issues', '--author=@me', '--state=open', '--limit', '40', '--json', `${campos},labels`]),
  ]);
  const item = (tipo: Item['tipo']) => (x: any): Item => ({
    tipo, titulo: tituloFalado(x.title), onde: repo(x.repository), url: x.url, quando: x.updatedAt,
  });
  const recentes = (a: Item, b: Item) => String(b.quando).localeCompare(String(a.quando));
  return {
    prs: minhas.map(item('pr')).sort(recentes),
    revisoes: revisar.map(item('revisao')).sort(recentes),
    issues: issues
      .filter((x: any) => !(x.labels || []).some((l: any) => /backlog/i.test(l.name)))
      // Issue com PR aberto de mesmo título já aparece como PR.
      .filter((x: any) => !minhas.some((pr: any) => tituloFalado(pr.title) === tituloFalado(x.title)))
      .map(item('issue'))
      .sort(recentes),
  };
}

const PESO: Record<string, number> = { critica: 0, crítica: 0, alta: 1, media: 2, média: 2, baixa: 3 };

const MISSAO_ESTADO: Record<string, Item['estado']> = { pronta: 'pronta', proposta: 'proposta', falhou: 'parou', interrompida: 'parou', nuvem: 'nuvem' };

/**
 * Missões que pedem decisão: as que entregaram ou pararam nas últimas 24 h e as
 * propostas da última semana. Tabela que ainda não existe = nenhuma missão.
 */
function doMissoes(agora = new Date()): Item[] {
  try {
    const dia = new Date(agora.getTime() - 86_400_000).toISOString();
    const semana = new Date(agora.getTime() - 7 * 86_400_000).toISOString();
    return db.prepare(
      `SELECT m.titulo, m.status, m.updated_at, p.name AS projeto FROM missions m LEFT JOIN projects p ON p.id = m.project_id
        WHERE (m.status IN ('pronta', 'falhou', 'interrompida') AND m.updated_at >= ?) OR (m.status = 'proposta' AND m.created_at >= ?)
           OR m.status = 'nuvem'
        ORDER BY m.updated_at DESC`,
    ).all(dia, semana).map((m: any): Item => ({
      tipo: 'missao', titulo: m.titulo, onde: m.projeto || 'sem projeto', quando: m.updated_at, estado: MISSAO_ESTADO[m.status],
    }));
  } catch {
    return [];
  }
}

function doTeko() {
  const bugs = db
    .prepare(
      `SELECT b.title, b.severity, b.updated_at, p.name AS projeto
         FROM bugs b LEFT JOIN projects p ON p.id = b.project_id
        WHERE b.status NOT IN ('resolvido', 'fechado')`,
    )
    .all()
    .map((b: any): Item => ({ tipo: 'bug', titulo: b.title, onde: b.projeto || 'sem projeto', severidade: b.severity, quando: b.updated_at }))
    .sort((a, b) => (PESO[a.severidade] ?? 2) - (PESO[b.severidade] ?? 2) || String(b.quando).localeCompare(String(a.quando)));
  const ultima = db
    .prepare(`SELECT title FROM sessions WHERE title != 'Nova conversa' ORDER BY updated_at DESC LIMIT 1`)
    .get() as any;
  return { bugs, missoes: doMissoes(), ultimaConversa: ultima?.title || null };
}

/** Antes do resumo, busca o que terminou no GitHub Actions (no máximo 8 s; o resto fica pra depois). */
async function atualizarNuvem() {
  try {
    const { acompanharNuvem } = await import('./nuvem.js');
    await Promise.race([acompanharNuvem(), new Promise((r) => setTimeout(r, 8000).unref())]);
  } catch {
    /* sem gh ou sem rede */
  }
}

export async function coletar(): Promise<Fontes> {
  await atualizarNuvem();
  const teko = doTeko();
  try {
    return { ...(await doGithub()), ...teko, github: true };
  } catch {
    return { prs: [], revisoes: [], issues: [], ...teko, github: false };
  }
}

/** Ordem fixa: quem espera você, o que só falta seu merge, bug grave, issue mais mexida. */
export function prioridades(f: Fontes): Item[] {
  const graves = f.bugs.filter((b) => (PESO[b.severidade] ?? 2) <= 1);
  const missoes = f.missoes || [];
  const estado = (e: Item['estado']) => missoes.filter((m) => m.estado === e);
  return [...f.revisoes, ...f.prs, ...estado('pronta'), ...graves, ...estado('proposta'), ...estado('parou'),
    ...f.issues.slice(0, 3), ...f.bugs.filter((b) => !graves.includes(b))];
}

const plural = (n: number, um: string, varios: string) => `${n} ${n === 1 ? um : varios}`;
function lista(itens: Item[], max = 2) {
  const nomes = itens.slice(0, max).map((i) => i.titulo);
  const resto = itens.length - nomes.length;
  if (resto > 0) nomes.push(`mais ${resto}`);
  return nomes.length > 1 ? `${nomes.slice(0, -1).join(', ')} e ${nomes.at(-1)}` : nomes[0];
}

/** "2 no teko, 3 no cofu-pro e 1 no cofu" (maior primeiro). */
function porRepo(itens: Item[]) {
  const conta = new Map<string, number>();
  for (const i of itens) conta.set(i.onde, (conta.get(i.onde) || 0) + 1);
  const partes = [...conta].sort((a, b) => b[1] - a[1]).map(([r, n]) => `${n} no ${r}`);
  return partes.length > 1 ? `${partes.slice(0, -1).join(', ')} e ${partes.at(-1)}` : partes[0];
}

/** Uma fonte de um repo só: os títulos; de vários: a conta por repo (falar 7 títulos cansa). */
function resumoDe(itens: Item[]) {
  return new Set(itens.map((i) => i.onde)).size > 1 && itens.length > 2 ? porRepo(itens) : lista(itens);
}

function porQue(i: Item) {
  if (i.tipo === 'revisao') return `pela revisão de ${i.titulo}, porque tem gente esperando`;
  if (i.tipo === 'pr') return `pelo merge de ${i.titulo}, que já tá pronto`;
  if (i.tipo === 'bug') return `pelo bug ${i.titulo}, no ${i.onde}`;
  if (i.tipo === 'missao' && i.estado === 'pronta') return `pela missão ${i.titulo}, que terminou e espera tua revisão`;
  if (i.tipo === 'missao' && i.estado === 'proposta') return `pela missão ${i.titulo}, que espera tua aprovação pra começar`;
  if (i.tipo === 'missao') return `pela missão ${i.titulo}, que parou e você decide se retoma`;
  return `pela issue ${i.titulo}, no ${i.onde}`;
}

/** Texto pra falar: curto, sem markdown, na ordem de prioridade. */
export function texto(f: Fontes, { agora = new Date(), nome = apelido() } = {}) {
  const partes = [`${saudacao(agora)}${nome ? `, ${nome}` : ''}!`];
  if (f.revisoes.length) partes.push(`${plural(f.revisoes.length, 'PR esperando', 'PRs esperando')} tua revisão: ${resumoDe(f.revisoes)}.`);
  if (f.prs.length) partes.push(`${plural(f.prs.length, 'PR teu esperando', 'PRs teus esperando')} merge: ${resumoDe(f.prs)}.`);
  const missoes = f.missoes || [];
  const prontas = missoes.filter((m) => m.estado === 'pronta');
  const propostas = missoes.filter((m) => m.estado === 'proposta');
  const pararam = missoes.filter((m) => m.estado === 'parou');
  if (prontas.length) partes.push(`${plural(prontas.length, 'missão entregou', 'missões entregaram')}: ${lista(prontas)}.`);
  if (propostas.length) partes.push(`${plural(propostas.length, 'missão esperando', 'missões esperando')} tua aprovação: ${lista(propostas)}.`);
  const nuvem = missoes.filter((m) => m.estado === 'nuvem');
  if (nuvem.length) partes.push(`${plural(nuvem.length, 'missão ainda rodando', 'missões ainda rodando')} no GitHub: ${lista(nuvem)}.`);
  if (pararam.length) partes.push(`${plural(pararam.length, 'missão parou', 'missões pararam')}: ${lista(pararam)}.`);
  if (f.bugs.length) partes.push(`${plural(f.bugs.length, 'bug aberto', 'bugs abertos')}, o principal é ${f.bugs[0].titulo}.`);
  if (f.issues.length) partes.push(`${plural(f.issues.length, 'issue aberta', 'issues abertas')}, a mais mexida é ${f.issues[0].titulo}, no ${f.issues[0].onde}.`);
  const primeiro = prioridades(f)[0];
  if (primeiro) partes.push(`Eu começaria ${porQue(primeiro)}.`);
  else partes.push(f.github ? 'Nada pendente agora. Dia livre pra coisa nova.' : 'Não consegui olhar o GitHub agora, mas no Teko não tem nada pendente.');
  return partes.join(' ');
}

/** Último resumo gerado (em memória): entra no contexto da voz pra dar pra perguntar "por quê?". */
let ultimo: { em: number; texto: string; itens: Item[] } | null = null;
/** Pedidos seguidos (comando e conversa) reaproveitam as fontes por 5 minutos: o gh leva uns segundos. */
let cache: { em: number; fontes: Promise<Fontes> } | null = null;

export async function gerar({ agora = new Date(), novo = false } = {}) {
  if (novo || !cache || Date.now() - cache.em > 5 * 60_000) cache = { em: Date.now(), fontes: coletar() };
  const f = await cache.fontes;
  ultimo = { em: Date.now(), texto: texto(f, { agora }), itens: prioridades(f) };
  return ultimo;
}

/** Contexto pra conversa de voz: o resumo das últimas 3 horas, com a lista em ordem. */
export function contextoDoResumo() {
  if (!ultimo || Date.now() - ultimo.em > 3 * 3600_000) return '';
  const linhas = ultimo.itens.slice(0, 8).map((i, n) => `${n + 1}. [${i.tipo}] ${i.titulo} (${i.onde})`);
  return `## Resumo do dia (já falado pro usuário)\n${ultimo.texto}\nPrioridades em ordem:\n${linhas.join('\n') || 'nada pendente'}`
    + '\nO usuário decide o que acontece no computador dele: sugira por onde começar e pergunte se ele quer ajuda. '
    + 'Não abra app, não rode comando e não mexa em arquivo sem ele pedir.';
}

/** Pergunta sobre o dia ("o que tenho pra hoje?", "o que priorizar?"): vale gerar o resumo antes. */
export function perguntaSobreODia(texto: string) {
  return /\b(pra|para) hoje\b|\bpriori|\bo que (ainda )?falta\b|\bpendente|\bpendência|\bo que (eu )?fa[cç]o (agora|primeiro)/i.test(texto);
}
