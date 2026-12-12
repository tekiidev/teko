import fs from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { DATA_DIR } from './config.js';
import { getSetting, setSetting } from './db.js';

export const modelos = {
  wespeaker: [
    'wespeaker_en_voxceleb_resnet34.onnx',
    '6928c40c3b5c695352998c261cb6f2250c4e52a991e324c0f63c2e10fe7c31f8',
  ],
  camp: [
    '3dspeaker_speech_campplus_sv_en_voxceleb_16k.onnx',
    '98daf9bcf1c8abf3db374fec4c27a5eda7c58705bb3f180d057b085a72a88bb5',
  ],
};
const modelo = process.env.TEKO_LOCUTOR_MODELO || 'camp';
const pasta = join(DATA_DIR, 'locutores');
const arquivo = join(pasta, 'cadastros.enc');
const chave = join(pasta, 'local.key');
const extratores = new Map();
type Pessoa = {
  nome: string;
  base: number[][];
  recentes: number[][];
  temporario?: { amostras: number[][]; ate: number };
};

function ler(): Pessoa[] {
  if (!fs.existsSync(arquivo)) return [];
  const buf = fs.readFileSync(arquivo);
  const d = createDecipheriv('aes-256-gcm', fs.readFileSync(chave), buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  const dados = JSON.parse(Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString());
  if (dados.modelo !== modelo) throw new Error('O modelo de voz mudou. Use o modelo do cadastro.');
  return dados.pessoas;
}

function salvar(pessoas: Pessoa[]) {
  fs.mkdirSync(pasta, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(chave)) fs.writeFileSync(chave, randomBytes(32), { mode: 0o600, flag: 'wx' });
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', fs.readFileSync(chave), iv);
  const corpo = Buffer.concat([c.update(JSON.stringify({ modelo, pessoas })), c.final()]);
  const tmp = arquivo + '.' + process.pid;
  fs.writeFileSync(tmp, Buffer.concat([iv, c.getAuthTag(), corpo]), { mode: 0o600 });
  fs.renameSync(tmp, arquivo);
}

export async function prepararModelo(id = modelo) {
  const [nome, sha] = modelos[id];
  const dir = join(DATA_DIR, 'models');
  fs.mkdirSync(dir, { recursive: true });
  const path = join(dir, nome);
  if (fs.existsSync(path) && createHash('sha256').update(fs.readFileSync(path)).digest('hex') === sha) return;
  const r = await fetch(
    'https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/' + nome,
  );
  if (!r.ok) throw new Error('Falha ao baixar modelo de voz');
  const bytes = Buffer.from(await r.arrayBuffer());
  if (createHash('sha256').update(bytes).digest('hex') !== sha) throw new Error('Modelo com hash inválido');
  fs.writeFileSync(path, bytes);
}

export function vetor(pcm: Buffer, id = modelo): number[] {
  if (!extratores.has(id)) {
    const [nome, sha] = modelos[id];
    const path = join(DATA_DIR, 'models', nome);
    if (createHash('sha256').update(fs.readFileSync(path)).digest('hex') !== sha)
      throw new Error('Modelo de locutor inválido');
    const { SpeakerEmbeddingExtractor } = createRequire(import.meta.url)('sherpa-onnx-node');
    extratores.set(
      id,
      new SpeakerEmbeddingExtractor({ model: path, numThreads: 2, provider: 'cpu', debug: false }),
    );
  }
  const extrator = extratores.get(id);
  const samples = new Float32Array(Math.floor(pcm.length / 2));
  for (let i = 0; i < samples.length; i++) samples[i] = pcm.readInt16LE(i * 2) / 32768;
  // Remove silêncio antes de avaliar o início da fala.
  const inicio = samples.findIndex((v) => Math.abs(v) > 0.012);
  if (inicio < 0 || samples.length - inicio < 4800) throw new Error('Fala curta ou silenciosa');
  const stream = extrator.createStream();
  stream.acceptWaveform({
    sampleRate: 16000,
    samples: samples.subarray(Math.max(0, inicio - 800), inicio + 48000),
  });
  stream.inputFinished();
  if (!extrator.isReady(stream)) throw new Error('Fala insuficiente');
  const v = Array.from<number>(extrator.compute(stream, false));
  const norma = Math.hypot(...v);
  if (!Number.isFinite(norma) || !norma) throw new Error('Vetor inválido');
  return v.map((x) => x / norma);
}

export function cadastrar(nome: string, amostras: number[][], rapido = false) {
  if (!nome.trim() || amostras.length < 3 || (rapido && amostras.length !== 3))
    throw new Error('Cadastro incompleto');
  const lista = ler();
  const pessoa = lista.find((p) => p.nome === nome);
  if (rapido) {
    if (!pessoa) throw new Error('Faça o cadastro normal primeiro.');
    pessoa.temporario = { amostras, ate: Date.now() + 3 * 86400000 };
  } else {
    if (pessoa) pessoa.base = [...pessoa.base, ...amostras].slice(-24);
    else lista.push({ nome, base: amostras, recentes: [] });
  }
  salvar(lista);
}

export function decidir(lista: Pessoa[], v: number[], baixo = 0.35, alto = 0.55, agora = Date.now()) {
  if (!(baixo > 0 && baixo < alto && alto <= 1)) throw new Error('Limiares de voz inválidos');
  const melhor = (vs: number[][]) => Math.max(-1, ...vs.map((w) => v.reduce((s, x, i) => s + x * w[i], 0)));
  const candidatos = lista
    .map((p) => {
      const base = melhor(p.base);
      const extra = p.temporario?.ate > agora ? p.temporario.amostras : [];
      return { p, base, score: Math.max(base, melhor(p.recentes), melhor(extra)) };
    })
    .sort((a, b) => b.score - a.score);
  const vencedor = candidatos[0];
  if (!vencedor || !Number.isFinite(vencedor.score) || vencedor.score < baixo) return { faixa: 'outra' };
  if (vencedor.score < alto) return { faixa: 'duvida' };
  // Só os originais autorizam aprendizado. Uma amostra aprendida nunca serve de âncora.
  const aprender = vencedor.base >= alto + 0.12;
  if (aprender) vencedor.p.recentes = [...vencedor.p.recentes, v].slice(-8);
  return { faixa: 'dono', aprender };
}

export function modoLocutor() {
  return getSetting('locutor', 'off');
}
export function configurarLocutor(modo: string) {
  if (modo === 'apagar') {
    setSetting('locutor', 'off');
    fs.rmSync(arquivo, { force: true });
    fs.rmSync(chave, { force: true });
    return;
  }
  if (!['off', 'todas', 'risco'].includes(modo)) throw new Error('Selecione um modo de verificação.');
  if (modo !== 'off' && !ler().length) throw new Error('Primeiro rode npm run voz:cadastrar');
  setSetting('locutor', modo);
}

export function verificar(wav: Buffer, atualizar = true) {
  const modo = modoLocutor();
  if (modo === 'off') return 'livre';
  const pessoas = ler();
  let v;
  try {
    v = vetor(wav.subarray(44));
  } catch {
    return 'outra';
  }
  const r = decidir(
    pessoas,
    v,
    Number(process.env.TEKO_VOZ_BAIXO || 0.35),
    Number(process.env.TEKO_VOZ_ALTO || 0.55),
  );
  if (atualizar && r.aprender) salvar(pessoas);
  return modo === 'risco' && r.faixa === 'outra' ? 'duvida' : r.faixa;
}
