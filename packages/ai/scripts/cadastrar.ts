import { createInterface } from 'node:readline/promises';
import { execFileSync } from 'node:child_process';
import { cadastrar, prepararModelo, vetor } from '../src/locutor.js';

const rl = createInterface({ input: process.stdin, output: process.stdout });
const rapido = process.argv.includes('--rapido');
try {
  console.log('Guardo apenas vetores biométricos neste Mac. Gravações e clones podem enganar o reconhecimento.');
  const nome = (await rl.question('Nome da pessoa que está falando: ')).trim();
  if (!nome || (await rl.question('Você consente com esse cadastro? Digite SIM: ')).trim() !== 'SIM')
    throw new Error('Cadastro cancelado');
  await prepararModelo();
  const amostras = [];
  const frases = [
    'Teko, qual é a previsão para amanhã?',
    'Quero ver o mapa dos meus projetos.',
    'Vamos revisar juntos o que falta fazer.',
  ];
  do {
    const mic = (await rl.question('Índice do microfone no FFmpeg (Enter para o padrão): ')).trim() || 'default';
    if (!/^(default|\d+)$/.test(mic)) throw new Error('Microfone inválido');
    for (const [i, frase] of frases.entries()) {
      const tipo = rapido ? 'voz de agora' : ['voz normal', 'voz baixa', 'de longe'][i];
      await rl.question('Pressione Enter e fale em ' + tipo + ' por até 5 s. “' + frase + '”');
      const pcm = execFileSync(
        'ffmpeg',
        [
          '-v',
          'error',
          '-f',
          'avfoundation',
          '-i',
          ':' + mic,
          '-t',
          '5',
          '-ac',
          '1',
          '-ar',
          '16000',
          '-f',
          's16le',
          'pipe:1',
        ],
        { timeout: 15000 },
      );
      amostras.push(vetor(pcm));
    }
  } while (!rapido && /^s/i.test(await rl.question('Repetir com outro microfone? [s/N] ')));
  cadastrar(nome, amostras, rapido);
  console.log(
    rapido
      ? 'Cadastro temporário válido por três dias.'
      : 'Cadastro salvo. Teste antes de ativar a verificação na ilha ou no menu.',
  );
} finally {
  rl.close();
}
