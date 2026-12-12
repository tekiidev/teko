// Sem microfone, histórico pessoal ou áudio do dono. O modo chamada envia apenas fala sintética.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
const dir = mkdtempSync(join(tmpdir(), 'teko-latencia-'));
process.env.ORQ_DATA_DIR = dir;
process.env.WHISPER_MODEL ||= resolve('data/models/ggml-small.bin');
const { transcribe, speak } = await import('../src/voice.js');
const { runTurn } = await import('../src/chat.js');
try {
  const file = join(dir, 'fala.wav');
  execFileSync('say', [
    '-v',
    'Luciana',
    '-o',
    file,
    '--file-format=WAVE',
    '--data-format=LEI16@16000',
    'Qual é a capital do Brasil?',
  ]);
  const wav = readFileSync(file);
  const inicio = performance.now();
  const text = await transcribe(wav);
  const stt = performance.now();
  console.log('Whisper (ms)', Math.round(stt - inicio));
  if (process.argv.includes('--gemini')) {
    const { medirGemini } = await import('./gemini-bench.js');
    await medirGemini(wav, inicio);
  } else {
    let primeiro = 0,
      audio = 0;
    const { criarChamada } = await import('../src/providers/realtime.js');
    const chamada = process.argv.includes('--chamada') ? criarChamada(wav) : null;
    for await (const ev of runTurn({
      text,
      chamada,
      profileId: 'voice',
      noCache: true,
      signal: AbortSignal.timeout(45000),
    })) {
      if (ev.type === 'audio' && !audio) audio = performance.now();
      if (ev.type === 'delta' && !primeiro) primeiro = performance.now();
      if (ev.type === 'fallback') console.log(ev.from, ev.reason);
      if (ev.type === 'error') throw new Error(ev.message);
      if (ev.type === 'done') {
        const tts = performance.now();
        if (chamada && !audio) throw new Error('Chamada sem áudio');
        console.log(ev.text);
        if (!chamada) await speak(ev.text.split(/(?<=[.!?])\s/)[0]);
        console.table({
          modelo: ev.modelId,
          primeiraPalavraMs: Math.round(primeiro - stt),
          modeloMs: Math.round(tts - stt),
          sinteseMs: chamada ? null : Math.round(performance.now() - tts),
          primeiroAudioMs: Math.round((audio || performance.now()) - inicio),
        });
      }
    }
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
