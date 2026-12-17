#!/usr/bin/env node
/**
 * Missão do Teko no GitHub Actions (#178). O Teko instala este arquivo em .github/teko/missao.mjs
 * e o workflow .github/workflows/teko-missao.yml roda ele. Sem dependências: só Node 22, git, gh e claude.
 *
 * Regras (as mesmas da missão local):
 * - o Claude Code só lê e edita arquivos (sem shell); quem roda o comando de teste é este script, sem segredos no ambiente;
 * - trabalha na branch teko/missao-<id> e abre PR em rascunho: nunca faz merge;
 * - teto de custo (--max-budget-usd) e de tempo (para alguns minutos antes do limite do job pra salvar o que fez);
 * - revisão por outra empresa (OpenAI) se houver OPENAI_API_KEY nos secrets; uma correção se teste ou revisão pedirem.
 *
 * Deixa o resultado em $RUNNER_TEMP/teko-resultado.json (o workflow sobe como artefato; o Teko lê quando volta).
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const VERSAO = 1;

const env = process.env;
const SEGREDOS = ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY', 'GH_TOKEN', 'GITHUB_TOKEN'];
const SAIDA_MAX = 6000;
const REVIEW_SYSTEM = [
  'Você é revisor de código sênior. Outro agente acabou de fazer as mudanças abaixo para cumprir a tarefa.',
  'Procure: bugs, casos não tratados, quebra de comportamento existente, problemas de segurança e se a tarefa foi cumprida.',
  'Ignore estilo e preferências pessoais. Não invente problemas: se estiver bom, aprove.',
  'Responda SÓ com JSON, sem texto fora dele:',
  '{"aprovado": true|false, "resumo": "1 frase", "problemas": [{"arquivo": "caminho", "problema": "o que está errado e como corrigir", "gravidade": "alta"|"media"|"baixa"}]}',
].join(' ');
// US$ por milhão de tokens (entrada, saída) dos revisores comuns; outro modelo = custo não somado.
const PRECOS = { 'gpt-5.5': [1.25, 10], 'gpt-5.1': [1.25, 10], 'gpt-5.1-mini': [0.25, 2], 'gpt-4.1-mini': [0.4, 1.6] };

const semSegredos = (extra = {}) => {
  const e = { ...env, ...extra };
  for (const k of SEGREDOS) delete e[k];
  return e;
};

function rodar(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, ...opts });
  return { ok: r.status === 0, out: String(r.stdout || '').trim(), err: String(r.stderr || r.error?.message || '').trim() };
}
const git = (...args) => rodar('git', args);

function config() {
  const missao = String(env.MISSAO || '');
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(missao)) throw new Error(`id de missão inválido: ${missao}`);
  const objetivo = String(env.OBJETIVO || '').trim();
  if (!objetivo) throw new Error('missão sem objetivo');
  const tetoMin = Math.max(5, Number(env.TETO_MIN) || 45);
  return {
    missao,
    titulo: String(env.TITULO || objetivo).slice(0, 80),
    objetivo,
    pronto: String(env.PRONTO || '').trim(),
    tetoUsd: Math.max(0.2, Number(env.TETO_USD) || 3),
    comando: String(env.COMANDO || '').trim(),
    branch: `teko/missao-${missao.replace(/^msn_/, '')}`,
    base: String(env.BASE || env.GITHUB_REF_NAME || 'main'),
    // Para 4 minutos antes do limite do job: dá tempo de commitar, enviar e abrir o PR.
    limite: Date.now() + (tetoMin - 4) * 60_000,
    resultado: env.TEKO_RESULTADO || path.join(env.RUNNER_TEMP || os.tmpdir(), 'teko-resultado.json'),
    claude: env.CLAUDE_BIN || 'claude',
    gh: env.GH_BIN || 'gh',
  };
}

export function lerClaude(stdout) {
  const t = String(stdout || '').trim();
  const ini = t.lastIndexOf('\n{') >= 0 ? t.lastIndexOf('\n{') + 1 : t.indexOf('{');
  try {
    const d = JSON.parse(t.slice(Math.max(0, ini)));
    return { ok: !d.is_error, texto: String(d.result ?? ''), custo: Number(d.total_cost_usd ?? 0) };
  } catch {
    return { ok: false, texto: t.slice(0, 1500), custo: 0 };
  }
}

/** Claude Code sem shell, com teto de custo e de tempo. */
function claude(c, tarefa, orcamento) {
  const tempo = Math.max(30_000, c.limite - Date.now());
  const argv = [
    '-p', '--output-format', 'json', '--permission-mode', 'acceptEdits',
    '--tools', 'Read,Glob,Grep,Edit,Write', '--strict-mcp-config',
    '--max-budget-usd', orcamento.toFixed(2),
    '--append-system-prompt',
    'Você roda sozinho no GitHub Actions, chamado pelo Teko: ninguém vai responder perguntas. Faça a tarefa inteira sem commitar e sem mexer em .github/. No fim, resuma em português o que mudou e por quê, em poucas linhas.',
  ];
  // O Claude Code só precisa da chave dele: nada de token do GitHub nem da OpenAI.
  const e = { ...env };
  for (const k of ['GH_TOKEN', 'GITHUB_TOKEN', 'OPENAI_API_KEY']) delete e[k];
  // Secret que não existe chega vazio no Actions: tira pra não confundir o login do Claude Code.
  for (const k of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']) if (!e[k]) delete e[k];
  return new Promise((resolve) => {
    const filho = spawn(c.claude, argv, { env: e, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => filho.kill('SIGTERM'), tempo);
    filho.stdout.on('data', (d) => { out += d; });
    filho.stderr.on('data', (d) => { err += d; });
    filho.stdin.on('error', () => {});
    filho.stdin.end(tarefa);
    filho.on('error', (x) => { clearTimeout(timer); resolve({ ok: false, texto: String(x.message), custo: 0, tempo: false }); });
    filho.on('close', (code, sinal) => {
      clearTimeout(timer);
      const r = lerClaude(out);
      resolve({ ...r, ok: r.ok && code === 0, texto: r.texto || err.slice(0, 1500), tempo: sinal === 'SIGTERM' });
    });
  });
}

/** Comando de teste, sem nenhum segredo no ambiente. Depois limpa o que ele gerou. */
function testar(c) {
  if (!c.comando) return null;
  const t0 = Date.now();
  const r = spawnSync('/bin/sh', ['-c', c.comando], {
    encoding: 'utf8', env: semSegredos({ CI: '1' }), timeout: Math.max(60_000, c.limite - Date.now()), maxBuffer: 64 * 1024 * 1024,
  });
  const saida = `${r.stdout || ''}${r.stderr || ''}`.slice(-SAIDA_MAX) + (r.signal ? '\n[parou: passou do tempo]' : '');
  // node_modules, build e afins não entram na branch: o trabalho do Claude já está commitado.
  git('checkout', '-q', '--', '.');
  git('clean', '-fdq');
  return { ok: r.status === 0, saida, s: Math.round((Date.now() - t0) / 1000) };
}

/** Guarda o que mudou, sem deixar mexer em .github/ (o token do Actions nem conseguiria enviar). */
function commitar(c, inicio, mensagem) {
  git('checkout', '-q', inicio, '--', '.github');
  git('clean', '-fdq', '--', '.github');
  git('add', '-A');
  if (git('diff', '--cached', '--quiet').ok) return false;
  return git('commit', '-q', '-m', mensagem).ok;
}

export function lerRevisao(texto) {
  const t = String(texto || '');
  try {
    const d = JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1));
    const problemas = (Array.isArray(d.problemas) ? d.problemas : []).filter((p) => p && p.problema).map((p) => ({
      arquivo: String(p.arquivo || ''), problema: String(p.problema), gravidade: ['alta', 'media', 'baixa'].includes(p.gravidade) ? p.gravidade : 'media',
    }));
    return { aprovado: d.aprovado === true && !problemas.some((p) => p.gravidade === 'alta'), resumo: String(d.resumo || ''), problemas };
  } catch {
    return null;
  }
}

/** Revisão de outra empresa (OpenAI). Sem chave, pula. */
async function revisar(c, diff) {
  if (!env.OPENAI_API_KEY) return { pulada: 'sem OPENAI_API_KEY nos secrets' };
  const modelo = env.TEKO_REVISOR || 'gpt-5.5';
  const corpo = diff.length > 60_000 ? `${diff.slice(0, 60_000)}\n[diff truncado]` : diff;
  try {
    const r = await fetch(`${env.OPENAI_BASE_URL || 'https://api.openai.com/v1'}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${env.OPENAI_API_KEY}` },
      body: JSON.stringify({ model: modelo, messages: [{ role: 'system', content: REVIEW_SYSTEM }, { role: 'user', content: `TAREFA:\n${c.objetivo}\n\nMUDANÇAS (diff):\n${corpo}` }] }),
      signal: AbortSignal.timeout(5 * 60_000),
    });
    const d = await r.json();
    if (!r.ok) return { pulada: `revisor respondeu ${r.status}: ${String(d?.error?.message || '').slice(0, 200)}` };
    const [pin, pout] = PRECOS[modelo] || [0, 0];
    const custo = ((d.usage?.prompt_tokens || 0) * pin + (d.usage?.completion_tokens || 0) * pout) / 1e6;
    return { modelo, custo, revisao: lerRevisao(d.choices?.[0]?.message?.content) };
  } catch (err) {
    return { pulada: `revisor não respondeu: ${err.message}` };
  }
}

const marcador = (r) => `<!-- teko-missao ${JSON.stringify({ missao: r.missao, ok: r.ok, custo: Number(r.custo.toFixed(4)) })} -->`;

export async function principal() {
  let c;
  try {
    c = config();
  } catch (err) {
    // Entrada inválida: deixa o motivo pro Teko e para, sem tocar no repositório.
    const destino = env.TEKO_RESULTADO || path.join(env.RUNNER_TEMP || os.tmpdir(), 'teko-resultado.json');
    fs.writeFileSync(destino, JSON.stringify({ versao: VERSAO, missao: String(env.MISSAO || ''), ok: false, custo: 0, mudancas: false, erro: String(err.message), relatorio: `**Erro:** ${err.message}` }, null, 2));
    process.exitCode = 1;
    return;
  }
  const linhas = [];
  let custo = 0;
  const r = { versao: VERSAO, missao: c.missao, ok: false, custo: 0, branch: c.branch, pr: null, mudancas: false, testes: null, revisao: null, relatorio: '', erro: null };
  const salvar = (final = true) => {
    r.custo = Number(custo.toFixed(4));
    r.relatorio = linhas.join('\n\n');
    fs.mkdirSync(path.dirname(c.resultado), { recursive: true });
    fs.writeFileSync(c.resultado, JSON.stringify(r, null, 2));
    if (final && env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `## Teko: ${c.titulo}\n\n${r.relatorio}\n`);
  };

  try {
    if (!env.ANTHROPIC_API_KEY && !env.CLAUDE_CODE_OAUTH_TOKEN && !env.CLAUDE_BIN) throw new Error('falta ANTHROPIC_API_KEY ou CLAUDE_CODE_OAUTH_TOKEN nos secrets do repositório');
    git('config', 'user.name', 'github-actions[bot]');
    git('config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com');
    // Retomar: a branch já existe no GitHub, continua dela.
    if (git('ls-remote', '--exit-code', '--heads', 'origin', c.branch).ok) {
      git('fetch', '-q', 'origin', c.branch);
      if (!git('switch', '-q', '-c', c.branch, `origin/${c.branch}`).ok) throw new Error('não consegui continuar da branch da missão');
    } else if (!git('switch', '-q', '-c', c.branch).ok) {
      throw new Error(`não consegui criar a branch ${c.branch}`);
    }
    const inicio = git('rev-parse', 'HEAD').out;
    const base = git('merge-base', 'HEAD', `origin/${c.base}`).out || inicio;

    const tarefa = [`MISSÃO: ${c.objetivo}`, c.pronto ? `PRONTO QUANDO: ${c.pronto}` : '', c.comando ? `Depois de você, o Teko vai rodar: ${c.comando}` : ''].filter(Boolean).join('\n\n');
    // Guarda uma parte do teto pra correção.
    const impl = await claude(c, tarefa, c.tetoUsd * 0.7);
    custo += impl.custo;
    linhas.push(`**Implementação (Claude Code):** ${impl.ok ? 'ok' : impl.tempo ? 'parou por tempo' : 'erro'} · US$ ${impl.custo.toFixed(4)}\n\n${impl.texto.slice(0, 4000)}`);
    commitar(c, inicio, `missão: ${c.titulo}`);

    let teste = testar(c);
    const diff = git('diff', `${base}..HEAD`).out;
    const rev = diff ? await revisar(c, diff) : { pulada: 'sem mudanças' };
    custo += rev.custo || 0;
    const corrigir = (rev.revisao?.problemas || []).filter((p) => p.gravidade !== 'baixa');
    if (rev.pulada) linhas.push(`**Revisão:** pulada (${rev.pulada})`);
    else if (!rev.revisao) linhas.push(`**Revisão (${rev.modelo}):** resposta fora do formato`);
    else {
      r.revisao = { modelo: rev.modelo, ...rev.revisao };
      linhas.push(`**Revisão (${rev.modelo}):** ${rev.revisao.aprovado ? 'aprovado' : `${rev.revisao.problemas.length} problema(s)`}${rev.revisao.resumo ? `\n\n${rev.revisao.resumo}` : ''}`
        + rev.revisao.problemas.map((p) => `\n- [${p.gravidade}] ${p.arquivo}: ${p.problema}`).join(''));
    }
    if (teste) linhas.push(`**Testes** (\`${c.comando}\`): ${teste.ok ? 'passaram' : 'falharam'} em ${teste.s} s`);

    // Uma correção, se teste ou revisão pedirem e ainda tiver teto.
    const sobra = c.tetoUsd - custo;
    let corrigiu = false;
    if (impl.ok && ((teste && !teste.ok) || corrigir.length) && sobra >= 0.25 && c.limite - Date.now() > 3 * 60_000) {
      const pedido = [`Corrija a missão "${c.objetivo}". Mexa só no necessário.`];
      if (teste && !teste.ok) pedido.push(`Os testes falharam.\nComando: ${c.comando}\nSaída:\n${teste.saida}`);
      if (corrigir.length) pedido.push(`Um revisor de outra empresa apontou:\n${corrigir.map((p) => `- ${p.arquivo}: ${p.problema}`).join('\n')}`);
      const fix = await claude(c, pedido.join('\n\n'), sobra);
      custo += fix.custo;
      corrigiu = commitar(c, inicio, 'missão: correção');
      linhas.push(`**Correção (Claude Code):** ${fix.ok ? 'ok' : 'erro'} · US$ ${fix.custo.toFixed(4)}\n\n${fix.texto.slice(0, 2000)}`);
      if (teste) {
        teste = testar(c);
        linhas.push(`**Testes depois da correção:** ${teste.ok ? 'passaram' : 'falharam'} em ${teste.s} s`);
      }
    }
    if (teste && !teste.ok) linhas.push(`Saída dos testes:\n\n\`\`\`\n${teste.saida.slice(-2500)}\n\`\`\``);
    r.testes = teste ? teste.ok : null;

    r.mudancas = git('rev-list', '--count', `${base}..HEAD`).out !== '0';
    const graves = (rev.revisao?.problemas || []).some((p) => p.gravidade === 'alta');
    r.ok = impl.ok && r.mudancas && (!teste || teste.ok) && (!graves || corrigiu);
    linhas.push(`**Custo total:** US$ ${custo.toFixed(4)} (estimativa) · teto US$ ${c.tetoUsd}`);

    if (!r.mudancas) {
      linhas.push('Nenhuma mudança: nada foi enviado.');
      return salvar();
    }
    const push = git('push', '-q', '-u', 'origin', c.branch);
    if (!push.ok) throw new Error(`não consegui enviar a branch: ${push.err.slice(0, 300)}`);
    linhas.push(r.ok ? `**Pronto** na branch \`${c.branch}\`. Nada foi mergeado: revise e decida.` : `**Não aprovado.** Ficou tudo na branch \`${c.branch}\` pra você ver.`);

    // PR em rascunho. Se o repo não deixa o Actions abrir PR, o Teko abre quando voltar.
    salvar(false);
    const existente = rodar(c.gh, ['pr', 'list', '--head', c.branch, '--state', 'open', '--json', 'url', '--jq', '.[0].url']);
    if (existente.ok && existente.out) r.pr = existente.out;
    else {
      const pr = rodar(c.gh, ['pr', 'create', '--draft', '--base', c.base, '--head', c.branch, '--title', `Teko: ${c.titulo}`, '--body-file', '-'], {
        input: `${r.relatorio}\n\n---\nMissão do Teko rodada no GitHub Actions. PR em rascunho: nada é mergeado sem revisão.\n\n${marcador(r)}\n`,
      });
      if (pr.ok) r.pr = pr.out.split('\n').pop();
      else linhas.push(`PR não foi aberto daqui (${pr.err.slice(0, 200)}). O Teko abre quando voltar.`);
    }
    return salvar();
  } catch (err) {
    r.erro = String(err?.message || err);
    linhas.push(`**Erro:** ${r.erro}`);
    salvar();
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) principal();
