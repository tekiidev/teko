import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.OPENAI_API_KEY = 'sk-teste';
const { db, newId, nowIso, listModels } = await import('../src/db.ts');
const { definirModo } = await import('../src/permissao.ts');
const { runChat } = await import('../src/router.ts');
const { toolDefs } = await import('../src/tools/index.ts');
const { resolveApproval } = await import('../src/approvals.ts');
const { previaCheckpoint, ultimoCheckpoint } = await import('../src/checkpoint.ts');

/** Resposta da API em SSE: primeiro pede ferramentas, depois responde em texto. */
function sse(chunks) {
  return chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
}
function pedeFerramentas(calls) {
  return sse([
    { choices: [{ delta: { tool_calls: calls.map((c, i) => ({ index: i, id: `call_${i}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } })) } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } },
  ]);
}
const texto = sse([{ choices: [{ delta: { content: 'pronto' } }] }, { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } }]);

function repo() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teko-router-perm-')));
  for (const a of [['init', '-q'], ['config', 'user.email', 't@t'], ['config', 'user.name', 't']]) execFileSync('git', a, { cwd: root });
  fs.writeFileSync(path.join(root, 'README.md'), '# teste\n');
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: root });
  return root;
}

async function rodar({ root, projectId, respostas, confirmarFisicamente = false, aprovar = () => false }) {
  const fila = [pedeFerramentas([{name:'load_tools',args:{names:['write_file','run_command']}}]),...respostas];
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(fila.shift() || texto, { status: 200 })) as typeof fetch;
  const eventos = [];
  try {
    const modelo = listModels().find((m) => m.provider_id === 'openai');
    for await (const e of runChat({
      profileId: 'code', modelId: modelo.id, projectPath: root, projectId, sessionId: `s-${projectId}`,
      confirmarFisicamente, system: 's', messages: [{ role: 'user', content: 'faz' }], tools: toolDefs(),
    })) {
      eventos.push(e);
      if (e.type === 'tool_call' && e.requiresApproval) resolveApproval(e.id, aprovar(e));
    }
  } finally {
    globalThis.fetch = original;
  }
  return eventos;
}

function projeto(root) {
  const id = newId('prj');
  db.prepare('INSERT INTO projects (id, name, slug, path, created_at) VALUES (?, ?, ?, ?, ?)').run(id, id, id, root, nowIso());
  return id;
}

test('modo total: escreve e roda sem perguntar, com checkpoint antes; push ainda pergunta', async () => {
  const root = repo();
  const id = projeto(root);
  definirModo(id, 'total', { confirmado: true });
  const eventos = await rodar({
    root, projectId: id,
    respostas: [pedeFerramentas([
      { name: 'write_file', args: { path: 'ola.txt', content: 'oi teko' } },
      { name: 'run_command', args: { command: 'git status --short' } },
      { name: 'run_command', args: { command: 'git push origin main' } },
    ])],
  });
  const chamadas = eventos.filter((e) => e.type === 'tool_call');
  assert.deepEqual(chamadas.map((e) => [e.name, e.requiresApproval]), [['write_file', false], ['run_command', false], ['run_command', true]]);
  assert.equal(eventos.filter((e) => e.type === 'checkpoint').length, 1);
  assert.equal(eventos.find((e) => e.type === 'checkpoint').ok, true);
  assert.equal(fs.readFileSync(path.join(root, 'ola.txt'), 'utf8'), 'oi teko');
  assert.deepEqual(previaCheckpoint(ultimoCheckpoint({ root, sessionId: `s-${id}` })), ['apagar ola.txt']);
  definirModo(id, 'perguntar');
});

test('modo perguntar: nada roda sem aprovação e não há checkpoint', async () => {
  const root = repo();
  const id = projeto(root);
  const eventos = await rodar({
    root, projectId: id,
    respostas: [pedeFerramentas([{ name: 'write_file', args: { path: 'x.txt', content: 'x' } }])],
  });
  assert.equal(eventos.find((e) => e.type === 'tool_call').requiresApproval, true);
  assert.equal(eventos.some((e) => e.type === 'checkpoint'), false);
  assert.equal(fs.existsSync(path.join(root, 'x.txt')), false);
});

test('voz duvidosa exige confirmação física mesmo no Total', async () => {
  const root = repo();
  const id = projeto(root);
  definirModo(id,'total',{confirmado:true});
  const eventos = await rodar({root,projectId:id,confirmarFisicamente:true,
    respostas:[pedeFerramentas([{name:'write_file',args:{path:'negado.txt',content:'x'}}])]});
  const chamada = eventos.find(e=>e.type==='tool_call');
  assert.equal(chamada.fisica,true);
  assert.equal(chamada.requiresApproval,true);
  assert.equal(fs.existsSync(path.join(root,'negado.txt')),false);
  definirModo(id,'perguntar');
});
