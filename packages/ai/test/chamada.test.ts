import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { criarChamada, pcm24 } from '../src/providers/realtime.ts';
import { decidir, cadastrar, configurarLocutor, modoLocutor } from '../src/locutor.ts';

test('locutor compara pelo melhor, limita adaptação e expira temporárias', () => {
  const pessoa = {nome:'Teste', base:[[1,0],[-1,0]], recentes:[],temporario:{ate:50,amostras:[[0,1]]}};
  for (let i=0;i<15;i++) decidir([pessoa],[1,0]);
  assert.equal(pessoa.recentes.length,8);
  assert.equal(decidir([pessoa],[0,1],.35,.55,49).faixa,'dono');
  assert.equal(decidir([pessoa],[0,1],.35,.55,50).faixa,'outra');
  assert.equal(decidir([pessoa],[.4,.916]).faixa,'duvida');
  assert.equal(decidir([pessoa],[.65,.76]).aprender,false);
  assert.equal(decidir([pessoa],[NaN,0]).faixa,'outra');
  assert.throws(()=>configurarLocutor('todas'));
  cadastrar('Teste',[[1,0],[-1,0],[1,0]]);
  configurarLocutor('todas');
  configurarLocutor('apagar');
  assert.equal(modoLocutor(),'off');
  assert.throws(()=>configurarLocutor('risco'));
});

test('chamada não conecta antes de ativar e não manda áudio de vigia', async () => {
  const sent = [];
  let abriu = false;
  const socket = Object.assign(new EventEmitter(),{readyState:1,send:s=>sent.push(JSON.parse(s)),close:()=>{socket.readyState=3;}});
  const chamada = criarChamada(null,()=>{abriu=true; return socket as any;});
  assert.equal(abriu,false);
  const ctrl = new AbortController();
  const audio = [];
  const args = {apiKey:'teste', system:'pt', messages:[{role:'user',content:'pergunta'}], tools:[],signal:ctrl.signal,onAudio:d=>audio.push(d),onDelta:()=>{}};
  const response = chamada.adapter(args);
  socket.emit('open');
  assert.ok(!sent.some(e=>e.type.startsWith('input_audio')));
  socket.emit('message',JSON.stringify({type:'response.output_audio.delta',delta:'pcm'}));
  socket.emit('message',JSON.stringify({type:'response.done',response:{status:'completed',output:[{type:'function_call',name:'read_file',arguments:'{}',call_id:'abc'}]}}));
  assert.equal((await response as any).toolCalls[0].id,'abc');
  assert.deepEqual(audio,['pcm']);
  const next = chamada.adapter({...args,messages:[{role:'tool',toolCallId:'abc',content:'ok'}]});
  assert.ok(sent.some(e=>e.item?.call_id==='abc'));
  ctrl.abort();
  await assert.rejects(next,/cancelada/);
  assert.equal(socket.readyState,3);
  assert.throws(()=>pcm24(Buffer.alloc(100)));
});
