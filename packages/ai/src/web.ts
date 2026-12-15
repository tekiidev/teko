import { getModel, getProvider, getSetting } from './db.js';
import { computeCost } from './pricing.js';

/**
 * Busca na internet: o que o modelo não sabe (pessoas, lançamentos, notícias, preços,
 * agenda) vem de uma busca de verdade, com fonte. Usa a ferramenta de busca da própria
 * OpenAI (Responses API + web_search), com a mesma chave do resto: sem conta nova.
 *
 * Só lê a web: não abre nada no computador e não manda nada teu além da pergunta.
 */

const MODELOS = (process.env.TEKO_WEB_MODEL || 'gpt-4.1-mini,gpt-5.1').split(',').map((s) => s.trim()).filter(Boolean);
// Tarifa por busca (estimativa; a OpenAI cobra a chamada da ferramenta à parte dos tokens).
const USD_POR_BUSCA = Number(process.env.TEKO_WEB_USD_POR_BUSCA || 0.025);
const TIMEOUT_MS = Number(process.env.TEKO_WEB_TIMEOUT_MS || 30_000);

export interface Fonte { titulo: string; url: string }
export interface ResultadoWeb { ok: boolean; texto: string; fontes: Fonte[]; modelo: string; custo: number; usage: { inputTokens: number; outputTokens: number } }

const semRastreio = (url: string) => url.replace(/[?&]utm_source=openai$/, '').replace(/\?utm_source=openai&/, '?');

/** Tira os links do meio do texto (a voz leria a URL); as fontes vão numa lista à parte. */
export function limparTexto(texto: string) {
  return texto
    .replace(/\s*\(\[[^\]]*\]\([^)]*\)\)/g, '')
    .replace(/\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/ +([.,;:])/g, '$1')
    .trim();
}

/** Lê a resposta da Responses API: texto final e as citações (url_citation). */
export function lerResposta(data: any) {
  let texto = '';
  const fontes: Fonte[] = [];
  const vistas = new Set<string>();
  for (const item of data?.output || []) {
    if (item?.type !== 'message') continue;
    for (const parte of item.content || []) {
      if (parte?.type !== 'output_text') continue;
      texto += parte.text || '';
      for (const a of parte.annotations || []) {
        const url = a?.url ? semRastreio(String(a.url)) : '';
        if (a?.type !== 'url_citation' || !url || vistas.has(url)) continue;
        vistas.add(url);
        fontes.push({ titulo: String(a.title || url), url });
      }
    }
  }
  return { texto: limparTexto(texto), fontes };
}

/** Chave da OpenAI (a mesma regra do roteador: a salva no Teko vale mais que a do ambiente). */
function chaveOpenAI() {
  const provider = getProvider('openai');
  if (!provider?.enabled) return null;
  return (getSetting('keys', {}) || {})[provider.id] || (provider.key_env ? process.env[provider.key_env] : null) || null;
}

/** Tem como buscar? (chave da OpenAI cadastrada e provedor ligado) */
export const webDisponivel = () => Boolean(chaveOpenAI());

const hoje = () => new Date().toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'America/Sao_Paulo' });

export async function pesquisarWeb(pergunta: string, { signal = null as AbortSignal | null, fetcher = fetch } = {}): Promise<ResultadoWeb> {
  const q = String(pergunta || '').trim();
  if (!q) throw new Error('diga o que buscar');
  const provider = getProvider('openai');
  const apiKey = chaveOpenAI();
  if (!apiKey) return { ok: false, texto: 'Busca na web precisa de uma chave da OpenAI (Conexões).', fontes: [], modelo: '', custo: 0, usage: { inputTokens: 0, outputTokens: 0 } };
  const base = String(provider.base_url || 'https://api.openai.com/v1').replace(/\/$/, '');
  const instrucoes = `Hoje é ${hoje()}. Pesquise na web e responda em português do Brasil, curto e direto, com os fatos mais recentes. `
    + 'Diga a data das informações quando importar. Se a fonte não confirmar, diga que não achou; não invente. '
    + 'Pra "o que vem por aí", traga só o que já foi anunciado e deixe claro o que é tendência ou estimativa.';
  let ultimoErro = '';
  for (const modelo of MODELOS) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    signal?.addEventListener('abort', () => ctrl.abort(), { once: true });
    try {
      const res = await fetcher(`${base}/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model: modelo,
          instructions: instrucoes,
          input: q,
          tools: [{ type: 'web_search', user_location: { type: 'approximate', country: 'BR' } }],
          max_output_tokens: 1200,
        }),
        signal: ctrl.signal,
      });
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok) {
        ultimoErro = data?.error?.message || `HTTP ${res.status}`;
        continue;
      }
      const { texto, fontes } = lerResposta(data);
      const usage = { inputTokens: Number(data?.usage?.input_tokens || 0), outputTokens: Number(data?.usage?.output_tokens || 0) };
      const buscas = (data?.output || []).filter((i) => i?.type === 'web_search_call').length;
      const precos = getModel(`openai/${modelo}`) || { price_in: 0.4, price_out: 1.6 };
      const custo = computeCost(precos, 'openai', usage).cost + buscas * USD_POR_BUSCA;
      return { ok: Boolean(texto), texto: texto || 'A busca não trouxe resposta.', fontes, modelo, custo, usage };
    } catch (err) {
      if (signal?.aborted) throw err;
      ultimoErro = ctrl.signal.aborted ? 'a busca demorou demais' : String(err?.message || err);
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok: false, texto: `Não consegui buscar na web: ${ultimoErro}`, fontes: [], modelo: '', custo: 0, usage: { inputTokens: 0, outputTokens: 0 } };
}

/** Texto pro modelo: resposta + fontes numeradas. */
export function formatarWeb(r: ResultadoWeb) {
  if (!r.fontes.length) return r.texto;
  return `${r.texto}\n\nFontes:\n${r.fontes.slice(0, 6).map((f, i) => `${i + 1}. ${f.titulo} (${f.url})`).join('\n')}`;
}

/**
 * Pergunta que provavelmente depende do mundo de agora (pessoa, lançamento, notícia,
 * preço, agenda, placar). Nessas, a busca vai junto até no caminho rápido da voz.
 */
export function pareceAtual(texto: string) {
  const t = String(texto || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  return /\b(quem (e|foi|sao|ganhou|venceu)|cantor|cantora|banda|musica|album|clipe|show|turne|filme|serie|lancou|lancamento|lanca|estreia|noticia|aconteceu|hoje|agora|atual|atualmente|ultim[oa]s?|recente|essa semana|esse mes|este ano|proxim[oa]s?|vai sair|previs[aã]o|tendencia|preco|cotacao|dolar|bitcoin|placar|jogo|campeonato|eleicao|clima|tempo em|20[2-3][0-9]|pesquis[ae]|busca na (web|internet)|na internet|no google)\b/.test(t);
}
