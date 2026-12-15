import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { db, newId, nowIso } from '../src/db.ts';
import {
  buscarNoGithub, contextoGithub, definirGh, escreverNoGithub, fotoEmCache, fotografar, importarRepo,
  lerNoRepo, ligarProjetos, repoDaPasta, repoDeUrl,
} from '../src/github.ts';
import { projectContext } from '../src/context.ts';
import { precisaAprovar } from '../src/permissao.ts';
import { toolDefs } from '../src/tools/index.ts';

afterEach(() => definirGh(null));

/** gh falso: responde pelo primeiro trecho que bater com os argumentos. */
function ghFalso(respostas: [RegExp, any][]) {
  const chamadas: { args: string[]; input?: string }[] = [];
  definirGh(async (args, opts = {}) => {
    chamadas.push({ args, input: opts.input });
    const linha = args.join(' ');
    const achada = respostas.find(([re]) => re.test(linha));
    if (!achada) throw new Error(`sem resposta pra: ${linha}`);
    const v = achada[1];
    if (v instanceof Error) throw v;
    return typeof v === 'string' ? v : JSON.stringify(v);
  });
  return chamadas;
}

const FOTO: [RegExp, any][] = [
  [/^repo view/, { description: 'Hub de IAs', url: 'https://github.com/eu/app', isPrivate: true, defaultBranchRef: { name: 'main' }, languages: [{ node: { name: 'TypeScript' } }] }],
  [/readme/, '# App\nUm app de teste.'],
  [/^issue list/, [{ number: 7, title: 'Login quebra no Safari', labels: [{ name: 'bug' }], updatedAt: '2026-12-10T10:00:00Z' }]],
  [/^pr list/, [{ number: 9, title: 'feat: cache', headRefName: 'feat/cache', isDraft: true, reviewDecision: '', updatedAt: '2026-12-11T10:00:00Z' }]],
  [/commits/, [{ sha: 'abc1234', msg: 'fix: login', autor: 'Eu', data: '2026-12-12T10:00:00Z' }]],
  [/^run list/, [{ workflowName: 'CI', status: 'completed', conclusion: 'failure', headBranch: 'main', createdAt: '2026-12-12T11:00:00Z', displayTitle: 'fix: login' }]],
];

test('repoDeUrl entende https, ssh e dono/repo', () => {
  assert.equal(repoDeUrl('https://github.com/tekiidev/teko.git'), 'tekiidev/teko');
  assert.equal(repoDeUrl('git@github.com:tekiidev/teko.git'), 'tekiidev/teko');
  assert.equal(repoDeUrl('https://github.com/tekiidev/teko'), 'tekiidev/teko');
  assert.equal(repoDeUrl('tekiidev/teko'), 'tekiidev/teko');
  assert.equal(repoDeUrl('https://gitlab.com/a/b'), null);
  assert.equal(repoDeUrl(''), null);
});

test('liga o projeto ao repo pelo git remote da pasta', async () => {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'teko-gh-'));
  execFileSync('git', ['init', '-q'], { cwd: pasta });
  execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:eu/ligado.git'], { cwd: pasta });
  try {
    assert.equal(await repoDaPasta(pasta), 'eu/ligado');
    const id = newId('prj');
    db.prepare('INSERT INTO projects (id, name, slug, path, created_at) VALUES (?, ?, ?, ?, ?)').run(id, 'ligado', `ligado-${id}`, pasta, nowIso());
    const ligados = await ligarProjetos();
    assert.ok(ligados.some((l) => l.id === id && l.repo === 'eu/ligado'));
    assert.equal(db.prepare('SELECT github FROM projects WHERE id = ?').get(id).github, 'eu/ligado');
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('foto do repo vai pro cache e pro contexto do projeto', async () => {
  ghFalso(FOTO);
  const foto = await fotografar('eu/app');
  assert.equal(foto.branchPadrao, 'main');
  assert.deepEqual(foto.linguagens, ['TypeScript']);
  assert.equal(fotoEmCache('eu/app').prs[0].numero, 9);
  const ctx = contextoGithub(foto);
  assert.match(ctx, /## GitHub \(eu\/app, privado/);
  assert.match(ctx, /CI \(main\): failure/);
  assert.match(ctx, /#9 feat: cache \[rascunho\]/);
  assert.match(ctx, /#7 Login quebra no Safari \[bug\]/);
  assert.match(ctx, /abc1234 fix: login/);
  assert.match(ctx, /README \(início\): # App Um app de teste\./);

  const id = newId('prj');
  db.prepare('INSERT INTO projects (id, name, slug, github, created_at) VALUES (?, ?, ?, ?, ?)').run(id, 'app', `app-${id}`, 'eu/app', nowIso());
  const projeto = projectContext(id);
  assert.match(projeto, /Repositório: github\.com\/eu\/app/);
  assert.match(projeto, /PRs abertos \(1\)/);
});

test('uma parte que falha não derruba a foto', async () => {
  ghFalso([[/readme/, new Error('404 Not Found')], ...FOTO.filter(([re]) => !/readme/.test(String(re)))]);
  const foto = await fotografar('eu/semdoc');
  assert.equal(foto.readme, '');
  assert.match(foto.erros[0], /readme: 404/);
  ghFalso([[/^repo view/, new Error('Could not resolve to a Repository')]]);
  await assert.rejects(fotografar('eu/nao-existe'), /Could not resolve/);
  await assert.rejects(fotografar('nao é repo'), /inválido/);
});

test('importar repo vira projeto sem pasta, e não duplica', () => {
  const a = importarRepo('https://github.com/eu/importado', { descricao: 'Do GitHub' });
  assert.equal(a.novo, true);
  assert.equal(a.projeto.github, 'eu/importado');
  assert.equal(a.projeto.path, null);
  assert.equal(a.projeto.name, 'importado');
  const b = importarRepo('eu/importado');
  assert.equal(b.novo, false);
  assert.equal(b.projeto.id, a.projeto.id);
  assert.throws(() => importarRepo('https://gitlab.com/a/b'), /inválido/);
});

test('lê pasta e arquivo sem clonar', async () => {
  ghFalso([
    [/contents\/src\?ref=dev$/, [{ type: 'dir', path: 'src/lib' }, { type: 'file', path: 'src/a.ts' }]],
    [/contents\/src\/a\.ts$/, { type: 'file', size: 9, content: Buffer.from('export {}').toString('base64') }],
  ]);
  assert.match(await lerNoRepo({ repo: 'eu/app', caminho: 'src', ref: 'dev' }), /pasta src\/lib\narquivo src\/a\.ts/);
  assert.equal(await lerNoRepo({ repo: 'eu/app', caminho: '/src/a.ts' }), 'export {}');
  await assert.rejects(lerNoRepo({ repo: '', caminho: 'x' }), /dono\/repo/);
});

test('busca no repo ou em todos os teus', async () => {
  const chamadas = ghFalso([
    [/^api user/, 'eu\n'],
    [/^search code/, [{ path: 'src/a.ts', repository: { nameWithOwner: 'eu/app' }, textMatches: [{ fragment: 'function login()' }] }]],
    [/^search issues/, [{ number: 7, title: 'Login', state: 'open', repository: { nameWithOwner: 'eu/app' }, updatedAt: '2026-12-10T10:00:00Z' }]],
  ]);
  assert.match(await buscarNoGithub({ consulta: 'login', repo: 'eu/app' }), /eu\/app:src\/a\.ts\n {2}function login\(\)/);
  assert.match(await buscarNoGithub({ consulta: 'login', tipo: 'issues' }), /eu\/app#7 \[open\] Login/);
  assert.ok(chamadas.some((c) => c.args.includes('--repo') && c.args.includes('eu/app')));
  assert.ok(chamadas.some((c) => c.args.includes('--owner') && c.args.includes('eu')));
});

test('escrever manda o texto pelo stdin e valida antes', async () => {
  const chamadas = ghFalso([[/^issue comment/, ''], [/^issue create/, 'https://github.com/eu/app/issues/10\n']]);
  await escreverNoGithub({ acao: 'comentar', repo: 'eu/app', numero: 7, corpo: 'Corrigido no #9' });
  assert.deepEqual(chamadas[0].args.slice(0, 5), ['issue', 'comment', '7', '-R', 'eu/app']);
  assert.equal(chamadas[0].input, 'Corrigido no #9');
  assert.match(await escreverNoGithub({ acao: 'criar_issue', repo: 'eu/app', titulo: 'Bug', corpo: 'x' }), /issues\/10/);
  await assert.rejects(escreverNoGithub({ acao: 'comentar', repo: 'eu/app', corpo: 'x' }), /número/);
  await assert.rejects(escreverNoGithub({ acao: 'criar_issue', repo: 'eu/app', corpo: 'x' }), /título/);
  await assert.rejects(escreverNoGithub({ acao: 'apagar', repo: 'eu/app', corpo: 'x' }), /ação desconhecida/);
});

test('escrever no GitHub pergunta em qualquer modo; ler não', () => {
  for (const modo of ['perguntar', 'automatico', 'total'] as const) {
    assert.equal(precisaAprovar({ name: 'github_write', requiresApproval: true }, {}, modo), true);
  }
  assert.equal(precisaAprovar({ name: 'github_read', requiresApproval: false }, {}, 'perguntar'), false);
});

test('ferramentas do GitHub só aparecem com o gh instalado', () => {
  const antes = process.env.GH_BIN;
  process.env.GH_BIN = '/caminho/do/gh';
  try {
    const nomes = toolDefs({ systemOnly: true }).map((t) => t.name);
    for (const n of ['github_read', 'github_search', 'github_write']) assert.ok(nomes.includes(n), n);
  } finally {
    if (antes === undefined) delete process.env.GH_BIN; else process.env.GH_BIN = antes;
  }
});

test('local x GitHub: em dia, à frente, atrás, só local e divergiu', async () => {
  const { sincronia, textoSincronia } = await import('../src/github.ts');
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'teko-sinc-'));
  const g = (...a: string[]) => execFileSync('git', a, { cwd: pasta, encoding: 'utf8' }).trim();
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  fs.writeFileSync(path.join(pasta, 'a.txt'), '1');
  g('add', '.');
  g('commit', '-qm', 'um');
  const primeiro = g('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(pasta, 'a.txt'), '2');
  g('commit', '-qam', 'dois');
  const segundo = g('rev-parse', 'HEAD');
  try {
    // GitHub no mesmo commit.
    ghFalso([[/branches\/main/, `${segundo}\n`]]);
    let s = await sincronia(pasta, 'eu/app');
    assert.equal(s.estado, 'em-dia');
    assert.match(textoSincronia(s), /em dia com o GitHub/);

    // GitHub no commit anterior: 1 commit não enviado; mais um arquivo mexido.
    fs.writeFileSync(path.join(pasta, 'b.txt'), 'novo');
    ghFalso([[/branches\/main/, `${primeiro}\n`]]);
    s = await sincronia(pasta, 'eu/app');
    assert.deepEqual([s.estado, s.aFrente, s.atras, s.naoCommitados], ['a-frente', 1, 0, 1]);
    assert.match(textoSincronia(s), /1 commit não enviado, 1 arquivo com mudança não commitada/);

    // GitHub tem um commit que não existe aqui: pergunta pro compare.
    const desconhecido = 'f'.repeat(40);
    ghFalso([[/branches\/main/, `${desconhecido}\n`], [/compare/, { s: 'ahead', a: 3, b: 0 }]]);
    s = await sincronia(pasta, 'eu/app');
    assert.deepEqual([s.estado, s.atras, s.aFrente], ['atras', 3, 0]);
    assert.match(textoSincronia(s), /3 commits no GitHub que não estão aqui/);

    // Teu commit não está no GitHub e o GitHub andou: divergiu.
    ghFalso([[/branches\/main/, `${desconhecido}\n`], [/compare/, new Error('HTTP 404: Not Found')]]);
    s = await sincronia(pasta, 'eu/app');
    assert.equal(s.estado, 'divergiu');
    assert.match(textoSincronia(s), /cada um pro seu lado/);

    // Branch que nunca subiu.
    ghFalso([[/branches\/main/, new Error('HTTP 404: Branch not found')]]);
    s = await sincronia(pasta, 'eu/app');
    assert.equal(s.estado, 'so-local');
    assert.match(textoSincronia(s), /branch só local/);

    // Nada disso mexe na pasta: o arquivo novo continua só como mudança local.
    assert.equal(g('status', '--porcelain'), '?? b.txt');
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});
