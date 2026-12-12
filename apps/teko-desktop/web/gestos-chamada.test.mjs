import { test } from 'node:test';
import assert from 'node:assert/strict';
import { criarDetectorGestos, detectorInterrupcao } from './gestos-chamada.js';

function mao(x, horizontal = false) {
  const pontos = Array.from({ length: 21 }, () => ({ x, y: 0.5 }));
  pontos[0] = horizontal ? { x: x - 0.1, y: 0.5 } : { x, y: 0.6 };
  for (const i of [8, 12, 16, 20]) pontos[i] = horizontal ? { x: x + 0.1, y: 0.5 } : { x, y: 0.4 };
  return pontos;
}
const t = [mao(0.4), mao(0.55, true)];
const juntas = [mao(0.4), mao(0.49)];
const afastadas = [mao(0.2), mao(0.7)];

test('T firme chama uma vez, abrir os braços sem falar abre o mapa', () => {
  const detectar = criarDetectorGestos();
  assert.equal(detectar(t, 0).acao, null);
  assert.equal(detectar(t, 300).acao, null);
  assert.equal(detectar(t, 360).acao, 'chamar');
  assert.equal(detectar(t, 600).acao, null);
  assert.equal(detectar(afastadas, 750).acao, 'mapa');
});

test('T breve ou interrompido não chama, e falar bloqueia a abertura do mapa', () => {
  const detectar = criarDetectorGestos();
  detectar(t, 0);
  detectar([], 120);
  assert.equal(detectar(t, 450).acao, null);
  assert.equal(detectar(t, 850).acao, 'chamar');
  assert.equal(detectar(afastadas, 900, { podeAbrirMapa: false }).acao, null);
  assert.equal(detectar(juntas, 1150).acao, 'parar');
});

test('palmas fecham a chamada durante a janela do T, mesmo perdendo uma mão', () => {
  const detectar = criarDetectorGestos();
  detectar(t, 0);
  detectar(t, 400);
  assert.equal(detectar(juntas, 550).acao, null);
  assert.equal(detectar(juntas, 800).acao, null);
  assert.equal(detectar([juntas[0]], 1080).acao, 'parar');
  assert.equal(detectar(juntas, 1200).acao, null);
});

test('palmas sobrepostas não confirmam uma ação por engano', () => {
  const detectar = criarDetectorGestos();
  const aprovacao = { aprovacao: true };
  const pinca = mao(0.42);
  pinca[4] = pinca[8];
  assert.equal(detectar([pinca, juntas[1]], 1500, aprovacao).acao, null);
  assert.equal(detectar([pinca], 1750, aprovacao).acao, null);
  assert.equal(detectar([pinca], 2200, aprovacao).acao, 'confirmar');
});

test('interrupção descarta um pico isolado e preserva o início da nova fala', () => {
  const detectar = detectorInterrupcao();
  for (const v of [0.09, 0.01, 0.02]) assert.equal(detectar('ruído', v, 0.004), null);
  assert.equal(detectar('a', 0.05, 0.004), null);
  assert.equal(detectar('b', 0.05, 0.004), null);
  assert.deepEqual(detectar('c', 0.05, 0.004), ['a', 'b', 'c']);
  assert.equal(detectar('d', 0.06, 0.02), null);
});
