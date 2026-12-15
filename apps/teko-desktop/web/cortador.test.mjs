import { test } from 'node:test';
import assert from 'node:assert/strict';
import { criarCortador } from './cortador.js';

function cortar(pedacos) {
  const c = criarCortador();
  const frases = [];
  for (const p of pedacos) frases.push(...c.adicionar(p));
  const resto = c.terminar();
  if (resto) frases.push(resto);
  return frases;
}

test('solta a primeira frase assim que ela termina', () => {
  const c = criarCortador();
  assert.deepEqual(c.adicionar('Tudo certo'), []);
  assert.deepEqual(c.adicionar('. Agora'), ['Tudo certo.']);
});

test('pedaços pequenos dão as mesmas frases do texto inteiro', () => {
  const texto = 'Feito. Abri o arquivo e corrigi o teste que falhava. Rodei de novo e passou tudo.';
  const inteiro = cortar([texto]);
  const picado = cortar(texto.match(/.{1,3}/gs));
  assert.deepEqual(picado, inteiro);
  assert.deepEqual(inteiro, ['Feito.', 'Abri o arquivo e corrigi o teste que falhava.', 'Rodei de novo e passou tudo.']);
});

test('número com ponto não corta a frase', () => {
  assert.deepEqual(cortar(['Custou US$ 3.5 hoje. ', 'Tá dentro do teto de hoje.']), ['Custou US$ 3.5 hoje.', 'Tá dentro do teto de hoje.']);
});

test('frases curtas depois da primeira se juntam', () => {
  assert.deepEqual(cortar(['Pronto. Ok. Sim. Agora vai.']), ['Pronto.', 'Ok. Sim. Agora vai.']);
});

test('primeira frase longa sem ponto corta na vírgula pra começar logo', () => {
  const c = criarCortador();
  const saida = c.adicionar('Olhei o projeto inteiro, e o problema está na rota de permissão que');
  assert.deepEqual(saida, ['Olhei o projeto inteiro,']);
  assert.equal(c.terminar(), 'e o problema está na rota de permissão que');
});

test('sem pontuação nenhuma, tudo sai no fim', () => {
  assert.deepEqual(cortar(['oi ', 'tudo bem']), ['oi tudo bem']);
});
