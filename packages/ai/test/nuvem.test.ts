import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { db, newId, nowIso } from '../src/db.ts';
import { definirGh } from '../src/github.ts';
import { aprovarMissao, cancelarMissao, criarMissao, missao, retomarMissao } from '../src/missoes.ts';
import { CAMINHOS, acompanharNuvem, arquivosDaNuvem, estadoNuvem, instalarNuvem } from '../src/nuvem.ts';
import { placar } from '../src/placar.ts';
import { texto } from '../src/resumo.ts';

/** gh falso: responde pelo primeiro trecho que bater; função recebe args e input. */
function ghFalso(respostas: [RegExp, any][]) {
  const chamadas: { linha: string; args: string[]; input?: string }[] = [];
  definirGh(async (args, opts = {}) => {
    const linha = args.join(' ');
    chamadas.push({ linha, args, input: opts.input });
    const achada = respostas.find(([re]) => re.test(linha));
    if (!achada) throw new Error(`sem resposta pra: ${linha}`);
    let v = achada[1];
    if (typeof v === 'function') v = await v(args, opts.input);
    if (v instanceof Error) throw v;
    return typeof v === 'string' ? v : JSON.stringify(v);
  });
  return chamadas;
}

const esperar = async (cond: () => boolean) => {
  for (let i = 0; i < 100 && !cond(); i += 1) await new Promise((r) => setTimeout(r, 10));
};

function projeto(github: string | null = 'eu/app') {
  const id = newId('prj');
  db.prepare('INSERT INTO projects (id, name, slug, github, created_at) VALUES (?, ?, ?, ?, ?)').run(id, 'app', `app-${id}`, github, nowIso());
  return id;
}

const tsv = (texto: string) => `sha1\t${Buffer.from(texto).toString('base64')}`;

beforeEach(() => db.exec('DELETE FROM placar'));
afterEach(() => definirGh(null));

test('estado: o que falta no repositório', async () => {
  ghFalso([[/contents/, new Error('Not Found (HTTP 404)')], [/actions\/secrets/, 'OPENAI_API_KEY\n']]);
  const e = await estadoNuvem('eu/app');
  assert.equal(e.pronto, false);
  assert.equal(e.revisao, true);
  assert.equal(e.chaveClaude, false);
  assert.match(e.falta.join(';'), /instalar o workflow/);
  assert.match(e.falta.join(';'), /ANTHROPIC_API_KEY/);

  const locais = arquivosDaNuvem();
  ghFalso([
    [new RegExp(CAMINHOS.workflow), tsv(locais[CAMINHOS.workflow])],
    [new RegExp(CAMINHOS.script), tsv(locais[CAMINHOS.script])],
    [/actions\/secrets/, 'CLAUDE_CODE_OAUTH_TOKEN\n'],
  ]);
  const ok = await estadoNuvem('eu/app');
  assert.equal(ok.pronto, true);
  assert.equal(ok.atualizado, true);
  assert.equal(ok.revisao, false, 'sem OpenAI: roda sem revisão');
});

test('instalar abre PR com o workflow e o script, sem merge', async () => {
  const chamadas = ghFalso([
    [/^api repos\/eu\/app --jq .default_branch/, 'main\n'],
    [/git\/ref\/heads\/main/, 'abc123\n'],
    [/-X POST repos\/eu\/app\/git\/refs/, '{}'],
    [/contents\/.*\?ref=/, new Error('Not Found')],
    [/-X PUT/, '{}'],
    [/^pr list/, ''],
    [/^pr create/, 'https://github.com/eu/app/pull/12\n'],
  ]);
  const r = await instalarNuvem('eu/app');
  assert.equal(r.pr, 'https://github.com/eu/app/pull/12');
  const puts = chamadas.filter((c) => c.args.includes('PUT'));
  assert.equal(puts.length, 2);
  const wf = puts.find((c) => c.linha.includes(CAMINHOS.workflow));
  const conteudo = wf.args.find((a) => a.startsWith('content=')).slice(8);
  assert.match(Buffer.from(conteudo, 'base64').toString(), /workflow_dispatch/);
  assert.ok(wf.args.includes('branch=teko/instalar-missoes'));
  assert.ok(!chamadas.some((c) => /merge/.test(c.linha)), 'nunca faz merge');
});

test('workflow: entradas só por variável de ambiente, nunca dentro do run', () => {
  const yml = arquivosDaNuvem()[CAMINHOS.workflow];
  for (const linha of yml.split('\n').filter((l) => /^\s*run:/.test(l))) assert.doesNotMatch(linha, /\$\{\{/, linha);
  assert.match(yml, /timeout-minutes: \$\{\{ fromJSON\(inputs\.teto_min\) \}\}/);
  assert.match(yml, /contents: write/);
});

test('criar na nuvem: só código, precisa de repo, um passo só', () => {
  assert.throws(() => criarMissao({ tipo: 'negocios', objetivo: 'x', nuvem: true, projectId: projeto() }), /só a missão de código/);
  assert.throws(() => criarMissao({ tipo: 'codigo', objetivo: 'x', nuvem: true, projectId: projeto(null) }), /repositório do GitHub/);
  const m = criarMissao({ tipo: 'codigo', objetivo: 'login com Google', nuvem: true, projectId: projeto(), comando: 'npm test', tetoMin: 300 });
  assert.equal(m.onde, 'nuvem');
  assert.equal(m.repo, 'eu/app');
  assert.equal(m.comando, 'npm test');
  assert.equal(m.teto_min, 300, 'no Actions o limite é o do job');
  assert.equal(m.passos.length, 1);
  assert.equal(m.passos[0].papel, 'nuvem');
  assert.equal(m.status, 'proposta');
});

test('aprovar dispara o workflow; quando o Teko volta, busca o resultado, abre o PR e fecha a missão', async () => {
  const runs: any[] = [];
  const chamadas = ghFalso([
    [/^workflow run teko-missao\.yml -R eu\/app --json/, (_a, input) => {
      runs.push({ databaseId: 77, displayTitle: `Teko missão ${JSON.parse(input).missao}`, url: 'https://github.com/eu/app/actions/runs/77', createdAt: new Date().toISOString() });
      return '';
    }],
    [/^run list/, () => runs],
    [/^run view 77/, { status: 'completed', conclusion: 'success', url: 'https://github.com/eu/app/actions/runs/77', startedAt: '2026-12-17T10:00:00Z', updatedAt: '2026-12-17T10:20:00Z' }],
    [/^run download 77/, (args) => {
      const dir = args[args.indexOf('-D') + 1];
      fs.writeFileSync(path.join(dir, 'teko-resultado.json'), JSON.stringify({
        versao: 1, ok: true, custo: 1.25, branch: 'teko/missao-x', pr: null, mudancas: true, testes: true,
        revisao: { modelo: 'gpt-5.5', aprovado: true, resumo: 'ok', problemas: [{ arquivo: 'src/a.ts', problema: 'p', gravidade: 'baixa' }] },
        relatorio: '**Pronto** na branch.',
      }));
      return '';
    }],
    [/^pr list -R eu\/app --head teko\/missao-x/, ''],
    [/^pr create -R eu\/app --draft/, 'https://github.com/eu/app/pull/30\n'],
  ]);
  const m = criarMissao({ tipo: 'codigo', objetivo: 'login com Google', pronto: 'testes ok', nuvem: true, projectId: projeto(), comando: 'npm test' });
  aprovarMissao(m.id);
  await esperar(() => Boolean(missao(m.id).run_id));
  const disparo = chamadas.find((c) => c.linha.startsWith('workflow run'));
  const entradas = JSON.parse(disparo.input);
  assert.deepEqual(
    { missao: entradas.missao, objetivo: entradas.objetivo, pronto: entradas.pronto, comando: entradas.comando, teto_usd: entradas.teto_usd },
    { missao: m.id, objetivo: 'login com Google', pronto: 'testes ok', comando: 'npm test', teto_usd: '3' },
  );
  assert.equal(missao(m.id).status, 'nuvem');
  assert.equal(missao(m.id).run_id, '77');

  // PC "volta": confere o run.
  await acompanharNuvem();
  const fim = missao(m.id);
  assert.equal(fim.status, 'pronta');
  assert.equal(fim.pr_url, 'https://github.com/eu/app/pull/30');
  assert.equal(fim.custo, 1.25);
  assert.equal(fim.passos[0].status, 'ok');
  assert.equal(fim.passos[0].ms, 20 * 60_000);
  assert.match(fim.relatorio, /PR \(rascunho\): https:\/\/github.com\/eu\/app\/pull\/30/);
  const pr = chamadas.find((c) => c.linha.startsWith('pr create'));
  assert.ok(pr.args.includes('--draft'));
  assert.ok(!chamadas.some((c) => /merge/.test(c.linha)), 'nunca faz merge');
  // Revisão e testes entram no placar.
  const autor = placar().autores.find((a) => a.tipo === 'codigo');
  assert.equal(autor.revisoes, 1);
  assert.equal(autor.testes, 1);
  assert.ok(placar().revisores.some((r) => r.modelId === 'openai/gpt-5.5'));

  // E no resumo do dia.
  const t = texto({ revisoes: [], prs: [], bugs: [], issues: [], ultimaConversa: null, github: true, missoes: [{ tipo: 'missao', titulo: fim.titulo, onde: 'app', estado: 'pronta' }] });
  assert.match(t, /1 missão entregou: login com Google/);
});

test('sem workflow na branch padrão: a missão para dizendo o que fazer', async () => {
  ghFalso([[/^workflow run/, new Error('HTTP 404: Not Found (could not find any workflows named teko-missao.yml)')]]);
  const m = criarMissao({ tipo: 'codigo', objetivo: 'x', nuvem: true, projectId: projeto() });
  aprovarMissao(m.id);
  await esperar(() => missao(m.id).status === 'falhou');
  assert.match(missao(m.id).erro, /instale pelo painel/);
  assert.equal(missao(m.id).passos[0].status, 'erro');
});

test('run que falhou sem resultado, retomar dispara de novo, cancelar cancela o run', async () => {
  let n = 0;
  const chamadas = ghFalso([
    [/^workflow run/, () => { n += 1; return ''; }],
    [/^run list/, () => [{ databaseId: 90 + n, displayTitle: `Teko missão ${idAtual}`, url: `u${n}`, createdAt: new Date().toISOString() }]],
    [/^run view 91/, { status: 'completed', conclusion: 'failure', url: 'u1' }],
    [/^run view 92/, { status: 'in_progress', url: 'u2' }],
    [/^run download/, new Error('no artifact')],
    [/^run cancel 92/, ''],
  ]);
  const m = criarMissao({ tipo: 'codigo', objetivo: 'x', nuvem: true, projectId: projeto() });
  var idAtual = m.id;
  aprovarMissao(m.id);
  await esperar(() => missao(m.id).run_id === '91');
  await acompanharNuvem();
  assert.equal(missao(m.id).status, 'falhou');
  assert.match(missao(m.id).erro, /sem deixar resultado/);

  retomarMissao(m.id);
  await esperar(() => missao(m.id).run_id === '92');
  assert.equal(n, 2);
  await acompanharNuvem();
  assert.equal(missao(m.id).status, 'nuvem', 'ainda rodando: espera');
  cancelarMissao(m.id);
  await esperar(() => chamadas.some((c) => c.linha.startsWith('run cancel 92')));
  assert.equal(missao(m.id).status, 'cancelada');
});
