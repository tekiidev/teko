import { test } from 'node:test';
import assert from 'node:assert/strict';
import { centroDaTela } from './posicao.js';

const tela = { tela_x: 0, tela_y: 0, tela_largura: 1512, tela_altura: 982 };

test('abre no meio da tela, com o desenho (44% da janela) no centro', () => {
  const g = centroDaTela(tela, 460, 520);
  assert.equal(g.x, (1512 - 460) / 2);
  assert.equal(g.y + 520 * 0.44, 982 / 2);
  assert.deepEqual([g.largura, g.altura], [460, 520]);
});

test('mantém o tamanho guardado e centraliza mesmo assim', () => {
  const g = centroDaTela(tela, 700, 780);
  assert.equal(g.x + 700 / 2, 1512 / 2);
  assert.deepEqual([g.largura, g.altura], [700, 780]);
});

test('tela secundária (posição diferente de zero)', () => {
  const g = centroDaTela({ tela_x: 1512, tela_y: -200, tela_largura: 1920, tela_altura: 1080 }, 460, 520);
  assert.equal(g.x, 1512 + (1920 - 460) / 2);
  assert.equal(g.y + 520 * 0.44, -200 + 540);
});

test('janela maior que a tela não passa da borda', () => {
  const g = centroDaTela({ tela_x: 0, tela_y: 0, tela_largura: 800, tela_altura: 600 }, 900, 900);
  assert.deepEqual(g, { x: 0, y: 0, largura: 800, altura: 600 });
});
