import { execFileSync } from 'node:child_process';
import { vetor, prepararModelo, modelos } from '../src/locutor.js';

const [base, ...testes] = process.argv.slice(2);
if (!base || !testes.length)
  throw new Error('Passe um áudio base e amostras dono=arquivo, rouco=arquivo ou outra=arquivo.');
const pcm = (file: string) =>
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-i',
    file,
    '-t',
    '8',
    '-ac',
    '1',
    '-ar',
    '16000',
    '-f',
    's16le',
    'pipe:1',
  ]);
for (const id of Object.keys(modelos)) {
  await prepararModelo(id);
  const v = vetor(pcm(base), id);
  const totais = new Map();
  for (const t of testes) {
    const i = t.indexOf('='),
      categoria = t.slice(0, i);
    if (!['dono', 'rouco', 'outra'].includes(categoria)) throw new Error('Categoria desconhecida');
    const audio = pcm(t.slice(i + 1));
    const start = performance.now();
    const w = vetor(audio, id);
    const score = v.reduce((acc, x, j) => acc + x * w[j], 0);
    const r = totais.get(categoria) || { categoria, n: 0, aceitas: 0, duvidas: 0, recusadas: 0 };
    r.n++;
    if (score >= Number(process.env.TEKO_VOZ_ALTO || 0.55)) r.aceitas++;
    else if (score >= Number(process.env.TEKO_VOZ_BAIXO || 0.35)) r.duvidas++;
    else r.recusadas++;
    totais.set(categoria, r);
    console.log(id, categoria, score.toFixed(3), Math.round(performance.now() - start) + 'ms');
  }
  console.table(
    [...totais.values()].map((r) => ({
      ...r,
      erro: (((r.categoria === 'outra' ? r.aceitas : r.recusadas) * 100) / r.n).toFixed(1) + '%',
    })),
  );
}
