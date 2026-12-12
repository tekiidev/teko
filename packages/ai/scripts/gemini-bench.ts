// Comparação isolada com o mesmo WAV sintético do benchmark de chamada.
import WebSocket from 'ws';
import { getProvider } from '../src/db.js';
import { resolveKey } from '../src/router.js';

export async function medirGemini(wav: Buffer, inicio: number) {
  const key = resolveKey(getProvider('google'));
  if (!key) throw new Error('Falta a chave Google');
  const modelo = 'gemini-4-live';
  const audio = wav.subarray(wav.indexOf('data', 12) + 8);
  await new Promise<void>((resolve, reject) => {
    const ws = new WebSocket(
      'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent',
      {
        headers: { 'x-goog-api-key': key },
      },
    );
    const send = (body) => ws.send(JSON.stringify(body));
    const timer = setTimeout(() => ws.terminate(), 30000);
    ws.on('open', () =>
      send({
        setup: {
          model: 'models/' + modelo,
          generationConfig: { responseModalities: ['AUDIO'] },
          systemInstruction: { parts: [{ text: 'Responda em português do Brasil em uma frase curta.' }] },
          outputAudioTranscription: {},
        },
      }),
    );
    let primeiroAudioMs = 0,
      texto = '';
    ws.on('message', (bytes) => {
      const msg = JSON.parse(bytes.toString());
      if (msg.setupComplete) {
        send({ realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000', data: audio.toString('base64') } } });
        send({ realtimeInput: { audioStreamEnd: true } });
      }
      const r = msg.serverContent;
      if (!primeiroAudioMs && r?.modelTurn?.parts?.some((p) => p.inlineData?.data))
        primeiroAudioMs = Math.round(performance.now() - inicio);
      texto += r?.outputTranscription?.text || '';
      if (r?.turnComplete) {
        console.table({ modelo, primeiroAudioMs, texto });
        ws.close();
        if (primeiroAudioMs) resolve();
      }
    });
    ws.on('error', () => reject(new Error('Gemini Live indisponível')));
    ws.on('close', (code) => {
      clearTimeout(timer);
      reject(new Error('Gemini Live encerrou a sessão (' + code + ')'));
    });
  });
}
