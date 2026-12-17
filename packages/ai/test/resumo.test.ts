import { test } from 'node:test';
import assert from 'node:assert/strict';
import { periodo, prioridades, saudacao, texto, tituloFalado, perguntaSobreODia, type Fontes } from '../src/resumo.ts';

const as = (h: number) => new Date(2026, 11, 14, h, 0);
const vazio: Fontes = { revisoes: [], prs: [], bugs: [], issues: [], ultimaConversa: null, github: true };

test('saudação pelo horário', () => {
  assert.equal(saudacao(as(8)), 'Bom dia');
  assert.equal(saudacao(as(14)), 'Boa tarde');
  assert.equal(saudacao(as(22)), 'Boa noite');
  assert.equal(periodo(as(3)), 'madrugada');
  assert.equal(saudacao(as(3)), 'Boa noite');
});

test('título de PR vira coisa falável', () => {
  assert.equal(tituloFalado('feat(voz): voz clonada na chamada'), 'voz clonada na chamada');
  assert.equal(tituloFalado('fix!: quebra tudo'), 'quebra tudo');
  assert.equal(tituloFalado('Arrumar o login'), 'Arrumar o login');
});

test('prioridade: revisão, merge, bug grave, issue, bug leve', () => {
  const f: Fontes = {
    ...vazio,
    issues: [{ tipo: 'issue', titulo: 'i1', onde: 'teko' }],
    bugs: [
      { tipo: 'bug', titulo: 'leve', onde: 'cofu', severidade: 'baixa' },
      { tipo: 'bug', titulo: 'grave', onde: 'cofu', severidade: 'alta' },
    ],
    prs: [{ tipo: 'pr', titulo: 'p1', onde: 'teko' }],
    revisoes: [{ tipo: 'revisao', titulo: 'r1', onde: 'outro' }],
  };
  assert.deepEqual(prioridades(f).map((i) => i.titulo), ['r1', 'p1', 'grave', 'i1', 'leve']);
});

test('texto falado com apelido e por onde começar', () => {
  const f: Fontes = {
    ...vazio,
    prs: [
      { tipo: 'pr', titulo: 'aura no centro', onde: 'teko' },
      { tipo: 'pr', titulo: 'voz clonada na chamada', onde: 'teko' },
    ],
  };
  const t = texto(f, { agora: as(9), nome: 'Teki' });
  assert.match(t, /^Bom dia, Teki!/);
  assert.match(t, /2 PRs teus esperando merge: aura no centro e voz clonada na chamada\./);
  assert.match(t, /Eu começaria pelo merge de aura no centro, que já tá pronto\./);
  assert.doesNotMatch(t, /[*#`]/);
});

test('sem nada pendente e sem apelido', () => {
  assert.equal(texto(vazio, { agora: as(20), nome: '' }), 'Boa noite! Nada pendente agora. Dia livre pra coisa nova.');
  assert.match(texto({ ...vazio, github: false }, { agora: as(20), nome: '' }), /Não consegui olhar o GitHub/);
});

test('pergunta sobre o dia', () => {
  assert.ok(perguntaSobreODia('o que eu tenho pra hoje?'));
  assert.ok(perguntaSobreODia('e o que eu priorizo depois disso?'));
  assert.ok(!perguntaSobreODia('como faço um closure em js'));
});

test('vários repos: conta por repo em vez de ler todos os títulos', () => {
  const pr = (titulo: string, onde: string) => ({ tipo: 'pr' as const, titulo, onde });
  const f: Fontes = { ...vazio, prs: [pr('a', 'teko'), pr('b', 'cofu'), pr('c', 'cofu'), pr('d', 'site')] };
  assert.match(texto(f, { agora: as(9), nome: '' }), /4 PRs teus esperando merge: 2 no cofu, 1 no teko e 1 no site\./);
});

test('missões no resumo: o que entregou, o que espera aprovação e o que parou', () => {
  const missao = (titulo: string, estado: any) => ({ tipo: 'missao' as const, titulo, onde: 'teko', estado });
  const f: Fontes = {
    ...vazio,
    bugs: [{ tipo: 'bug', titulo: 'grave', onde: 'cofu', severidade: 'alta' }],
    missoes: [missao('login novo', 'pronta'), missao('ideias de nome', 'proposta'), missao('pitch', 'parou')],
  };
  assert.deepEqual(prioridades(f).map((i) => i.titulo), ['login novo', 'grave', 'ideias de nome', 'pitch']);
  const t = texto(f, { agora: as(9), nome: '' });
  assert.match(t, /1 missão entregou: login novo\./);
  assert.match(t, /1 missão esperando tua aprovação: ideias de nome\./);
  assert.match(t, /1 missão parou: pitch\./);
  assert.match(t, /Eu começaria pela missão login novo, que terminou e espera tua revisão\./);
});
