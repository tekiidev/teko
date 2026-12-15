import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db, newId, nowIso } from '../src/db.ts';
import { ConfirmacaoNecessaria, definirModo, desligarTotal, modoDoProjeto, precisaAprovar, projetosEmTotal, publica } from '../src/permissao.ts';

const id = newId('prj');
db.prepare('INSERT INTO projects (id, name, slug, created_at) VALUES (?, ?, ?, ?)').run(id, 'Permissão', `perm-${id}`, nowIso());

const escrita = { name: 'write_file', requiresApproval: true };
const edicao = { name: 'edit_file', requiresApproval: true };
const comando = { name: 'run_command', requiresApproval: true };
const leitura = { name: 'read_file', requiresApproval: false };
const desfazer = { name: 'undo_changes', requiresApproval: true };

test('padrão é perguntar, e sem projeto também', () => {
  assert.equal(modoDoProjeto(id), 'perguntar');
  assert.equal(modoDoProjeto(null), 'perguntar');
  assert.equal(precisaAprovar(escrita, {}, 'perguntar'), true);
  assert.equal(precisaAprovar(leitura, {}, 'perguntar'), false);
});

test('automático: edita sem perguntar, comando ainda pergunta', () => {
  assert.equal(definirModo(id, 'automatico'), 'automatico');
  assert.equal(modoDoProjeto(id), 'automatico');
  assert.equal(precisaAprovar(escrita, {}, 'automatico'), false);
  assert.equal(precisaAprovar(edicao, {}, 'automatico'), false);
  assert.equal(precisaAprovar(comando, { command: 'npm test' }, 'automatico'), true);
});

test('total só liga confirmado e não é salvo no banco', () => {
  assert.throws(() => definirModo(id, 'total'), ConfirmacaoNecessaria);
  definirModo(id, 'total', { confirmado: true });
  assert.equal(modoDoProjeto(id), 'total');
  assert.deepEqual(projetosEmTotal(), [id]);
  // No banco fica o modo de antes: fechou o Teko, volta pra ele.
  assert.equal(db.prepare('SELECT permissao FROM projects WHERE id = ?').get(id).permissao, 'automatico');
  assert.equal(precisaAprovar(comando, { command: 'npm test' }, 'total'), false);
});

test('publicar e desfazer pedem aprovação em qualquer modo', () => {
  for (const cmd of ['git push origin main', 'npm publish', 'gh pr merge 3', 'vercel deploy --prod']) {
    assert.equal(publica(cmd), true, cmd);
    assert.equal(precisaAprovar(comando, { command: cmd }, 'total'), true, cmd);
  }
  assert.equal(publica('git status && git commit -m x'), false);
  assert.equal(precisaAprovar(desfazer, {}, 'total'), true);
});

test('voltar pra perguntar desliga o total', () => {
  definirModo(id, 'perguntar');
  assert.equal(modoDoProjeto(id), 'perguntar');
  assert.deepEqual(projetosEmTotal(), []);
  assert.throws(() => definirModo(id, 'tudo' as any), /modo inválido/);
});

test('desligar o total volta pro modo salvo', () => {
  definirModo(id, 'automatico');
  definirModo(id, 'total', { confirmado: true });
  assert.deepEqual(desligarTotal(), [id]);
  assert.equal(modoDoProjeto(id), 'automatico');
  assert.deepEqual(projetosEmTotal(), []);
  assert.deepEqual(desligarTotal(), []);
});

test('abrir aplicativo pergunta em qualquer modo, até no total', () => {
  const abrir = { name: 'open_app', requiresApproval: true };
  for (const modo of ['perguntar', 'automatico', 'total'] as const) {
    assert.equal(precisaAprovar(abrir, { name: 'Visual Studio Code' }, modo), true);
  }
});

test('missão pergunta em qualquer modo, até no total', () => {
  const missao = { name: 'start_mission', requiresApproval: true };
  for (const modo of ['perguntar', 'automatico', 'total'] as const) assert.equal(precisaAprovar(missao, {}, modo), true);
});
