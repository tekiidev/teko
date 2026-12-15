import WebSocket from 'ws';

export const REALTIME = 'gpt-realtime-2.1';
// Voz do provedor quando a voz clonada está fora do ar. Masculina, pra ficar perto da clonada.
// TEKO_REALTIME_VOICE troca (vozes do Realtime: alloy, ash, ballad, cedar, coral, echo, marin, sage, shimmer, verse).
export const VOZ_PROVEDOR = process.env.TEKO_REALTIME_VOICE || 'cedar';

// A aura grava mono 16-bit a 16 kHz. O Realtime recebe PCM sem cabeçalho, a 24 kHz.
export function pcm24(wav: Buffer) {
  const data = wav.indexOf('data', 12);
  if (
    data < 0 ||
    wav.toString('ascii', 0, 4) !== 'RIFF' ||
    wav.readUInt32LE(24) !== 16000 ||
    wav.readUInt16LE(22) !== 1 ||
    wav.readUInt16LE(34) !== 16
  )
    throw new Error('WAV inválido');
  const src = wav.subarray(data + 8, data + 8 + wav.readUInt32LE(data + 4));
  const n = Math.floor(src.length / 2);
  const out = Buffer.alloc(Math.floor(n * 1.5) * 2);
  for (let i = 0; i < out.length / 2; i++) {
    const x = (i * 2) / 3,
      j = Math.floor(x),
      a = src.readInt16LE(j * 2);
    out.writeInt16LE(Math.round(a + (src.readInt16LE(Math.min(n - 1, j + 1) * 2) - a) * (x - j)), i * 2);
  }
  return out;
}

// Uma conexão por fala, mantida durante as rodadas de ferramentas e aprovações.
// A conversa continua pelo histórico do Teko, sem deixar o microfone ligado ao provedor.
// Com `texto`, o provedor ouve a fala mas responde em texto: quem fala é a voz clonada local.
export function criarChamada(
  wav: Buffer | null,
  { texto = false }: { texto?: boolean } = {},
  connect = (key: string) =>
    new WebSocket('wss://api.openai.com/v1/realtime?model=' + REALTIME, {
      headers: { Authorization: 'Bearer ' + key },
      handshakeTimeout: 12000,
    }),
) {
  let ws: WebSocket;
  const close = () => {
    if (ws?.readyState === WebSocket.OPEN) ws.close();
    else if (ws?.readyState === WebSocket.CONNECTING) ws.terminate();
  };
  const adapter = ({ apiKey, system, messages, signal, onDelta, onAudio, tools }) =>
    new Promise((resolve, reject) => {
      const first = !ws;
      if (first) {
        ws = connect(apiKey);
        ws.on('error', () => close());
      }
      const send = (data) => ws.send(JSON.stringify(data));
      function finish(error?, value?) {
        ws.off('message', receive);
        ws.off('close', closed);
        signal.removeEventListener('abort', cancel);
        if (error) {
          close();
          reject(error);
        } else resolve(value);
      }
      const closed = () => finish(new Error('A conexão da chamada foi encerrada.'));
      const cancel = () => finish(new Error('Chamada cancelada.'));
      function start() {
        const format = { type: 'audio/pcm', rate: 24000 };
        send({
          type: 'session.update',
          session: {
            type: 'realtime',
            output_modalities: [texto ? 'text' : 'audio'],
            instructions: system,
            audio: texto
              ? { input: { format, turn_detection: null } }
              : { input: { format, turn_detection: null }, output: { format, voice: VOZ_PROVEDOR } },
            tools: (tools || []).map((t) => ({ type: 'function', ...t })),
          },
        });
        if (first) {
          for (const m of messages.slice(-9, -1)) {
            if (!['assistant', 'user'].includes(m.role) || typeof m.content !== 'string') continue;
            send({
              type: 'conversation.item.create',
              item: {
                type: 'message',
                role: m.role,
                content: [
                  { type: m.role === 'user' ? 'input_text' : 'output_text', text: m.content.slice(-2000) },
                ],
              },
            });
          }
          if (wav) {
            send({ type: 'input_audio_buffer.append', audio: pcm24(wav).toString('base64') });
            send({ type: 'input_audio_buffer.commit' });
          } else {
            // O trecho de vigia pode conter som anterior ao chamado. Envie só a pergunta em texto.
            send({
              type: 'conversation.item.create',
              item: {
                type: 'message',
                role: 'user',
                content: [{ type: 'input_text', text: messages.at(-1).content }],
              },
            });
          }
        } else {
          const results = [];
          for (const m of messages.slice().reverse()) {
            if (m.role !== 'tool') break;
            results.unshift(m);
          }
          for (const m of results)
            send({
              type: 'conversation.item.create',
              item: { type: 'function_call_output', call_id: m.toolCallId, output: m.content },
            });
        }
        send({ type: 'response.create' });
      }
      function receive(bytes) {
        try {
          const e = JSON.parse(bytes.toString());
          if (e.type === 'error') return finish(new Error('Realtime: ' + (e.error?.code || 'erro do provedor')));
          if (e.type === 'response.output_audio.delta') onAudio(e.delta);
          if (e.type === 'response.output_audio_transcript.delta') onDelta(e.delta);
          if (e.type === 'response.output_text.delta') onDelta(e.delta);
          if (e.type !== 'response.done') return;
          const r = e.response;
          if (r.status !== 'completed')
            return finish(new Error('Realtime: ' + (r.status_details?.error?.code || r.status)));
          const u = r.usage || {};
          const toolCalls = (r.output || [])
            .filter((i) => i.type === 'function_call')
            .map((i) => ({ id: i.call_id, name: i.name, args: JSON.parse(i.arguments) }));
          const ai = u.input_token_details?.audio_tokens || 0,
            ao = u.output_token_details?.audio_tokens || 0;
          const cost = (4 * (u.input_tokens || 0) + 28 * ai + 24 * (u.output_tokens || 0) + 40 * ao) / 1e6;
          finish(null, { toolCalls, inputTokens: u.input_tokens, outputTokens: u.output_tokens, cost });
        } catch (err) {
          finish(err);
        }
      }
      if (signal.aborted) return cancel();
      signal.addEventListener('abort', cancel, { once: true });
      ws.on('message', receive);
      ws.once('close', closed);
      if (first)
        ws.once('open', () => {
          try {
            start();
          } catch (err) {
            finish(err);
          }
        });
      else if (ws.readyState === WebSocket.OPEN) start();
      else closed();
    });
  return { adapter, close };
}
