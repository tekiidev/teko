import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db.ts';
import {
  AMOSTRA_MINIMA, areaDe, areaPrincipal, arquivosDoDiff, escolherAutor, lerNotas, ordenarRevisores, placar,
  registrar, registrarRevisao, registrarTestes, textoPlacar,
} from '../src/placar.ts';
import { aprovarMissao, criarMissao, definirExecutores, esperarFila, missao } from '../src/missoes.ts';

beforeEach(() => db.exec('DELETE FROM placar'));
afterEach(() => definirExecutores(null));

const revisao = (problemas: any[]) => ({ aprovado: !problemas.some((p) => p.gravidade === 'alta'), resumo: '', problemas });

test('área do código pelo caminho', () => {
  assert.equal(areaDe('packages/ai/src/router.ts'), 'packages/ai');
  assert.equal(areaDe('apps/teko/public/app.js'), 'apps/teko');
  assert.equal(areaDe('src/main.rs'), 'src');
  assert.equal(areaDe('./README.md'), 'raiz');
  assert.equal(areaPrincipal(['src/a.ts', 'src/b.ts', 'test/c.ts']), 'src');
  assert.equal(areaPrincipal([]), null);
  const diff = 'diff --git a/x b/x\n+++ b/packages/ai/src/x.ts\n@@\n+++ b/novo.md (novo)\n';
  assert.deepEqual(arquivosDoDiff(diff), ['packages/ai/src/x.ts', 'novo.md']);
});

test('notas do crítico: lê a última linha NOTAS e ignora fora de 0 a 10', () => {
  assert.deepEqual(lerNotas('bla\nNOTAS: passo 1 = 7; passo 2 = 5,5'), { 1: 7, 2: 5.5 });
  assert.deepEqual(lerNotas('Notas: Passo 3: 9 / passo 4 = 11'), { 3: 9 });
  assert.deepEqual(lerNotas('sem nota nenhuma'), {});
});

test('revisão vira linha do autor e do revisor, com gravidade e área', () => {
  registrarRevisao({
    autor: 'anthropic/claude-code', revisor: 'openai/gpt-5.5', tipo: 'agente', custo: 0.02,
    review: revisao([{ arquivo: 'packages/ai/src/a.ts', problema: 'x', gravidade: 'alta' }, { arquivo: 'packages/ai/src/b.ts', problema: 'y', gravidade: 'media' }]),
  });
  registrarRevisao({ autor: 'anthropic/claude-code', revisor: 'openai/gpt-5.5', tipo: 'agente', custo: 0.02, review: revisao([]), diff: '+++ b/apps/teko/x.js\n' });
  // Resposta fora do formato: só conta contra o revisor.
  registrarRevisao({ autor: 'anthropic/claude-code', revisor: 'google/gemini', tipo: 'agente', custo: 0.01, review: null });
  registrarTestes({ autor: 'anthropic/claude-code', tipo: 'time', ok: false });

  const p = placar();
  const agente = p.autores.find((a) => a.tipo === 'agente');
  assert.equal(agente.revisoes, 2);
  assert.equal(agente.aprovacao, 50);
  assert.equal(agente.graves, 1);
  assert.equal(agente.medios, 1);
  assert.deepEqual(agente.areas, ['packages/ai']);
  const time = p.autores.find((a) => a.tipo === 'time');
  assert.equal(time.testes, 1);
  assert.equal(time.testesOk, 0);
  const gpt = p.revisores.find((r) => r.modelId === 'openai/gpt-5.5');
  assert.equal(gpt.revisoes, 2);
  assert.equal(gpt.validas, 100);
  assert.equal(gpt.achados, 1);
  assert.equal(p.revisores.find((r) => r.modelId === 'google/gemini').validas, 0);
  assert.match(textoPlacar(), /anthropic\/claude-code em agente · 50% aprovado/);
});

test('revisores: sem amostra mínima a fila não muda; com amostra, troca só entre quem tem dado', () => {
  const fila = ['a/1', 'b/2', 'c/3', 'd/4'];
  assert.deepEqual(ordenarRevisores(fila), fila);
  for (let i = 0; i < AMOSTRA_MINIMA; i += 1) {
    // b responde fora do formato; d responde e acha problema.
    registrarRevisao({ autor: 'x', revisor: 'b/2', tipo: 'agente', review: null, custo: 0.01 });
    registrarRevisao({ autor: 'x', revisor: 'd/4', tipo: 'agente', review: revisao([{ arquivo: 'a', problema: 'p', gravidade: 'media' }]), custo: 0.01 });
  }
  registrarRevisao({ autor: 'x', revisor: 'c/3', tipo: 'agente', review: revisao([]), custo: 0 });
  assert.deepEqual(ordenarRevisores(fila), ['a/1', 'd/4', 'c/3', 'b/2']);
});

test('autor: só troca o primeiro com notas suficientes e meio ponto de vantagem', () => {
  const nota = (modelId: string, n: number, vezes = 3) => {
    for (let i = 0; i < vezes; i += 1) registrar({ papel: 'autor', modelId, tipo: 'negocios', nota: n });
  };
  const fila = ['openai/a', 'google/b', 'deepseek/c'];
  assert.equal(escolherAutor(fila, 'negocios'), null, 'sem dado, vale a fila');
  nota('google/b', 9);
  assert.equal(escolherAutor(fila, 'negocios'), null, 'o primeiro ainda sem nota: não troca');
  nota('openai/a', 8.8);
  assert.equal(escolherAutor(fila, 'negocios'), null, 'vantagem pequena não troca');
  nota('deepseek/c', 9.6);
  assert.equal(escolherAutor(fila, 'negocios'), 'deepseek/c');
  assert.equal(escolherAutor(fila, 'brainstorm'), null, 'nota de um tipo não vale pro outro');
  nota('google/b', 2, 1);
  assert.equal(escolherAutor(['google/b'], 'negocios'), null);
});

test('missão: crítico de outra empresa dá nota e ela entra no placar de quem gerou', async () => {
  const prompts: any[] = [];
  definirExecutores({
    async texto(a) {
      prompts.push(a);
      const p = ['openai', 'google'].find((x) => !a.evitar.includes(x));
      const texto = a.papel === 'criticar' ? 'furos...\nNOTAS: passo 1 = 6; passo 9 = 10' : 'análise';
      return { texto, modelId: `${p}/m`, providerId: p, label: p, custo: 0 };
    },
  });
  const m = criarMissao({ tipo: 'negocios', objetivo: 'loja de bolo' });
  aprovarMissao(m.id);
  await esperarFila();
  assert.equal(missao(m.id).status, 'pronta');
  assert.match(prompts[1].prompt, /NOTAS: passo 1 = 7; passo 2 = 5/, 'o crítico recebe o formato');
  assert.equal(prompts[1].papel, 'criticar');
  assert.equal(prompts[0].tipo, 'negocios');
  const autor = placar().autores.find((a) => a.modelId === 'openai/m');
  assert.equal(autor.nota, 6);
  assert.equal(autor.notas, 1, 'passo que não existe é ignorado');
});

test('missão: crítico da mesma empresa não dá nota', async () => {
  definirExecutores({
    async texto(a) {
      return { texto: 'NOTAS: passo 1 = 10', modelId: 'openai/m', providerId: 'openai', label: 'o', custo: 0, mesmaEmpresa: a.evitar.length > 0 };
    },
  });
  const m = criarMissao({ tipo: 'negocios', objetivo: 'x' });
  aprovarMissao(m.id);
  await esperarFila();
  assert.equal(placar().autores.length, 0);
});
