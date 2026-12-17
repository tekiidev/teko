import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { db, ensureColumns, newId, nowIso, safeJson } from './db.js';
import { DATA_DIR } from './config.js';
import { PEDIDO_DE_NOTAS, escolherAutor, lerNotas, registrar, registrarTestes } from './placar.js';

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
 * Etapa 1 (#176): uma missão por vez, passos em sequência.
 * Etapa 2 (#177): "Código em time". O planejador divide em tarefas sem arquivo em comum,
 * cada agente trabalha no próprio worktree ao mesmo tempo, e um juiz junta as branches,
 * roda os testes (corrige uma vez se falhar) e pede revisão de outra empresa.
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
// Passos guardam o que fazer: o planejador do time cria passos novos no meio da missão.
ensureColumns('mission_steps', { pede: 'TEXT', perfil: 'TEXT', diferente_de: 'TEXT', grupo: 'INTEGER', branch: 'TEXT', pasta: 'TEXT' });
// Comando que o juiz roda no worktree (aparece antes da aprovação).
ensureColumns('missions', { comando: 'TEXT' });
// Missão no GitHub Actions (#178): onde roda, repositório, run e PR.
ensureColumns('missions', { onde: 'TEXT', repo: 'TEXT', run_id: 'TEXT', run_url: 'TEXT', pr_url: 'TEXT' });

// ---------- playbooks ----------

export type Papel = 'gerar' | 'criticar' | 'sintetizar' | 'codigo' | 'dividir' | 'juiz' | 'nuvem';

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
    tipo: 'time',
    nome: 'Código em time',
    descricao: 'O planejador divide em até 3 tarefas sem arquivo em comum, agentes trabalham ao mesmo tempo em branches separadas, e um juiz junta tudo, roda os testes e pede revisão de outra empresa. Sem merge na tua branch.',
    tetoUsd: 6,
    tetoMin: 60,
    precisaProjeto: true,
    passos: [
      { papel: 'dividir', titulo: 'Plano e divisão', perfil: 'plan', pede: 'Divida a missão em 2 ou 3 tarefas que agentes diferentes possam fazer AO MESMO TEMPO, sem mexer nos mesmos arquivos. Use a lista de arquivos do projeto. Se for pequena demais pra dividir, devolva uma tarefa só. Responda SÓ com JSON: {"tarefas":[{"titulo":"curto","descricao":"o que fazer, com contexto suficiente pra ser feito sem perguntas","arquivos":["caminho/que/muda"]}]}' },
      { papel: 'juiz', titulo: 'Juiz: juntar, testar e revisar', perfil: 'review', pede: 'Juntar as branches, rodar os testes e revisar o resultado.' },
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
  texto(a: { perfil: string; system: string; prompt: string; evitar: string[]; signal: AbortSignal; projectId: string | null; tipo?: string; papel?: Papel }): Promise<ResultadoTexto>;
  codigo(a: { missao: any; tarefa: string; root: string; signal: AbortSignal; destino?: { branch: string; pasta: string }; rotulo?: string }): Promise<ResultadoCodigo>;
  juiz(a: { missao: any; agentes: any[]; root: string; signal: AbortSignal }): Promise<ResultadoCodigo>;
}

/** Quem gera: o placar pode trocar o primeiro da fila pelo que tira nota melhor nesse tipo de missão. */
async function autorPeloPlacar(perfil: string, tipo: string | undefined, evitar: string[]) {
  if (!tipo) return null;
  const { planRoute } = await import('./router.js');
  const prontos = planRoute({ profileId: perfil }).filter((c) => c.status === 'ready' && !evitar.includes(c.providerId)).map((c) => c.modelId);
  return escolherAutor(prontos, tipo);
}

async function textoPadrao({ perfil, system, prompt, evitar, signal, projectId, tipo, papel }): Promise<ResultadoTexto> {
  const { runChat } = await import('./router.js');
  const { recordUsage } = await import('./usage.js');
  const modelId = papel === 'gerar' || papel === 'sintetizar' ? await autorPeloPlacar(perfil, tipo, evitar) : null;
  const tentar = async (evitarProvedores: string[]) => {
    let done = null;
    let erro = '';
    for await (const ev of runChat({ profileId: perfil, modelId, system, messages: [{ role: 'user', content: prompt }], signal, noCache: true, maxTokens: 8000, evitarProvedores })) {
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
    execFile('git', args, { cwd, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: String(err ? stderr || err.message : stdout).trim() }));
  });
}

const curtoId = (missao: any) => missao.id.replace(/^msn_/, '');

/**
 * Branch e pasta: um worktree separado, fora da pasta de trabalho do usuário.
 * Sem `destino`, é o da missão (teko/missao-<id>); agentes do time passam o deles.
 */
export async function prepararWorktree(missao: any, root: string, destino?: { branch: string; pasta: string }) {
  const topo = await git(['rev-parse', '--show-toplevel'], root);
  if (!topo.ok) throw new Error('o projeto não é um repositório git: missão de código precisa de git');
  const branch = destino?.branch || missao.branch || `teko/missao-${curtoId(missao)}`;
  const pasta = destino?.pasta || missao.pasta || path.join(DATA_DIR, 'missoes', missao.id);
  if (!fs.existsSync(pasta)) {
    fs.mkdirSync(path.dirname(pasta), { recursive: true });
    const existe = (await git(['rev-parse', '--verify', '--quiet', branch], topo.out)).ok;
    const r = await git(existe ? ['worktree', 'add', pasta, branch] : ['worktree', 'add', '-b', branch, pasta, 'HEAD'], topo.out);
    if (!r.ok) throw new Error(`não consegui criar o worktree: ${r.out}`);
  }
  return { branch, pasta };
}

/** Destino de cada agente do time: branch e pasta próprias. */
export const destinoDoAgente = (missao: any, k: number) => ({
  branch: `teko/missao-${curtoId(missao)}-a${k}`,
  pasta: path.join(DATA_DIR, 'missoes', `${missao.id}-a${k}`),
});

async function commitar(pasta: string, mensagem: string, branch: string) {
  await git(['add', '-A'], pasta);
  if ((await git(['diff', '--cached', '--quiet'], pasta)).ok) return 'sem mudanças pra guardar';
  const c = await git(['commit', '-q', '-m', mensagem], pasta);
  return c.ok ? `commit na branch ${branch}` : `não consegui commitar: ${c.out}`;
}

async function codigoPadrao({ missao, tarefa, root, signal, destino, rotulo = '' }): Promise<ResultadoCodigo> {
  const { branch, pasta } = await prepararWorktree(missao, root, destino);
  if (!destino) db.prepare('UPDATE missions SET branch = ?, pasta = ?, updated_at = ? WHERE id = ?').run(branch, pasta, nowIso(), missao.id);
  const { delegateAgent } = await import('./tools/agent.js');
  const r: any = await delegateAgent({ task: tarefa }, { root: pasta, projectId: missao.project_id, sessionId: null, signal, tipo: missao.tipo, missionId: missao.id });
  // Guarda o trabalho na branch (só local: nada de push nem merge).
  const commit = await commitar(pasta, `missão: ${missao.titulo}${rotulo ? ` (${rotulo})` : ''}`, branch);
  return { ok: Boolean(r.ok), saida: `${r.output}\n\n${commit}`, custo: Number(r.custo || 0), branch, pasta };
}

const SAIDA_MAX = 6000;

/** Roda o comando de teste no worktree, com tempo máximo. Devolve o fim da saída. */
export function rodarComando(comando: string, cwd: string, signal?: AbortSignal): Promise<{ ok: boolean; saida: string; ms: number }> {
  const timeout = Number(process.env.TEKO_JUIZ_TIMEOUT_MS || 15 * 60_000);
  const t0 = Date.now();
  return new Promise((resolve) => {
    let saida = '';
    const guardar = (d) => { saida = (saida + d).slice(-SAIDA_MAX * 2); };
    const filho = spawn('/bin/sh', ['-c', comando], { cwd, env: { ...process.env, CI: '1' }, signal: signal || undefined, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => filho.kill('SIGTERM'), timeout);
    filho.stdout.on('data', guardar);
    filho.stderr.on('data', guardar);
    filho.on('error', (err) => { clearTimeout(timer); resolve({ ok: false, saida: String(err.message), ms: Date.now() - t0 }); });
    filho.on('close', (code, sinal) => {
      clearTimeout(timer);
      const fim = sinal === 'SIGTERM' ? `\n[parou: passou de ${Math.round(timeout / 60000)} min]` : '';
      resolve({ ok: code === 0, saida: saida.slice(-SAIDA_MAX) + fim, ms: Date.now() - t0 });
    });
  });
}

/**
 * Comando de teste do projeto, pelo que existe na pasta. Roda num worktree novo,
 * então instala as dependências antes. null = sem teste conhecido (o juiz só revisa).
 */
export function comandoDeTeste(root: string | null) {
  if (!root || !fs.existsSync(root)) return null;
  const tem = (f: string) => fs.existsSync(path.join(root, f));
  if (tem('package.json')) {
    let scripts: Record<string, string> = {};
    try { scripts = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).scripts || {}; } catch { /* package.json inválido */ }
    const testeReal = scripts.test && !/no test specified/.test(scripts.test);
    if (!testeReal && !scripts.typecheck) return null;
    const [instalar, rodar] = tem('pnpm-lock.yaml') ? ['pnpm install --frozen-lockfile', 'pnpm']
      : tem('yarn.lock') ? ['yarn install --frozen-lockfile', 'yarn']
        : tem('bun.lockb') || tem('bun.lock') ? ['bun install', 'bun run']
          : [tem('package-lock.json') ? 'npm ci' : 'npm install', 'npm run'];
    const passos = [instalar];
    if (testeReal) passos.push(`${rodar} test`);
    if (scripts.typecheck) passos.push(`${rodar} typecheck`);
    return passos.join(' && ');
  }
  if (tem('Cargo.toml')) return 'cargo test';
  if (tem('go.mod')) return 'go test ./...';
  if (tem('pyproject.toml') || tem('pytest.ini')) return 'python -m pytest -q';
  return null;
}

async function juizPadrao({ missao, agentes, root, signal }): Promise<ResultadoCodigo> {
  const { branch, pasta } = await prepararWorktree(missao, root);
  db.prepare('UPDATE missions SET branch = ?, pasta = ?, updated_at = ? WHERE id = ?').run(branch, pasta, nowIso(), missao.id);
  // Base = onde a branch da missão saiu da tua (pra revisar só o que o time fez).
  const teuHead = (await git(['rev-parse', 'HEAD'], root)).out;
  const base = (await git(['merge-base', 'HEAD', teuHead], pasta)).out || (await git(['rev-parse', 'HEAD'], pasta)).out;
  const linhas: string[] = [];
  let custo = 0;

  // 1. Junta o trabalho de cada agente na branch da missão.
  for (const a of agentes) {
    if (!a.branch) continue;
    const r = await git(['merge', '--no-ff', '--no-edit', '-m', `missão: junta "${a.titulo}"`, a.branch], pasta);
    if (!r.ok) {
      await git(['merge', '--abort'], pasta);
      return { ok: false, saida: `CONFLITO ao juntar ${a.branch} (${a.titulo}):\n${r.out.slice(0, 1500)}\n\nAs branches de cada agente continuam lá pra você olhar.`, custo, branch, pasta };
    }
    linhas.push(`JUNTEI ${a.branch} (${a.titulo})`);
  }

  // 2. Testes; se falhar, o Claude Code corrige uma vez com a saída na mão.
  let teste = missao.comando ? await rodarComando(missao.comando, pasta, signal) : null;
  // Placar: a primeira rodada é a que conta (depois da correção, o mérito é dividido).
  if (teste && !signal.aborted) registrarTestes({ autor: 'anthropic/claude-code', tipo: missao.tipo, ok: teste.ok, missionId: missao.id, projectId: missao.project_id });
  if (teste && !teste.ok && !signal.aborted) {
    linhas.push(`TESTES: falharam (${Math.round(teste.ms / 1000)} s). Pedindo uma correção.`);
    const { delegateAgent } = await import('./tools/agent.js');
    const fix: any = await delegateAgent({
      task: `Os testes falharam depois de juntar o trabalho do time na missão "${missao.objetivo}". Corrija só o necessário pra passar.\nComando: ${missao.comando}\nSaída:\n${teste.saida}`,
    }, { root: pasta, projectId: missao.project_id, sessionId: null, signal });
    custo += Number(fix.custo || 0);
    linhas.push(`CORREÇÃO: ${fix.ok ? 'ok' : 'erro'} · US$ ${Number(fix.custo || 0).toFixed(4)} · ${await commitar(pasta, 'missão: corrige testes', branch)}`);
    teste = await rodarComando(missao.comando, pasta, signal);
  }
  if (teste) linhas.push(`TESTES (${missao.comando}): ${teste.ok ? 'passaram' : 'falharam'} em ${Math.round(teste.ms / 1000)} s${teste.ok ? '' : `\n${teste.saida.slice(-2500)}`}`);
  else linhas.push('TESTES: nenhum comando de teste conhecido no projeto; só a revisão vale.');

  // 3. Revisão do resultado inteiro por outra empresa.
  let graves = 0;
  const diff = (await git(['diff', `${base}..HEAD`], pasta)).out;
  // Mesma chave que desliga a revisão do delegate_agent.
  if (process.env.TEKO_AGENT_REVIEW === '0') linhas.push('REVISÃO: desligada (TEKO_AGENT_REVIEW=0)');
  else try {
    const { reviewDiff } = await import('./agents/review.js');
    const rev: any = await reviewDiff({ task: missao.objetivo, diff: diff.length > 60_000 ? `${diff.slice(0, 60_000)}\n[diff truncado]` : diff, projectId: missao.project_id, tipo: missao.tipo, missionId: missao.id });
    custo += Number(rev.cost || 0);
    if (rev.skipped) linhas.push(`REVISÃO: pulada (${rev.skipped})`);
    else if (!rev.review) linhas.push(`REVISÃO (${rev.label}): resposta fora do formato`);
    else {
      graves = rev.review.problemas.filter((p) => p.gravidade === 'alta').length;
      linhas.push(`REVISÃO (${rev.label}): ${rev.review.aprovado ? 'aprovado' : `${rev.review.problemas.length} problema(s)`}` +
        (rev.review.resumo ? `\n${rev.review.resumo}` : '') +
        rev.review.problemas.map((p) => `\n- [${p.gravidade}] ${p.arquivo}: ${p.problema}`).join(''));
    }
  } catch (err) {
    linhas.push(`REVISÃO: não rodou (${err.message})`);
  }
  const ok = (!teste || teste.ok) && graves === 0;
  linhas.push(ok ? `APROVADO: tudo junto na branch ${branch}.` : `NÃO APROVADO: ${teste && !teste.ok ? 'testes falhando' : `${graves} problema(s) grave(s) na revisão`}. Ficou tudo na branch ${branch} pra você ver.`);
  return { ok, saida: linhas.join('\n\n'), custo, branch, pasta };
}

const PADRAO: Executores = { texto: textoPadrao, codigo: codigoPadrao, juiz: juizPadrao };
let executores: Executores = { ...PADRAO };

/** Só pros testes: troca quem executa os passos. */
export function definirExecutores(e: Partial<Executores> | null) {
  executores = e ? { ...executores, ...e } : { ...PADRAO };
}

// ---------- missões ----------

const STATUS_ATIVOS = ['fila', 'rodando', 'nuvem'];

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

/** Missão de código no GitHub Actions (#178): um passo só, que roda lá. */
const PASSO_NUVEM = { papel: 'nuvem', titulo: 'No GitHub Actions: Claude Code, testes, revisão e PR', perfil: 'code', pede: 'Rodar a missão no GitHub Actions.' };

/** Cria a missão parada em "proposta": nada roda até alguém aprovar. */
export function criarMissao({ tipo, objetivo, pronto = '', projectId = null, tetoUsd = null, tetoMin = null, titulo = '', comando = undefined, nuvem = false }: {
  tipo: string; objetivo: string; pronto?: string; projectId?: string | null; tetoUsd?: number | null; tetoMin?: number | null; titulo?: string; comando?: string | null; nuvem?: boolean;
}) {
  const pb = playbook(tipo);
  if (!pb) throw new Error(`tipo de missão desconhecido: ${tipo} (use ${PLAYBOOKS.map((p) => p.tipo).join(', ')})`);
  const alvo = String(objetivo || '').trim();
  if (!alvo) throw new Error('diga o objetivo da missão');
  const projeto = projectId ? db.prepare('SELECT path, github FROM projects WHERE id = ?').get(projectId) : null;
  if (nuvem && tipo !== 'codigo') throw new Error('por enquanto só a missão de código roda no GitHub Actions');
  if (nuvem && !projeto?.github) throw new Error('missão no GitHub Actions precisa de um projeto com repositório do GitHub');
  if (pb.precisaProjeto && !nuvem && !projeto?.path) throw new Error('missão de código precisa de um projeto com pasta local');
  const teto = (v, padrao, max) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.min(n, max) : padrao;
  };
  // Só o time (o juiz) e a nuvem rodam comando. Fica visível na proposta, antes de aprovar.
  const cmd = tipo === 'time' || nuvem ? (comando === undefined ? comandoDeTeste(projeto?.path) : String(comando || '').trim() || null) : null;
  const id = newId('msn');
  const agora = nowIso();
  db.prepare(`INSERT INTO missions (id, project_id, tipo, titulo, objetivo, pronto, status, teto_usd, teto_min, comando, onde, repo, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'proposta', ?, ?, ?, ?, ?, ?, ?)`).run(
    id, projectId, tipo, String(titulo || '').trim() || titular(alvo), alvo, String(pronto || '').trim(),
    // No Actions, o tempo é o limite do job (máximo 6 h no GitHub).
    teto(tetoUsd, pb.tetoUsd, 50), teto(tetoMin, pb.tetoMin, nuvem ? 360 : 240), cmd, nuvem ? 'nuvem' : 'local', nuvem ? projeto.github : null, agora, agora,
  );
  const ins = db.prepare('INSERT INTO mission_steps (id, mission_id, ordem, papel, titulo, pede, perfil, diferente_de) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  (nuvem ? [PASSO_NUVEM as Passo] : pb.passos).forEach((p, i) => ins.run(newId('stp'), id, i, p.papel, p.titulo, p.pede, p.perfil, JSON.stringify(p.diferenteDe || [])));
  return missao(id);
}

function mudar(id: string, campos: Record<string, any>) {
  const chaves = Object.keys(campos);
  db.prepare(`UPDATE missions SET ${chaves.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
    .run(...chaves.map((k) => campos[k]), nowIso(), id);
}

/** Soma custo direto no banco: agentes em paralelo terminam ao mesmo tempo. */
const somarCusto = (id: string, valor: number) =>
  db.prepare('UPDATE missions SET custo = custo + ?, updated_at = ? WHERE id = ?').run(Number(valor || 0), nowIso(), id);

/** Aprovação explícita: só daqui a missão entra na fila. */
export function aprovarMissao(id: string) {
  const m = linhaMissao(id);
  if (!m) throw new Error('missão não encontrada');
  if (m.status !== 'proposta') throw new Error(`a missão está ${m.status}, não dá pra aprovar`);
  if (m.onde === 'nuvem') return paraANuvem(id);
  mudar(id, { status: 'fila' });
  processarFila();
  return missao(id);
}

/** Dispara no GitHub Actions; erro de disparo vira "falhou" com o motivo. */
function paraANuvem(id: string) {
  mudar(id, { status: 'nuvem', erro: null, finished_at: null });
  import('./nuvem.js')
    .then((n) => n.dispararMissao(id))
    .catch((err) => mudar(id, { status: 'falhou', erro: String(err?.message || err), finished_at: nowIso() }));
  return missao(id);
}

const controles = new Map<string, AbortController>();

export function cancelarMissao(id: string) {
  const m = linhaMissao(id);
  if (!m) throw new Error('missão não encontrada');
  if (['pronta', 'cancelada'].includes(m.status)) return missao(id);
  controles.get(id)?.abort();
  if (m.onde === 'nuvem') import('./nuvem.js').then((n) => n.cancelarNaNuvem(m)).catch(() => null);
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
  // Na nuvem, roda de novo continuando da branch que já foi enviada.
  if (m.onde === 'nuvem') return paraANuvem(id);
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

/** O que um passo faz: guardado na linha; passos antigos (sem isso salvo) vêm do playbook. */
export function definicao(linha: any, pb: Playbook): Passo {
  const doPlaybook = pb.passos[linha.ordem];
  return {
    papel: linha.papel,
    titulo: linha.titulo,
    perfil: linha.perfil || doPlaybook?.perfil || 'plan',
    pede: linha.pede || doPlaybook?.pede || '',
    diferenteDe: safeJson(linha.diferente_de, null) || doPlaybook?.diferenteDe || [],
  };
}

export function montarPrompt(m: any, pb: Playbook, passo: Passo, anteriores: any[], extra = '') {
  const partes = [`MISSÃO (${pb.nome}): ${m.objetivo}`];
  if (m.pronto) partes.push(`PRONTO QUANDO: ${m.pronto}`);
  if (extra) partes.push(extra);
  for (const a of anteriores) partes.push(`--- PASSO ${a.ordem + 1}: ${a.titulo} (${a.label || a.model_id || '?'})\n${cortar(String(a.saida || ''))}`);
  // Crítico dá nota pra cada passo: vira dado no placar das IAs.
  partes.push(`--- TUA TAREFA (${passo.titulo}):\n${passo.pede}${passo.papel === 'criticar' ? `\n\n${PEDIDO_DE_NOTAS}` : ''}`);
  const system = `Você faz parte de uma missão coordenada pelo Teko, com IAs de empresas diferentes conferindo umas às outras. Teu papel neste passo: ${passo.papel}. ${CONCRETO}`;
  return { system, prompt: partes.join('\n\n') };
}

const MAX_AGENTES = () => Math.max(1, Math.min(Number(process.env.TEKO_TIME_MAX || 3), 5));

/**
 * Lê a divisão do planejador. Tarefas que dividem arquivo viram uma só (dois agentes
 * no mesmo arquivo dariam conflito); passou do máximo, as últimas se juntam.
 */
export function dividirTarefas(texto: string, max = MAX_AGENTES()) {
  const t = String(texto || '');
  let dados: any;
  try {
    dados = JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1));
  } catch {
    throw new Error('o planejador não devolveu a divisão em JSON');
  }
  let tarefas = (Array.isArray(dados?.tarefas) ? dados.tarefas : [])
    .filter((x) => x && String(x.descricao || x.titulo || '').trim())
    .map((x) => ({
      titulo: String(x.titulo || 'tarefa').trim().slice(0, 80),
      descricao: String(x.descricao || x.titulo).trim(),
      arquivos: [...new Set((Array.isArray(x.arquivos) ? x.arquivos : []).map((a) => String(a).replace(/^\.?\//, '')).filter(Boolean))] as string[],
    }));
  if (!tarefas.length) throw new Error('o planejador não devolveu nenhuma tarefa');
  const juntar = (a, b) => ({ titulo: `${a.titulo} + ${b.titulo}`, descricao: `${a.descricao}\n\nE também: ${b.descricao}`, arquivos: [...new Set([...a.arquivos, ...b.arquivos])] });
  for (let mudou = true; mudou;) {
    mudou = false;
    fora: for (let i = 0; i < tarefas.length; i += 1) {
      for (let j = i + 1; j < tarefas.length; j += 1) {
        if (tarefas[i].arquivos.some((a) => tarefas[j].arquivos.includes(a))) {
          tarefas[i] = juntar(tarefas[i], tarefas[j]);
          tarefas.splice(j, 1);
          mudou = true;
          break fora;
        }
      }
    }
  }
  while (tarefas.length > max) {
    const ultima = tarefas.pop();
    tarefas[tarefas.length - 1] = juntar(tarefas[tarefas.length - 1], ultima);
  }
  return tarefas;
}

/** Depois do plano: cria um passo por agente (mesmo grupo = rodam juntos) antes do juiz. */
function criarAgentes(m: any, linhaPlano: any, tarefas: ReturnType<typeof dividirTarefas>) {
  const n = tarefas.length;
  db.prepare('UPDATE mission_steps SET ordem = ordem + ? WHERE mission_id = ? AND ordem > ?').run(n, m.id, linhaPlano.ordem);
  const ins = db.prepare("INSERT INTO mission_steps (id, mission_id, ordem, papel, titulo, pede, perfil, grupo) VALUES (?, ?, ?, 'codigo', ?, ?, 'code', ?)");
  tarefas.forEach((t, i) => {
    const outros = tarefas.filter((_, j) => j !== i).map((o) => `- ${o.titulo}${o.arquivos.length ? ` (${o.arquivos.join(', ')})` : ''}`);
    const pede = [
      `Tua parte (agente ${i + 1} de ${n}): ${t.titulo}`,
      t.descricao,
      t.arquivos.length ? `Arquivos que são teus: ${t.arquivos.join(', ')}` : '',
      outros.length ? `Outros agentes estão fazendo, ao mesmo tempo, em outras branches (não mexa nos arquivos deles):\n${outros.join('\n')}` : '',
    ].filter(Boolean).join('\n\n');
    ins.run(newId('stp'), m.id, linhaPlano.ordem + 1 + i, `Agente ${i + 1}: ${t.titulo}`, pede, linhaPlano.ordem + 1);
  });
}

function arquivosDoProjeto(root: string | null) {
  if (!root) return '';
  try {
    const out = execFileSync('git', ['-C', root, 'ls-files'], { encoding: 'utf8', timeout: 5000, maxBuffer: 8 * 1024 * 1024 });
    const arquivos = String(out).split('\n').filter(Boolean);
    return `ARQUIVOS DO PROJETO (${arquivos.length}):\n${arquivos.slice(0, 400).join('\n')}${arquivos.length > 400 ? '\n…' : ''}`;
  } catch {
    return '';
  }
}

let ocupado = false;

/** Roda a fila: uma missão por vez. Pode chamar à vontade; só um loop roda. */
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

const marcarPasso = (linha: any, campos: Record<string, any>) => {
  const chaves = Object.keys(campos);
  db.prepare(`UPDATE mission_steps SET ${chaves.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...chaves.map((k) => campos[k]), linha.id);
};

/**
 * Notas que o crítico deu viram placar de quem gerou. Só vale crítico de outra empresa:
 * ninguém dá nota pra si mesmo.
 */
function notasDoCritico(m: any, r: ResultadoTexto, anteriores: any[]) {
  if (r.mesmaEmpresa) return;
  for (const [numero, nota] of Object.entries(lerNotas(r.texto))) {
    const alvo = anteriores.find((a) => a.ordem === Number(numero) - 1);
    if (!alvo?.model_id || !['gerar', 'sintetizar'].includes(alvo.papel) || alvo.provider_id === r.providerId) continue;
    registrar({ papel: 'autor', modelId: alvo.model_id, tipo: m.tipo, nota, missionId: m.id, projectId: m.project_id });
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

  /** Um passo; devolve a mensagem de erro (ou null se deu certo). */
  const rodarPasso = async (linha: any, destino?: { branch: string; pasta: string }): Promise<string | null> => {
    const m = linhaMissao(id);
    const passo = definicao(linha, pb);
    const t0 = Date.now();
    marcarPasso(linha, { status: 'rodando', started_at: nowIso(), aviso: null });
    const anteriores = passosDe(id).filter((p) => p.ordem < linha.ordem && p.status === 'ok' && p.grupo == null);
    const projeto = m.project_id ? db.prepare('SELECT path FROM projects WHERE id = ?').get(m.project_id) : null;
    try {
      if (passo.papel === 'codigo') {
        if (!projeto?.path) throw new Error('o projeto da missão não tem pasta local');
        // Agente do time: só a parte dele, não o histórico inteiro.
        const tarefa = linha.grupo != null
          ? [`MISSÃO: ${m.objetivo}`, m.pronto ? `PRONTO QUANDO: ${m.pronto}` : '', passo.pede].filter(Boolean).join('\n\n')
          : montarPrompt(m, pb, passo, anteriores).prompt;
        const r = await executores.codigo({ missao: m, tarefa, root: projeto.path, signal: controle.signal, destino, rotulo: linha.grupo != null ? linha.titulo : '' });
        if (cancelada()) return null;
        marcarPasso(linha, { status: r.ok ? 'ok' : 'erro', model_id: 'anthropic/claude-code', provider_id: 'anthropic', label: 'Claude Code + revisor', custo: r.custo, ms: Date.now() - t0, saida: r.saida, branch: r.branch, pasta: r.pasta, finished_at: nowIso() });
        somarCusto(id, r.custo);
        if (!destino) mudar(id, { branch: r.branch, pasta: r.pasta });
        return r.ok ? null : `${linha.titulo}: o agente de código não terminou (veja o passo)`;
      }
      if (passo.papel === 'juiz') {
        if (!projeto?.path) throw new Error('o projeto da missão não tem pasta local');
        const agentes = passosDe(id).filter((p) => p.papel === 'codigo' && p.status === 'ok');
        const r = await executores.juiz({ missao: m, agentes, root: projeto.path, signal: controle.signal });
        if (cancelada()) return null;
        marcarPasso(linha, { status: r.ok ? 'ok' : 'erro', label: 'Juiz (testes + revisão)', custo: r.custo, ms: Date.now() - t0, saida: r.saida, branch: r.branch, pasta: r.pasta, finished_at: nowIso() });
        somarCusto(id, r.custo);
        mudar(id, { branch: r.branch, pasta: r.pasta });
        return r.ok ? null : 'o juiz não aprovou: veja o passo';
      }
      const evitar = [...new Set((passo.diferenteDe || [])
        .map((i) => anteriores.find((a) => a.ordem === i)?.provider_id)
        .filter(Boolean))] as string[];
      const extra = passo.papel === 'dividir' ? arquivosDoProjeto(projeto?.path) : '';
      const { system, prompt } = montarPrompt(m, pb, passo, anteriores, extra);
      const r = await executores.texto({ perfil: passo.perfil, system, prompt, evitar, signal: controle.signal, projectId: m.project_id, tipo: m.tipo, papel: passo.papel });
      if (cancelada()) return null;
      if (passo.papel === 'dividir') criarAgentes(m, linha, dividirTarefas(r.texto));
      if (passo.papel === 'criticar') notasDoCritico(m, r, anteriores);
      const aviso = r.mesmaEmpresa ? 'sem modelo de outra empresa disponível: respondido pela mesma empresa' : null;
      marcarPasso(linha, { status: 'ok', model_id: r.modelId, provider_id: r.providerId, label: r.label, custo: r.custo, ms: Date.now() - t0, saida: r.texto, aviso, finished_at: nowIso() });
      somarCusto(id, r.custo);
      return null;
    } catch (err) {
      if (cancelada()) return null;
      const msg = String(err?.message || err);
      marcarPasso(linha, { status: 'erro', ms: Date.now() - t0, aviso: msg, finished_at: nowIso() });
      return msg;
    }
  };

  try {
    for (;;) {
      const pendentes = passosDe(id).filter((p) => p.status === 'pendente');
      if (!pendentes.length) break;
      const m = linhaMissao(id);
      if (m.status !== 'rodando' || controle.signal.aborted) return;
      if (m.custo >= m.teto_usd) return parar(`parei no teto de custo (US$ ${m.teto_usd})`);
      if (Date.now() - inicio > m.teto_min * 60_000) return parar(`parei no teto de tempo (${m.teto_min} min)`);

      const primeiro = pendentes[0];
      const lote = primeiro.grupo != null ? pendentes.filter((p) => p.grupo === primeiro.grupo) : [primeiro];
      let erros: (string | null)[];
      if (lote.length > 1 || primeiro.grupo != null) {
        // Time: cria os worktrees um por vez (o git trava se for junto) e solta os agentes ao mesmo tempo.
        const projeto = db.prepare('SELECT path FROM projects WHERE id = ?').get(m.project_id);
        const destinos = [];
        for (const linha of lote) {
          const k = linha.ordem;
          const destino = linha.branch && linha.pasta ? { branch: linha.branch, pasta: linha.pasta } : destinoDoAgente(m, k);
          try {
            if (projeto?.path) await prepararWorktree(m, projeto.path, destino);
            destinos.push(destino);
          } catch (err) {
            marcarPasso(linha, { status: 'erro', aviso: String(err.message) });
            return parar(String(err.message));
          }
        }
        erros = await Promise.all(lote.map((linha, i) => rodarPasso(linha, destinos[i])));
      } else {
        erros = [await rodarPasso(primeiro)];
      }
      if (cancelada()) return;
      const erro = erros.find(Boolean);
      if (erro) return parar(erro);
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
    proposta: 'esperando tua aprovação', fila: 'na fila', rodando: 'rodando', nuvem: 'rodando no GitHub Actions', pronta: 'pronta',
    falhou: `parou: ${m.erro || 'erro'}`, cancelada: 'cancelada', interrompida: 'interrompida (dá pra retomar)',
  };
  return `${playbook(m.tipo)?.nome || m.tipo} "${m.titulo}": ${estados[m.status] || m.status} · ${custo}`;
}

export const missoesAtivas = () => db.prepare(`SELECT * FROM missions WHERE status IN (${STATUS_ATIVOS.map(() => '?').join(', ')})`).all(...STATUS_ATIVOS);
