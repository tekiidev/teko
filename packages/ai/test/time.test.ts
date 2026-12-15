import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { db, newId, nowIso } from '../src/db.ts';
import {
  aprovarMissao, comandoDeTeste, criarMissao, definirExecutores, dividirTarefas, esperarFila, missao, rodarComando,
} from '../src/missoes.ts';

afterEach(() => {
  definirExecutores(null);
  delete process.env.CLAUDE_BIN;
  delete process.env.TEKO_AGENT_REVIEW;
});

const divisao = (tarefas: any[]) => JSON.stringify({ tarefas });

test('dividirTarefas junta quem divide arquivo e respeita o máximo', () => {
  const t = dividirTarefas(`Plano:\n${divisao([
    { titulo: 'API', descricao: 'rota nova', arquivos: ['src/api.ts'] },
    { titulo: 'Tela', descricao: 'botão', arquivos: ['web/app.js'] },
    { titulo: 'Tipos', descricao: 'tipo novo', arquivos: ['./src/api.ts', 'src/tipos.ts'] },
    { titulo: 'Docs', descricao: 'readme', arquivos: ['README.md'] },
    { titulo: 'Mais tipos', descricao: 'outro', arquivos: ['src/tipos.ts'] },
  ])}`, 3);
  assert.equal(t.length, 3);
  // API + Tipos + Mais tipos viram uma só (transitivo pelo src/tipos.ts).
  assert.match(t[0].titulo, /API \+ Tipos \+ Mais tipos/);
  assert.deepEqual(t[0].arquivos.sort(), ['src/api.ts', 'src/tipos.ts']);
  assert.equal(t[1].titulo, 'Tela');
  assert.equal(t[2].titulo, 'Docs');
  assert.equal(dividirTarefas(divisao([{ titulo: 'a', descricao: 'a' }, { titulo: 'b', descricao: 'b' }, { titulo: 'c', descricao: 'c' }]), 2).length, 2);
  assert.throws(() => dividirTarefas('não sei dividir'), /JSON/);
  assert.throws(() => dividirTarefas('{"tarefas": []}'), /nenhuma tarefa/);
});

test('comandoDeTeste pelo que existe na pasta', () => {
  const pasta = (arquivos: Record<string, string>) => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'teko-cmd-'));
    for (const [f, c] of Object.entries(arquivos)) fs.writeFileSync(path.join(d, f), c);
    return d;
  };
  assert.equal(comandoDeTeste(pasta({ 'package.json': '{"scripts":{"test":"node --test","typecheck":"tsc"}}', 'package-lock.json': '{}' })), 'npm ci && npm run test && npm run typecheck');
  assert.equal(comandoDeTeste(pasta({ 'package.json': '{"scripts":{"test":"vitest"}}', 'pnpm-lock.yaml': '' })), 'pnpm install --frozen-lockfile && pnpm test');
  assert.equal(comandoDeTeste(pasta({ 'package.json': '{"scripts":{"test":"echo \\"Error: no test specified\\" && exit 1"}}' })), null);
  assert.equal(comandoDeTeste(pasta({ 'Cargo.toml': '' })), 'cargo test');
  assert.equal(comandoDeTeste(pasta({ 'go.mod': '' })), 'go test ./...');
  assert.equal(comandoDeTeste(pasta({ 'notas.txt': '' })), null);
  assert.equal(comandoDeTeste(null), null);
});

test('rodarComando devolve se passou e o fim da saída', async () => {
  const d = os.tmpdir();
  const ok = await rodarComando('echo tudo certo', d);
  assert.equal(ok.ok, true);
  assert.match(ok.saida, /tudo certo/);
  const falha = await rodarComando('echo quebrou >&2; exit 3', d);
  assert.equal(falha.ok, false);
  assert.match(falha.saida, /quebrou/);
});

function projetoGit() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'teko-time-'));
  const g = (...a: string[]) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
  g('init', '-q', '-b', 'main');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  g('add', '.');
  g('commit', '-qm', 'base');
  const projectId = newId('prj');
  db.prepare('INSERT INTO projects (id, name, slug, path, created_at) VALUES (?, ?, ?, ?, ?)').run(projectId, 'time', `time-${projectId}`, repo, nowIso());
  return { repo, g, projectId };
}

test('time: planejador divide, agentes rodam ao mesmo tempo, juiz recebe as branches', async () => {
  const { repo, projectId } = projetoGit();
  let rodando = 0;
  let pico = 0;
  const vistos: any[] = [];
  definirExecutores({
    async texto() {
      return { texto: divisao([
        { titulo: 'Backend', descricao: 'rota', arquivos: ['api.ts'] },
        { titulo: 'Front', descricao: 'tela', arquivos: ['app.js'] },
        { titulo: 'Tipos da rota', descricao: 'tipos', arquivos: ['api.ts'] },
      ]), modelId: 'openai/m', providerId: 'openai', label: 'GPT', custo: 0.01 };
    },
    async codigo(a) {
      rodando += 1;
      pico = Math.max(pico, rodando);
      vistos.push(a);
      await new Promise((r) => setTimeout(r, 40));
      rodando -= 1;
      return { ok: true, saida: 'feito', custo: 0.5, branch: a.destino.branch, pasta: a.destino.pasta };
    },
    async juiz(a) {
      return { ok: true, saida: `juntei ${a.agentes.map((x) => x.branch).join(', ')}`, custo: 0.02, branch: 'teko/missao-x', pasta: '/tmp/x' };
    },
  });
  try {
    const m = criarMissao({ tipo: 'time', objetivo: 'rota e tela', projectId, comando: 'npm test' });
    assert.equal(m.comando, 'npm test', 'o comando do juiz aparece antes de aprovar');
    assert.deepEqual(m.passos.map((p) => p.papel), ['dividir', 'juiz']);
    aprovarMissao(m.id);
    await esperarFila();
    const fim = missao(m.id);
    assert.equal(fim.status, 'pronta', fim.erro || '');
    assert.deepEqual(fim.passos.map((p) => p.papel), ['dividir', 'codigo', 'codigo', 'juiz']);
    assert.deepEqual(fim.passos.map((p) => p.ordem), [0, 1, 2, 3]);
    assert.match(fim.passos[1].titulo, /Agente 1: Backend \+ Tipos da rota/);
    assert.equal(fim.passos[2].titulo, 'Agente 2: Front');
    assert.equal(pico, 2, 'os dois agentes rodaram ao mesmo tempo');
    assert.notEqual(vistos[0].destino.branch, vistos[1].destino.branch);
    assert.match(vistos[0].tarefa, /não mexa nos arquivos deles/);
    assert.match(vistos[0].tarefa, /Front \(app\.js\)/);
    assert.match(fim.relatorio, /juntei teko\/missao-.*-a1, teko\/missao-.*-a2/);
    assert.equal(Number(fim.custo.toFixed(2)), 1.03);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

/** Claude Code falso: cada agente escreve o arquivo dele, pelo número no texto da tarefa. */
function claudeFalso(script: string) {
  const bin = path.join(os.tmpdir(), `claude-time-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  fs.writeFileSync(bin, `#!/bin/sh\nt=$(cat)\n${script}\necho '{"type":"result","is_error":false,"result":"ok","total_cost_usd":0.1,"num_turns":1}'\n`, { mode: 0o755 });
  process.env.CLAUDE_BIN = bin;
  process.env.TEKO_AGENT_REVIEW = '0';
  return bin;
}

const planoReal = async () => ({ texto: divisao([{ titulo: 'A', descricao: 'cria a.txt', arquivos: ['a.txt'] }, { titulo: 'B', descricao: 'cria b.txt', arquivos: ['b.txt'] }]), modelId: 'openai/m', providerId: 'openai', label: 'GPT', custo: 0 });

test('time de verdade: worktrees, merge no juiz e testes passando, sem tocar na tua pasta', async () => {
  const { repo, g, projectId } = projetoGit();
  const bin = claudeFalso('case "$t" in *"agente 1 de"*) echo a > a.txt;; *) echo b > b.txt;; esac');
  definirExecutores({ texto: planoReal });
  try {
    const m = criarMissao({ tipo: 'time', objetivo: 'cria a e b', projectId, comando: 'test -f a.txt && test -f b.txt && test -f base.txt' });
    aprovarMissao(m.id);
    await esperarFila();
    const fim = missao(m.id);
    assert.equal(fim.status, 'pronta', `${fim.erro}\n${fim.passos.map((p) => `${p.titulo}: ${p.aviso || ''} ${p.saida || ''}`).join('\n')}`);
    const juiz = fim.passos[fim.passos.length - 1];
    assert.match(juiz.saida, /TESTES \(.*\): passaram/);
    assert.match(juiz.saida, /APROVADO/);
    assert.ok(fs.existsSync(path.join(fim.pasta, 'a.txt')) && fs.existsSync(path.join(fim.pasta, 'b.txt')), 'a branch da missão tem o trabalho dos dois');
    assert.ok(!fs.existsSync(path.join(repo, 'a.txt')) && !fs.existsSync(path.join(repo, 'b.txt')), 'tua pasta fica intacta');
    assert.equal(g('rev-parse', '--abbrev-ref', 'HEAD'), 'main');
    assert.equal(g('status', '--porcelain'), '');
    const log = g('log', '--format=%s', fim.branch);
    assert.match(log, /missão: junta "Agente 1: A"/);
    assert.match(log, /missão: junta "Agente 2: B"/);
    assert.match(log, /missão: cria a e b \(Agente 1: A\)/);
  } finally {
    fs.rmSync(bin, { force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('time: testes falhando, uma correção, e o juiz não aprova', async () => {
  const { repo, projectId } = projetoGit();
  const bin = claudeFalso('case "$t" in *"agente 1 de"*) echo a > a.txt;; *"agente 2 de"*) echo b > b.txt;; *) echo tentou > correcao.txt;; esac');
  definirExecutores({ texto: planoReal });
  try {
    const m = criarMissao({ tipo: 'time', objetivo: 'x', projectId, comando: 'test -f nunca-existe.txt' });
    aprovarMissao(m.id);
    await esperarFila();
    const fim = missao(m.id);
    assert.equal(fim.status, 'falhou');
    assert.match(fim.erro, /juiz não aprovou/);
    const juiz = fim.passos[fim.passos.length - 1];
    assert.match(juiz.saida, /Pedindo uma correção/);
    assert.match(juiz.saida, /NÃO APROVADO: testes falhando/);
    assert.ok(fs.existsSync(path.join(fim.pasta, 'correcao.txt')), 'a correção foi tentada na branch da missão');
  } finally {
    fs.rmSync(bin, { force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('time: dois agentes no mesmo arquivo dão conflito e o juiz para', async () => {
  const { repo, projectId } = projetoGit();
  const bin = claudeFalso('case "$t" in *"agente 1 de"*) echo um > base.txt;; *) echo dois > base.txt;; esac');
  definirExecutores({ texto: planoReal });
  try {
    const m = criarMissao({ tipo: 'time', objetivo: 'x', projectId, comando: null });
    assert.equal(m.comando, null);
    aprovarMissao(m.id);
    await esperarFila();
    const fim = missao(m.id);
    assert.equal(fim.status, 'falhou');
    assert.match(fim.passos[fim.passos.length - 1].saida, /CONFLITO ao juntar/);
  } finally {
    fs.rmSync(bin, { force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
