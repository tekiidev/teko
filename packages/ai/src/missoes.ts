import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { db, newId, nowIso } from './db.js';
import { DATA_DIR } from './config.js';

/**
 * Missões: o Teko como orquestrador. Um pedido vira uma missão com objetivo, tipo,
 * critério de pronto e teto de custo e tempo. Cada tipo tem um playbook: uma sequência
 * de passos com papéis. Quem critica é sempre de outra empresa que quem gerou.
 *
 * Regras fixas:
 * - só começa com aprovação (status "proposta" até alguém aprovar);
 * - passou do teto de custo ou de tempo, para;
 * - código roda num git worktree, numa branch teko/missao-*, e nunca faz merge.
 *
 * Etapa 1 (#176): uma missão por vez, passos em sequência. O paralelo vem na #177.
 */

db.exec(`
CREATE TABLE IF NOT EXISTS missions (
  id          TEXT PRIMARY KEY,
  project_id  TEXT,
  tipo        TEXT NOT NULL,
  titulo      TEXT NOT NULL,
  objetivo    TEXT NOT NULL,
  pronto      TEXT,
  status      TEXT NOT NULL DEFAULT 'proposta',
  teto_usd    REAL NOT NULL,
  teto_min    REAL NOT NULL,
  custo       REAL NOT NULL DEFAULT 0,
  branch      TEXT,
  pasta       TEXT,
  relatorio   TEXT,
  erro        TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  started_at  TEXT,
  finished_at TEXT
);
CREATE TABLE IF NOT EXISTS mission_steps (
  id          TEXT PRIMARY KEY,
  mission_id  TEXT NOT NULL,
  ordem       INTEGER NOT NULL,
  papel       TEXT NOT NULL,
  titulo      TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pendente',
  model_id    TEXT,
  provider_id TEXT,
  label       TEXT,
  custo       REAL NOT NULL DEFAULT 0,
  ms          INTEGER,
  saida       TEXT,
  aviso       TEXT,
  started_at  TEXT,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_missions_status ON missions(status);
CREATE INDEX IF NOT EXISTS idx_mission_steps ON mission_steps(mission_id, ordem);
`);

// ---------- playbooks ----------

export type Papel = 'gerar' | 'criticar' | 'sintetizar' | 'codigo';

export interface Passo {
  papel: Papel;
  titulo: string;
  /** Perfil de modelos (fila do roteador) usado no passo. */
  perfil: string;
  /** O que esse passo tem que entregar. */
  pede: string;
  /** Índices dos passos cujo provedor não pode responder este (outra empresa). */
  diferenteDe?: number[];
}

export interface Playbook {
  tipo: string;
  nome: string;
  descricao: string;
  tetoUsd: number;
  tetoMin: number;
  precisaProjeto?: boolean;
  passos: Passo[];
}

const CONCRETO = 'Seja concreto e direto, em português do Brasil. Marque o que é suposição. Nada de promessa absoluta.';

export const PLAYBOOKS: Playbook[] = [
  {
    tipo: 'codigo',
    nome: 'Código',
    descricao: 'Planeja, implementa com o Claude Code, outra empresa revisa e ele corrige. Numa branch separada, sem merge.',
    tetoUsd: 3,
    tetoMin: 45,
    precisaProjeto: true,
    passos: [
      { papel: 'gerar', titulo: 'Plano', perfil: 'plan', pede: 'Plano de implementação: arquivos que mudam, passos em ordem, riscos e como verificar que ficou pronto. Curto, sem código completo.' },
      { papel: 'codigo', titulo: 'Implementação e revisão', perfil: 'code', pede: 'Implementar seguindo o plano.' },
    ],
  },
  {
    tipo: 'negocios',
    nome: 'Negócios',
    descricao: 'Análise de negócio, advogado do diabo de outra empresa e versão final.',
    tetoUsd: 1,
    tetoMin: 20,
    passos: [
      { papel: 'gerar', titulo: 'Análise', perfil: 'plan', pede: 'Análise do negócio: problema, cliente, proposta de valor, concorrentes e alternativas, modelo de receita, custos principais, riscos e as 3 métricas que mostram se está dando certo.' },
      { papel: 'criticar', titulo: 'Advogado do diabo', perfil: 'review', diferenteDe: [0], pede: 'Ataque a análise como um investidor cético: furos, hipóteses fracas, o que falta provar e o que mataria o negócio. Diga o que mudar.' },
      { papel: 'sintetizar', titulo: 'Versão final', perfil: 'plan', pede: 'Versão final da análise já corrigida pela crítica, com os próximos 5 passos de validação mais baratos, em ordem.' },
    ],
  },
  {
    tipo: 'brainstorm',
    nome: 'Brainstorm',
    descricao: 'Duas IAs de empresas diferentes geram ideias em separado, uma terceira critica e sai uma lista ranqueada.',
    tetoUsd: 1,
    tetoMin: 20,
    passos: [
      { papel: 'gerar', titulo: 'Ideias A', perfil: 'plan', pede: 'Gere 10 ideias diferentes entre si, uma linha cada, com o porquê de cada uma. Inclua pelo menos 3 fora do óbvio.' },
      { papel: 'gerar', titulo: 'Ideias B', perfil: 'plan', diferenteDe: [0], pede: 'Gere 10 ideias novas que NÃO repitam as anteriores, uma linha cada, com o porquê. Pense por ângulos que a lista anterior ignorou.' },
      { papel: 'criticar', titulo: 'Crítica cruzada', perfil: 'review', diferenteDe: [0, 1], pede: 'Avalie todas as ideias por impacto, esforço e originalidade (nota de 1 a 5 cada). Junte as parecidas e aponte as 5 mais fortes.' },
      { papel: 'sintetizar', titulo: 'Lista final', perfil: 'plan', pede: 'Top 5 ranqueado: ideia, por que ela, primeiro passo pra testar em até um dia.' },
    ],
  },
  {
    tipo: 'hackathon',
    nome: 'Hackathon',
    descricao: 'Ideia que cabe no tempo, avaliação como jurado, plano do MVP hora a hora e pitch.',
    tetoUsd: 1.5,
    tetoMin: 25,
    passos: [
      { papel: 'gerar', titulo: 'Ideias e escolha', perfil: 'plan', pede: 'Proponha 3 ideias para o desafio e escolha a que melhor equilibra impacto, demo impressionante e o que dá pra construir no tempo do evento.' },
      { papel: 'criticar', titulo: 'Jurado', perfil: 'review', diferenteDe: [0], pede: 'Avalie como jurado (inovação, impacto, viabilidade, qualidade da demo). Diga o que corta, o que reforça e o risco de não terminar.' },
      { papel: 'sintetizar', titulo: 'Plano do MVP e pitch', perfil: 'plan', pede: 'Escopo do MVP (o mínimo que impressiona), stack, divisão do tempo por blocos, roteiro da demo e pitch de 3 minutos. Respeite as regras do evento.' },
    ],
  },
  {
    tipo: 'ideathon',
    nome: 'Ideathon',
    descricao: 'Problema bem definido, ideias divergentes de outra empresa, validação por critérios e pitch.',
    tetoUsd: 1,
    tetoMin: 20,
    passos: [
      { papel: 'gerar', titulo: 'Problema e público', perfil: 'plan', pede: 'Reescreva o problema de forma clara: quem sofre, quando, quanto custa pra essa pessoa e o que ela usa hoje. Liste as dores principais.' },
      { papel: 'gerar', titulo: 'Ideias divergentes', perfil: 'plan', diferenteDe: [0], pede: 'Gere 8 soluções bem diferentes entre si para as dores listadas, do simples ao ousado.' },
      { papel: 'criticar', titulo: 'Validação', perfil: 'review', diferenteDe: [1], pede: 'Avalie cada solução por impacto, viabilidade, originalidade e evidência. Escolha a melhor e diga as hipóteses e o teste mais barato pra validar cada uma.' },
      { papel: 'sintetizar', titulo: 'Pitch', perfil: 'plan', pede: 'Pitch da solução escolhida: problema, solução, por que agora, como validar, impacto esperado. Pronto pra apresentar em 3 minutos.' },
    ],
  },
  {
    tipo: 'maratona',
    nome: 'Maratona (treino)',
    descricao: 'Duas IAs resolvem em separado, uma confere a outra e sai a solução com explicação. Pra treino ou onde as regras permitem.',
    tetoUsd: 1,
    tetoMin: 20,
    passos: [
      { papel: 'gerar', titulo: 'Solução A', perfil: 'code', pede: 'Resolva: ideia, complexidade de tempo e memória, casos de borda e o código completo (C++ se a linguagem não for dita).' },
      { papel: 'gerar', titulo: 'Solução B', perfil: 'code', diferenteDe: [0], pede: 'Resolva de forma independente, sem copiar a solução anterior: ideia, complexidade, casos de borda e código completo.' },
      { papel: 'criticar', titulo: 'Conferência', perfil: 'review', diferenteDe: [0, 1], pede: 'Compare as duas soluções. Procure contra-exemplos, estouro, casos de borda e limite de tempo. Diga qual está certa ou o que corrigir.' },
      { papel: 'sintetizar', titulo: 'Solução final', perfil: 'code', pede: 'Solução final correta, com explicação curta da ideia, complexidade, casos de borda testados e o código completo.' },
    ],
  },
];

export const playbook = (tipo: string) => PLAYBOOKS.find((p) => p.tipo === tipo) || null;

// ---------- executores (trocáveis nos testes) ----------

export interface ResultadoTexto { texto: string; modelId: string; providerId: string; label: string; custo: number; mesmaEmpresa?: boolean }
export interface ResultadoCodigo { ok: boolean; saida: string; custo: number; branch: string; pasta: string }

export interface Executores {
  texto(a: { perfil: string; system: string; prompt: string; evitar: string[]; signal: AbortSignal; projectId: string | null }): Promise<ResultadoTexto>;
  codigo(a: { missao: any; tarefa: string; root: string; signal: AbortSignal }): Promise<ResultadoCodigo>;
}

async function textoPadrao({ perfil, system, prompt, evitar, signal, projectId }): Promise<ResultadoTexto> {
  const { runChat } = await import('./router.js');
  const { recordUsage } = await import('./usage.js');
  const tentar = async (evitarProvedores: string[]) => {
    let done = null;
    let erro = '';
    for await (const ev of runChat({ profileId: perfil, system, messages: [{ role: 'user', content: prompt }], signal, noCache: true, maxTokens: 8000, evitarProvedores })) {
      if (ev.type === 'done') done = ev;
      else if (ev.type === 'error') erro = ev.message;
    }
    return { done, erro };
  };
  let { done, erro } = await tentar(evitar);
  let mesmaEmpresa = false;
  // Sem modelo de outra empresa com chave: segue com o que tiver e avisa no passo.
  if (!done && evitar.length && !signal.aborted) {
    ({ done, erro } = await tentar([]));
    mesmaEmpresa = Boolean(done);
  }
  if (!done) throw new Error(erro || 'nenhum modelo respondeu');
  recordUsage({
    projectId, modelId: done.modelId, providerId: done.providerId,
    inputTokens: done.usage?.inputTokens || 0, outputTokens: done.usage?.outputTokens || 0,
    cachedInputTokens: done.usage?.cachedInputTokens || 0, latencyMs: done.usage?.latencyMs ?? null,
    cost: done.cost || 0, kind: 'mission',
  });
  return { texto: String(done.text || ''), modelId: done.modelId, providerId: done.providerId, label: done.label, custo: done.cost || 0, mesmaEmpresa };
}

function git(args: string[], cwd: string): Promise<{ ok: boolean; out: string }> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: String(err ? stderr || err.message : stdout).trim() }));
  });
}

/** Branch e pasta da missão: um worktree separado, fora da pasta de trabalho do usuário. */
export async function prepararWorktree(missao: any, root: string) {
  const topo = await git(['rev-parse', '--show-toplevel'], root);
  if (!topo.ok) throw new Error('o projeto não é um repositório git: missão de código precisa de git');
  const branch = missao.branch || `teko/missao-${missao.id.replace(/^msn_/, '')}`;
  const pasta = missao.pasta || path.join(DATA_DIR, 'missoes', missao.id);
  if (!fs.existsSync(pasta)) {
    fs.mkdirSync(path.dirname(pasta), { recursive: true });
    const existe = (await git(['rev-parse', '--verify', '--quiet', branch], topo.out)).ok;
    const r = await git(existe ? ['worktree', 'add', pasta, branch] : ['worktree', 'add', '-b', branch, pasta, 'HEAD'], topo.out);
    if (!r.ok) throw new Error(`não consegui criar o worktree: ${r.out}`);
  }
  return { branch, pasta };
}

async function codigoPadrao({ missao, tarefa, root, signal }): Promise<ResultadoCodigo> {
  const { branch, pasta } = await prepararWorktree(missao, root);
  db.prepare('UPDATE missions SET branch = ?, pasta = ?, updated_at = ? WHERE id = ?').run(branch, pasta, nowIso(), missao.id);
  const { delegateAgent } = await import('./tools/agent.js');
  const r: any = await delegateAgent({ task: tarefa }, { root: pasta, projectId: missao.project_id, sessionId: null, signal });
  // Guarda o trabalho na branch da missão (só local: nada de push nem merge).
  await git(['add', '-A'], pasta);
  const mudou = !(await git(['diff', '--cached', '--quiet'], pasta)).ok;
  let commit = 'sem mudanças pra guardar';
  if (mudou) {
    const c = await git(['commit', '-q', '-m', `missão: ${missao.titulo}`], pasta);
    commit = c.ok ? `commit na branch ${branch}` : `não consegui commitar: ${c.out}`;
  }
  return { ok: Boolean(r.ok), saida: `${r.output}\n\n${commit}`, custo: Number(r.custo || 0), branch, pasta };
}

let executores: Executores = { texto: textoPadrao, codigo: codigoPadrao };

/** Só pros testes: troca quem executa os passos. */
export function definirExecutores(e: Partial<Executores> | null) {
  executores = e ? { ...executores, ...e } : { texto: textoPadrao, codigo: codigoPadrao };
}

// ---------- missões ----------

const STATUS_ATIVOS = ['fila', 'rodando'];

function linhaMissao(id: string) {
  return db.prepare('SELECT * FROM missions WHERE id = ?').get(id) || null;
}

function passosDe(id: string) {
  return db.prepare('SELECT * FROM mission_steps WHERE mission_id = ? ORDER BY ordem').all(id);
}

export function missao(id: string) {
  const m = linhaMissao(id);
  if (!m) return null;
  return { ...m, passos: passosDe(id), nomeTipo: playbook(m.tipo)?.nome || m.tipo };
}

export function listarMissoes({ projectId = undefined, limite = 50 }: { projectId?: string | null; limite?: number } = {}) {
  const rows = projectId === undefined
    ? db.prepare('SELECT * FROM missions ORDER BY created_at DESC LIMIT ?').all(limite)
    : db.prepare('SELECT * FROM missions WHERE project_id IS ? ORDER BY created_at DESC LIMIT ?').all(projectId, limite);
  return rows.map((m) => {
    const passos = passosDe(m.id);
    return { ...m, nomeTipo: playbook(m.tipo)?.nome || m.tipo, feitos: passos.filter((p) => p.status === 'ok').length, total: passos.length };
  });
}

const titular = (objetivo: string) => {
  const t = objetivo.replace(/\s+/g, ' ').trim();
  return t.length > 70 ? `${t.slice(0, 67)}…` : t;
};

/** Cria a missão parada em "proposta": nada roda até alguém aprovar. */
export function criarMissao({ tipo, objetivo, pronto = '', projectId = null, tetoUsd = null, tetoMin = null, titulo = '' }: {
  tipo: string; objetivo: string; pronto?: string; projectId?: string | null; tetoUsd?: number | null; tetoMin?: number | null; titulo?: string;
}) {
  const pb = playbook(tipo);
  if (!pb) throw new Error(`tipo de missão desconhecido: ${tipo} (use ${PLAYBOOKS.map((p) => p.tipo).join(', ')})`);
  const alvo = String(objetivo || '').trim();
  if (!alvo) throw new Error('diga o objetivo da missão');
  if (pb.precisaProjeto) {
    const projeto = projectId ? db.prepare('SELECT path FROM projects WHERE id = ?').get(projectId) : null;
    if (!projeto?.path) throw new Error('missão de código precisa de um projeto com pasta local');
  }
  const teto = (v, padrao, max) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.min(n, max) : padrao;
  };
  const id = newId('msn');
  const agora = nowIso();
  db.prepare(`INSERT INTO missions (id, project_id, tipo, titulo, objetivo, pronto, status, teto_usd, teto_min, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'proposta', ?, ?, ?, ?)`).run(
    id, projectId, tipo, String(titulo || '').trim() || titular(alvo), alvo, String(pronto || '').trim(),
    teto(tetoUsd, pb.tetoUsd, 50), teto(tetoMin, pb.tetoMin, 240), agora, agora,
  );
  const ins = db.prepare('INSERT INTO mission_steps (id, mission_id, ordem, papel, titulo) VALUES (?, ?, ?, ?, ?)');
  pb.passos.forEach((p, i) => ins.run(newId('stp'), id, i, p.papel, p.titulo));
  return missao(id);
}

function mudar(id: string, campos: Record<string, any>) {
  const chaves = Object.keys(campos);
  db.prepare(`UPDATE missions SET ${chaves.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
    .run(...chaves.map((k) => campos[k]), nowIso(), id);
}

/** Aprovação explícita: só daqui a missão entra na fila. */
export function aprovarMissao(id: string) {
  const m = linhaMissao(id);
  if (!m) throw new Error('missão não encontrada');
  if (m.status !== 'proposta') throw new Error(`a missão está ${m.status}, não dá pra aprovar`);
  mudar(id, { status: 'fila' });
  processarFila();
  return missao(id);
}

const controles = new Map<string, AbortController>();

export function cancelarMissao(id: string) {
  const m = linhaMissao(id);
  if (!m) throw new Error('missão não encontrada');
  if (['pronta', 'cancelada'].includes(m.status)) return missao(id);
  controles.get(id)?.abort();
  mudar(id, { status: 'cancelada', finished_at: nowIso() });
  db.prepare("UPDATE mission_steps SET status = 'pulado' WHERE mission_id = ? AND status IN ('pendente', 'rodando')").run(id);
  return missao(id);
}

/** Volta pra fila uma missão interrompida ou que falhou: os passos prontos não rodam de novo. */
export function retomarMissao(id: string) {
  const m = linhaMissao(id);
  if (!m) throw new Error('missão não encontrada');
  if (!['interrompida', 'falhou'].includes(m.status)) throw new Error(`a missão está ${m.status}, não dá pra retomar`);
  db.prepare("UPDATE mission_steps SET status = 'pendente', aviso = NULL WHERE mission_id = ? AND status IN ('rodando', 'erro')").run(id);
  mudar(id, { status: 'fila', erro: null, finished_at: null });
  processarFila();
  return missao(id);
}

/** Ao subir o servidor: o que estava rodando vira "interrompida" (você decide se retoma). */
export function iniciarMissoes() {
  db.prepare("UPDATE mission_steps SET status = 'erro', aviso = 'interrompido: o Teko fechou' WHERE status = 'rodando'").run();
  db.prepare("UPDATE missions SET status = 'interrompida', updated_at = ? WHERE status = 'rodando'").run(nowIso());
  processarFila();
}

const CORTE = 12_000;
const cortar = (t: string) => (t.length > CORTE ? `${t.slice(0, CORTE)}\n[cortado]` : t);

export function montarPrompt(m: any, pb: Playbook, ordem: number, anteriores: any[]) {
  const passo = pb.passos[ordem];
  const partes = [`MISSÃO (${pb.nome}): ${m.objetivo}`];
  if (m.pronto) partes.push(`PRONTO QUANDO: ${m.pronto}`);
  for (const a of anteriores) partes.push(`--- PASSO ${a.ordem + 1}: ${a.titulo} (${a.label || a.model_id || '?'})\n${cortar(String(a.saida || ''))}`);
  partes.push(`--- TUA TAREFA (${passo.titulo}):\n${passo.pede}`);
  const system = `Você faz parte de uma missão coordenada pelo Teko, com IAs de empresas diferentes conferindo umas às outras. Teu papel neste passo: ${passo.papel}. ${CONCRETO}`;
  return { system, prompt: partes.join('\n\n') };
}

let ocupado = false;

/** Roda a fila: uma missão por vez, passo a passo. Pode chamar à vontade; só um loop roda. */
export async function processarFila() {
  if (ocupado) return;
  ocupado = true;
  try {
    for (;;) {
      const proxima = db.prepare("SELECT id FROM missions WHERE status = 'fila' ORDER BY updated_at LIMIT 1").get();
      if (!proxima) break;
      await rodarMissao(proxima.id);
    }
  } finally {
    ocupado = false;
  }
}

/** Promessa que resolve quando a fila esvaziar (testes e CLI). */
export async function esperarFila() {
  while (ocupado || db.prepare("SELECT 1 FROM missions WHERE status IN ('fila', 'rodando') LIMIT 1").get()) {
    if (!ocupado) await processarFila();
    else await new Promise((r) => setTimeout(r, 20));
  }
}

async function rodarMissao(id: string) {
  const m0 = linhaMissao(id);
  const pb = playbook(m0.tipo);
  if (!pb) return mudar(id, { status: 'falhou', erro: `tipo desconhecido: ${m0.tipo}`, finished_at: nowIso() });
  const controle = new AbortController();
  controles.set(id, controle);
  mudar(id, { status: 'rodando', started_at: m0.started_at || nowIso() });
  // O teto de tempo vale pra cada execução (retomar começa a contar de novo).
  const inicio = Date.now();
  const cancelada = () => controle.signal.aborted || linhaMissao(id).status === 'cancelada';
  const parar = (erro: string) => mudar(id, { status: 'falhou', erro, finished_at: nowIso() });
  try {
    for (let ordem = 0; ordem < pb.passos.length; ordem += 1) {
      const passo = pb.passos[ordem];
      const linha = db.prepare('SELECT * FROM mission_steps WHERE mission_id = ? AND ordem = ?').get(id, ordem);
      if (!linha || linha.status === 'ok') continue;
      const m = linhaMissao(id);
      if (m.status !== 'rodando' || controle.signal.aborted) return;
      if (m.custo >= m.teto_usd) return parar(`parei no teto de custo (US$ ${m.teto_usd})`);
      if (Date.now() - inicio > m.teto_min * 60_000) return parar(`parei no teto de tempo (${m.teto_min} min)`);

      const t0 = Date.now();
      db.prepare("UPDATE mission_steps SET status = 'rodando', started_at = ?, aviso = NULL WHERE id = ?").run(nowIso(), linha.id);
      const anteriores = passosDe(id).filter((p) => p.ordem < ordem && p.status === 'ok');
      try {
        if (passo.papel === 'codigo') {
          const projeto = db.prepare('SELECT path FROM projects WHERE id = ?').get(m.project_id);
          if (!projeto?.path) throw new Error('o projeto da missão não tem pasta local');
          const { prompt } = montarPrompt(m, pb, ordem, anteriores);
          const r = await executores.codigo({ missao: m, tarefa: prompt, root: projeto.path, signal: controle.signal });
          if (cancelada()) return;
          db.prepare("UPDATE mission_steps SET status = ?, model_id = 'anthropic/claude-code', provider_id = 'anthropic', label = 'Claude Code + revisor', custo = ?, ms = ?, saida = ?, finished_at = ? WHERE id = ?")
            .run(r.ok ? 'ok' : 'erro', r.custo, Date.now() - t0, r.saida, nowIso(), linha.id);
          mudar(id, { custo: m.custo + r.custo, branch: r.branch, pasta: r.pasta });
          if (!r.ok) return parar('o agente de código não terminou: veja o passo');
        } else {
          const evitar = [...new Set((passo.diferenteDe || [])
            .map((i) => anteriores.find((a) => a.ordem === i)?.provider_id)
            .filter(Boolean))] as string[];
          const { system, prompt } = montarPrompt(m, pb, ordem, anteriores);
          const r = await executores.texto({ perfil: passo.perfil, system, prompt, evitar, signal: controle.signal, projectId: m.project_id });
          if (cancelada()) return;
          const aviso = r.mesmaEmpresa ? 'sem modelo de outra empresa disponível: respondido pela mesma empresa' : null;
          db.prepare("UPDATE mission_steps SET status = 'ok', model_id = ?, provider_id = ?, label = ?, custo = ?, ms = ?, saida = ?, aviso = ?, finished_at = ? WHERE id = ?")
            .run(r.modelId, r.providerId, r.label, r.custo, Date.now() - t0, r.texto, aviso, nowIso(), linha.id);
          mudar(id, { custo: m.custo + r.custo });
        }
      } catch (err) {
        if (cancelada()) return;
        const msg = String(err?.message || err);
        db.prepare("UPDATE mission_steps SET status = 'erro', ms = ?, aviso = ?, finished_at = ? WHERE id = ?").run(Date.now() - t0, msg, nowIso(), linha.id);
        return parar(msg);
      }
    }
    const fim = linhaMissao(id);
    if (fim.status !== 'rodando') return;
    const passos = passosDe(id);
    const ultimo = passos[passos.length - 1];
    const relatorio = [
      ultimo?.saida || '',
      fim.branch ? `\nBranch: ${fim.branch} (worktree em ${fim.pasta}). Nada foi enviado nem mergeado: revise e decida.` : '',
    ].join('').trim();
    mudar(id, { status: 'pronta', relatorio, finished_at: nowIso() });
  } finally {
    controles.delete(id);
  }
}

/** Uma linha pra voz e pro resumo do dia. */
export function resumoMissao(m: any) {
  const custo = `US$ ${Number(m.custo || 0).toFixed(2)}`;
  const estados = {
    proposta: 'esperando tua aprovação', fila: 'na fila', rodando: 'rodando', pronta: 'pronta',
    falhou: `parou: ${m.erro || 'erro'}`, cancelada: 'cancelada', interrompida: 'interrompida (dá pra retomar)',
  };
  return `${playbook(m.tipo)?.nome || m.tipo} "${m.titulo}": ${estados[m.status] || m.status} · ${custo}`;
}

export const missoesAtivas = () => db.prepare(`SELECT * FROM missions WHERE status IN (${STATUS_ATIVOS.map(() => '?').join(', ')})`).all(...STATUS_ATIVOS);
