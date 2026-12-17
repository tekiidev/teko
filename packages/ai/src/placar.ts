import { db, nowIso } from './db.js';

/**
 * Placar das IAs (#179): cada revisão, nota de crítica e rodada de testes vira dado.
 * Quem fez (autor), quem conferiu (revisor), gravidade, tipo de tarefa e área do código.
 * O roteamento lê daqui pra escolher quem revisa e quem gera texto nas missões,
 * mas só troca a ordem com amostra mínima: sem dado, vale a fila fixa dos perfis.
 */

db.exec(`
CREATE TABLE IF NOT EXISTS placar (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  em         TEXT NOT NULL,
  papel      TEXT NOT NULL,
  model_id   TEXT NOT NULL,
  tipo       TEXT NOT NULL,
  area       TEXT,
  aprovado   INTEGER,
  nota       REAL,
  alta       INTEGER NOT NULL DEFAULT 0,
  media      INTEGER NOT NULL DEFAULT 0,
  baixa      INTEGER NOT NULL DEFAULT 0,
  testes     INTEGER,
  valido     INTEGER NOT NULL DEFAULT 1,
  custo      REAL NOT NULL DEFAULT 0,
  mission_id TEXT,
  project_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_placar ON placar(papel, model_id, tipo);
`);

export type Papel = 'autor' | 'revisor';

interface Evento {
  papel: Papel;
  modelId: string;
  tipo: string;
  area?: string | null;
  aprovado?: boolean | null;
  nota?: number | null;
  alta?: number;
  media?: number;
  baixa?: number;
  testes?: boolean | null;
  valido?: boolean;
  custo?: number;
  missionId?: string | null;
  projectId?: string | null;
}

const bool = (v: boolean | null | undefined) => (v == null ? null : v ? 1 : 0);

export function registrar(e: Evento) {
  if (!e.modelId) return;
  db.prepare(`INSERT INTO placar (em, papel, model_id, tipo, area, aprovado, nota, alta, media, baixa, testes, valido, custo, mission_id, project_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    nowIso(), e.papel, e.modelId, e.tipo || 'outro', e.area ?? null, bool(e.aprovado), e.nota ?? null,
    e.alta || 0, e.media || 0, e.baixa || 0, bool(e.testes), e.valido === false ? 0 : 1, Number(e.custo || 0),
    e.missionId ?? null, e.projectId ?? null,
  );
}

/** "packages/ai/src/x.ts" -> "packages/ai"; "src/a.ts" -> "src"; "README.md" -> "raiz". */
export function areaDe(arquivo: string) {
  const partes = String(arquivo || '').replace(/^\.?\//, '').split('/').filter(Boolean);
  if (partes.length <= 1) return 'raiz';
  return ['packages', 'apps', 'libs', 'services', 'crates'].includes(partes[0]) && partes.length > 2 ? `${partes[0]}/${partes[1]}` : partes[0];
}

/** A área que mais aparece numa lista de arquivos. */
export function areaPrincipal(arquivos: string[]) {
  const conta = new Map<string, number>();
  for (const a of arquivos.filter(Boolean)) conta.set(areaDe(a), (conta.get(areaDe(a)) || 0) + 1);
  return [...conta].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
}

/** Arquivos de um diff do git (linhas "+++ b/..."). */
export const arquivosDoDiff = (diff: string) =>
  [...String(diff || '').matchAll(/^\+\+\+ b\/(.+?)(?: \(novo\))?$/gm)].map((m) => m[1]);

/**
 * Uma revisão de código: uma linha pro autor (errou? onde? quão grave?) e uma pro revisor
 * (respondeu no formato? achou o quê? custou quanto?).
 */
export function registrarRevisao({ autor, revisor, tipo, review, custo = 0, diff = '', missionId = null, projectId = null }: {
  autor: string; revisor: string; tipo: string; review: any; custo?: number; diff?: string; missionId?: string | null; projectId?: string | null;
}) {
  const problemas = review?.problemas || [];
  const conta = (g: string) => problemas.filter((p) => p.gravidade === g).length;
  const area = areaPrincipal(problemas.map((p) => p.arquivo).filter(Boolean)) || areaPrincipal(arquivosDoDiff(diff));
  const comum = { tipo, area, alta: conta('alta'), media: conta('media'), baixa: conta('baixa'), missionId, projectId };
  if (review) registrar({ ...comum, papel: 'autor', modelId: autor, aprovado: Boolean(review.aprovado) });
  registrar({ ...comum, papel: 'revisor', modelId: revisor, valido: Boolean(review), custo });
}

/** Rodada de testes do juiz: conta como acerto ou erro de quem escreveu o código. */
export function registrarTestes({ autor, tipo, ok, missionId = null, projectId = null }: {
  autor: string; tipo: string; ok: boolean; missionId?: string | null; projectId?: string | null;
}) {
  registrar({ papel: 'autor', modelId: autor, tipo, testes: ok, missionId, projectId });
}

/**
 * Notas que o crítico de uma missão dá: "NOTAS: passo 1 = 7; passo 2 = 5".
 * Devolve { numeroDoPasso: nota de 0 a 10 }.
 */
export function lerNotas(texto: string): Record<number, number> {
  const notas: Record<number, number> = {};
  const linha = String(texto || '').split('\n').reverse().find((l) => /NOTAS?\s*:/i.test(l)) || '';
  for (const m of linha.matchAll(/passo\s*(\d+)\s*[=:]\s*(\d+(?:[.,]\d+)?)/gi)) {
    const nota = Number(m[2].replace(',', '.'));
    if (nota >= 0 && nota <= 10) notas[Number(m[1])] = nota;
  }
  return notas;
}

export const PEDIDO_DE_NOTAS = 'Na última linha, dê uma nota de 0 a 10 pra cada passo que você criticou, neste formato: NOTAS: passo 1 = 7; passo 2 = 5';

// ---------- leitura ----------

const desde = (dias: number) => new Date(Date.now() - dias * 86_400_000).toISOString();
const pct = (a: number, n: number) => (n ? Math.round((a / n) * 100) : null);
const arred = (v: number | null, casas = 1) => (v == null ? null : Number(v.toFixed(casas)));

export interface LinhaAutor {
  modelId: string; tipo: string; revisoes: number; aprovacao: number | null; nota: number | null; notas: number;
  graves: number; medios: number; testes: number; testesOk: number | null; areas: string[];
}
export interface LinhaRevisor { modelId: string; revisoes: number; validas: number | null; achados: number | null; custoMedio: number | null; custo: number }

/** Placar dos últimos `dias`: autores por modelo e tipo; revisores por modelo. */
export function placar({ dias = 90 } = {}) {
  const de = desde(dias);
  const autores = db.prepare(`
    SELECT model_id, tipo,
      SUM(aprovado IS NOT NULL) AS revisoes, SUM(aprovado = 1) AS aprovados,
      AVG(nota) AS nota, SUM(nota IS NOT NULL) AS notas,
      SUM(alta) AS graves, SUM(media) AS medios,
      SUM(testes IS NOT NULL) AS testes, SUM(testes = 1) AS testes_ok
    FROM placar WHERE papel = 'autor' AND em >= ? GROUP BY model_id, tipo ORDER BY model_id, tipo`).all(de);
  const areas = db.prepare(`SELECT model_id, tipo, area, SUM(alta + media) AS n FROM placar
    WHERE papel = 'autor' AND em >= ? AND area IS NOT NULL AND alta + media > 0 GROUP BY model_id, tipo, area ORDER BY n DESC`).all(de);
  const revisores = db.prepare(`
    SELECT model_id, COUNT(*) AS revisoes, SUM(valido) AS validas, SUM(CASE WHEN valido = 1 THEN alta + media ELSE 0 END) AS achados,
      SUM(custo) AS custo
    FROM placar WHERE papel = 'revisor' AND em >= ? GROUP BY model_id ORDER BY revisoes DESC`).all(de);
  return {
    dias,
    autores: autores.map((r: any): LinhaAutor => ({
      modelId: r.model_id, tipo: r.tipo, revisoes: r.revisoes || 0, aprovacao: pct(r.aprovados || 0, r.revisoes || 0),
      nota: arred(r.nota), notas: r.notas || 0, graves: r.graves || 0, medios: r.medios || 0,
      testes: r.testes || 0, testesOk: pct(r.testes_ok || 0, r.testes || 0),
      areas: areas.filter((a: any) => a.model_id === r.model_id && a.tipo === r.tipo).slice(0, 3).map((a: any) => a.area),
    })),
    revisores: revisores.map((r: any): LinhaRevisor => ({
      modelId: r.model_id, revisoes: r.revisoes, validas: pct(r.validas || 0, r.revisoes),
      achados: r.validas ? arred((r.achados || 0) / r.validas, 2) : null,
      custoMedio: arred((r.custo || 0) / r.revisoes, 4), custo: arred(r.custo || 0, 4),
    })),
  };
}

// ---------- roteamento ----------

export const AMOSTRA_MINIMA = 5;
const NOTAS_MINIMAS = 3;

/**
 * Nota do revisor: responder no formato pesa mais (revisão quebrada não serve),
 * depois quantos problemas médios ou graves ele acha por revisão, e o custo desempata.
 */
function notaRevisor(r: LinhaRevisor) {
  return (r.validas ?? 0) / 100 * 10 + Math.min(r.achados ?? 0, 3) - (r.custoMedio ?? 0) * 10;
}

/**
 * Reordena a fila de revisores pelo placar. Só mexe entre os que têm amostra mínima,
 * e eles trocam de lugar entre si: quem não tem dado fica onde estava.
 */
export function ordenarRevisores(ids: string[], { dias = 90 } = {}) {
  const dados = new Map<string, LinhaRevisor>(placar({ dias }).revisores.filter((r) => r.revisoes >= AMOSTRA_MINIMA).map((r) => [r.modelId, r]));
  const lugares = ids.map((id, i) => (dados.has(id) ? i : -1)).filter((i) => i >= 0);
  const ordenados = lugares.map((i) => ids[i]).sort((a, b) => notaRevisor(dados.get(b)) - notaRevisor(dados.get(a)));
  const saida = [...ids];
  lugares.forEach((lugar, k) => { saida[lugar] = ordenados[k]; });
  return saida;
}

/**
 * Quem gera texto num tipo de missão: troca o primeiro da fila só se ele tem notas
 * suficientes e outro modelo pronto tem média pelo menos meio ponto maior.
 */
export function escolherAutor(candidatos: string[], tipo: string, { dias = 90 } = {}) {
  if (candidatos.length < 2) return null;
  const notas = new Map<string, number>(placar({ dias }).autores
    .filter((a) => a.tipo === tipo && a.notas >= NOTAS_MINIMAS && a.nota != null)
    .map((a) => [a.modelId, a.nota as number]));
  const primeiro = notas.get(candidatos[0]);
  if (primeiro == null) return null;
  let melhor: string | null = null;
  for (const id of candidatos.slice(1)) {
    const n = notas.get(id);
    if (n != null && n >= primeiro + 0.5 && (melhor == null || n > (notas.get(melhor) as number))) melhor = id;
  }
  return melhor;
}

/** Uma linha por modelo pra conversa ("qual IA erra mais?"). */
export function textoPlacar({ dias = 90 } = {}) {
  const p = placar({ dias });
  if (!p.autores.length && !p.revisores.length) return 'Ainda não tem dado no placar: ele enche com as revisões e missões.';
  const autores = p.autores.map((a) => {
    const partes = [`${a.modelId} em ${a.tipo}`];
    if (a.revisoes) partes.push(`${a.aprovacao}% aprovado em ${a.revisoes} revisão(ões), ${a.graves} problema(s) grave(s)`);
    if (a.notas) partes.push(`nota ${a.nota} em ${a.notas} crítica(s)`);
    if (a.testes) partes.push(`testes passaram ${a.testesOk}% de ${a.testes}`);
    if (a.areas.length) partes.push(`mais erro em ${a.areas.join(', ')}`);
    return `- ${partes.join(' · ')}`;
  });
  const revisores = p.revisores.map((r) => `- ${r.modelId} revisou ${r.revisoes}x · ${r.validas}% no formato · ${r.achados ?? 0} achado(s) por revisão · US$ ${r.custoMedio} cada`);
  return [`Placar (últimos ${p.dias} dias)`, 'Quem fez:', ...autores, 'Quem revisou:', ...revisores].join('\n');
}
