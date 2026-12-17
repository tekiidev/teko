import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db, getProvider, nowIso } from './db.js';
import { executarGh } from './github.js';
// Tabelas e colunas das missões.
import './missoes.js';

/**
 * Missões no GitHub Actions (#178): o computador pode desligar.
 *
 * O Teko instala no repositório um workflow e um script (por PR, você faz o merge).
 * Aprovar a missão dispara o workflow; o Claude Code trabalha numa branch teko/missao-*,
 * outra empresa revisa e sai um PR em rascunho. Nunca faz merge.
 * Quando o Teko volta, busca o resultado (artefato do run), abre o PR se o Actions
 * não pôde e conta no resumo do dia.
 */


export const WORKFLOW = 'teko-missao.yml';
export const CAMINHOS = { workflow: '.github/workflows/teko-missao.yml', script: '.github/teko/missao.mjs' };
const BRANCH_INSTALAR = 'teko/instalar-missoes';
const ARTEFATO = 'teko-missao';
/** Sem run no GitHub depois disso, a missão para com erro. */
const ESPERA_RUN_MS = 10 * 60_000;

const PASTA = fileURLToPath(new URL('../nuvem/', import.meta.url));

/** Os dois arquivos que vão pro repositório. */
export function arquivosDaNuvem(): Record<string, string> {
  return {
    [CAMINHOS.workflow]: fs.readFileSync(path.join(PASTA, 'teko-missao.yml'), 'utf8'),
    [CAMINHOS.script]: fs.readFileSync(path.join(PASTA, 'missao.mjs'), 'utf8'),
  };
}

const gh = (args: string[], input?: string) => executarGh(args, { timeout: 30_000, ...(input !== undefined ? { input } : {}) });

async function conteudo(repo: string, caminho: string, ref = '') {
  try {
    const out = await gh(['api', `repos/${repo}/contents/${caminho}${ref ? `?ref=${encodeURIComponent(ref)}` : ''}`, '--jq', '[.sha, .content] | @tsv']);
    const [sha, b64] = out.trim().split('\t');
    return { sha, texto: Buffer.from(String(b64 || '').replace(/\\n/g, ''), 'base64').toString('utf8') };
  } catch {
    return null;
  }
}

export const SEGREDOS = { claude: ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'], revisao: ['OPENAI_API_KEY'] };

export interface EstadoNuvem {
  repo: string;
  instalado: boolean;
  atualizado: boolean;
  segredos: string[] | null;
  chaveClaude: boolean | null;
  revisao: boolean | null;
  pronto: boolean;
  falta: string[];
}

/** O repositório está pronto pra missão na nuvem? Diz o que falta, em português. */
export async function estadoNuvem(repo: string): Promise<EstadoNuvem> {
  const locais = arquivosDaNuvem();
  const [wf, script, segredos] = await Promise.all([
    conteudo(repo, CAMINHOS.workflow),
    conteudo(repo, CAMINHOS.script),
    gh(['api', `repos/${repo}/actions/secrets`, '--jq', '.secrets[].name']).then((o) => o.split('\n').map((s) => s.trim()).filter(Boolean)).catch(() => null),
  ]);
  const instalado = Boolean(wf && script);
  const atualizado = instalado && wf.texto === locais[CAMINHOS.workflow] && script.texto === locais[CAMINHOS.script];
  const chaveClaude = segredos ? SEGREDOS.claude.some((s) => segredos.includes(s)) : null;
  const revisao = segredos ? SEGREDOS.revisao.some((s) => segredos.includes(s)) : null;
  const falta: string[] = [];
  if (!instalado) falta.push('instalar o workflow no repositório (o Teko abre um PR, você faz o merge)');
  else if (!atualizado) falta.push('atualizar o workflow (versão nova no Teko)');
  if (chaveClaude === false) falta.push('secret ANTHROPIC_API_KEY ou CLAUDE_CODE_OAUTH_TOKEN');
  if (segredos === null) falta.push('não consegui ler os secrets (precisa ser admin do repositório)');
  return { repo, instalado, atualizado, segredos, chaveClaude, revisao, pronto: instalado && chaveClaude !== false, falta };
}

/**
 * Abre um PR no repositório com o workflow e o script. Não faz merge:
 * o workflow só passa a valer quando você mergear na branch padrão.
 */
export async function instalarNuvem(repo: string) {
  const padrao = (await gh(['api', `repos/${repo}`, '--jq', '.default_branch'])).trim();
  const sha = (await gh(['api', `repos/${repo}/git/ref/heads/${padrao}`, '--jq', '.object.sha'])).trim();
  try {
    await gh(['api', '-X', 'POST', `repos/${repo}/git/refs`, '-f', `ref=refs/heads/${BRANCH_INSTALAR}`, '-f', `sha=${sha}`]);
  } catch (err) {
    if (!/already exists|Reference already exists/i.test(String(err.message))) throw err;
  }
  for (const [caminho, texto] of Object.entries(arquivosDaNuvem())) {
    const atual = await conteudo(repo, caminho, BRANCH_INSTALAR);
    if (atual?.texto === texto) continue;
    const args = ['api', '-X', 'PUT', `repos/${repo}/contents/${caminho}`, '-f', `message=teko: ${atual ? 'atualiza' : 'adiciona'} ${caminho}`,
      '-f', `content=${Buffer.from(texto).toString('base64')}`, '-f', `branch=${BRANCH_INSTALAR}`];
    if (atual) args.push('-f', `sha=${atual.sha}`);
    try {
      await gh(args);
    } catch (err) {
      const msg = String(err.message);
      throw new Error(/workflow/i.test(msg) ? `${msg}. Rode: gh auth refresh -s workflow` : msg);
    }
  }
  const aberto = (await gh(['pr', 'list', '-R', repo, '--head', BRANCH_INSTALAR, '--state', 'open', '--json', 'url', '--jq', '.[0].url'])).trim();
  if (aberto) return { pr: aberto };
  const corpo = [
    'Adiciona o workflow das missões do Teko no GitHub Actions.',
    '',
    `- \`${CAMINHOS.workflow}\`: só roda quando o Teko dispara (workflow_dispatch).`,
    `- \`${CAMINHOS.script}\`: o Claude Code trabalha numa branch \`teko/missao-*\` só lendo e editando arquivos; o script roda o comando de teste sem segredos no ambiente; outra empresa revisa; sai um PR em rascunho. Nunca faz merge.`,
    '',
    'Secrets: `ANTHROPIC_API_KEY` ou `CLAUDE_CODE_OAUTH_TOKEN`; `OPENAI_API_KEY` (opcional, pra revisão).',
    'Se o repositório não deixar o Actions abrir PR, o Teko abre quando voltar.',
  ].join('\n');
  const out = await gh(['pr', 'create', '-R', repo, '--base', padrao, '--head', BRANCH_INSTALAR, '--title', 'teko: missões no GitHub Actions', '--body-file', '-'], corpo);
  return { pr: out.trim().split('\n').pop() };
}

/** Provedor de cada secret que o Teko sabe preencher com a chave que já tem. */
const PROVEDOR_DO_SEGREDO: Record<string, string> = { ANTHROPIC_API_KEY: 'anthropic', OPENAI_API_KEY: 'openai' };

/** Copia uma chave do Teko pros secrets do repositório (só quando você clica). */
export async function configurarSegredo(repo: string, nome: string) {
  const provedor = PROVEDOR_DO_SEGREDO[nome];
  if (!provedor) throw new Error(`o Teko não preenche ${nome}`);
  const { resolveKey } = await import('./router.js');
  const chave = resolveKey(getProvider(provedor));
  if (!chave) throw new Error(`o Teko não tem chave de ${provedor}`);
  await gh(['secret', 'set', nome, '-R', repo], chave);
  return { ok: true };
}

// ---------- missão ----------

const linha = (id: string) => db.prepare('SELECT * FROM missions WHERE id = ?').get(id) as any;
const mudar = (id: string, campos: Record<string, any>) => {
  const k = Object.keys(campos);
  db.prepare(`UPDATE missions SET ${k.map((c) => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...k.map((c) => campos[c]), nowIso(), id);
};
const passo = (id: string, campos: Record<string, any>) => {
  const k = Object.keys(campos);
  db.prepare(`UPDATE mission_steps SET ${k.map((c) => `${c} = ?`).join(', ')} WHERE mission_id = ? AND papel = 'nuvem'`).run(...k.map((c) => campos[c]), id);
};
const titulo = (id: string) => `Teko missão ${id}`;
export const branchDaMissao = (id: string) => `teko/missao-${id.replace(/^msn_/, '')}`;

/** Dispara o workflow. A missão fica "nuvem" até o run terminar. */
export async function dispararMissao(id: string) {
  const m = linha(id);
  if (!m?.repo) throw new Error('missão na nuvem precisa de um repositório do GitHub no projeto');
  const entradas = {
    missao: m.id, titulo: m.titulo, objetivo: m.objetivo, pronto: m.pronto || '',
    teto_usd: String(m.teto_usd), teto_min: String(Math.round(m.teto_min)), comando: m.comando || '',
  };
  mudar(id, { status: 'nuvem', run_id: null, run_url: null, erro: null, finished_at: null, started_at: m.started_at || nowIso() });
  passo(id, { status: 'rodando', started_at: nowIso(), aviso: 'disparando no GitHub Actions' });
  try {
    await gh(['workflow', 'run', WORKFLOW, '-R', m.repo, '--json'], JSON.stringify(entradas));
  } catch (err) {
    const msg = String(err.message);
    const erro = /not find|404|not found/i.test(msg) ? `o workflow ${WORKFLOW} não está na branch padrão de ${m.repo}: instale pelo painel e faça o merge do PR` : msg;
    mudar(id, { status: 'falhou', erro, finished_at: nowIso() });
    passo(id, { status: 'erro', aviso: erro, finished_at: nowIso() });
    return linha(id);
  }
  passo(id, { aviso: 'rodando no GitHub Actions' });
  await acharRun(id).catch(() => null);
  return linha(id);
}

async function acharRun(id: string) {
  const m = linha(id);
  const runs = JSON.parse(await gh(['run', 'list', '-R', m.repo, '-w', WORKFLOW, '-e', 'workflow_dispatch', '-L', '30', '--json', 'databaseId,displayTitle,url,createdAt']) || '[]');
    // Retomar dispara de novo com o mesmo título: vale só run criado depois do disparo.
  const r = runs.find((x) => x.displayTitle === titulo(id) && x.createdAt >= new Date(new Date(m.updated_at).getTime() - 120_000).toISOString());
  if (r) mudar(id, { run_id: String(r.databaseId), run_url: r.url });
  return r || null;
}

/** Lê o resultado que o script deixou como artefato do run. */
async function resultadoDoRun(repo: string, runId: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teko-nuvem-'));
  try {
    await gh(['run', 'download', runId, '-R', repo, '-n', ARTEFATO, '-D', dir]);
    const arq = path.join(dir, 'teko-resultado.json');
    return fs.existsSync(arq) ? JSON.parse(fs.readFileSync(arq, 'utf8')) : null;
  } catch {
    return null;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** O Actions não pôde abrir o PR (configuração do repo): o Teko abre em rascunho com a tua conta. */
async function garantirPr(m: any, r: any) {
  if (r?.pr) return r.pr;
  if (!r?.mudancas) return null;
  const branch = r.branch || branchDaMissao(m.id);
  const aberto = (await gh(['pr', 'list', '-R', m.repo, '--head', branch, '--state', 'all', '--json', 'url', '--jq', '.[0].url']).catch(() => '')).trim();
  if (aberto) return aberto;
  const corpo = `${r.relatorio || ''}\n\n---\nMissão do Teko rodada no GitHub Actions. PR em rascunho: nada é mergeado sem revisão.`;
  const out = await gh(['pr', 'create', '-R', m.repo, '--draft', '--head', branch, '--title', `Teko: ${m.titulo}`, '--body-file', '-'], corpo).catch(() => '');
  return out.trim().split('\n').pop() || null;
}

async function fechar(id: string, run: any) {
  const m = linha(id);
  const r = await resultadoDoRun(m.repo, m.run_id);
  const pr = await garantirPr(m, r);
  const ms = run.startedAt && run.updatedAt ? new Date(run.updatedAt).getTime() - new Date(run.startedAt).getTime() : null;
  const custo = Number(r?.custo || 0);
  const cancelado = run.conclusion === 'cancelled';
  const ok = Boolean(r?.ok) && !cancelado;
  const erro = ok ? null
    : cancelado ? 'cancelada no GitHub'
      : r?.erro || (!r ? `o run terminou (${run.conclusion}) sem deixar resultado` : !r.mudancas ? 'o agente não mudou nada' : 'não aprovado: veja o relatório');
  const relatorio = [r?.relatorio || '', pr ? `\nPR (rascunho): ${pr}` : '', `\nRun: ${m.run_url || run.url}`].join('').trim();
  passo(id, {
    status: ok ? 'ok' : 'erro', custo, ms, saida: relatorio, aviso: ok ? null : erro, branch: r?.branch || null, finished_at: nowIso(),
    model_id: 'anthropic/claude-code', provider_id: 'anthropic', label: 'GitHub Actions: Claude Code + revisor',
  });
  db.prepare('UPDATE missions SET custo = custo + ? WHERE id = ?').run(custo, id);
  mudar(id, {
    status: cancelado ? 'cancelada' : ok ? 'pronta' : 'falhou', erro, relatorio, pr_url: pr, branch: r?.branch || m.branch, finished_at: nowIso(),
  });
  // Placar: revisão e testes contam igual à missão local.
  try {
    const { registrarRevisao, registrarTestes } = await import('./placar.js');
    if (r?.revisao) registrarRevisao({ autor: 'anthropic/claude-code', revisor: `openai/${r.revisao.modelo}`, tipo: m.tipo, review: r.revisao, missionId: id, projectId: m.project_id });
    if (r?.testes != null) registrarTestes({ autor: 'anthropic/claude-code', tipo: m.tipo, ok: r.testes, missionId: id, projectId: m.project_id });
  } catch {
    /* placar é extra */
  }
}

let acompanhando: Promise<void> | null = null;

/**
 * Confere as missões que estão no GitHub. Chame à vontade (servidor a cada minuto,
 * ao subir e antes do resumo do dia): só uma rodada por vez.
 */
export function acompanharNuvem(): Promise<void> {
  if (acompanhando) return acompanhando;
  acompanhando = (async () => {
    for (const m of db.prepare("SELECT * FROM missions WHERE status = 'nuvem'").all() as any[]) {
      try {
        if (!m.run_id && !(await acharRun(m.id))) {
          if (Date.now() - new Date(m.updated_at).getTime() > ESPERA_RUN_MS) {
            mudar(m.id, { status: 'falhou', erro: 'o GitHub não começou a missão (veja a aba Actions do repositório)', finished_at: nowIso() });
            passo(m.id, { status: 'erro', aviso: 'o GitHub não começou a missão', finished_at: nowIso() });
          }
          continue;
        }
        const id = linha(m.id).run_id;
        const run = JSON.parse(await gh(['run', 'view', id, '-R', m.repo, '--json', 'status,conclusion,url,startedAt,updatedAt']));
        if (run.status === 'completed') await fechar(m.id, run);
      } catch {
        /* sem rede ou gh fora: tenta na próxima */
      }
    }
  })().finally(() => { acompanhando = null; });
  return acompanhando;
}

/** Cancela o run no GitHub (o que já foi enviado fica na branch). */
export async function cancelarNaNuvem(m: any) {
  if (m?.run_id && m.repo) await gh(['run', 'cancel', m.run_id, '-R', m.repo]).catch(() => null);
}
