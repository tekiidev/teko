import { test } from 'node:test';
import assert from 'node:assert/strict';
import { regra, perguntaRapida } from '../src/tarefa.ts';
import { runTurn } from '../src/chat.ts';
import { db } from '../src/db.ts';
import { sobDemanda, toolDefs, toolsForModel } from '../src/tools/index.ts';

test('roteamento reconhece intenção e preserva contexto de pedidos dependentes', () => {
  assert.equal(regra('Revisar o diff da implementação'), 'review');
  assert.equal(regra('Corrigir o erro'), 'bug');
  assert.equal(regra('Escreva o README'), 'docs');
  assert.equal(regra('Implemente uma função'), 'code');
  assert.equal(regra('Vamos organizar tudo'), null);
  assert.equal(perguntaRapida('Teko, rapidinho, qual é a capital?', false), 'qual é a capital?');
  assert.equal(perguntaRapida('O que é uma fila?', true), 'O que é uma fila?');
  assert.equal(perguntaRapida('Como faço isso agora?', true), null);
  assert.equal(perguntaRapida('Como funciona esse projeto?', true), null);
  assert.equal(perguntaRapida('Qual a diferença?', false), null);
});

test('catálogo adia ações, preserva leitura e não amplia permissões', () => {
  const todas = toolDefs();
  const atual = sobDemanda(todas);
  assert.ok(atual.some((t) => t.name === 'grep'));
  assert.ok(atual.some((t) => t.name === 'load_tools' && t.description.includes('write_file')));
  assert.ok(!atual.some((t) => t.name === 'write_file'));
  const proxima = sobDemanda(todas, new Set(['write_file']));
  assert.ok(proxima.some((t) => t.name === 'write_file' && t.parameters.properties.content));
  const local = sobDemanda(toolsForModel(todas, ['offline']), new Set(['run_command']));
  assert.ok(!local.some((t) => t.name === 'run_command'));
});

test('pergunta rápida não manda ferramentas ou histórico longo e contabiliza economia', async () => {
  const requests = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (_, opts) => {
    requests.push(JSON.parse(String(opts.body)));
    return new Response('data: {"choices":[{"delta":{"content":"pronto"}}]}\n\ndata: [DONE]\n\n');
  };
  try {
    const opts = { modelId: 'ollama/qwen3:8b', noCache: true, profileId: 'code' };
    const msgs = await Array.fromAsync(runTurn({ ...opts, text: 'conteúdo antigo '.repeat(50) }));
    const sessionId = msgs[0].sessionId;
    await Array.fromAsync(runTurn({ ...opts, sessionId, text: '/rapido o que é uma lista?' }));
    assert.equal(requests.length, 2);
    assert.equal(requests[1].tools, undefined);
    assert.doesNotMatch(JSON.stringify(requests[1]), /antigo|rapido/);
    const row = db
      .prepare("SELECT saved_tokens FROM usage_events WHERE session_id=? AND kind='quick'")
      .get(sessionId);
    assert.ok(row.saved_tokens > 100);
  } finally {
    globalThis.fetch = original;
  }
});
