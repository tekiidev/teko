import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatarWeb, lerResposta, limparTexto, pareceAtual, pesquisarWeb, webDisponivel } from '../src/web.ts';
import { toolDefs } from '../src/tools/index.ts';
import { wantsSystemTools } from '../src/chat.ts';

const resposta = {
  output: [
    { type: 'web_search_call', id: 'ws_1', status: 'completed' },
    {
      type: 'message',
      content: [{
        type: 'output_text',
        text: '[Foto](https://img.example/x.jpg)A cantora lançou um álbum em julho de 2026. ([site.com](https://site.com/a?utm_source=openai))',
        annotations: [
          { type: 'url_citation', url: 'https://site.com/a?utm_source=openai', title: 'Site A' },
          { type: 'url_citation', url: 'https://site.com/a?utm_source=openai', title: 'Site A' },
          { type: 'url_citation', url: 'https://b.com/z', title: 'B' },
        ],
      }],
    },
  ],
  usage: { input_tokens: 1000, output_tokens: 100 },
};

test('lê a resposta: texto sem links no meio e fontes sem repetir', () => {
  const { texto, fontes } = lerResposta(resposta);
  assert.equal(texto, 'A cantora lançou um álbum em julho de 2026.');
  assert.deepEqual(fontes, [{ titulo: 'Site A', url: 'https://site.com/a' }, { titulo: 'B', url: 'https://b.com/z' }]);
});

test('limparTexto mantém o texto normal', () => {
  assert.equal(limparTexto('Show das Poderosas, de 2013.'), 'Show das Poderosas, de 2013.');
});

test('formatarWeb lista as fontes numeradas', () => {
  const r = { ok: true, texto: 'oi', fontes: [{ titulo: 'A', url: 'https://a' }], modelo: 'm', custo: 0, usage: { inputTokens: 0, outputTokens: 0 } };
  assert.equal(formatarWeb(r), 'oi\n\nFontes:\n1. A (https://a)');
});

test('pareceAtual: pessoa, lançamento, notícia e preço sim; conceito não', () => {
  for (const t of ['quem é a cantora Liniker?', 'qual o último álbum da Anitta', 'o que aconteceu hoje no Brasil', 'quanto tá o dólar', 'próximos shows do Djavan', 'Quem foi campeão em 2026?']) {
    assert.equal(pareceAtual(t), true, t);
  }
  for (const t of ['o que é recursão?', 'como funciona um hashmap', 'explica closure em JS']) {
    assert.equal(pareceAtual(t), false, t);
  }
  assert.equal(wantsSystemTools('quem é a cantora Liniker?', 'auto'), true);
});

test('sem chave da OpenAI não busca e nem oferece a ferramenta', async () => {
  const antes = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  try {
    assert.equal(webDisponivel(), false);
    assert.ok(!toolDefs({ systemOnly: true }).some((t) => t.name === 'web_search'));
    const r = await pesquisarWeb('x', { fetcher: async () => { throw new Error('não devia chamar'); } });
    assert.equal(r.ok, false);
    assert.match(r.texto, /chave da OpenAI/);
  } finally {
    if (antes !== undefined) process.env.OPENAI_API_KEY = antes;
  }
});

test('com chave: pede a ferramenta web_search, cai pro próximo modelo se um falhar e calcula custo', async () => {
  const antes = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'sk-teste';
  const pedidos: any[] = [];
  try {
    assert.equal(webDisponivel(), true);
    assert.ok(toolDefs({ systemOnly: true }).some((t) => t.name === 'web_search'));
    const fetcher: any = async (url, init) => {
      const body = JSON.parse(init.body);
      pedidos.push({ url, body, auth: init.headers.authorization });
      if (pedidos.length === 1) return { ok: false, status: 400, json: async () => ({ error: { message: 'modelo sem busca' } }) };
      return { ok: true, status: 200, json: async () => resposta };
    };
    const r = await pesquisarWeb('quem é a cantora X', { fetcher });
    assert.equal(r.ok, true);
    assert.equal(pedidos.length, 2);
    assert.match(pedidos[0].url, /\/responses$/);
    assert.equal(pedidos[0].auth, 'Bearer sk-teste');
    assert.equal(pedidos[0].body.tools[0].type, 'web_search');
    assert.match(pedidos[0].body.instructions, /Hoje é \d{2}\/\d{2}\/\d{4}/);
    assert.notEqual(pedidos[0].body.model, pedidos[1].body.model);
    assert.ok(r.custo > 0.02, 'inclui a tarifa da busca');
    assert.equal(r.fontes.length, 2);
  } finally {
    if (antes === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = antes;
  }
});
