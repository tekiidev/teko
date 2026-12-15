import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { criarChamada, pcm24 } from '../src/providers/realtime.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';

const dir = mkdtempSync(join(tmpdir(), 'teko-teste-locutor-'));
process.env.ORQ_DATA_DIR = dir;
const { decidir, cadastrar, configurarLocutor, modoLocutor } = await import('../src/locutor.ts');
after(() => rmSync(dir, { recursive:true, force:true }));

test('locutor compara pelo melhor, limita adaptação e expira temporárias', () => {
  const pessoa = {
    nome: 'Teste',
    base: [
      [1, 0],
      [-1, 0],
    ],
    recentes: [],
    temporario: { ate: 50, amostras: [[0, 1]] },
  };
  for (let i = 0; i < 15; i++) decidir([pessoa], [1, 0]);
  assert.equal(pessoa.recentes.length, 8);
  assert.equal(decidir([pessoa], [0, 1], 0.35, 0.55, 49).faixa, 'dono');
  assert.equal(decidir([pessoa], [0, 1], 0.35, 0.55, 50).faixa, 'outra');
  assert.equal(decidir([pessoa], [0.4, 0.916]).faixa, 'duvida');
  assert.equal(decidir([pessoa], [0.65, 0.76]).aprender, false);
  assert.equal(decidir([pessoa], [NaN, 0]).faixa, 'outra');
  assert.throws(() => configurarLocutor('todas'));
  cadastrar('Teste', [
    [1, 0],
    [-1, 0],
    [1, 0],
  ]);
  configurarLocutor('todas');
  configurarLocutor('apagar');
  assert.equal(modoLocutor(), 'off');
  assert.throws(() => configurarLocutor('risco'));
});

test('chamada não conecta antes de ativar e não manda áudio de vigia', async () => {
  const sent = [];
  let abriu = false;
  const socket = Object.assign(new EventEmitter(), {
    readyState: 1,
    send: (s) => sent.push(JSON.parse(s)),
    close: () => {
      socket.readyState = 3;
    },
  });
  const chamada = criarChamada(null, {}, () => {
    abriu = true;
    return socket as any;
  });
  assert.equal(abriu, false);
  const ctrl = new AbortController();
  const audio = [];
  const args = {
    apiKey: 'teste',
    system: 'pt',
    messages: [{ role: 'user', content: 'pergunta' }],
    tools: [],
    signal: ctrl.signal,
    onAudio: (d) => audio.push(d),
    onDelta: () => {},
  };
  const response = chamada.adapter(args);
  socket.emit('open');
  assert.ok(!sent.some((e) => e.type.startsWith('input_audio')));
  socket.emit('message', JSON.stringify({ type: 'response.output_audio.delta', delta: 'pcm' }));
  socket.emit(
    'message',
    JSON.stringify({
      type: 'response.done',
      response: {
        status: 'completed',
        output: [{ type: 'function_call', name: 'read_file', arguments: '{}', call_id: 'abc' }],
      },
    }),
  );
  assert.equal(((await response) as any).toolCalls[0].id, 'abc');
  assert.deepEqual(audio, ['pcm']);
  const next = chamada.adapter({ ...args, messages: [{ role: 'tool', toolCallId: 'abc', content: 'ok' }] });
  assert.ok(sent.some((e) => e.item?.call_id === 'abc'));
  ctrl.abort();
  await assert.rejects(next, /cancelada/);
  assert.equal(socket.readyState, 3);
  assert.throws(() => pcm24(Buffer.alloc(100)));
});

test('chamada com voz clonada: pede texto e não pede voz do provedor', async () => {
  const sent = [];
  const socket = Object.assign(new EventEmitter(), {
    readyState: 1,
    send: (s) => sent.push(JSON.parse(s)),
    close: () => {
      socket.readyState = 3;
    },
  });
  const chamada = criarChamada(null, { texto: true }, () => socket as any);
  const texto = [];
  const audio = [];
  const response = chamada.adapter({
    apiKey: 'teste',
    system: 'pt',
    messages: [{ role: 'user', content: 'pergunta' }],
    tools: [],
    signal: new AbortController().signal,
    onAudio: (d) => audio.push(d),
    onDelta: (d) => texto.push(d),
  });
  socket.emit('open');
  const sessao = sent.find((e) => e.type === 'session.update').session;
  assert.deepEqual(sessao.output_modalities, ['text']);
  assert.equal(sessao.audio.output, undefined);
  socket.emit('message', JSON.stringify({ type: 'response.output_text.delta', delta: 'Oi, ' }));
  socket.emit('message', JSON.stringify({ type: 'response.output_text.delta', delta: 'tudo certo.' }));
  socket.emit('message', JSON.stringify({ type: 'response.done', response: { status: 'completed', output: [] } }));
  await response;
  assert.equal(texto.join(''), 'Oi, tudo certo.');
  assert.deepEqual(audio, []);
  chamada.close();
});
