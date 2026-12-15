import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { db, newId, nowIso } from '../src/db.ts';
import {
  PLAYBOOKS, aprovarMissao, cancelarMissao, criarMissao, definicao, definirExecutores, esperarFila,
  iniciarMissoes, listarMissoes, missao, montarPrompt, playbook, prepararWorktree, resumoMissao, retomarMissao,
} from '../src/missoes.ts';

// Executor falso: cada chamada responde com um provedor da lista, pulando os que devem ser evitados.
function falso({ provedores = ['openai', 'google', 'deepseek'], custo = 0.1, falharEm = -1 } = {}) {
  const chamadas: any[] = [];
  definirExecutores({
    async texto(a) {
      chamadas.push(a);
      if (chamadas.length - 1 === falharEm) throw new Error('modelo caiu');
      const p = provedores.find((x) => !a.evitar.includes(x)) || provedores[0];
      return { texto: `saída ${chamadas.length} de ${p}`, modelId: `${p}/m`, providerId: p, label: p, custo, mesmaEmpresa: a.evitar.includes(p) };
    },
  });
  return chamadas;
}

afterEach(() => definirExecutores(null));

test('todo playbook tem passos e quem critica olha pra trás', () => {
  for (const pb of PLAYBOOKS) {
    assert.ok(pb.passos.length >= 2, pb.tipo);
    pb.passos.forEach((p, i) => (p.diferenteDe || []).forEach((d) => assert.ok(d < i, `${pb.tipo}: passo ${i} depende de ${d}`)));
  }
  assert.deepEqual(PLAYBOOKS.map((p) => p.tipo), ['codigo', 'time', 'negocios', 'brainstorm', 'hackathon', 'ideathon', 'maratona']);
});

test('missão nasce parada esperando aprovação', async () => {
  const chamadas = falso();
  const m = criarMissao({ tipo: 'brainstorm', objetivo: 'ideias de app pra estudante de computação' });
  assert.equal(m.status, 'proposta');
  assert.equal(m.passos.length, 4);
  assert.equal(m.teto_usd, playbook('brainstorm').tetoUsd);
  await esperarFila();
  assert.equal(chamadas.length, 0, 'nada roda sem aprovação');
  assert.equal(missao(m.id).status, 'proposta');
});

test('brainstorm aprovado roda tudo, com outra empresa criticando', async () => {
  const chamadas = falso();
  const m = criarMissao({ tipo: 'brainstorm', objetivo: 'nome pro produto', tetoUsd: 5 });
  aprovarMissao(m.id);
  await esperarFila();
  const fim = missao(m.id);
  assert.equal(fim.status, 'pronta');
  assert.equal(chamadas.length, 4);
  // Ideias B evita quem fez as A; a crítica evita os dois.
  assert.deepEqual(chamadas[1].evitar, ['openai']);
  assert.deepEqual(chamadas[2].evitar.sort(), ['google', 'openai']);
  assert.equal(fim.passos[2].provider_id, 'deepseek');
  assert.ok(fim.passos.every((p) => p.status === 'ok'));
  assert.equal(Number(fim.custo.toFixed(2)), 0.4);
  assert.match(fim.relatorio, /saída 4/);
  // O prompt leva o objetivo e as saídas anteriores.
  assert.match(chamadas[3].prompt, /MISSÃO \(Brainstorm\): nome pro produto/);
  assert.match(chamadas[3].prompt, /PASSO 3: Crítica cruzada/);
});

test('sem outra empresa, segue e avisa no passo', async () => {
  falso({ provedores: ['openai'] });
  const m = criarMissao({ tipo: 'negocios', objetivo: 'lanchonete delivery' });
  aprovarMissao(m.id);
  await esperarFila();
  const fim = missao(m.id);
  assert.equal(fim.status, 'pronta');
  assert.match(fim.passos[1].aviso, /mesma empresa/);
});

test('para no teto de custo', async () => {
  falso({ custo: 0.6 });
  const m = criarMissao({ tipo: 'brainstorm', objetivo: 'x', tetoUsd: 1 });
  aprovarMissao(m.id);
  await esperarFila();
  const fim = missao(m.id);
  assert.equal(fim.status, 'falhou');
  assert.match(fim.erro, /teto de custo/);
  assert.equal(fim.passos.filter((p) => p.status === 'ok').length, 2);
});

test('erro num passo para a missão; retomar não refaz o que ficou pronto', async () => {
  let chamadas = falso({ falharEm: 1 });
  const m = criarMissao({ tipo: 'negocios', objetivo: 'x' });
  aprovarMissao(m.id);
  await esperarFila();
  assert.equal(missao(m.id).status, 'falhou');
  assert.equal(missao(m.id).passos[1].status, 'erro');
  chamadas = falso();
  retomarMissao(m.id);
  await esperarFila();
  const fim = missao(m.id);
  assert.equal(fim.status, 'pronta');
  assert.equal(chamadas.length, 2, 'só os passos 2 e 3 rodam de novo');
});

test('cancelar para no meio e pula o resto', async () => {
  let liberar;
  const trava = new Promise((r) => { liberar = r; });
  definirExecutores({
    async texto() {
      await trava;
      return { texto: 'ok', modelId: 'openai/m', providerId: 'openai', label: 'x', custo: 0 };
    },
  });
  const m = criarMissao({ tipo: 'negocios', objetivo: 'x' });
  aprovarMissao(m.id);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(missao(m.id).status, 'rodando');
  cancelarMissao(m.id);
  liberar();
  await esperarFila();
  const fim = missao(m.id);
  assert.equal(fim.status, 'cancelada');
  assert.ok(fim.passos.every((p) => p.status === 'pulado'));
});

test('ao subir, missão que estava rodando vira interrompida', () => {
  const m = criarMissao({ tipo: 'negocios', objetivo: 'x' });
  db.prepare("UPDATE missions SET status = 'rodando' WHERE id = ?").run(m.id);
  db.prepare("UPDATE mission_steps SET status = 'rodando' WHERE mission_id = ? AND ordem = 0").run(m.id);
  iniciarMissoes();
  const fim = missao(m.id);
  assert.equal(fim.status, 'interrompida');
  assert.equal(fim.passos[0].status, 'erro');
  assert.match(resumoMissao(fim), /interrompida/);
});

test('validações: tipo, objetivo, código sem projeto, aprovar duas vezes', async () => {
  assert.throws(() => criarMissao({ tipo: 'xyz', objetivo: 'a' }), /tipo de missão desconhecido/);
  assert.throws(() => criarMissao({ tipo: 'brainstorm', objetivo: '  ' }), /objetivo/);
  assert.throws(() => criarMissao({ tipo: 'codigo', objetivo: 'a' }), /projeto com pasta local/);
  falso();
  const m = criarMissao({ tipo: 'brainstorm', objetivo: 'a', tetoUsd: 9999 });
  assert.equal(m.teto_usd, 50, 'teto tem limite');
  aprovarMissao(m.id);
  assert.throws(() => aprovarMissao(m.id), /não dá pra aprovar/);
  assert.ok(listarMissoes().some((x) => x.id === m.id));
  // Espera acabar com o executor falso: senão a missão segue com o de verdade depois do teste.
  await esperarFila();
});

test('montarPrompt corta saída anterior gigante', () => {
  const pb = playbook('negocios');
  const passo = definicao({ ordem: 1, papel: 'criticar', titulo: 'Advogado do diabo' }, pb);
  assert.match(passo.pede, /investidor cético/, 'passo antigo sem pede salvo vem do playbook');
  const { prompt, system } = montarPrompt({ objetivo: 'o', pronto: 'p' }, pb, passo, [{ ordem: 0, titulo: 'Análise', label: 'GPT', saida: 'a'.repeat(20000) }]);
  assert.match(prompt, /\[cortado\]/);
  assert.match(prompt, /PRONTO QUANDO: p/);
  assert.match(system, /criticar/);
});

test('missão de código trabalha num worktree e branch próprios, sem tocar na pasta do usuário', async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'teko-msn-'));
  const g = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8' }).trim();
  g('init', '-q');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'oi\n');
  g('add', '.');
  g('commit', '-qm', 'inicio');
  const projectId = newId('prj');
  db.prepare('INSERT INTO projects (id, name, slug, path, created_at) VALUES (?, ?, ?, ?, ?)').run(projectId, 'msn', `msn-${projectId}`, repo, nowIso());

  // Claude Code falso: cria um arquivo onde rodar (deve ser o worktree).
  const bin = path.join(os.tmpdir(), `claude-msn-${Date.now()}`);
  fs.writeFileSync(bin, `#!/bin/sh\necho feito > novo.txt\necho '{"type":"result","is_error":false,"result":"Criei novo.txt.","total_cost_usd":0.05,"num_turns":2}'\n`, { mode: 0o755 });
  process.env.CLAUDE_BIN = bin;
  process.env.TEKO_AGENT_REVIEW = '0';
  falso();
  try {
    const m = criarMissao({ tipo: 'codigo', objetivo: 'cria novo.txt', projectId });
    aprovarMissao(m.id);
    await esperarFila();
    const fim = missao(m.id);
    assert.equal(fim.status, 'pronta', fim.erro || '');
    assert.match(fim.branch, /^teko\/missao-/);
    assert.ok(fs.existsSync(path.join(fim.pasta, 'novo.txt')));
    assert.ok(!fs.existsSync(path.join(repo, 'novo.txt')), 'a pasta do usuário fica intacta');
    assert.equal(g('status', '--porcelain'), '');
    assert.equal(g('log', '-1', '--format=%s', fim.branch), `missão: ${fim.titulo}`);
    assert.match(fim.relatorio, /Nada foi enviado nem mergeado/);
    // Reaproveita o mesmo worktree se retomar.
    assert.deepEqual(await prepararWorktree(fim, repo), { branch: fim.branch, pasta: fim.pasta });
  } finally {
    delete process.env.CLAUDE_BIN;
    delete process.env.TEKO_AGENT_REVIEW;
    fs.rmSync(bin, { force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
