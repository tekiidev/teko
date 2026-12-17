const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
if (new URLSearchParams(location.search).get('native') === '1') document.body.classList.add('native-map');

const state = {
  data: null,
  view: 'chat',
  projects: [],
  bugs: [],
  bugFilter: { projectId: '', status: '' },
  expandedBug: null,
  projectId: null,
  chat: {
    sessionId: null,
    messages: [],
    streaming: false,
    profileId: 'auto',
    modelId: '',
    projectId: null,
    status: '',
    sessions: [],
  },
};
let activeViewCleanup = null;

/* ---------------- utils ---------------- */

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

function md(src) {
  const parts = String(src ?? '').split('```');
  const out = [];
  parts.forEach((part, i) => {
    if (i % 2 === 1) {
      const nl = part.indexOf('\n');
      const code = nl === -1 ? part : part.slice(nl + 1);
      out.push(`<pre><code>${esc(code.replace(/\n$/, ''))}</code></pre>`);
      return;
    }
    let t = esc(part);
    t = t.replace(/^#{1,4} (.+)$/gm, '<h3>$1</h3>');
    t = t.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    t = t.replace(/`([^`\n]+)`/g, '<code>$1</code>');
    t = t.replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
    t = t.replace(/^\s*[-*] (.+)$/gm, '<li>$1</li>');
    t = t.replace(/(?:<li>.*<\/li>\s*)+/g, (m) => `<ul>${m}</ul>`);
    t = t
      .split(/\n{2,}/)
      .map((p) => {
        const trimmed = p.trim();
        if (!trimmed) return '';
        if (trimmed.startsWith('<ul>') || trimmed.startsWith('<h3>') || trimmed.startsWith('<pre>')) return trimmed;
        return `<p>${trimmed.replace(/\n/g, '<br>')}</p>`;
      })
      .join('');
    out.push(t);
  });
  return out.join('');
}

function fmtTokens(n) {
  const v = Number(n || 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`;
  return String(Math.round(v));
}

function fmtCost(n) {
  const v = Number(n || 0);
  if (!v) return '$0';
  if (v < 0.01) return `$${v.toFixed(4)}`;
  if (v < 1) return `$${v.toFixed(3)}`;
  return `$${v.toFixed(2)}`;
}

function highlightSnippet(text) {
  return String(text || '')
    .split(/(<<|>>)/)
    .map((part) => {
      if (part === '<<') return '<mark>';
      if (part === '>>') return '</mark>';
      return esc(part);
    })
    .join('');
}

function fmtDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return d.toLocaleDateString('pt-BR', { day: '2-digit', month: 'short' }) + ' ' + d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
}

function fmtUntil(iso) {
  const d = new Date(iso);
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  return sameDay
    ? d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function toast(message, kind = '') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = message;
  $('#toast').appendChild(el);
  setTimeout(() => el.remove(), 3200);
}

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    let msg = res.statusText;
    try {
      const j = await res.json();
      msg = j.error || msg;
    } catch { /* ignore */ }
    throw new Error(msg);
  }
  const type = res.headers.get('content-type') || '';
  return type.includes('json') ? res.json() : res.text();
}

async function copyContext({ sessionId = null, projectId = null } = {}) {
  const params = new URLSearchParams();
  if (sessionId) params.set('sessionId', sessionId);
  if (projectId) params.set('projectId', projectId);
  const result = await api(`/api/context?${params.toString()}`);
  try {
    await navigator.clipboard.writeText(result.context);
  } catch {
    const field = document.createElement('textarea');
    field.value = result.context;
    field.style.position = 'fixed';
    field.style.opacity = '0';
    document.body.appendChild(field);
    field.select();
    const copied = document.execCommand('copy');
    field.remove();
    if (!copied) throw new Error('Não foi possível acessar a área de transferência');
  }
  toast('Contexto atualizado e copiado', 'ok');
}

/* ---------------- data ---------------- */

async function loadBootstrap() {
  state.data = await api('/api/bootstrap');
  state.projects = state.data.projects;
  if (!state.projectId && state.projects[0]) state.projectId = state.projects[0].id;
  if (!state.chat.projectId) state.chat.projectId = state.projectId;
  renderShell();
  refreshPermissao();
  return state.data;
}

async function refreshUsage() {
  try {
    const usage = await api('/api/usage');
    if (state.data) state.data.usage = usage;
    renderUsageMini(usage);
  } catch { /* ignore */ }
}

/* ---------------- permissão ---------------- */

const MODOS_PERMISSAO = {
  perguntar: { nome: 'Perguntar', desc: 'Escrita e comandos pedem sua aprovação.' },
  automatico: { nome: 'Automático', desc: 'Cria e edita arquivos do projeto sem perguntar. Comandos ainda pedem.' },
  total: { nome: 'Total', desc: 'Tudo sem perguntar. Vale até fechar o Teko.' },
};

const AVISO_TOTAL = `Modo Total: os agentes vão escrever arquivos e rodar comandos neste projeto sem perguntar.

Continua valendo:
· checkpoint antes da primeira alteração (dá pra voltar tudo)
· bloqueios fixos: comando destrutivo, segredos (.env, chaves), fora do projeto
· publicar (git push, npm publish, deploy) sempre pergunta
· teto de custo e de tempo por tarefa
· desliga sozinho ao fechar o Teko

Ligar o modo Total?`;

async function modoDoProjeto(projectId) {
  if (!projectId) return 'perguntar';
  const r = await api(`/api/projects/${encodeURIComponent(projectId)}/permissao`);
  return r.modo;
}

/** Troca o modo; o Total mostra o aviso antes. Devolve o modo que ficou valendo. */
async function trocarModo(projectId, modo) {
  if (modo === 'total' && !confirm(AVISO_TOTAL)) return modoDoProjeto(projectId);
  try {
    const r = await api(`/api/projects/${encodeURIComponent(projectId)}/permissao`, {
      method: 'POST',
      body: { modo, confirmado: modo === 'total' },
    });
    toast(`Permissão: ${MODOS_PERMISSAO[r.modo].nome}`, r.modo === 'total' ? 'err' : 'ok');
    refreshPermissao();
    return r.modo;
  } catch (err) {
    toast(err.message, 'err');
    return modoDoProjeto(projectId);
  }
}

/** Selo vermelho no topo enquanto algum projeto estiver no modo Total. */
async function refreshPermissao() {
  try {
    const r = await api('/api/permissao');
    const badge = $('#total-badge');
    badge.hidden = !r.total;
    const nomes = r.projetos.map((id) => state.projects.find((p) => p.id === id)?.name || id);
    badge.title = r.total
      ? `Sem perguntar em: ${nomes.join(', ')}. Clique pra voltar ao modo salvo de cada projeto.`
      : '';
  } catch { /* servidor fora do ar: o resto da tela já avisa */ }
}

async function desligarTotal() {
  try {
    await api('/api/permissao/desligar', { method: 'POST' });
    toast('Modo Total desligado', 'ok');
  } catch (err) {
    toast(err.message, 'err');
  }
  await refreshPermissao();
  // Atualiza o que estiver na tela mostrando o modo.
  if ($('#perm-select')) $('#perm-select').value = await modoDoProjeto(state.chat.projectId).catch(() => 'perguntar');
  if ($('#perm-card')) renderPermissaoCard(state.projectId);
}

function renderUsageMini(usage) {
  const u = usage || state.data?.usage;
  if (!u) return;
  $('#mini-today').textContent = fmtTokens(u.today.tokens);
  $('#mini-week').textContent = fmtTokens(u.week.tokens);
  $('#mini-total').textContent = fmtTokens(u.total.tokens);
  $('#side-week').textContent = `${fmtTokens(u.week.tokens)} tok`;
  $('#side-cost').textContent = fmtCost(u.week.cost);
}

function renderShell() {
  renderUsageMini();
  $('#badge-projects').textContent = state.projects.length;
  $('#side-version').textContent = `v${state.data.version}`;
  $('#dot-status').className = 'dot';
  api('/api/bugs?status=aberto').then((bugs) => {
    $('#badge-bugs').textContent = bugs.length;
    state.bugs = bugs;
  }).catch(() => {});
}

/* ---------------- routing ---------------- */

const TITLES = {
  chat: 'Chat',
  usage: 'Uso',
  projects: 'Projetos',
  bugs: 'Bugs',
  models: 'Modelos',
  connections: 'Conexões',
  map: 'Mapa de contexto',
  missoes: 'Missões',
};

function setView(view) {
  activeViewCleanup?.();
  activeViewCleanup = null;
  state.view = view;
  $('#view-title').textContent = TITLES[view] || view;
  $$('#nav button').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  if (location.hash !== `#${view}`) history.replaceState(null, '', `#${view}`);
  renderView();
}

function renderView() {
  if (state.view === 'chat') return mountChat();
  if (state.view === 'missoes') return mountMissoes();
  if (state.view === 'usage') return mountUsage();
  if (state.view === 'projects') return mountProjects();
  if (state.view === 'bugs') return mountBugs();
  if (state.view === 'models') return mountModels();
  if (state.view === 'connections') return mountConnections();
  if (state.view === 'map') {
    mountContextMap().then((cleanup) => {
      if (state.view === 'map') activeViewCleanup = cleanup;
      else cleanup?.();
    });
    return;
  }
}

/* ---------------- missões ---------------- */

const ESTADO_MISSAO = {
  proposta: ['esperando tua aprovação', 'var(--amber)'],
  fila: ['na fila', 'var(--cyan)'],
  rodando: ['rodando', 'var(--accent)'],
  nuvem: ['no GitHub Actions', 'var(--accent)'],
  pronta: ['pronta', 'var(--green)'],
  falhou: ['parou', 'var(--red)'],
  cancelada: ['cancelada', 'var(--dim)'],
  interrompida: ['interrompida', 'var(--amber)'],
};
const ESTADO_PASSO = { pendente: '○', rodando: '◐', ok: '●', erro: '✕', pulado: '–' };

function chipMissao(status) {
  const [txt, cor] = ESTADO_MISSAO[status] || [status, 'var(--muted)'];
  return `<span class="chip" style="color:${cor};border-color:${cor}">${esc(txt)}</span>`;
}

async function atualizarBadgeMissoes() {
  try {
    const lista = await api('/api/missoes');
    const pendentes = lista.filter((m) => ['proposta', 'fila', 'rodando', 'nuvem', 'interrompida'].includes(m.status)).length;
    $('#badge-missoes').textContent = pendentes;
    return lista;
  } catch {
    return null;
  }
}

async function mountMissoes() {
  const tipos = await api('/api/missoes/tipos');
  const aberta = new Set();
  $('#view').innerHTML = `
    <div class="view-pad">
      <div class="row wrap" style="margin-bottom:14px">
        <p class="muted small" style="margin:0">O Teko divide a missão em passos e cada passo vai pra uma IA. Quem critica é sempre de outra empresa. Nada começa sem você aprovar, e código fica numa branch separada, sem merge.</p>
        <span class="grow"></span>
        <button class="btn primary sm" id="nova-missao">+ Nova missão</button>
      </div>

      <div class="card hidden" id="missao-form">
        <div class="card-head"><h2>Nova missão</h2></div>
        <div class="card-body">
          <div class="grid" style="grid-template-columns:1fr 1fr">
            <label class="field"><span>Tipo</span><select id="m-tipo">${tipos.map((t) => `<option value="${esc(t.tipo)}">${esc(t.nome)}</option>`).join('')}</select></label>
            <label class="field"><span>Projeto</span><select id="m-projeto"><option value="">—</option>${state.projects.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}</select></label>
          </div>
          <p class="muted small" id="m-desc" style="margin:8px 0 0"></p>
          <label class="field" style="margin-top:10px"><span>Objetivo</span><textarea id="m-objetivo" rows="4" placeholder="O que a missão tem que entregar, com todo o contexto"></textarea></label>
          <label class="field" style="margin-top:10px"><span>Pronto quando (opcional)</span><input id="m-pronto" placeholder="Ex.: testes passando e README atualizado"></label>
          <div class="hidden" id="m-nuvem-campo" style="margin-top:10px">
            <label class="row" style="gap:8px"><input type="checkbox" id="m-nuvem"> <span>Rodar no GitHub Actions (o computador pode desligar; sai um PR em rascunho)</span></label>
            <div class="small" id="m-nuvem-estado" style="margin-top:6px"></div>
          </div>
          <label class="field hidden" style="margin-top:10px" id="m-comando-campo"><span>Comando que o juiz roda no worktree (vazio = só revisão)</span><input id="m-comando" class="mono" placeholder="npm ci && npm test"></label>
          <div class="grid" style="grid-template-columns:1fr 1fr;margin-top:10px">
            <label class="field"><span>Teto de custo (US$)</span><input id="m-usd" type="number" min="0.1" step="0.1"></label>
            <label class="field"><span>Teto de tempo (min)</span><input id="m-min" type="number" min="1" step="1"></label>
          </div>
          <button class="btn primary sm" style="margin-top:12px" id="m-criar">Criar proposta</button>
        </div>
      </div>

      <div id="missoes-lista"></div>

      <details class="card" id="placar" style="margin-top:14px">
        <summary class="card-head" style="cursor:pointer"><h2>Placar das IAs</h2><span class="muted small">últimos 90 dias</span></summary>
        <div class="card-body" id="placar-corpo"><p class="muted small">Carregando…</p></div>
      </details>
    </div>`;

  const tipoAtual = () => tipos.find((t) => t.tipo === $('#m-tipo').value);
  // GitHub Actions: mostra o que falta no repositório e deixa resolver com um clique (cada um pergunta antes).
  const nuvemMarcada = () => $('#m-tipo').value === 'codigo' && $('#m-nuvem').checked;
  const mostrarNuvem = async () => {
    const alvo = $('#m-nuvem-estado');
    alvo.innerHTML = '';
    if (!nuvemMarcada()) return;
    const pid = $('#m-projeto').value;
    if (!pid) { alvo.textContent = 'Escolha um projeto ligado a um repositório do GitHub.'; return; }
    alvo.innerHTML = '<span class="muted">Conferindo o repositório…</span>';
    try {
      const e = await api(`/api/missoes/nuvem?projectId=${encodeURIComponent(pid)}`);
      if (!e.repo) { alvo.textContent = 'Esse projeto não tem repositório do GitHub (dá pra ligar em Projetos).'; return; }
      const botoes = [
        !e.instalado || !e.atualizado ? `<button class="btn sm" data-nuvem="instalar">${e.instalado ? 'Atualizar' : 'Instalar'} no ${esc(e.repo)} (abre PR)</button>` : '',
        e.chaveClaude === false ? '<button class="btn sm" data-nuvem="segredo" data-nome="ANTHROPIC_API_KEY">Copiar minha chave Anthropic pros secrets</button>' : '',
        e.revisao === false ? '<button class="btn sm" data-nuvem="segredo" data-nome="OPENAI_API_KEY">Copiar minha chave OpenAI pros secrets (revisão)</button>' : '',
      ].join(' ');
      alvo.innerHTML = e.pronto
        ? `<span style="color:var(--green)">${esc(e.repo)} pronto.</span>${e.revisao === false ? ' <span class="muted">Sem OPENAI_API_KEY: roda sem revisão de outra empresa.</span>' : ''} ${botoes}`
        : `<span style="color:var(--amber)">Falta: ${esc(e.falta.join('; '))}.</span> ${botoes}`;
    } catch (err) {
      alvo.textContent = `Não consegui conferir: ${err.message}`;
    }
  };
  $('#m-nuvem-estado').onclick = async (ev) => {
    const b = ev.target.closest('[data-nuvem]');
    if (!b) return;
    const projectId = $('#m-projeto').value;
    const pergunta = b.dataset.nuvem === 'instalar'
      ? 'Abrir um PR no repositório com o workflow e o script das missões? Nada é mergeado: você faz o merge.'
      : `Copiar a chave do Teko pro secret ${b.dataset.nome} do repositório? Fica guardada só nos secrets do GitHub.`;
    if (!confirm(pergunta)) return;
    try {
      const r = await api(`/api/missoes/nuvem/${b.dataset.nuvem}`, { method: 'POST', body: { projectId, nome: b.dataset.nome } });
      toast(r.pr ? `PR aberto: ${r.pr}` : 'Secret configurado.');
      if (r.pr) window.open(r.pr, '_blank');
      mostrarNuvem();
    } catch (err) {
      toast(err.message, 'err');
    }
  };
  $('#m-nuvem').onchange = () => { sugerirComando(); mostrarNuvem(); };

  // Time e nuvem: sugere o comando de teste do projeto (dá pra trocar ou apagar).
  const sugerirComando = async () => {
    $('#m-nuvem-campo').classList.toggle('hidden', $('#m-tipo').value !== 'codigo');
    const time = $('#m-tipo').value === 'time' || nuvemMarcada();
    $('#m-comando-campo').classList.toggle('hidden', !time);
    if (!time) return;
    const pid = $('#m-projeto').value;
    try {
      const r = pid ? await api(`/api/missoes/comando?projectId=${encodeURIComponent(pid)}`) : { comando: null };
      $('#m-comando').value = r.comando || '';
    } catch { /* sem sugestão */ }
  };
  const mostrarTipo = () => {
    const t = tipoAtual();
    $('#m-desc').textContent = `${t.descricao} Passos: ${t.passos.join(' → ')}.`;
    $('#m-usd').placeholder = String(t.tetoUsd);
    $('#m-min').placeholder = String(t.tetoMin);
    sugerirComando();
  };
  $('#m-tipo').onchange = () => { mostrarTipo(); mostrarNuvem(); };
  $('#m-projeto').onchange = () => { sugerirComando(); mostrarNuvem(); };
  if (state.projectId) $('#m-projeto').value = state.projectId;
  mostrarTipo();
  $('#nova-missao').onclick = () => $('#missao-form').classList.toggle('hidden');
  $('#m-criar').onclick = async () => {
    const objetivo = $('#m-objetivo').value.trim();
    if (!objetivo) return toast('Diga o objetivo da missão', 'err');
    try {
      const m = await api('/api/missoes', {
        method: 'POST',
        body: {
          tipo: $('#m-tipo').value, objetivo, pronto: $('#m-pronto').value,
          projectId: $('#m-projeto').value || null,
          tetoUsd: Number($('#m-usd').value) || null, tetoMin: Number($('#m-min').value) || null,
          ...($('#m-tipo').value === 'time' || nuvemMarcada() ? { comando: $('#m-comando').value.trim() || null } : {}),
          nuvem: nuvemMarcada(),
        },
      });
      $('#m-objetivo').value = '';
      $('#m-pronto').value = '';
      $('#missao-form').classList.add('hidden');
      aberta.add(m.id);
      toast('Proposta criada. Aprove pra começar.');
      desenhar();
    } catch (err) {
      toast(err.message, 'err');
    }
  };

  const detalhes = new Map();
  async function desenhar() {
    const lista = await atualizarBadgeMissoes();
    if (!lista || state.view !== 'missoes') return;
    await Promise.all([...aberta].map(async (id) => {
      try { detalhes.set(id, await api(`/api/missoes/${id}`)); } catch { aberta.delete(id); }
    }));
    const alvo = $('#missoes-lista');
    if (!alvo) return;
    // Não redesenha um <details> aberto pelo usuário: guarda quais estavam abertos.
    const abertos = new Set($$('#missoes-lista details[open]').map((d) => d.dataset.k));
    alvo.innerHTML = lista.length ? lista.map((m) => cartaoMissao(m, aberta.has(m.id) ? detalhes.get(m.id) : null)).join('')
      : '<div class="empty">Nenhuma missão ainda. Crie uma ou peça pro Teko no chat ou por voz.</div>';
    $$('#missoes-lista details').forEach((d) => { if (abertos.has(d.dataset.k)) d.open = true; });
  }

  $('#missoes-lista').onclick = async (e) => {
    const acao = e.target.closest('[data-acao]');
    if (acao) {
      const { acao: a, id } = acao.dataset;
      if (a === 'cancelar' && !confirm('Cancelar a missão? O que já rodou fica registrado.')) return;
      try {
        await api(`/api/missoes/${id}/${a}`, { method: 'POST' });
        aberta.add(id);
        desenhar();
      } catch (err) {
        toast(err.message, 'err');
      }
      return;
    }
    const topo = e.target.closest('[data-abrir]');
    if (topo) {
      const id = topo.dataset.abrir;
      if (aberta.has(id)) aberta.delete(id); else aberta.add(id);
      desenhar();
    }
  };

  $('#placar').addEventListener('toggle', (e) => { if (e.target.open) desenharPlacar(); });

  desenhar();
  const timer = setInterval(desenhar, 3000);
  activeViewCleanup = () => clearInterval(timer);
}

const pctOu = (v) => (v == null ? '—' : `${v}%`);

async function desenharPlacar() {
  const alvo = $('#placar-corpo');
  try {
    const p = await api('/api/placar');
    if (!p.autores.length && !p.revisores.length) {
      alvo.innerHTML = '<p class="muted small" style="margin:0">Ainda sem dado. Cada revisão de código, nota de crítica e rodada de testes das missões entra aqui.</p>';
      return;
    }
    alvo.innerHTML = `
      <p class="muted small" style="margin:0 0 10px">Com 5 revisões ou mais de cada revisor, o Teko passa a escolher primeiro o que responde no formato e acha mais problema médio ou grave. Nas missões de texto, troca quem gera quando outro modelo tem nota média meio ponto maior em pelo menos 3 críticas.</p>
      <h3 class="small" style="margin:0 0 6px">Quem fez</h3>
      <table class="small"><thead><tr><th>Modelo</th><th>Tipo</th><th>Revisões</th><th>Aprovado</th><th>Graves</th><th>Nota</th><th>Testes ok</th><th>Mais erro em</th></tr></thead><tbody>
        ${p.autores.map((a) => `<tr><td class="mono">${esc(a.modelId)}</td><td>${esc(a.tipo)}</td><td>${a.revisoes}</td><td>${pctOu(a.aprovacao)}</td><td>${a.graves}</td>
          <td>${a.nota == null ? '—' : `${a.nota} (${a.notas})`}</td><td>${a.testes ? `${pctOu(a.testesOk)} de ${a.testes}` : '—'}</td><td>${esc(a.areas.join(', ') || '—')}</td></tr>`).join('')}
      </tbody></table>
      <h3 class="small" style="margin:14px 0 6px">Quem revisou</h3>
      <table class="small"><thead><tr><th>Modelo</th><th>Revisões</th><th>No formato</th><th>Achados por revisão</th><th>Custo médio</th></tr></thead><tbody>
        ${p.revisores.map((r) => `<tr><td class="mono">${esc(r.modelId)}</td><td>${r.revisoes}</td><td>${pctOu(r.validas)}</td><td>${r.achados ?? '—'}</td><td>US$ ${Number(r.custoMedio || 0).toFixed(4)}</td></tr>`).join('')}
      </tbody></table>`;
  } catch (err) {
    alvo.innerHTML = `<p class="muted small" style="margin:0">Não consegui ler o placar: ${esc(err.message)}</p>`;
  }
}

function cartaoMissao(m, d) {
  const botoes = [
    m.status === 'proposta' ? `<button class="btn primary sm" data-acao="aprovar" data-id="${esc(m.id)}">Aprovar e começar</button>` : '',
    ['interrompida', 'falhou'].includes(m.status) ? `<button class="btn sm" data-acao="retomar" data-id="${esc(m.id)}">Retomar</button>` : '',
    ['proposta', 'fila', 'rodando', 'nuvem', 'interrompida', 'falhou'].includes(m.status) ? `<button class="btn sm" data-acao="cancelar" data-id="${esc(m.id)}">Cancelar</button>` : '',
  ].join('');
  const corpo = d ? `
    <div class="card-body">
      <p class="small" style="margin:0 0 10px;white-space:pre-wrap">${esc(d.objetivo)}${d.pronto ? `\n<span class="muted">Pronto quando: ${esc(d.pronto)}</span>` : ''}</p>
      ${d.tipo === 'time' ? `<p class="small" style="margin:0 0 10px">${d.comando ? `O juiz roda no worktree: <code>${esc(d.comando)}</code>` : 'Sem comando de teste: o juiz só junta e revisa.'}</p>` : ''}
      ${d.onde === 'nuvem' ? `<p class="small" style="margin:0 0 10px">No GitHub Actions de <span class="mono">${esc(d.repo)}</span>${d.comando ? `, testes: <code>${esc(d.comando)}</code>` : ', sem comando de teste'}.
        ${d.run_url ? `<a href="${esc(d.run_url)}" target="_blank" rel="noopener">Ver o run</a>` : ''} ${d.pr_url ? `· <a href="${esc(d.pr_url)}" target="_blank" rel="noopener">PR em rascunho</a>` : ''}</p>` : ''}
      ${d.passos.map((p) => `
        <details data-k="${esc(p.id)}" style="margin:6px 0">
          <summary class="small"><span class="mono">${ESTADO_PASSO[p.status] || '?'}</span> ${p.ordem + 1}. <b>${esc(p.titulo)}</b>
            ${p.grupo != null ? '<span class="chip" title="roda ao mesmo tempo que os outros agentes">em paralelo</span>' : ''}
            <span class="muted">${p.label ? `· ${esc(p.label)}` : ''}${p.ms ? ` · ${Math.round(p.ms / 1000)}s` : ''}${p.custo ? ` · ${fmtCost(p.custo)}` : ''}${p.branch ? ` · <span class="mono">${esc(p.branch)}</span>` : ''}</span>
            ${p.aviso ? `<span style="color:var(--amber)"> · ${esc(p.aviso)}</span>` : ''}</summary>
          ${p.saida ? `<div class="msg small" style="margin-top:6px">${md(p.saida)}</div>` : ''}
        </details>`).join('')}
      ${d.erro ? `<div class="banner" style="margin-top:10px">${esc(d.erro)}</div>` : ''}
      ${d.relatorio ? `<div style="margin-top:12px"><h3 style="margin:0 0 6px">Relatório</h3><div class="msg">${md(d.relatorio)}</div></div>` : ''}
    </div>` : '';
  return `
    <div class="card" style="margin-bottom:10px">
      <div class="card-head row wrap" style="gap:8px;cursor:pointer" data-abrir="${esc(m.id)}">
        <h2 style="margin:0">${esc(m.titulo)}</h2>
        <span class="chip">${esc(m.nomeTipo)}</span>
        ${chipMissao(m.status)}
        <span class="muted small mono">${m.feitos ?? '?'}/${m.total ?? '?'} passos · ${fmtCost(m.custo)} de ${fmtCost(m.teto_usd)} · ${fmtDate(m.created_at)}</span>
        <span class="grow"></span>
        ${botoes}
      </div>
      ${corpo}
    </div>`;
}

/* ---------------- context map ---------------- */

async function mountContextMap() {
  const native = new URLSearchParams(location.search).get('native') === '1';
  // Grupos seguem as Joias do Infinito; os nós são desenhados como no grafo do Obsidian.
  const groups = [
    { type: 'root', gem: 'Núcleo', label: 'Teko' },
    { type: 'project', gem: 'Espaço', label: 'Projeto' },
    { type: 'session', gem: 'Mente', label: 'Conversa' },
    { type: 'decision', gem: 'Alma', label: 'Decisão' },
    { type: 'memory', gem: 'Tempo', label: 'Memória' },
    { type: 'branch', gem: 'Realidade', label: 'Ramificação' },
    { type: 'bug', gem: 'Poder', label: 'Bug' },
  ];
  const colors = { root: '#9bf7ff', project: '#397dff', session: '#ffd719', decision: '#ff9b19', memory: '#28e34e', branch: '#f23d35', bug: '#b14dff' };
  const defaults = { hidden: [], local: false, depth: 1, labels: 0.7, nodeSize: 1, linkWidth: 1, repel: 1, linkDistance: 1, center: 1 };
  const settings = { ...defaults };
  try { Object.assign(settings, JSON.parse(localStorage.getItem('teko.graph') || '{}')); } catch { /* sem preferências salvas */ }
  const saveSettings = () => { try { localStorage.setItem('teko.graph', JSON.stringify(settings)); } catch { /* armazenamento indisponível */ } };
  const range = (key, label, min, max, step) => `<label class="graph-range"><span>${label}</span><input type="range" data-setting="${key}" min="${min}" max="${max}" step="${step}" /></label>`;

  $('#view').innerHTML = `
    <div class="view-pad context-map-page">
      <div class="map-toolbar">
        <div><h2>Mapa neural do Teko</h2><p>PROTOCOLO J.A.R.V.I.S. · JOIAS DO INFINITO ONLINE</p></div>
        <div class="map-actions">
          <input id="map-search" type="search" placeholder="Buscar em projetos e contexto…" aria-label="Buscar contexto" />
          ${native ? '<button class="btn" id="map-close">Fechar mapa</button>' : '<button class="btn" id="map-camera">◎ Ativar gesto T</button>'}
          <button class="btn" id="map-refresh">↻ Atualizar</button>
          <button class="btn" id="map-help" aria-label="Ajuda: comandos e gestos" title="Comandos e gestos (?)">?</button>
        </div>
      </div>
      <div class="map-workspace">
        <div class="map-stage" id="map-stage">
          <canvas id="context-canvas" aria-label="Mapa visual do contexto"></canvas>
          <video id="context-camera" playsinline muted></video>
          <div class="map-cursor" id="map-cursor" hidden></div>
          <div class="map-hud"><span id="map-count">Carregando rede…</span><span id="map-camera-status">Câmera desligada</span></div>
          <div class="graph-panel" id="graph-panel" hidden>
            <section><h4>Filtros</h4>
              <label class="graph-toggle"><input type="checkbox" data-setting="local" /> <span>Grafo local do nó selecionado</span></label>
              ${range('depth', 'Profundidade', 1, 4, 1)}
            </section>
            <section><h4>Exibição</h4>
              ${range('labels', 'Rótulos a partir do zoom', 0.2, 2, 0.05)}
              ${range('nodeSize', 'Tamanho dos nós', 0.5, 2.5, 0.05)}
              ${range('linkWidth', 'Espessura das ligações', 0.3, 3, 0.05)}
            </section>
            <section><h4>Forças</h4>
              ${range('repel', 'Repulsão', 0.2, 3, 0.05)}
              ${range('linkDistance', 'Distância das ligações', 0.3, 3, 0.05)}
              ${range('center', 'Força do centro', 0, 3, 0.05)}
            </section>
            <div class="graph-panel-actions"><button class="btn sm" id="graph-reset">Restaurar padrão</button><button class="btn sm" id="graph-shake">Reorganizar</button></div>
          </div>
          <div class="map-zoom"><button id="map-settings" aria-label="Configurações do grafo" aria-expanded="false">⚙</button><button id="map-zoom-in" aria-label="Aproximar">+</button><button id="map-zoom-out" aria-label="Afastar">−</button><button id="map-fit" aria-label="Enquadrar mapa">⌖</button></div>
        </div>
        <aside class="map-inspector" id="map-inspector"></aside>
        <div class="map-help" id="map-help-panel" hidden role="dialog" aria-label="Comandos e gestos do Teko"></div>
      </div>
      <div class="map-legend"><strong class="map-legend-title">INFINITY PROTOCOL</strong>${groups.map((g) => `<button type="button" class="map-group" data-group="${g.type}"><i class="${g.type}"></i> ${g.gem} · ${g.label}</button>`).join('')}<span class="map-legend-archive"><span class="ego"><i></i> Ego</span><span class="death"><i></i> Morte</span></span><span class="map-local-note">Busca e gestos rodam no Mac; nenhum vídeo é enviado.</span></div>
    </div>`;

  const canvas = $('#context-canvas');
  const ctx = canvas.getContext('2d');
  const stage = $('#map-stage');
  const emptyInspector = '<div class="map-empty"><span>✳</span><strong>Explore sua rede</strong><p>Passe o mouse para ver as conexões, arraste nós para reorganizar, clique para ver detalhes e dê dois cliques numa conversa para abri-la.</p></div>';
  $('#map-inspector').innerHTML = emptyInspector;
  const view = { nodes: [], edges: [], byId: new Map(), selected: null, hovered: null, query: '', scale: 1, x: 0, y: 0, pointer: null, dragNode: null, panning: false, moved: false, searchTimer: null, frame: 0, landmarker: null, cameraStream: null, handBase: null, tStartedAt: 0, gestureOpened: false, loaded: false };
  let disposed = false;
  let searchRequest = 0;

  const rgba = (hex, alpha) => {
    const n = Number.parseInt(hex.slice(1), 16);
    return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${alpha})`;
  };
  // Joias pixeladas (mesma família de cores da legenda), desenhadas uma vez e escaladas sem suavizar.
  const gemPalettes = {
    project: ['#092359', '#1458e6', '#397dff', '#d9efff'],
    session: ['#704300', '#eab400', '#fff03b', '#fff8c2'],
    decision: ['#7b3100', '#e8750b', '#ffac31', '#fff1a0'],
    memory: ['#07521e', '#12b93c', '#55f36b', '#d5ffbb'],
    branch: ['#64131d', '#df1b28', '#ff4d42', '#ffd0ab'],
    bug: ['#3e075f', '#8e13db', '#cb43ff', '#f5c5ff'],
  };
  const gemPixels = ['0001000', '0011100', '0111110', '1111111', '1122211', '1123321', '1123321', '0112210', '0011100', '0001000'];
  const gemSprites = Object.fromEntries(Object.entries(gemPalettes).map(([type, palette]) => {
    const sprite = document.createElement('canvas');
    sprite.width = 7; sprite.height = gemPixels.length;
    const g = sprite.getContext('2d');
    gemPixels.forEach((row, y) => [...row].forEach((shade, x) => { if (shade !== '0') { g.fillStyle = palette[Number(shade)]; g.fillRect(x, y, 1, 1); } }));
    return [type, sprite];
  }));
  function drawNodeShape(node, x, y, r, color, glow) {
    if (node.type === 'root') {
      // Núcleo: reator circular.
      ctx.shadowColor = color; ctx.shadowBlur = glow ? 26 : 16;
      ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fillStyle = '#081722'; ctx.fill();
      ctx.lineWidth = r * 0.14; ctx.strokeStyle = color; ctx.stroke();
      ctx.shadowBlur = 0;
      ctx.beginPath(); ctx.arc(x, y, r * 0.62, 0, Math.PI * 2); ctx.fillStyle = rgba(color, 0.22); ctx.fill();
      ctx.beginPath(); ctx.arc(x, y, r * 0.28, 0, Math.PI * 2); ctx.fillStyle = 'rgba(255,255,255,.9)'; ctx.fill();
      ctx.beginPath(); ctx.arc(x, y, r * 1.35, 0, Math.PI * 2); ctx.lineWidth = r * 0.05; ctx.strokeStyle = rgba(color, 0.4); ctx.stroke();
      return;
    }
    const sprite = gemSprites[node.type];
    if (!sprite) { ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fillStyle = color; ctx.fill(); return; }
    const height = r * 2.3, width = height * 0.7;
    ctx.imageSmoothingEnabled = false;
    ctx.shadowColor = color; ctx.shadowBlur = glow ? 16 : 6;
    ctx.drawImage(sprite, x - width / 2, y - height / 2, width, height);
    ctx.shadowBlur = 0;
  }

  /* ---- simulação de forças (no estilo d3-force, sem dependências) ---- */
  const bodies = new Map();
  let shown = [], links = [], neighbors = new Map();
  let alpha = 0, alphaTarget = 0, raf = 0, fade = 0, fadeFocus = null;

  function computeVisible() {
    const hidden = new Set(settings.hidden);
    let ids = new Set(view.nodes.filter((n) => !hidden.has(n.type)).map((n) => n.id));
    if (settings.local && view.selected && ids.has(view.selected)) {
      const adjacency = new Map();
      for (const e of view.edges) {
        if (!ids.has(e.source) || !ids.has(e.target)) continue;
        if (!adjacency.has(e.source)) adjacency.set(e.source, []);
        if (!adjacency.has(e.target)) adjacency.set(e.target, []);
        adjacency.get(e.source).push(e.target); adjacency.get(e.target).push(e.source);
      }
      const reached = new Set([view.selected]);
      let frontier = [view.selected];
      for (let d = 0; d < settings.depth; d++) {
        const next = [];
        for (const id of frontier) for (const other of adjacency.get(id) || []) if (!reached.has(other)) { reached.add(other); next.push(other); }
        frontier = next;
      }
      ids = reached;
    }
    shown = view.nodes.filter((n) => ids.has(n.id));
    links = view.edges.filter((e) => ids.has(e.source) && ids.has(e.target) && e.source !== e.target);
    neighbors = new Map(shown.map((n) => [n.id, new Set()]));
    for (const l of links) { neighbors.get(l.source).add(l.target); neighbors.get(l.target).add(l.source); }
    shown.forEach((n, i) => {
      if (bodies.has(n.id)) return;
      const anchor = [...neighbors.get(n.id)].map((id) => bodies.get(id)).find(Boolean);
      if (anchor) {
        const angle = Math.random() * Math.PI * 2, dist = 20 + Math.random() * 30;
        bodies.set(n.id, { x: anchor.x + Math.cos(angle) * dist, y: anchor.y + Math.sin(angle) * dist, vx: 0, vy: 0, fx: null, fy: null });
      } else {
        const r = 14 * Math.sqrt(0.5 + i), angle = i * Math.PI * (3 - Math.sqrt(5));
        bodies.set(n.id, { x: r * Math.cos(angle), y: r * Math.sin(angle), vx: 0, vy: 0, fx: null, fy: null });
      }
    });
  }
  const degree = (id) => neighbors.get(id)?.size || 0;
  const radius = (node) => (node.type === 'root' ? 13 : 5.5 + Math.sqrt(degree(node.id)) * 1.8) * settings.nodeSize;

  function tick() {
    const list = shown.map((n) => bodies.get(n.id));
    const charge = -280 * settings.repel;
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      for (let j = i + 1; j < list.length; j++) {
        const b = list[j];
        let dx = b.x - a.x, dy = b.y - a.y, d2 = dx * dx + dy * dy;
        if (d2 > 900000) continue;
        if (d2 < 1) { dx = Math.random() - 0.5; dy = Math.random() - 0.5; d2 = dx * dx + dy * dy + 1; }
        const f = (charge * alpha) / d2;
        a.vx += dx * f; a.vy += dy * f; b.vx -= dx * f; b.vy -= dy * f;
      }
    }
    for (const l of links) {
      const s = bodies.get(l.source), t = bodies.get(l.target);
      const ds = degree(l.source), dt = degree(l.target);
      const target = (view.byId.get(l.target)?.type === 'project' ? 95 : 65) * settings.linkDistance;
      let x = t.x + t.vx - s.x - s.vx, y = t.y + t.vy - s.y - s.vy;
      const len = Math.hypot(x, y) || 1;
      const k = ((len - target) / len) * alpha * (1 / Math.max(1, Math.min(ds, dt)));
      x *= k; y *= k;
      const bias = ds / (ds + dt || 1);
      t.vx -= x * bias; t.vy -= y * bias; s.vx += x * (1 - bias); s.vy += y * (1 - bias);
    }
    const pull = 0.035 * settings.center * alpha;
    for (const b of list) {
      b.vx -= b.x * pull; b.vy -= b.y * pull;
      if (b.fx != null) { b.x = b.fx; b.y = b.fy; b.vx = 0; b.vy = 0; continue; }
      b.vx *= 0.6; b.vy *= 0.6; b.x += b.vx; b.y += b.vy;
    }
    alpha += (alphaTarget - alpha) * 0.0228;
  }
  const focusId = () => view.dragNode || view.hovered;
  function frame() {
    raf = 0;
    if (disposed || !canvas.isConnected) return;
    const simulating = alpha > 0.004 || alphaTarget > 0;
    if (simulating) tick();
    const focus = focusId();
    if (focus) fadeFocus = focus;
    const goal = focus ? 1 : 0;
    fade += (goal - fade) * 0.18;
    if (Math.abs(goal - fade) < 0.01) { fade = goal; if (!focus) fadeFocus = null; }
    draw();
    if (simulating || fade !== goal) raf = requestAnimationFrame(frame);
  }
  const requestFrame = () => { if (!raf && !disposed) raf = requestAnimationFrame(frame); };
  const kick = (value = 0.3) => { alpha = Math.max(alpha, value); requestFrame(); };

  /* ---- desenho ---- */
  const searchResults = () => {
    const query = view.query.trim().toLocaleLowerCase('pt-BR');
    return query ? view.nodes.filter((node) => `${node.label} ${node.detail || ''}`.toLocaleLowerCase('pt-BR').includes(query)) : [];
  };
  function resize() {
    if (!canvas.isConnected) return;
    const rect = stage.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(rect.width * dpr); canvas.height = Math.round(rect.height * dpr);
    canvas.style.width = `${rect.width}px`; canvas.style.height = `${rect.height}px`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); draw();
  }
  function draw() {
    if (!canvas.isConnected) return;
    const w = stage.clientWidth, h = stage.clientHeight;
    ctx.clearRect(0, 0, w, h);
    ctx.save(); ctx.translate(w / 2 + view.x, h / 2 + view.y); ctx.scale(view.scale, view.scale);
    const focus = fadeFocus, near = focus ? neighbors.get(focus) || new Set() : null;
    const focusColor = focus ? colors[view.byId.get(focus)?.type] || '#9bf7ff' : null;
    const searching = Boolean(view.query.trim());
    const matches = new Set(searchResults().map((n) => n.id));
    const isNear = (id) => !focus || id === focus || near.has(id);
    const lineScale = 1 / Math.sqrt(view.scale);

    for (const l of links) {
      const a = bodies.get(l.source), b = bodies.get(l.target);
      const touches = focus && (l.source === focus || l.target === focus);
      let opacity = touches ? 0.35 + 0.5 * fade : 0.35 * (1 - 0.8 * fade);
      if (searching && !matches.has(l.source) && !matches.has(l.target)) opacity *= 0.25;
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y);
      ctx.strokeStyle = touches ? rgba(focusColor, opacity) : `rgba(148,160,180,${opacity})`;
      ctx.lineWidth = settings.linkWidth * (touches ? 1.7 : 1) * lineScale;
      ctx.stroke();
    }
    const labelAt = (node) => {
      const threshold = settings.labels * (node.type === 'root' || node.type === 'project' ? 0.55 : 1);
      return Math.max(0, Math.min(1, (view.scale - threshold) / (threshold * 0.45)));
    };
    const labelQueue = [];
    for (const node of shown) {
      const b = bodies.get(node.id), r = radius(node), color = colors[node.type] || '#a8b6c8';
      let opacity = isNear(node.id) ? 1 : 1 - 0.82 * fade;
      if (searching && !matches.has(node.id)) opacity *= 0.18;
      ctx.globalAlpha = opacity;
      drawNodeShape(node, b.x, b.y, r, color, node.id === focus || matches.has(node.id));
      if (node.id === view.selected) { ctx.beginPath(); ctx.arc(b.x, b.y, r * 1.3 + 3.5 * lineScale, 0, Math.PI * 2); ctx.strokeStyle = 'rgba(235,245,255,.85)'; ctx.lineWidth = 1.4 * lineScale; ctx.stroke(); }
      let labelOpacity = labelAt(node);
      if (focus && isNear(node.id)) labelOpacity = Math.max(labelOpacity, fade);
      if (matches.has(node.id) || node.id === view.selected) labelOpacity = 1;
      labelOpacity *= opacity;
      if (labelOpacity > 0.02) labelQueue.push({ node, b, r, labelOpacity });
    }
    ctx.globalAlpha = 1;
    const fontSize = 12 / Math.sqrt(view.scale);
    ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    for (const { node, b, r, labelOpacity } of labelQueue) {
      ctx.font = `${node.type === 'root' || node.type === 'project' ? 600 : 450} ${fontSize}px system-ui`;
      const text = node.label.length > 32 ? `${node.label.slice(0, 30)}…` : node.label;
      ctx.lineWidth = 3 * lineScale; ctx.strokeStyle = `rgba(6,10,16,${0.8 * labelOpacity})`;
      ctx.strokeText(text, b.x, b.y + r * 1.35 + 3 * lineScale);
      ctx.fillStyle = `rgba(222,230,240,${labelOpacity})`;
      ctx.fillText(text, b.x, b.y + r * 1.35 + 3 * lineScale);
    }
    ctx.restore();
  }
  function fitMap() {
    const points = shown.map((n) => bodies.get(n.id)).filter(Boolean);
    if (!points.length) return;
    const xs = points.map((p) => p.x), ys = points.map((p) => p.y);
    const width = Math.max(240, Math.max(...xs) - Math.min(...xs) + 100), height = Math.max(200, Math.max(...ys) - Math.min(...ys) + 100);
    view.scale = Math.min(1.6, Math.max(0.15, Math.min((stage.clientWidth - 60) / width, (stage.clientHeight - 60) / height)));
    view.x = -(Math.min(...xs) + Math.max(...xs)) / 2 * view.scale; view.y = -(Math.min(...ys) + Math.max(...ys)) / 2 * view.scale;
    requestFrame();
  }
  function centerOn(id) {
    const b = bodies.get(id); if (!b) return;
    view.x = -b.x * view.scale; view.y = -b.y * view.scale; requestFrame();
  }
  function updateCount() {
    const results = searchResults();
    $('#map-count').textContent = `${shown.length} nós · ${links.length} ligações${settings.local && view.selected ? ' · grafo local' : ''}${view.query ? ` · ${results.length} encontrados` : ''}`;
  }

  /* ---- inspetor e busca ---- */
  function selectNode(node) {
    view.selected = node.id;
    if (settings.local) { computeVisible(); updateCount(); kick(0.4); }
    showInspector(node); requestFrame();
  }
  function showInspector(node) {
    const project = view.nodes.find((n) => n.type === 'project' && n.projectId === node.projectId);
    const labels = { root: 'Núcleo Teko', project: 'Joia do Espaço · Projeto', session: 'Joia da Mente · Conversa', decision: 'Joia da Alma · Decisão', memory: 'Joia do Tempo · Memória', branch: 'Joia da Realidade · Ramificação', bug: 'Joia do Poder · Bug' };
    const connected = [...(neighbors.get(node.id) || [])].map((id) => view.byId.get(id)).filter(Boolean);
    const linkList = connected.length ? `<div class="map-links"><div class="map-detail-kicker">Conexões · ${connected.length}</div>${connected.map((n) => `<button type="button" class="map-link" data-node="${esc(n.id)}"><i style="background:${colors[n.type]}"></i><span>${esc(n.label)}</span></button>`).join('')}</div>` : '';
    $('#map-inspector').innerHTML = `<div class="map-detail"><div class="map-detail-kicker"><i style="background:${colors[node.type]};color:${colors[node.type]}"></i>${labels[node.type] || 'Contexto'}${node.updatedAt ? ` · ${esc(fmtDate(node.updatedAt))}` : ''}</div><h3>${esc(node.label)}</h3><div class="map-detail-body">${esc(node.detail || 'Sem detalhes salvos.').replace(/\n/g, '<br>')}</div><div class="map-detail-actions">${project ? `<button class="btn sm" id="map-copy-project">Copiar contexto do projeto</button>` : ''}${node.sessionId ? '<button class="btn sm primary" id="map-open-session">Abrir conversa</button><button class="btn sm" id="map-copy-session">Copiar contexto</button>' : ''}${node.projectId ? '<button class="btn sm" id="map-go-project">Ver projeto</button><button class="btn sm" id="map-new-branch">+ Criar ramificação</button>' : ''}</div>${linkList}</div>`;
    $$('[data-node]', $('#map-inspector')).forEach((button) => {
      button.onclick = () => { const target = view.byId.get(button.dataset.node); if (target) { selectNode(target); centerOn(target.id); } };
    });
    if ($('#map-copy-project')) $('#map-copy-project').onclick = () => copyContext({ projectId: project.projectId });
    if ($('#map-open-session')) $('#map-open-session').onclick = () => openNodeSession(node);
    if ($('#map-copy-session')) $('#map-copy-session').onclick = () => copyContext({ sessionId: node.sessionId, projectId: node.projectId });
    if ($('#map-go-project')) $('#map-go-project').onclick = () => { state.projectId = node.projectId; setView('projects'); };
    if ($('#map-new-branch')) $('#map-new-branch').onclick = async () => {
      const title = prompt('Nome desta ramificação:');
      if (!title?.trim()) return;
      const content = prompt('Que contexto você quer guardar neste ramo?');
      if (!content?.trim()) return;
      try {
        const saved = await api('/api/memory', { method: 'POST', body: { projectId: node.projectId, kind: 'ramificacao', title: title.trim(), content: content.trim(), source: node.id } });
        await loadGraph();
        const branch = view.byId.get(`memory:${saved.id}`);
        if (branch) selectNode(branch);
        toast('Ramificação salva no contexto do projeto', 'ok');
      } catch (err) { toast(`Não foi possível salvar: ${err.message}`, 'err'); }
    };
  }
  async function openNodeSession(node) {
    state.chat.projectId = node.projectId || null; setView('chat'); await openSession(node.sessionId);
  }
  async function showSearchResults(query) {
    const requestId = ++searchRequest;
    if (!query.trim()) return;
    try {
      const out = await api(`/api/search?q=${encodeURIComponent(query)}&limit=20`);
      if (disposed || requestId !== searchRequest || view.query !== query) return;
      const rows = out.results || [];
      const hits = rows.length ? rows.map((hit, index) => `
        <div class="map-search-hit">
          <div class="map-detail-kicker"><i style="background:${colors.project}"></i>${esc(hit.project || 'Projeto')} · ${esc(hit.kind || 'contexto')}</div>
          <strong>${esc(hit.title || hit.path || 'Trecho relevante')}</strong>
          ${hit.path ? `<div class="map-search-path">${esc(hit.path)}${hit.startLine ? `:${hit.startLine}` : ''}</div>` : ''}
          <div class="map-search-snippet">${highlightSnippet(hit.snippet || '')}</div>
          <button class="btn sm" data-search-hit="${index}">Abrir projeto</button>
        </div>`).join('') : '<div class="map-empty"><strong>Nenhum trecho no índice</strong><p>A busca visual ainda procura em projetos, conversas e memórias mostrados na rede.</p></div>';
      const graphHits = searchResults().length;
      $('#map-inspector').innerHTML = `<div class="map-detail"><div class="map-detail-kicker">Busca local · sem tokens de API</div><h3>${esc(query)}</h3><p class="map-search-summary">${graphHits} itens da rede e ${rows.length} trechos indexados.</p>${hits}</div>`;
      $$('[data-search-hit]', $('#map-inspector')).forEach((button) => {
        button.onclick = () => {
          const hit = rows[Number(button.dataset.searchHit)];
          const projectNode = view.nodes.find((node) => node.type === 'project' && node.projectId === hit.projectId);
          if (projectNode) { selectNode(projectNode); centerOn(projectNode.id); }
          else { state.projectId = hit.projectId; setView('projects'); }
        };
      });
    } catch (err) {
      if (!disposed && requestId === searchRequest) $('#map-inspector').innerHTML = `<div class="map-detail"><strong>Busca do índice indisponível</strong><p>${esc(err.message)}</p></div>`;
    }
  }
  async function loadGraph() {
    $('#map-count').textContent = 'Carregando rede…';
    try {
      const graph = await api('/api/graph'); if (disposed) return;
      view.nodes = graph.nodes || []; view.edges = graph.edges || [];
      view.byId = new Map(view.nodes.map((n) => [n.id, n]));
      for (const id of [...bodies.keys()]) if (!view.byId.has(id)) bodies.delete(id);
      if (view.selected && !view.byId.has(view.selected)) view.selected = null;
      computeVisible(); resize();
      if (!view.loaded) {
        // Assenta a maior parte do layout antes do primeiro quadro, como o Obsidian ao abrir o grafo.
        alpha = 1;
        const warmup = shown.length > 900 ? 40 : shown.length > 400 ? 90 : 160;
        for (let i = 0; i < warmup; i++) tick();
        view.loaded = true; fitMap();
      }
      kick(0.3); updateCount();
      if (view.nodes.length === 1) $('#map-inspector').innerHTML = '<div class="map-empty"><strong>A rede começou vazia</strong><p>Adicione projetos, conversas ou decisões no Teko para vê-los aqui.</p></div>';
    } catch (err) { $('#map-count').textContent = `Falha ao carregar rede: ${err.message}`; }
  }

  /* ---- interação ---- */
  function zoomAt(factor, x = stage.clientWidth / 2, y = stage.clientHeight / 2) {
    const before = { x: (x - stage.clientWidth / 2 - view.x) / view.scale, y: (y - stage.clientHeight / 2 - view.y) / view.scale };
    view.scale = Math.max(0.1, Math.min(5, view.scale * factor));
    view.x = x - stage.clientWidth / 2 - before.x * view.scale; view.y = y - stage.clientHeight / 2 - before.y * view.scale; requestFrame();
  }
  const localPoint = (event) => { const rect = stage.getBoundingClientRect(); return { x: event.clientX - rect.left, y: event.clientY - rect.top }; };
  const toWorld = (p) => ({ x: (p.x - stage.clientWidth / 2 - view.x) / view.scale, y: (p.y - stage.clientHeight / 2 - view.y) / view.scale });
  function hitTest(point) {
    const world = toWorld(point);
    let best = null, bestDistance = Infinity;
    for (const node of shown) {
      const b = bodies.get(node.id), d = Math.hypot(b.x - world.x, b.y - world.y);
      if (d <= radius(node) + 6 / view.scale && d < bestDistance) { best = node; bestDistance = d; }
    }
    return best;
  }
  canvas.addEventListener('pointerdown', (event) => {
    canvas.setPointerCapture(event.pointerId);
    const point = localPoint(event), node = hitTest(point);
    view.pointer = point; view.moved = false;
    if (node) {
      view.dragNode = node.id;
      const b = bodies.get(node.id); b.fx = b.x; b.fy = b.y;
      alphaTarget = 0.25; kick(0.25);
    } else { view.panning = true; canvas.style.cursor = 'grabbing'; }
  });
  canvas.addEventListener('pointermove', (event) => {
    const point = localPoint(event);
    if (view.dragNode || view.panning) {
      const dx = point.x - view.pointer.x, dy = point.y - view.pointer.y;
      if (Math.abs(dx) + Math.abs(dy) > 3) view.moved = true;
      if (view.dragNode) { const b = bodies.get(view.dragNode), world = toWorld(point); b.fx = world.x; b.fy = world.y; }
      else { view.x += dx; view.y += dy; view.pointer = point; }
      requestFrame(); return;
    }
    const id = hitTest(point)?.id || null;
    if (id !== view.hovered) { view.hovered = id; canvas.style.cursor = id ? 'pointer' : 'grab'; requestFrame(); }
  });
  canvas.addEventListener('pointerup', () => {
    if (view.dragNode) {
      const b = bodies.get(view.dragNode); if (b) { b.fx = null; b.fy = null; }
      alphaTarget = 0;
      if (!view.moved) { const node = view.byId.get(view.dragNode); if (node) selectNode(node); }
      view.dragNode = null; requestFrame();
    }
    view.panning = false; canvas.style.cursor = view.hovered ? 'pointer' : 'grab';
  });
  canvas.addEventListener('pointerleave', () => { if (!view.dragNode && !view.panning && view.hovered) { view.hovered = null; requestFrame(); } });
  canvas.addEventListener('dblclick', (event) => { const node = hitTest(localPoint(event)); if (node?.sessionId) openNodeSession(node); });
  canvas.addEventListener('wheel', (event) => { event.preventDefault(); const p = localPoint(event); zoomAt(Math.exp(-event.deltaY * 0.0015), p.x, p.y); }, { passive: false });
  $('#map-zoom-in').onclick = () => zoomAt(1.2); $('#map-zoom-out').onclick = () => zoomAt(0.83); $('#map-fit').onclick = fitMap;
  if ($('#map-close')) $('#map-close').onclick = () => window.__TAURI__?.core?.invoke('close_context_map');

  // Ajuda: mesma lista do /help do terminal (vem de @teko/ai/help pelo /api/help).
  async function toggleHelp(force) {
    const panel = $('#map-help-panel');
    if (!panel) return;
    const show = force ?? panel.hidden;
    if (show && !panel.dataset.loaded) {
      try {
        const sections = await api('/api/help');
        panel.innerHTML = `<div class="map-help-head"><h3>Tudo que dá pra fazer no Teko</h3><button class="btn sm" id="map-help-close" aria-label="Fechar ajuda">✕</button></div>` +
          sections.map((sec) => `<section><h4>${esc(sec.titulo)}</h4><dl>${sec.itens.map((i) => `<dt>${esc(i.como)}</dt><dd>${esc(i.faz)}</dd>`).join('')}</dl></section>`).join('');
        panel.dataset.loaded = '1';
        $('#map-help-close').onclick = () => toggleHelp(false);
      } catch (err) {
        panel.innerHTML = `<p>Não consegui carregar a ajuda: ${esc(err.message || String(err))}</p>`;
      }
    }
    panel.hidden = !show;
    $('#map-help')?.setAttribute('aria-expanded', String(show));
  }
  $('#map-help').onclick = () => toggleHelp();
  // Atalhos só valem com o mapa aberto: saem junto quando você troca de aba.
  const onHelpKey = (e) => {
    if (e.key === '?' && !/input|textarea/i.test(e.target?.tagName || '')) toggleHelp();
    else if (e.key === 'Escape' && !$('#map-help-panel')?.hidden) { e.stopImmediatePropagation(); toggleHelp(false); }
  };
  window.addEventListener('keydown', onHelpKey, true);
  // No app nativo, Esc também fecha o mapa.
  const onEsc = (e) => { if (native && e.key === 'Escape' && !/input|textarea/i.test(e.target?.tagName || '')) window.__TAURI__?.core?.invoke('close_context_map'); };
  window.addEventListener('keydown', onEsc);
  $('#map-refresh').onclick = loadGraph;
  $('#map-search').addEventListener('input', () => {
    view.query = $('#map-search').value; clearTimeout(view.searchTimer);
    if (!view.query.trim()) {
      searchRequest += 1;
      $('#map-inspector').innerHTML = emptyInspector;
      requestFrame(); updateCount(); return;
    }
    view.searchTimer = setTimeout(() => showSearchResults(view.query), 650);
    requestFrame(); updateCount();
  });

  /* ---- painel de configurações e grupos ---- */
  const panel = $('#graph-panel');
  $('#map-settings').onclick = () => { panel.hidden = !panel.hidden; $('#map-settings').setAttribute('aria-expanded', String(!panel.hidden)); };
  const syncControls = () => {
    $$('[data-setting]', panel).forEach((input) => { if (input.type === 'checkbox') input.checked = Boolean(settings[input.dataset.setting]); else input.value = settings[input.dataset.setting]; });
    $$('[data-group]').forEach((button) => { const off = settings.hidden.includes(button.dataset.group); button.classList.toggle('off', off); button.setAttribute('aria-pressed', String(!off)); });
  };
  $$('[data-setting]', panel).forEach((input) => {
    input.addEventListener('input', () => {
      const key = input.dataset.setting;
      settings[key] = input.type === 'checkbox' ? input.checked : Number(input.value);
      saveSettings();
      if (key === 'local' || key === 'depth') { computeVisible(); updateCount(); kick(0.5); if (key === 'local' && settings.local && !view.selected) toast('Clique num nó para ver o grafo local dele', 'ok'); }
      else if (key === 'repel' || key === 'linkDistance' || key === 'center') kick(0.5);
      else requestFrame();
    });
  });
  $$('[data-group]').forEach((button) => {
    button.onclick = () => {
      const type = button.dataset.group, hidden = new Set(settings.hidden);
      if (hidden.has(type)) hidden.delete(type); else hidden.add(type);
      settings.hidden = [...hidden]; saveSettings(); syncControls();
      computeVisible(); updateCount(); kick(0.4);
    };
  });
  $('#graph-reset').onclick = () => { Object.assign(settings, defaults, { hidden: [] }); saveSettings(); syncControls(); computeVisible(); updateCount(); kick(0.6); };
  $('#graph-shake').onclick = () => { for (const b of bodies.values()) { b.x += (Math.random() - 0.5) * 80; b.y += (Math.random() - 0.5) * 80; } kick(1); setTimeout(() => { if (!disposed) fitMap(); }, 1400); };
  syncControls();
  const observer = new ResizeObserver(resize); observer.observe(stage);

  /* ---- gestos ---- */
  // Navegador: T + afastar as mãos mostra a rede inteira.
  // App nativo: a câmera continua ligada com o mapa aberto, e juntar as mãos fecha o mapa
  // (a janela some, a aura volta e retoma o gesto T).
  const gestureStatus = (text) => { const el = $('#map-camera-status'); if (el && el.textContent !== text) el.textContent = text; };
  function stopGestures(message = 'Câmera desligada') {
    cancelAnimationFrame(view.frame); view.frame = 0;
    view.cameraStream?.getTracks().forEach((track) => track.stop()); view.cameraStream = null;
    view.landmarker?.close(); view.landmarker = null;
    const video = $('#context-camera');
    if (video) { video.srcObject = null; video.classList.remove('ativa'); }
    view.handBase = null; view.tStartedAt = 0; view.gestureOpened = false; view.apartAt = 0; view.lastPair = null; view.togetherSince = 0;
    if ($('#map-camera')) $('#map-camera').textContent = '◎ Ativar gesto T';
    gestureStatus(message);
  }
  const openHand = (landmarks) => {
    const wrist = landmarks[0];
    return [8, 12, 16, 20].filter((tip, i) => {
      const pip = [6, 10, 14, 18][i];
      return Math.hypot(landmarks[tip].x - wrist.x, landmarks[tip].y - wrist.y) > Math.hypot(landmarks[pip].x - wrist.x, landmarks[pip].y - wrist.y) * 1.12;
    }).length >= 2;
  };
  function closeByGesture() {
    if (view.closing) return;
    view.closing = true;
    stopGestures('Mãos juntas · fechando o mapa');
    const invoke = window.__TAURI__?.core?.invoke;
    if (!invoke) { view.closing = false; return; }
    invoke('close_context_map').catch((err) => {
      view.closing = false;
      toast(`Não consegui fechar o mapa: ${err.message || err}`, 'err');
      startGestures();
    });
  }
  // ---- navegar com gestos (só no app nativo, com a câmera do mapa) ----
  // Indicador = cursor; pinça rápida = seleciona; pinça e arrasta = move; pinça com as duas mãos = zoom.
  const nav = { pinching: new Map(), cursor: null, pan: null, zoomDist: 0 };
  const PINCA_ON = 0.045, PINCA_OFF = 0.07; // histerese: não fica piscando no limite
  const pontoTela = (lm) => ({ x: (1 - lm.x) * stage.clientWidth, y: lm.y * stage.clientHeight }); // câmera espelhada
  function moverCursor(p) {
    const el = $('#map-cursor');
    if (!el) return;
    nav.cursor = nav.cursor ? { x: nav.cursor.x * 0.55 + p.x * 0.45, y: nav.cursor.y * 0.55 + p.y * 0.45 } : p;
    el.hidden = false;
    el.style.transform = `translate(${nav.cursor.x}px, ${nav.cursor.y}px)`;
  }
  /** Devolve true se algum gesto de navegação está acontecendo (aí não testa o de fechar). */
  function detectNavigate(hands, now) {
    if (!hands.length) { $('#map-cursor')?.setAttribute('hidden', ''); nav.cursor = null; nav.pinching.clear(); nav.pan = null; return false; }
    // Estado de pinça por mão (índice da detecção), com histerese.
    const pincas = hands.map((m, i) => {
      const d = Math.hypot(m[4].x - m[8].x, m[4].y - m[8].y);
      const antes = nav.pinching.get(i);
      const agora = antes ? d < PINCA_OFF : d < PINCA_ON;
      return agora ? { i, ponto: pontoTela({ x: (m[4].x + m[8].x) / 2, y: (m[4].y + m[8].y) / 2 }) } : null;
    }).filter(Boolean);
    const ativos = new Set(pincas.map((p) => p.i));
    moverCursor(pontoTela(hands[0][8]));
    $('#map-cursor')?.classList.toggle('pinca', pincas.length > 0);

    if (pincas.length >= 2) {
      // Zoom: distância entre as duas pinças.
      const [a, b] = pincas;
      const d = Math.hypot(a.ponto.x - b.ponto.x, a.ponto.y - b.ponto.y);
      if (nav.zoomDist) zoomAt(Math.max(0.85, Math.min(1.18, d / nav.zoomDist)), (a.ponto.x + b.ponto.x) / 2, (a.ponto.y + b.ponto.y) / 2);
      nav.zoomDist = d;
      nav.pan = null;
      gestureStatus('Zoom com as duas mãos');
    } else if (pincas.length === 1) {
      nav.zoomDist = 0;
      const p = pincas[0].ponto;
      if (!nav.pan) nav.pan = { inicio: now, origem: p, ultimo: p, moveu: false };
      const dx = p.x - nav.pan.ultimo.x, dy = p.y - nav.pan.ultimo.y;
      if (Math.hypot(p.x - nav.pan.origem.x, p.y - nav.pan.origem.y) > 18) nav.pan.moveu = true;
      if (nav.pan.moveu) { view.x += dx; view.y += dy; requestFrame(); gestureStatus('Movendo o mapa'); }
      nav.pan.ultimo = p;
    } else {
      nav.pan = null;
      nav.zoomDist = 0;
      // Selecionar: parar o cursor sobre um ponto ~1 s (anel de progresso no cursor).
      const alvo = nav.cursor ? hitTest(nav.cursor) : null;
      const el = $('#map-cursor');
      if (!alvo) { nav.dwell = null; el?.style.setProperty('--dwell', '0'); }
      else {
        if (!nav.dwell || nav.dwell.id !== alvo.id) nav.dwell = { id: alvo.id, inicio: now, feito: false };
        const progresso = Math.min(1, (now - nav.dwell.inicio) / 1000);
        el?.style.setProperty('--dwell', String(progresso));
        if (progresso >= 1 && !nav.dwell.feito) {
          nav.dwell.feito = true;
          selectNode(alvo);
          gestureStatus(`Selecionado: ${alvo.label}`);
        } else if (!nav.dwell.feito) gestureStatus(`Segura o cursor em ${alvo.label}…`);
      }
    }
    nav.pinching = new Map([...ativos].map((i) => [i, true]));
    return pincas.length > 0;
  }

  /** Volta pra rede inteira ramificada: sem seleção, sem modo vizinhança, todos os tipos, enquadrada. */
  function resetarRede() {
    view.selected = null; view.hovered = null;
    settings.local = false; settings.hidden = [];
    saveSettings(); syncControls();
    computeVisible(); updateCount();
    $('#map-inspector').innerHTML = emptyInspector;
    fitMap(); kick(0.6);
  }

  function detectClose(hands, now) {
    if (now - view.gesturesReadyAt < 1500) return; // tempo para baixar as mãos depois de abrir
    if (hands.length >= 2) {
      const d = Math.hypot(hands[0][9].x - hands[1][9].x, hands[0][9].y - hands[1][9].y);
      view.lastPair = { d, at: now };
      // Enquadrar: mãos já separadas se afastando rápido em diagonais opostas (↖ ↘ ou ↗ ↙).
      // Começa com as mãos separadas, então não se confunde com o juntar de fechar.
      const [esq, dir] = [hands[0][9], hands[1][9]].sort((p, q) => p.x - q.x);
      view.handHist = (view.handHist || []).filter((h) => now - h.t < 500);
      view.handHist.push({ t: now, a: { x: esq.x, y: esq.y }, b: { x: dir.x, y: dir.y }, d });
      const antigo = view.handHist[0];
      if (antigo && now - antigo.t > 150 && antigo.d > 0.2 && now - (view.fitAt || 0) > 1500) {
        const da = { x: esq.x - antigo.a.x, y: esq.y - antigo.a.y };
        const db = { x: dir.x - antigo.b.x, y: dir.y - antigo.b.y };
        const diagonal = (v) => Math.min(Math.abs(v.x), Math.abs(v.y)) / Math.max(Math.abs(v.x), Math.abs(v.y), 1e-6) > 0.35;
        const forte = (v) => Math.hypot(v.x, v.y) > 0.07;
        if (forte(da) && forte(db) && diagonal(da) && diagonal(db) && da.x * db.x + da.y * db.y < 0 && d - antigo.d > 0.1) {
          view.fitAt = now; view.handHist = []; view.togetherSince = 0;
          resetarRede();
          gestureStatus('Rede inteira aberta');
          return;
        }
      }
      if (d > 0.3) view.apartAt = now;
      const recentlyApart = now - view.apartAt < 2500;
      if (d < 0.12 && recentlyApart && now - (view.fitAt || 0) > 1500) return closeByGesture();
      // Também fecha com as mãos juntas e paradas por meio segundo, sem precisar afastar antes.
      if (d < 0.14) {
        view.togetherSince ||= now;
        if (now - view.togetherSince > 500) return closeByGesture();
        gestureStatus('Segura as mãos juntas…');
        return;
      }
      view.togetherSince = 0;
      gestureStatus('Junte as mãos para fechar o mapa');
    } else if (hands.length === 1 && view.lastPair && now - view.lastPair.at < 400 && view.lastPair.d < 0.22 && now - view.apartAt < 2500) {
      // Quando uma mão encosta na outra, o detector costuma perder uma delas.
      closeByGesture();
    } else {
      gestureStatus('Câmera ligada · junte as mãos para fechar o mapa');
    }
  }
  function detectOpen(detected, now) {
    const hands = detected.filter(openHand);
    if (hands.length < 2) { view.handBase = null; view.tStartedAt = 0; gestureStatus('Mostre as duas mãos para formar um T'); return; }
    const a = hands[0][9], b = hands[1][9], distance = Math.hypot(a.x - b.x, a.y - b.y);
    const angleA = Math.atan2(hands[0][9].y - hands[0][0].y, hands[0][9].x - hands[0][0].x);
    const angleB = Math.atan2(hands[1][9].y - hands[1][0].y, hands[1][9].x - hands[1][0].x);
    const formsT = distance < 0.28 && Math.abs(Math.cos(angleA - angleB)) < 0.62;
    if (!view.gestureOpened && view.handBase != null && now - view.tStartedAt < 4500 && distance > view.handBase + 0.1) {
      settings.local = false; settings.hidden = []; syncControls();
      computeVisible(); updateCount(); fitMap(); kick(0.6);
      view.gestureOpened = true;
      gestureStatus('T reconhecido · rede inteira aberta');
    } else if (!view.gestureOpened && formsT) {
      if (view.handBase == null || now - view.tStartedAt >= 4500) { view.handBase = distance; view.tStartedAt = now; }
      gestureStatus('T reconhecido · afaste as mãos');
    } else if (!view.gestureOpened) {
      gestureStatus('Aproxime as mãos e forme um T');
    }
  }
  async function startGestures() {
    if (view.cameraStream || disposed) return;
    const button = $('#map-camera');
    if (!navigator.mediaDevices?.getUserMedia) {
      gestureStatus('Câmera indisponível neste contexto');
      if (!native) toast('Abra o Teko desktop para usar a câmera', 'err');
      return;
    }
    if (button) { button.disabled = true; button.textContent = 'Preparando…'; }
    gestureStatus('Ligando câmera…');
    try {
      const video = $('#context-camera');
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } }, audio: false });
      if (disposed) { stream.getTracks().forEach((track) => track.stop()); return; }
      view.cameraStream = stream;
      video.srcObject = stream; await video.play();
      gestureStatus('Carregando detector local…');
      const vision = await import('/vendor/mediapipe/vision_bundle.mjs');
      const files = await vision.FilesetResolver.forVisionTasks('/vendor/mediapipe/wasm');
      const landmarker = await vision.HandLandmarker.createFromOptions(files, { baseOptions: { modelAssetPath: '/api/vision/hand_landmarker.task', delegate: 'CPU' }, runningMode: 'VIDEO', numHands: 2, minHandDetectionConfidence: 0.48, minHandPresenceConfidence: 0.45, minTrackingConfidence: 0.45 });
      if (disposed || !view.cameraStream) { landmarker.close(); return; }
      view.landmarker = landmarker; view.gesturesReadyAt = performance.now(); view.closing = false;
      if (button) button.textContent = '◉ Desativar gesto';
      gestureStatus(native ? 'Câmera ligada · junte as mãos para fechar o mapa' : 'Forme um T com as mãos e afaste');
      const loop = () => {
        if (!view.landmarker) return;
        if (video.readyState >= 2) {
          try {
            const now = performance.now();
            const detected = view.landmarker.detectForVideo(video, now).landmarks || [];
            video.classList.toggle('ativa', detected.length > 0);
            if (native) { if (!detectNavigate(detected, now)) detectClose(detected, now); } else detectOpen(detected, now);
          } catch (err) { gestureStatus(`Detector: ${err.message}`); }
        }
        if (view.landmarker) view.frame = requestAnimationFrame(loop);
      };
      view.frame = requestAnimationFrame(loop);
    } catch (err) {
      stopGestures(`Câmera não ativada: ${err.message}`);
      if (button) button.textContent = '◎ Tentar câmera';
      if (!native) toast(`Não foi possível iniciar gestos: ${err.message}`, 'err');
    } finally { if (button) button.disabled = false; }
  }
  if ($('#map-camera')) $('#map-camera').onclick = () => (view.cameraStream ? stopGestures() : startGestures());
  let unlistenGestures = null;
  if (native) {
    // O item "Reconhecer gesto T" do menu da barra também liga/desliga a câmera do mapa.
    window.__TAURI__?.event?.listen?.('gestos', ({ payload }) => (payload ? startGestures() : stopGestures('Gestos desligados no menu')))
      .then((unlisten) => { if (disposed) unlisten(); else unlistenGestures = unlisten; })
      .catch(() => {});
  }
  await loadGraph();
  if (native && new URLSearchParams(location.search).get('gestos') !== '0') startGestures();
  return () => { disposed = true; window.removeEventListener('keydown', onHelpKey, true); window.removeEventListener('keydown', onEsc); observer.disconnect(); clearTimeout(view.searchTimer); cancelAnimationFrame(raf); unlistenGestures?.(); stopGestures(); };
}

/* ---------------- chat ---------------- */

function profileOptions(selected) {
  return '<option value="auto"' + (selected === 'auto' ? ' selected' : '') + '>Automático por tarefa</option>' + state.data.profiles
    .map((p) => `<option value="${esc(p.id)}" ${p.id === selected ? 'selected' : ''}>${esc(p.label)}</option>`)
    .join('');
}

function modelOptions(selected) {
  const rows = state.data.models
    .filter((m) => m.enabled)
    .map((m) => `<option value="${esc(m.id)}" ${m.id === selected ? 'selected' : ''}>${esc(m.label)}</option>`)
    .join('');
  return `<option value="" ${!selected ? 'selected' : ''}>Auto (pelo perfil)</option>${rows}`;
}

function projectOptions(selected) {
  const rows = state.projects
    .map((p) => `<option value="${esc(p.id)}" ${p.id === selected ? 'selected' : ''}>${esc(p.name)}</option>`)
    .join('');
  return `<option value="" ${!selected ? 'selected' : ''}>Sem projeto</option>${rows}`;
}

function mountChat() {
  $('#view').innerHTML = `
    <div class="chat-layout">
      <div class="sessions-rail">
        <div class="rail-head">
          <button class="btn primary sm grow" id="new-session">+ Nova</button>
          <button class="btn sm" id="reload-sessions" title="Recarregar">↻</button>
        </div>
        <div class="sessions-list" id="sessions-list"></div>
      </div>
      <div class="chat-main">
        <div class="chat-head">
          <select id="profile-select" title="Perfil de tarefa">${profileOptions(state.chat.profileId)}</select>
          <select id="model-select" title="Modelo (com fallback)">${modelOptions(state.chat.modelId)}</select>
          <select id="project-select" class="proj" title="Projeto no contexto">${projectOptions(state.chat.projectId)}</select>
          <select id="perm-select" title="Quanto os agentes podem fazer sem perguntar neste projeto">
            ${Object.entries(MODOS_PERMISSAO).map(([id, m]) => `<option value="${id}">${m.nome}</option>`).join('')}
          </select>
          <span class="grow"></span>
          <span id="route-chip" class="chip">—</span>
        </div>
        <div class="messages" id="messages"></div>
        <div class="composer">
          <div class="composer-box">
            <textarea id="composer-input" rows="2" placeholder="Pergunte, cole um erro, peça código… (⌘/Ctrl + Enter envia)"></textarea>
            <div class="composer-row">
              <span class="hint" id="composer-hint">fila: —</span>
              <span class="grow"></span>
              <button class="btn sm ${state.chat.noCache ? 'primary' : ''}" id="no-cache" title="A próxima mensagem vai direto pro modelo, sem usar resposta guardada">Sem cache</button>
              <button class="btn sm" id="copy-chat-context" title="Gera de novo com as informações atuais">Copiar contexto</button>
              <button class="btn sm" id="summarize">Resumir</button>
              <button class="btn primary sm" id="send">Enviar</button>
            </div>
          </div>
        </div>
      </div>
    </div>`;

  $('#new-session').onclick = () => {
    state.chat.sessionId = null;
    state.chat.messages = [];
    renderMessages();
    loadSessions();
    $('#composer-input').focus();
  };
  $('#reload-sessions').onclick = loadSessions;
  $('#profile-select').onchange = (e) => {
    state.chat.profileId = e.target.value;
    updateRouteChip();
  };
  $('#model-select').onchange = (e) => {
    state.chat.modelId = e.target.value;
    updateRouteChip();
  };
  $('#project-select').onchange = (e) => {
    state.chat.projectId = e.target.value || null;
    loadSessions();
    syncPermSelect();
  };
  $('#perm-select').onchange = async (e) => {
    e.target.value = await trocarModo(state.chat.projectId, e.target.value);
    syncPermSelect();
  };
  syncPermSelect();
  $('#send').onclick = sendMessage;
  $('#no-cache').onclick = (e) => {
    state.chat.noCache = !state.chat.noCache;
    e.currentTarget.classList.toggle('primary', state.chat.noCache);
  };
  $('#summarize').onclick = summarizeSession;
  $('#copy-chat-context').onclick = async () => {
    try {
      await copyContext({ sessionId: state.chat.sessionId, projectId: state.chat.projectId });
    } catch (err) {
      toast(err.message, 'err');
    }
  };

  $('#messages').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-approve],[data-deny]');
    if (!btn) return;
    const id = btn.dataset.approve || btn.dataset.deny;
    const approved = Boolean(btn.dataset.approve);
    btn.disabled = true;
    try {
      await api(`/api/approvals/${id}`, { method: 'POST', body: { approved } });
    } catch (err) {
      toast(err.message, 'err');
      btn.disabled = false;
    }
  });

  const input = $('#composer-input');
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      sendMessage();
    }
  });
  input.addEventListener('input', () => {
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 220)}px`;
  });

  loadSessions();
  renderMessages();
  updateRouteChip();
  input.focus();
}

function updateSendBtn() {
  const btn = $('#send');
  if (btn) btn.disabled = state.chat.streaming;
  const copyBtn = $('#copy-chat-context');
  if (copyBtn) copyBtn.disabled = state.chat.streaming;
}

async function updateRouteChip() {
  const chip = $('#route-chip');
  if (!chip) return;
  if (state.chat.profileId === 'auto' && !state.chat.modelId) {
    chip.className = 'chip accent';
    chip.textContent = 'Automático por tarefa';
    chip.title = 'A escolha aparece na resposta.';
    const hint = $('#composer-hint');
    if (hint) hint.textContent = 'Modelo escolhido ao enviar';
    return;
  }
  try {
    const plan = await api(`/api/route?profileId=${encodeURIComponent(state.chat.profileId)}${state.chat.modelId ? `&modelId=${encodeURIComponent(state.chat.modelId)}` : ''}`);
    const ready = plan.filter((p) => p.status === 'ready');
    const first = ready[0];
    chip.className = `chip ${ready.length ? 'accent' : 'red'}`;
    chip.textContent = first ? `${ready.length} na fila · ${first.label}` : 'fila vazia';
    chip.title = plan.map((p) => `${p.order}. ${p.label} — ${p.status === 'ready' ? 'ok' : p.reason}`).join('\n');
    const hint = $('#composer-hint');
    if (hint) hint.textContent = first ? `próximo: ${first.label}` : 'nenhum modelo disponível';
  } catch { /* ignore */ }
}

async function loadSessions() {
  const list = $('#sessions-list');
  if (!list) return;
  try {
    const q = state.chat.projectId ? `?projectId=${encodeURIComponent(state.chat.projectId)}` : '';
    const sessions = await api(`/api/sessions${q}`);
    state.chat.sessions = sessions;
    list.innerHTML = sessions.length
      ? sessions.map((s) => `
        <div class="session-item ${s.id === state.chat.sessionId ? 'active' : ''}" data-session="${esc(s.id)}">
          <span class="t">${esc(s.title || 'Sem título')}</span>
          <span class="m">${s.message_count} msgs · ${fmtCost(s.cost)} · ${fmtDate(s.updated_at)}</span>
        </div>`).join('')
      : '<div class="empty" style="margin:8px">Nenhuma conversa ainda.</div>';

    $$('.session-item', list).forEach((el) => {
      el.onclick = () => openSession(el.dataset.session);
    });
  } catch (err) {
    toast(err.message, 'err');
  }
}

async function openSession(id) {
  try {
    const { session, messages } = await api(`/api/sessions/${id}`);
    state.chat.sessionId = session.id;
    state.chat.projectId = session.project_id;
    state.chat.profileId = session.profile_id || 'code';
    state.chat.modelId = '';
    state.chat.messages = messages.map((m) => ({
      role: m.role,
      content: m.content,
      model: m.meta?.label || m.model_id || null,
      cacheHit: Boolean(m.meta?.cacheHit),
      usage: m.input_tokens || m.output_tokens ? { inputTokens: m.input_tokens, outputTokens: m.output_tokens } : null,
      cost: m.cost,
      notes: m.meta?.reason ? [m.meta.reason] : [],
      tools: (m.meta?.tools || []).map((t) =>
        t.status === 'pending' ? { ...t, status: 'expired' }
        : t.status === 'running' ? { ...t, status: 'interrupted' }
        : t,
      ),
    }));
    $('#profile-select').value = state.chat.profileId;
    $('#model-select').value = '';
    $('#project-select').value = state.chat.projectId || '';
    renderMessages();
    loadSessions();
    updateRouteChip();
  } catch (err) {
    toast(err.message, 'err');
  }
}

function renderTool(tool) {
  const labels = {
    pending: 'aguardando você',
    approved: 'aprovado',
    denied: 'negado',
    running: 'executando…',
    ok: 'ok',
    error: 'erro',
    expired: 'expirado',
    interrupted: 'interrompido',
  };
  const tone = tool.status === 'error' || tool.status === 'denied' ? 'bad' : tool.status === 'pending' ? 'wait' : 'good';
  return `<div class="tool ${tone}">
    <div class="tool-head">
      <span class="tool-name">${esc(tool.name)}</span>
      ${tool.auto ? `<span class="chip ${tool.modo === 'total' ? 'red' : 'amber'}" title="Rodou sem perguntar (modo ${esc(MODOS_PERMISSAO[tool.modo]?.nome || tool.modo)})">sem perguntar</span>` : ''}
      <span class="chip">${labels[tool.status] || tool.status}</span>
    </div>
    <div class="tool-preview">${esc(tool.preview || '')}</div>
    ${tool.status === 'pending'
      ? `<div class="tool-actions">
           <button class="btn sm primary" data-approve="${esc(tool.id)}">Aprovar</button>
           <button class="btn sm" data-deny="${esc(tool.id)}">Negar</button>
         </div>`
      : ''}
    ${tool.output
      ? `<details class="tool-out"><summary>saída</summary><pre>${esc(tool.output)}</pre></details>`
      : ''}
  </div>`;
}

function renderMessages() {
  const box = $('#messages');
  if (!box) return;
  if (!state.chat.messages.length) {
    box.innerHTML = `
      <div class="empty" style="max-width:640px;margin:40px auto">
        <div style="font-size:26px;margin-bottom:10px">◆</div>
        <b>Conversa nova.</b><br>
        Escolha um projeto no topo pra puxar decisões, bugs e docs pro contexto.<br>
        Se o modelo escolhido falhar ou estourar cota, o próximo da fila assume sozinho.
      </div>`;
    return;
  }
  box.innerHTML = state.chat.messages.map((m) => {
    const isUser = m.role === 'user';
    const meta = [];
    if (m.model) meta.push(`<span class="chip accent">${esc(m.model)}</span>`);
    if (m.cacheHit) meta.push('<span class="chip accent">cache local</span>');
    if (m.usage) meta.push(`<span class="chip">${fmtTokens((m.usage.inputTokens || 0) + (m.usage.outputTokens || 0))} tok</span>`);
    if (m.cost) meta.push(`<span class="chip">${fmtCost(m.cost)}</span>`);
    if (m.notes?.length) meta.push(...m.notes.map((n) => `<span class="chip amber">${esc(n)}</span>`));
    const tools = m.tools?.length ? `<div class="tool-list">${m.tools.map(renderTool).join('')}</div>` : '';
    return `
      <div class="msg ${isUser ? 'user' : 'assistant'}">
        <div class="avatar">${isUser ? 'VC' : 'IA'}</div>
        <div class="bubble">
          <div class="who">${isUser ? 'você' : esc(m.model || 'teko')} ${m.streaming ? '<span class="chip">gerando…</span>' : ''}</div>
          <div class="content ${m.streaming ? 'typing' : ''}">${m.error ? `<span style="color:var(--red)">${esc(m.error)}</span>` : md(m.content)}</div>
          ${tools}
          ${meta.length ? `<div class="meta">${meta.join('')}</div>` : ''}
        </div>
      </div>`;
  }).join('');
  box.scrollTop = box.scrollHeight;
}

let msgTimer = null;
function scheduleMessages() {
  if (msgTimer) return;
  msgTimer = setTimeout(() => {
    msgTimer = null;
    renderMessages();
  }, 45);
}

async function streamChat(payload, onEvent) {
  const res = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    throw new Error(j.error || `HTTP ${res.status}`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf('\n\n')) !== -1) {
      const block = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      const line = block.split('\n').find((l) => l.startsWith('data:'));
      if (!line) continue;
      try {
        onEvent(JSON.parse(line.slice(5).trim()));
      } catch { /* ignore */ }
    }
  }
}

async function sendMessage() {
  const input = $('#composer-input');
  if (!input) return;
  const text = input.value.trim();
  if (!text || state.chat.streaming) return;

  input.value = '';
  input.style.height = 'auto';
  state.chat.messages.push({ role: 'user', content: text });
  const assistant = { role: 'assistant', content: '', streaming: true, notes: [], model: null, usage: null, cost: 0, tools: [] };
  state.chat.messages.push(assistant);
  state.chat.streaming = true;
  updateSendBtn();
  renderMessages();

  try {
    await streamChat(
      {
        text,
        sessionId: state.chat.sessionId,
        projectId: state.chat.projectId,
        profileId: state.chat.profileId,
        modelId: state.chat.modelId || null,
        noCache: Boolean(state.chat.noCache),
      },
      (ev) => {
        if (ev.type === 'meta' && ev.sessionId) {
          state.chat.sessionId = ev.sessionId;
        }
        if (ev.type === 'route') assistant.notes.push(ev.reason);
        if (ev.type === 'attempt') {
          assistant.model = ev.label;
          assistant.notes.push(`→ ${ev.label}`);
        }
        if (ev.type === 'compressed') {
          assistant.notes.push(`resumo: ${ev.messages} msgs antigas, ~${fmtTokens(ev.savedTokens)} tok a menos`);
          scheduleMessages();
        }
        if (ev.type === 'delta') {
          assistant.content += ev.text;
          scheduleMessages();
        }
        if (ev.type === 'fallback') {
          if (typeof ev.truncate === 'number') assistant.content = assistant.content.slice(0, ev.truncate);
          assistant.notes.push(`↯ ${ev.fromLabel}: ${ev.reason}`);
          scheduleMessages();
        }
        if (ev.type === 'done') {
          assistant.model = ev.label;
          assistant.usage = ev.usage;
          assistant.cost = ev.cost;
          assistant.cacheHit = Boolean(ev.cacheHit);
          if (typeof ev.text === 'string') assistant.content = ev.text;
          if (Array.isArray(ev.tools)) assistant.tools = ev.tools;
          assistant.notes = assistant.notes.filter((n) => !n.startsWith('→'));
          scheduleMessages();
        }
        if (ev.type === 'checkpoint') {
          assistant.notes.push(ev.ok ? 'checkpoint salvo (Projetos > Voltar)' : `sem checkpoint: ${ev.message || 'pasta sem git'}`);
          scheduleMessages();
        }
        if (ev.type === 'tool_call') {
          assistant.tools.push({
            id: ev.id,
            name: ev.name,
            preview: ev.preview,
            auto: Boolean(ev.auto),
            modo: ev.modo,
            requiresApproval: ev.requiresApproval,
            status: ev.requiresApproval ? 'pending' : 'running',
            output: '',
          });
          scheduleMessages();
        }
        if (ev.type === 'tool_decision') {
          const tool = assistant.tools.find((t) => t.id === ev.id);
          if (tool) tool.status = ev.approved ? 'approved' : 'denied';
          scheduleMessages();
        }
        if (ev.type === 'tool_running') {
          const tool = assistant.tools.find((t) => t.id === ev.id);
          if (tool) tool.status = 'running';
          scheduleMessages();
        }
        if (ev.type === 'tool_result') {
          const tool = assistant.tools.find((t) => t.id === ev.id);
          if (tool) {
            tool.status = ev.ok ? 'ok' : 'error';
            tool.output = ev.output || '';
          }
          scheduleMessages();
        }
        if (ev.type === 'error') assistant.error = ev.message;
        if (ev.type === 'end') assistant.streaming = false;
      },
    );
  } catch (err) {
    assistant.error = err.message;
  }

  assistant.streaming = false;
  state.chat.streaming = false;
  updateSendBtn();
  renderMessages();
  loadSessions();
  refreshUsage();
  updateRouteChip();
}

async function summarizeSession() {
  if (!state.chat.sessionId) return toast('Abra uma conversa primeiro', 'err');
  try {
    const out = await api(`/api/sessions/${state.chat.sessionId}/summarize`, { method: 'POST', body: {} });
    toast(`Resumo salvo (${out.model})`, 'ok');
  } catch (err) {
    toast(err.message, 'err');
  }
}

/* ---------------- usage ---------------- */

function mountUsage() {
  const u = state.data.usage;
  const maxDay = Math.max(1, ...u.series.map((d) => d.tokens));
  const week = u.byModelWeek;

  $('#view').innerHTML = `
    <div class="view-pad">
      <div class="stat-grid">
        ${statCard('Sessão', u.session, 'conversa aberta')}
        ${statCard('Hoje', u.today, 'desde 00:00')}
        ${statCard('Semana', u.week, 'desde segunda')}
        ${statCard('Mês', u.month, 'desde o dia 1')}
        ${statCard('Total', u.total, 'histórico local')}
      </div>

      <div class="grid" style="grid-template-columns:1.4fr 1fr;margin-top:16px">
        <div class="card">
          <div class="card-head"><h2>Últimos 14 dias</h2><span class="grow"></span><span class="chip">${fmtTokens(u.series.reduce((n, d) => n + d.tokens, 0))} tok</span></div>
          <div class="card-body">
            <div class="chart">
              ${u.series.map((d) => `
                <div class="bar" style="height:${Math.max(2, (d.tokens / maxDay) * 100)}%" title="${d.date}: ${fmtTokens(d.tokens)} tok · ${fmtCost(d.cost)}">
                  <span>${d.date.slice(8)}</span>
                </div>`).join('')}
            </div>
            <div style="height:18px"></div>
          </div>
        </div>

        <div class="card">
          <div class="card-head"><h2>Por provider (semana)</h2></div>
          <div class="card-body" style="padding:6px 16px">
            <table>
              <tbody>
                ${u.byProviderWeek.length ? u.byProviderWeek.map((p) => `
                  <tr><td>${esc(p.provider_id)}</td><td class="num">${fmtTokens(p.tokens)}</td><td class="num">${fmtCost(p.cost)}</td></tr>
                `).join('') : '<tr><td class="dim">Sem uso ainda.</td></tr>'}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <div class="card" style="margin-top:16px">
        <div class="card-head"><h2>Por modelo (semana)</h2><span class="grow"></span><span class="chip">${u.week.requests} requisições</span></div>
        <div class="card-body" style="padding:6px 16px">
          <table>
            <thead><tr><th>Modelo</th><th>Provider</th><th class="num">Entrada</th><th class="num">Saída</th><th class="num">Custo</th><th class="num">Req.</th><th>Orçamento</th></tr></thead>
            <tbody>
              ${week.length ? week.map((r) => {
                const model = state.data.models.find((m) => m.id === r.model_id);
                const budget = model?.budget;
                return `<tr>
                  <td class="mono">${esc(model?.label || r.model_id)}</td>
                  <td class="dim">${esc(r.provider_id || '—')}</td>
                  <td class="num">${fmtTokens(r.input)}</td>
                  <td class="num">${fmtTokens(r.output)}</td>
                  <td class="num">${fmtCost(r.cost)}</td>
                  <td class="num">${r.requests}</td>
                  <td>${budget ? `<span class="chip ${budget.window === 'week' ? 'amber' : 'red'}">${budget.label} ${Math.round((budget.used / budget.cap) * 100)}%</span>` : '<span class="dim">—</span>'}</td>
                </tr>`;
              }).join('') : '<tr><td colspan="7" class="dim">Nenhum uso registrado nesta semana.</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>
    </div>`;
}

function statCard(label, totals, sub) {
  return `<div class="stat ${label === 'Semana' ? 'accent' : ''}">
    <div class="k">${label}</div>
    <div class="v">${fmtTokens(totals.tokens)}</div>
    <div class="s">${fmtCost(totals.cost)} · ${totals.requests} req · ${sub}</div>
  </div>`;
}

/** Seletor de modo no chat: sem projeto não há modo (fica em Perguntar, travado). */
async function syncPermSelect() {
  const sel = $('#perm-select');
  if (!sel) return;
  sel.disabled = !state.chat.projectId;
  const modo = await modoDoProjeto(state.chat.projectId).catch(() => 'perguntar');
  sel.value = modo;
  sel.classList.toggle('perm-total', modo === 'total');
  sel.classList.toggle('perm-auto', modo === 'automatico');
}

/* ---------------- projects ---------------- */

function mountProjects() {
  if (!state.projectId && state.projects[0]) state.projectId = state.projects[0].id;
  const selected = state.projects.find((p) => p.id === state.projectId) || null;

  $('#view').innerHTML = `
    <div class="view-pad">
      <div class="proj-layout">
        <div>
          <div class="proj-list" id="proj-list"></div>
          <button class="btn" style="width:100%;margin-top:10px" id="new-project">+ Novo projeto</button>
          <button class="btn" style="width:100%;margin-top:6px" id="import-github">Importar do GitHub</button>
        </div>
        <div id="proj-detail"></div>
      </div>
    </div>`;

  renderProjectList();
  renderProjectDetail(selected);

  $('#import-github').onclick = importarDoGithub;
  $('#new-project').onclick = async () => {
    const name = prompt('Nome do projeto:');
    if (!name) return;
    const projectPath = prompt('Caminho local (opcional, ex: /caminho/para/seus-projetos/meu-projeto):') || '';
    try {
      const p = await api('/api/projects', { method: 'POST', body: { name, path: projectPath } });
      await loadBootstrap();
      state.projectId = p.id;
      mountProjects();
      toast('Projeto criado', 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  };
}

function renderProjectList() {
  const list = $('#proj-list');
  if (!list) return;
  list.innerHTML = state.projects.map((p) => `
    <div class="proj-card ${p.id === state.projectId ? 'active' : ''}" data-id="${esc(p.id)}">
      <div class="n">${esc(p.name)}</div>
      <div class="d">${esc(p.description || 'Sem descrição')}</div>
      <div class="m">
        <span class="chip">${p.decision_count} decisões</span>
        ${p.open_bugs ? `<span class="chip red">${p.open_bugs} bugs</span>` : '<span class="chip">0 bugs</span>'}
      </div>
    </div>`).join('');
  $$('.proj-card', list).forEach((el) => {
    el.onclick = () => {
      state.projectId = el.dataset.id;
      renderProjectList();
      renderProjectDetail(state.projects.find((p) => p.id === state.projectId));
    };
  });
}

/** Card de permissão do projeto: os três modos e o checkpoint pra voltar a pasta. */
async function renderPermissaoCard(projectId) {
  const card = $('#perm-card');
  if (!card || !projectId) return;
  const project = state.projects.find((p) => p.id === projectId);
  const [modo, ckpt] = await Promise.all([
    modoDoProjeto(projectId).catch(() => 'perguntar'),
    project?.path
      ? api(`/api/projects/${encodeURIComponent(projectId)}/checkpoint`).catch(() => null)
      : null,
  ]);
  if (state.projectId !== projectId) return; // trocou de projeto enquanto carregava

  const mudancas = ckpt?.mudancas || [];
  card.innerHTML = `
    <div class="card-head">
      <h2>Permissão dos agentes</h2><span class="grow"></span>
      <span class="chip ${modo === 'total' ? 'red' : modo === 'automatico' ? 'amber' : ''}">${MODOS_PERMISSAO[modo].nome}</span>
    </div>
    <div class="card-body">
      <div class="perm-modos" role="radiogroup" aria-label="Modo de permissão">
        ${Object.entries(MODOS_PERMISSAO).map(([id, m]) => `
          <button class="perm-modo ${id === modo ? 'on' : ''} ${id}" role="radio" aria-checked="${id === modo}" data-modo="${id}">
            <b>${m.nome}</b><span>${m.desc}</span>
          </button>`).join('')}
      </div>
      <div class="dim small" style="margin-top:8px">Em qualquer modo: publicar sempre pergunta, comandos destrutivos e segredos ficam bloqueados, e cada tarefa tem teto de custo e de tempo.</div>
      <hr class="sep">
      <div class="row">
        <b class="grow">Checkpoint</b>
        ${ckpt ? `<span class="dim small">${esc(fmtDate(ckpt.criadoEm))}</span>` : ''}
        <button class="btn sm danger" id="voltar-checkpoint" ${mudancas.length ? '' : 'disabled'}>Voltar pra antes da tarefa</button>
      </div>
      <div class="dim small" style="margin-top:6px">
        ${!project?.path ? 'Projeto sem pasta: não há checkpoint.'
          : !ckpt ? 'Nenhum ainda. Ele é feito antes da primeira alteração sem pergunta.'
          : mudancas.length ? `${mudancas.length} ${mudancas.length === 1 ? 'arquivo volta' : 'arquivos voltam'}:` : 'Nada mudou desde o checkpoint.'}
      </div>
      ${mudancas.length ? `<pre class="perm-mudancas">${esc(mudancas.slice(0, 30).join('\n'))}${mudancas.length > 30 ? `\n… e mais ${mudancas.length - 30}` : ''}</pre>` : ''}
    </div>`;

  card.querySelectorAll('[data-modo]').forEach((btn) => {
    btn.onclick = async () => {
      if (btn.dataset.modo === modo) return;
      await trocarModo(projectId, btn.dataset.modo);
      renderPermissaoCard(projectId);
    };
  });
  const voltar = $('#voltar-checkpoint');
  if (voltar) voltar.onclick = async () => {
    if (!confirm(`Voltar a pasta pra antes da tarefa?\n\n${mudancas.slice(0, 15).join('\n')}${mudancas.length > 15 ? '\n…' : ''}\n\nO que foi criado depois é apagado. O stage e as branches não mudam.`)) return;
    try {
      const r = await api(`/api/projects/${encodeURIComponent(projectId)}/checkpoint`, { method: 'POST' });
      toast(r.ok ? 'Pasta voltou pro checkpoint' : r.output, r.ok ? 'ok' : 'err');
    } catch (err) {
      toast(err.message, 'err');
    }
    renderPermissaoCard(projectId);
  };
}

/** Lista teus repos do GitHub (via gh) e transforma o escolhido em projeto, sem clonar. */
async function importarDoGithub() {
  let repos;
  try {
    repos = await api('/api/github/repos');
  } catch (err) {
    return toast(`GitHub: ${err.message}`, 'err');
  }
  const ligados = new Set(state.projects.map((p) => p.github).filter(Boolean));
  const livres = repos.filter((r) => !ligados.has(r.repo) && !r.arquivado);
  $('#proj-detail').innerHTML = `
    <div class="card">
      <div class="card-head"><h2>Importar do GitHub</h2><span class="grow"></span><span class="chip">${livres.length} repos</span></div>
      <div class="card-body">
        <input id="gh-filtro" placeholder="Filtrar por nome…" style="width:100%">
        <div id="gh-lista" style="margin-top:10px;max-height:480px;overflow:auto"></div>
      </div>
    </div>`;
  const desenhar = () => {
    const f = $('#gh-filtro').value.trim().toLowerCase();
    $('#gh-lista').innerHTML = livres.filter((r) => !f || r.repo.toLowerCase().includes(f)).slice(0, 80).map((r) => `
      <div class="decision">
        <div class="row"><div class="dt grow mono">${esc(r.repo)}</div>
          <span class="chip">${r.privado ? 'privado' : 'público'}</span>
          ${r.linguagem ? `<span class="chip">${esc(r.linguagem)}</span>` : ''}
          <button class="btn sm primary" data-importar="${esc(r.repo)}" data-desc="${esc(r.descricao || '')}">Importar</button></div>
        <div class="dc dim">${esc(r.descricao || 'Sem descrição')} · ${fmtDate(r.atualizado)}</div>
      </div>`).join('') || '<div class="dim small">Nenhum repo sobrando: todos já viraram projeto.</div>';
  };
  $('#gh-filtro').oninput = desenhar;
  $('#gh-lista').onclick = async (e) => {
    const b = e.target.closest('[data-importar]');
    if (!b) return;
    try {
      const r = await api('/api/github/importar', { method: 'POST', body: { repo: b.dataset.importar, descricao: b.dataset.desc } });
      await loadBootstrap();
      state.projectId = r.projeto.id;
      mountProjects();
      toast(r.novo ? 'Repo importado como projeto' : 'Esse repo já era um projeto', 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  };
  desenhar();
}

/** Card do GitHub no projeto: CI, PRs, issues e commits que entram no contexto. */
async function renderGithubCard(project, novo = false) {
  const card = $('#gh-card');
  if (!card) return;
  if (!project.github) {
    card.innerHTML = `<div class="card-body dim small">Sem repositório do GitHub ligado. Coloque <code>dono/repo</code> no campo acima, ou uma pasta com remote do GitHub, pra README, issues, PRs, commits e CI entrarem no contexto.</div>`;
    return;
  }
  card.innerHTML = `<div class="card-head"><h2>GitHub</h2><span class="grow"></span><span class="dim small">carregando…</span></div>`;
  let r;
  try {
    r = await api(`/api/projects/${project.id}/github${novo ? '?novo=1' : ''}`);
  } catch (err) {
    r = { erro: err.message };
  }
  const f = r.foto;
  const ci = f?.ci?.find((x) => x.branch === f.branchPadrao) || f?.ci?.[0];
  const corCi = ci?.conclusao === 'success' ? 'var(--green)' : ci?.conclusao === 'failure' ? 'var(--red)' : 'var(--amber)';
  card.innerHTML = `
    <div class="card-head">
      <h2>GitHub</h2>
      <a class="chip mono" href="${esc(f?.url || `https://github.com/${project.github}`)}" target="_blank" rel="noreferrer">${esc(project.github)}</a>
      ${f ? `<span class="chip">${f.privado ? 'privado' : 'público'}</span>` : ''}
      ${ci ? `<span class="chip" style="color:${corCi};border-color:${corCi}">CI ${esc(ci.conclusao || ci.status)}</span>` : ''}
      <span class="grow"></span>
      ${f ? `<span class="dim small">foto de ${fmtDate(f.em)}</span>` : ''}
      <button class="btn sm" id="gh-atualizar">Atualizar</button>
    </div>
    <div class="card-body">
      ${r.erro ? `<div class="banner">${esc(r.erro)}</div>` : ''}
      ${r.sincroniaTexto ? `<div class="small" style="margin-bottom:10px;color:${r.sincronia?.estado === 'em-dia' && !r.sincronia?.naoCommitados ? 'var(--green)' : 'var(--amber)'}">${esc(r.sincroniaTexto)}</div>` : ''}
      ${f ? `
        <div class="grid" style="grid-template-columns:1fr 1fr;gap:14px">
          <div><div class="dim small">PRs abertos (${f.prs.length})</div>${f.prs.slice(0, 6).map((p) => `<div class="small">#${p.numero} ${esc(p.titulo)}${p.rascunho ? ' <span class="dim">[rascunho]</span>' : ''}</div>`).join('') || '<div class="dim small">nenhum</div>'}</div>
          <div><div class="dim small">Issues abertas (${f.issues.length})</div>${f.issues.slice(0, 6).map((i) => `<div class="small">#${i.numero} ${esc(i.titulo)}</div>`).join('') || '<div class="dim small">nenhuma</div>'}</div>
        </div>
        <div class="dim small" style="margin-top:10px">Últimos commits</div>
        ${f.commits.slice(0, 5).map((c) => `<div class="small"><span class="mono">${esc(c.sha)}</span> ${esc(c.msg)} <span class="dim">${fmtDate(c.data)}</span></div>`).join('') || '<div class="dim small">nenhum</div>'}
        <p class="dim small" style="margin:10px 0 0">Isso entra no contexto do projeto no chat e na voz, e atualiza sozinho a cada 15 min.</p>` : ''}
    </div>`;
  $('#gh-atualizar').onclick = () => renderGithubCard(project, true);
}

async function renderProjectDetail(project) {
  const box = $('#proj-detail');
  if (!box) return;
  if (!project) {
    box.innerHTML = '<div class="empty">Nenhum projeto. Crie um pra guardar contexto, decisões e bugs.</div>';
    return;
  }
  const [decisions, memory, index] = await Promise.all([
    api(`/api/decisions?projectId=${encodeURIComponent(project.id)}`),
    api(`/api/memory?projectId=${encodeURIComponent(project.id)}`),
    api(`/api/search/status?projectId=${encodeURIComponent(project.id)}`).catch(() => null),
  ]);

  setTimeout(() => {
    renderPermissaoCard(project.id);
    renderGithubCard(project);
    // Sugestões do campo: teus repos (se o gh estiver logado).
    api('/api/github/repos').then((repos) => {
      const dl = $('#gh-repos');
      if (dl) dl.innerHTML = repos.map((r) => `<option value="${esc(r.repo)}">`).join('');
    }).catch(() => {});
  });
  box.innerHTML = `
    <div class="card">
      <div class="card-head">
        <h2>${esc(project.name)}</h2>
        <span class="grow"></span>
        <button class="btn sm" id="copy-project-context" title="Gera de novo com as informações atuais">Copiar contexto</button>
        <button class="btn sm" id="chat-project">Abrir no chat</button>
        <button class="btn sm danger" id="del-project">Excluir</button>
      </div>
      <div class="card-body">
        <div class="grid" style="grid-template-columns:1fr 1fr">
          <label class="field"><span>Nome</span><input id="p-name" value="${esc(project.name)}"></label>
          <label class="field"><span>Caminho local (pra ler o repo)</span><input id="p-path" value="${esc(project.path || '')}" placeholder="/Users/..."></label>
        </div>
        <label class="field" style="margin-top:10px"><span>Repositório GitHub (dono/repo)</span><input id="p-github" value="${esc(project.github || '')}" placeholder="dono/repo ou URL" list="gh-repos"><datalist id="gh-repos"></datalist></label>
        <label class="field" style="margin-top:10px"><span>Descrição</span><textarea id="p-desc" rows="2">${esc(project.description || '')}</textarea></label>
        <label class="field" style="margin-top:10px"><span>Stack (separada por vírgula)</span><input id="p-stack" value="${esc((project.stack || []).join(', '))}"></label>
        <div class="row" style="margin-top:12px">
          <button class="btn primary sm" id="save-project">Salvar</button>
          <span class="dim small">O caminho do repo entra no contexto via <code>git ls-files</code>.</span>
        </div>
      </div>
    </div>

    <div class="card" style="margin-top:14px" id="gh-card"></div>

    <div class="card" style="margin-top:14px" id="perm-card"></div>

    <div class="card" style="margin-top:14px">
      <div class="card-head">
        <h2>Busca no projeto</h2><span class="grow"></span>
        <span class="chip ${index?.indexed ? 'accent' : ''}" id="index-chip">
          ${index?.indexed ? `${index.chunks} trechos` : 'não indexado'}
        </span>
        <button class="btn sm" id="reindex">Reindexar</button>
      </div>
      <div class="card-body">
        <div class="row">
          <input id="p-search" placeholder="Onde fica…? (código, decisões, bugs, docs)" style="flex:1">
          <button class="btn primary sm" id="do-search">Buscar</button>
        </div>
        <div class="dim small" style="margin-top:6px" id="search-meta">
          ${index?.indexed
            ? `${index.files} arquivos · ${index.chunks} trechos · atualizado ${fmtDate(index.indexed_at)}`
            : 'Indexe o repositório pra buscar por relevância e alimentar o chat automaticamente.'}
        </div>
        <div id="search-results" style="margin-top:10px"></div>
      </div>
    </div>

    <div class="card" style="margin-top:14px">
      <div class="card-head"><h2>Decisões</h2><span class="grow"></span><span class="chip">${decisions.length}</span></div>
      <div class="card-body">
        <div class="grid" style="grid-template-columns:1fr 1fr">
          <label class="field"><span>Título</span><input id="d-title" placeholder="Ex: usar SQLite em vez de Postgres"></label>
          <label class="field"><span>Status</span>
            <select id="d-status"><option>aceita</option><option>proposta</option><option>descartada</option></select>
          </label>
        </div>
        <label class="field" style="margin-top:8px"><span>Decisão</span><textarea id="d-decision" rows="2" placeholder="O que foi decidido e por quê"></textarea></label>
        <label class="field" style="margin-top:8px"><span>Consequências</span><input id="d-cons" placeholder="Trade-offs, custos, o que fica de fora"></label>
        <button class="btn primary sm" style="margin-top:10px" id="add-decision">+ Registrar decisão</button>

        <hr class="sep">
        <div id="decision-list">
          ${decisions.length ? decisions.map((d) => `
            <div class="decision">
              <div class="row"><div class="dt grow">${esc(d.title)}</div><span class="chip">${esc(d.status)}</span>
                <button class="btn sm danger" data-del-decision="${esc(d.id)}">×</button></div>
              <div class="dc">${esc(d.decision || '')}</div>
              ${d.consequences ? `<div class="dc dim">↳ ${esc(d.consequences)}</div>` : ''}
            </div>`).join('') : '<div class="dim small">Nenhuma decisão registrada.</div>'}
        </div>
      </div>
    </div>

    <div class="card" style="margin-top:14px">
      <div class="card-head"><h2>Memória / documentos</h2><span class="grow"></span><span class="chip">${memory.length}</span></div>
      <div class="card-body">
        <div class="row">
          <input id="m-title" placeholder="Título (ex: contrato da API)" style="flex:1">
          <button class="btn sm" id="import-drive">Importar do Drive</button>
          <button class="btn sm" id="import-figma">Figma</button>
        </div>
        <textarea id="m-content" rows="3" placeholder="Cole um trecho, resumo, spec…" style="margin-top:8px"></textarea>
        <button class="btn primary sm" style="margin-top:8px" id="add-memory">+ Salvar nota</button>
        <hr class="sep">
        ${memory.length ? memory.map((m) => `
          <div class="decision">
            <div class="row"><div class="dt grow">${esc(m.title || m.kind)}</div>
              <span class="chip">${esc(m.source || m.kind)}</span>
              <button class="btn sm danger" data-del-memory="${esc(m.id)}">×</button></div>
            <div class="dc dim">${esc(String(m.content).slice(0, 220))}${String(m.content).length > 220 ? '…' : ''}</div>
          </div>`).join('') : '<div class="dim small">Nenhum documento importado.</div>'}
      </div>
    </div>`;

  $('#copy-project-context').onclick = async () => {
    try {
      await copyContext({ projectId: project.id });
    } catch (err) {
      toast(err.message, 'err');
    }
  };

  $('#save-project').onclick = async () => {
    try {
      await api(`/api/projects/${project.id}`, {
        method: 'PATCH',
        body: {
          name: $('#p-name').value,
          path: $('#p-path').value,
          github: $('#p-github').value.trim(),
          description: $('#p-desc').value,
          stack: $('#p-stack').value.split(',').map((s) => s.trim()).filter(Boolean),
        },
      });
      await loadBootstrap();
      mountProjects();
      toast('Projeto salvo', 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  };

  $('#del-project').onclick = async () => {
    if (!confirm(`Excluir "${project.name}"? Decisões e memória vão junto.`)) return;
    await api(`/api/projects/${project.id}`, { method: 'DELETE' });
    state.projectId = null;
    await loadBootstrap();
    mountProjects();
  };

  $('#chat-project').onclick = () => {
    state.chat.projectId = project.id;
    setView('chat');
    $('#project-select').value = project.id;
    loadSessions();
  };

  $('#add-decision').onclick = async () => {
    const title = $('#d-title').value.trim();
    if (!title) return toast('Título obrigatório', 'err');
    await api('/api/decisions', {
      method: 'POST',
      body: {
        projectId: project.id,
        title,
        status: $('#d-status').value,
        decision: $('#d-decision').value,
        consequences: $('#d-cons').value,
      },
    });
    await loadBootstrap();
    renderProjectDetail(state.projects.find((p) => p.id === project.id));
  };

  $('#add-memory').onclick = async () => {
    const content = $('#m-content').value.trim();
    if (!content) return toast('Conteúdo obrigatório', 'err');
    await api('/api/memory', {
      method: 'POST',
      body: { projectId: project.id, title: $('#m-title').value, content, kind: 'nota' },
    });
    await loadBootstrap();
    renderProjectDetail(state.projects.find((p) => p.id === project.id));
  };

  const doSearch = async () => {
    const q = $('#p-search').value.trim();
    if (!q) return;
    const box = $('#search-results');
    box.innerHTML = '<div class="dim small">buscando…</div>';
    try {
      const out = await api(`/api/search?q=${encodeURIComponent(q)}&projectId=${encodeURIComponent(project.id)}&limit=12`);
      box.innerHTML = out.results.length
        ? out.results.map((hit) => `
            <div class="hit">
              <div class="hit-head">
                <span class="chip">${esc(hit.kind)}</span>
                <span class="hit-loc">${esc(hit.path || hit.title || '')}${hit.startLine ? `:${hit.startLine}-${hit.endLine}` : ''}</span>
              </div>
              <div class="hit-body">${highlightSnippet(hit.snippet)}</div>
            </div>`).join('')
        : '<div class="dim small">Nada encontrado.</div>';
    } catch (err) {
      box.innerHTML = `<div class="dim small">${esc(err.message)}</div>`;
    }
  };
  $('#do-search').onclick = doSearch;
  $('#p-search').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') doSearch();
  });
  $('#reindex').onclick = async () => {
    const btn = $('#reindex');
    btn.disabled = true;
    btn.textContent = 'Indexando…';
    try {
      const out = await api('/api/search/index', { method: 'POST', body: { projectId: project.id } });
      $('#index-chip').className = 'chip accent';
      $('#index-chip').textContent = `${out.chunks} trechos`;
      $('#search-meta').textContent = `${out.files} arquivos · ${out.chunks} trechos · ${out.ms} ms`;
      toast('Índice atualizado', 'ok');
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Reindexar';
    }
  };

  $('#import-drive').onclick = () => importFromDrive(project.id);
  $('#import-figma').onclick = () => importFromFigma(project.id);

  $$('[data-del-decision]').forEach((b) => {
    b.onclick = async () => {
      await api(`/api/decisions/${b.dataset.delDecision}`, { method: 'DELETE' });
      renderProjectDetail(state.projects.find((p) => p.id === project.id));
    };
  });
  $$('[data-del-memory]').forEach((b) => {
    b.onclick = async () => {
      await api(`/api/memory/${b.dataset.delMemory}`, { method: 'DELETE' });
      renderProjectDetail(state.projects.find((p) => p.id === project.id));
    };
  });
}

async function importFromDrive(projectId) {
  try {
    const status = await api('/api/google/status');
    if (!status.connected) return toast('Conecte o Google Drive na aba Conexões', 'err');
    const q = prompt('Buscar no Drive por nome:');
    if (q === null) return;
    const files = await api(`/api/google/search?q=${encodeURIComponent(q)}`);
    if (!files.length) return toast('Nada encontrado', 'err');
    const list = files.slice(0, 10).map((f, i) => `${i + 1}. ${f.name}`).join('\n');
    const pick = Number(prompt(`Escolha o número:\n\n${list}`));
    const file = files[pick - 1];
    if (!file) return;
    const out = await api('/api/google/import', { method: 'POST', body: { fileId: file.id, projectId } });
    toast(`Importado: ${out.title} (${out.chars} chars)`, 'ok');
    renderProjectDetail(state.projects.find((p) => p.id === projectId));
  } catch (err) {
    toast(err.message, 'err');
  }
}

async function importFromFigma(projectId) {
  try {
    const status = await api('/api/figma/status');
    if (!status.connected) return toast('Conecte o Figma na aba Conexões', 'err');
    const figmaUrl = prompt('URL do arquivo no Figma:');
    if (!figmaUrl) return;
    const out = await api('/api/figma/import', { method: 'POST', body: { url: figmaUrl, projectId } });
    toast(`Importado: ${out.name} (${out.chars} chars)`, 'ok');
    renderProjectDetail(state.projects.find((p) => p.id === projectId));
  } catch (err) {
    toast(err.message, 'err');
  }
}

/* ---------------- bugs ---------------- */

async function mountBugs() {
  $('#view').innerHTML = `
    <div class="view-pad">
      <div class="row wrap" style="margin-bottom:14px">
        <select id="bug-project" style="width:auto;min-width:180px">
          <option value="">Todos os projetos</option>
          ${state.projects.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}
        </select>
        <select id="bug-status" style="width:auto">
          <option value="">Todos os status</option>
          <option value="aberto">Aberto</option>
          <option value="investigando">Investigando</option>
          <option value="resolvido">Resolvido</option>
        </select>
        <span class="grow"></span>
        <a class="btn sm" href="/api/bugs/export?format=json" download>Exportar JSON</a>
        <a class="btn sm" href="/api/bugs/export?format=md" download>Exportar MD</a>
        <button class="btn primary sm" id="new-bug">+ Novo bug</button>
      </div>

      <div class="card hidden" id="bug-form-card">
        <div class="card-head"><h2>Registrar bug</h2></div>
        <div class="card-body">
          <div class="grid" style="grid-template-columns:2fr 1fr 1fr">
            <label class="field"><span>Título</span><input id="b-title" placeholder="Sintoma em uma linha"></label>
            <label class="field"><span>Severidade</span><select id="b-sev"><option value="critica">crítica</option><option value="alta">alta</option><option value="media" selected>média</option><option value="baixa">baixa</option></select></label>
            <label class="field"><span>Projeto</span><select id="b-project"><option value="">—</option>${state.projects.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}</select></label>
          </div>
          <div class="grid" style="grid-template-columns:1fr 1fr 1fr;margin-top:10px">
            <label class="field"><span>Área</span><input id="b-area" placeholder="auth, sync, build…"></label>
            <label class="field"><span>Status</span><select id="b-status"><option>aberto</option><option>investigando</option><option>resolvido</option></select></label>
            <label class="field"><span>Tags</span><input id="b-tags" placeholder="ios, offline"></label>
          </div>
          <label class="field" style="margin-top:10px"><span>Como reproduzir</span><textarea id="b-repro" rows="2"></textarea></label>
          <div class="grid" style="grid-template-columns:1fr 1fr;margin-top:10px">
            <label class="field"><span>Esperado</span><textarea id="b-expected" rows="2"></textarea></label>
            <label class="field"><span>Atual</span><textarea id="b-actual" rows="2"></textarea></label>
          </div>
          <label class="field" style="margin-top:10px"><span>Logs / stack trace</span><textarea id="b-logs" rows="4" class="mono"></textarea></label>
          <button class="btn primary sm" style="margin-top:12px" id="save-bug">Salvar bug</button>
        </div>
      </div>

      <div class="card" style="margin-top:14px">
        <div class="card-body" style="padding:6px 10px" id="bug-table"></div>
      </div>
    </div>`;

  $('#bug-project').onchange = (e) => {
    state.bugFilter.projectId = e.target.value;
    renderBugTable();
  };
  $('#bug-status').onchange = (e) => {
    state.bugFilter.status = e.target.value;
    renderBugTable();
  };
  $('#new-bug').onclick = () => $('#bug-form-card').classList.toggle('hidden');
  $('#save-bug').onclick = async () => {
    const title = $('#b-title').value.trim();
    if (!title) return toast('Título obrigatório', 'err');
    try {
      await api('/api/bugs', {
        method: 'POST',
        body: {
          title,
          severity: $('#b-sev').value,
          projectId: $('#b-project').value || null,
          area: $('#b-area').value,
          status: $('#b-status').value,
          repro: $('#b-repro').value,
          expected: $('#b-expected').value,
          actual: $('#b-actual').value,
          logs: $('#b-logs').value,
          tags: $('#b-tags').value.split(',').map((s) => s.trim()).filter(Boolean),
        },
      });
      $('#bug-form-card').classList.add('hidden');
      ['b-title', 'b-area', 'b-repro', 'b-expected', 'b-actual', 'b-logs', 'b-tags'].forEach((id) => { $(`#${id}`).value = ''; });
      await loadBootstrap();
      renderBugTable();
      toast('Bug registrado', 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  };

  renderBugTable();
}

async function renderBugTable() {
  const box = $('#bug-table');
  if (!box) return;
  const params = new URLSearchParams();
  if (state.bugFilter.projectId) params.set('projectId', state.bugFilter.projectId);
  if (state.bugFilter.status) params.set('status', state.bugFilter.status);
  const bugs = await api(`/api/bugs?${params}`);
  state.bugs = bugs;

  if (!bugs.length) {
    box.innerHTML = '<div class="empty">Nenhum bug com esses filtros.</div>';
    return;
  }

  box.innerHTML = `
    <table>
      <thead><tr><th>Sev.</th><th>Bug</th><th>Projeto</th><th>Status</th><th>Criado</th><th></th></tr></thead>
      <tbody>
        ${bugs.map((b) => `
          <tr class="bug-row" data-bug="${esc(b.id)}">
            <td><span class="sev ${esc(b.severity)}">${esc(b.severity)}</span></td>
            <td><b>${esc(b.title)}</b>${b.area ? ` <span class="dim small">· ${esc(b.area)}</span>` : ''}</td>
            <td class="dim">${esc(b.project_name || '—')}</td>
            <td>${esc(b.status)}</td>
            <td class="mono dim">${fmtDate(b.created_at)}</td>
            <td class="num"><button class="btn sm danger" data-del-bug="${esc(b.id)}">×</button></td>
          </tr>
          ${state.expandedBug === b.id ? `
          <tr class="bug-detail"><td colspan="6">
            <div class="box">
              <div class="grid" style="grid-template-columns:1fr 1fr">
                <div><h4>Reproduzir</h4><div class="small">${esc(b.repro || '—')}</div></div>
                <div><h4>Esperado / atual</h4><div class="small">${esc(b.expected || '—')} → ${esc(b.actual || '—')}</div></div>
              </div>
              ${b.logs ? `<div><h4>Logs</h4><pre>${esc(b.logs)}</pre></div>` : ''}
              <div class="row">
                <select data-bug-status="${esc(b.id)}" style="width:auto">
                  ${['aberto', 'investigando', 'resolvido'].map((s) => `<option ${s === b.status ? 'selected' : ''}>${s}</option>`).join('')}
                </select>
                <select data-bug-sev="${esc(b.id)}" style="width:auto">
                  ${['critica', 'alta', 'media', 'baixa'].map((s) => `<option ${s === b.severity ? 'selected' : ''}>${s}</option>`).join('')}
                </select>
                <span class="dim small mono">${esc(b.id)}</span>
              </div>
            </div>
          </td></tr>` : ''}
        `).join('')}
      </tbody>
    </table>`;

  $$('.bug-row').forEach((row) => {
    row.onclick = (e) => {
      if (e.target.closest('[data-del-bug]')) return;
      state.expandedBug = state.expandedBug === row.dataset.bug ? null : row.dataset.bug;
      renderBugTable();
    };
  });
  $$('[data-del-bug]').forEach((b) => {
    b.onclick = async (e) => {
      e.stopPropagation();
      await api(`/api/bugs/${b.dataset.delBug}`, { method: 'DELETE' });
      renderBugTable();
      loadBootstrap();
    };
  });
  $$('[data-bug-status]').forEach((sel) => {
    sel.onchange = async () => {
      await api(`/api/bugs/${sel.dataset.bugStatus}`, { method: 'PATCH', body: { status: sel.value } });
      renderBugTable();
      loadBootstrap();
    };
  });
  $$('[data-bug-sev]').forEach((sel) => {
    sel.onchange = async () => {
      await api(`/api/bugs/${sel.dataset.bugSev}`, { method: 'PATCH', body: { severity: sel.value } });
      renderBugTable();
    };
  });
}

/* ---------------- models ---------------- */

function mountModels() {
  const models = state.data.models;
  $('#view').innerHTML = `
    <div class="view-pad">
      <div class="row" style="margin-bottom:14px">
        <span class="muted small">Preços em USD por 1M tokens. Orçamento em tokens por janela.</span>
        <span class="grow"></span>
        <button class="btn sm" id="reset-cooldowns">Limpar cooldowns</button>
        <button class="btn primary sm" id="sync-models">Sincronizar modelos</button>
      </div>

      <div class="card">
        <div class="card-body" style="padding:6px 12px;overflow:auto">
          <table class="model-table">
            <thead><tr><th>On</th><th>Modelo</th><th>Provider</th><th class="num">$ in</th><th class="num">$ out</th><th class="num">Ctx</th><th class="num">Orç. semana</th><th>Estado</th><th></th></tr></thead>
            <tbody>
              ${models.map((m) => `
                <tr>
                  <td><label class="switch"><input type="checkbox" data-toggle="${esc(m.id)}" ${m.enabled ? 'checked' : ''}><i></i></label></td>
                  <td><div class="mono" style="font-size:11.5px">${esc(m.label)}</div><div class="dim" style="font-size:10px">${esc(m.id)}</div></td>
                  <td class="dim">${esc(m.provider_id)}</td>
                  <td class="num"><input type="number" step="0.01" value="${m.price_in}" data-price-in="${esc(m.id)}"></td>
                  <td class="num"><input type="number" step="0.01" value="${m.price_out}" data-price-out="${esc(m.id)}"></td>
                  <td class="num dim">${fmtTokens(m.ctx)}</td>
                  <td class="num"><input type="number" step="1000" value="${state.data.settings.budgets?.[m.id]?.week || 0}" data-budget="${esc(m.id)}" title="0 = sem limite"></td>
                  <td>
                    ${m.health?.cooldownUntil
                      ? `<span class="chip red" title="${esc(m.health.lastError || '')}">${esc(m.health.reason || 'cooldown')} · ${fmtUntil(m.health.cooldownUntil)}</span>`
                      : !m.providerHasKey
                        ? '<span class="chip amber">sem chave</span>'
                        : m.enabled ? '<span class="chip accent">pronto</span>' : '<span class="chip">off</span>'}
                  </td>
                  <td class="num">${m.health?.cooldownUntil ? `<button class="btn sm" data-reset="${esc(m.id)}">reset</button>` : ''}</td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>
      </div>
      <div class="dim small" style="margin-top:10px">Modelos novos entram desativados depois de sincronizar — revise preço e ative.</div>
    </div>`;

  $$('[data-toggle]').forEach((el) => {
    el.onchange = async () => {
      await api(`/api/models?id=${encodeURIComponent(el.dataset.toggle)}`, { method: 'PATCH', body: { enabled: el.checked ? 1 : 0 } });
      await loadBootstrap();
      toast(`${el.checked ? 'Ativado' : 'Desativado'}`, 'ok');
    };
  });
  $$('[data-price-in]').forEach((el) => {
    el.onchange = () => api(`/api/models?id=${encodeURIComponent(el.dataset.priceIn)}`, { method: 'PATCH', body: { price_in: Number(el.value) } }).then(() => loadBootstrap());
  });
  $$('[data-price-out]').forEach((el) => {
    el.onchange = () => api(`/api/models?id=${encodeURIComponent(el.dataset.priceOut)}`, { method: 'PATCH', body: { price_out: Number(el.value) } }).then(() => loadBootstrap());
  });
  $$('[data-budget]').forEach((el) => {
    el.onchange = () => api(`/api/models?id=${encodeURIComponent(el.dataset.budget)}`, { method: 'PATCH', body: { budgetWeek: Number(el.value) } }).then(() => loadBootstrap());
  });
  $$('[data-reset]').forEach((el) => {
    el.onclick = async () => {
      await api('/api/health/reset', { method: 'POST', body: { modelId: el.dataset.reset } });
      await loadBootstrap();
      mountModels();
    };
  });
  $('#reset-cooldowns').onclick = async () => {
    await api('/api/health/reset', { method: 'POST', body: {} });
    await loadBootstrap();
    mountModels();
  };
  $('#sync-models').onclick = async () => {
    const btn = $('#sync-models');
    btn.disabled = true;
    btn.textContent = 'Sincronizando…';
    try {
      const out = await api('/api/models/sync', { method: 'POST', body: {} });
      const added = out.report.reduce((n, r) => n + (r.added || 0), 0);
      toast(`Sincronizado: ${added} modelos novos`, 'ok');
      await loadBootstrap();
      mountModels();
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Sincronizar modelos';
    }
  };
}

/* ---------------- connections ---------------- */

function mountConnections() {
  const { providers, google, figma, settings } = state.data;
  $('#view').innerHTML = `
    <div class="view-pad">
      <div class="grid" style="grid-template-columns:1.3fr 1fr;align-items:start">
        <div class="card">
          <div class="card-head"><h2>Chaves dos providers</h2><span class="grow"></span><span class="chip">${providers.filter((p) => p.hasKey).length}/${providers.length}</span></div>
          <div class="card-body" style="padding:6px 16px">
            ${providers.map((p) => `
              <div class="provider-row">
                <div class="pname">
                  <div style="font-size:12.5px">${esc(p.label)}</div>
                  <div class="dim mono" style="font-size:10px">${esc(p.keyEnv || 'sem chave (local)')}</div>
                </div>
                <input type="password" ${p.id === 'ollama' ? 'disabled placeholder="sem chave (local)"' : `placeholder="${p.keyHint ? `salva: ${esc(p.keyHint)}` : 'cole a API key'}"`} data-key="${esc(p.id)}">
                <button class="btn sm" data-save-key="${esc(p.id)}">Salvar</button>
                ${p.hasKey && p.keyHint ? `<button class="btn sm danger" data-clear-key="${esc(p.id)}">×</button>` : ''}
              </div>`).join('')}
          </div>
        </div>

        <div>
          <div class="card">
            <div class="card-head"><h2>Google Drive / Docs</h2><span class="grow"></span>
              <span class="chip ${google.connected ? 'accent' : google.configured ? 'amber' : ''}">${google.connected ? 'conectado' : google.configured ? 'configurado' : 'sem credenciais'}</span>
            </div>
            <div class="card-body">
              <p class="small muted" style="margin:0 0 10px">Leitura de Docs/Sheets e importação como memória do projeto.</p>
              <div class="row">
                <button class="btn primary sm" id="google-connect" ${google.configured ? '' : 'disabled'}>Conectar</button>
                <button class="btn sm" id="google-test">Testar busca</button>
              </div>
              <div class="dim small" style="margin-top:10px">
                Redirect URI: <code>${esc(google.redirectUri)}</code><br>
                ${google.configured ? 'Credenciais detectadas.' : 'Defina GOOGLE_CLIENT_ID e GOOGLE_CLIENT_SECRET no .env (OAuth client tipo "Desktop app").'}
              </div>
            </div>
          </div>

          <div class="card" style="margin-top:14px">
            <div class="card-head"><h2>Figma</h2><span class="grow"></span>
              <span class="chip ${figma.connected ? 'accent' : ''}">${figma.connected ? 'conectado' : 'sem token'}</span>
            </div>
            <div class="card-body">
              <p class="small muted" style="margin:0 0 10px">Lê páginas, frames e textos do arquivo e salva como memória do projeto.</p>
              <div class="row">
                <input type="password" id="figma-token" placeholder="figd_... (Personal Access Token)">
                <button class="btn sm" id="figma-save">Salvar</button>
                ${figma.connected ? '<button class="btn sm danger" id="figma-clear">×</button>' : ''}
              </div>
              <hr class="sep">
              <input id="figma-url" placeholder="https://www.figma.com/design/...">
              <div class="row" style="margin-top:8px">
                <select id="figma-project" style="flex:1">
                  <option value="">Sem projeto</option>
                  ${state.projects.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}
                </select>
                <button class="btn primary sm" id="figma-import">Importar</button>
              </div>
              <div class="dim small" style="margin-top:8px">Token em figma.com → Settings → Security → Personal access tokens (escopo de leitura de arquivo).</div>
            </div>
          </div>

          <div class="card" style="margin-top:14px">
            <div class="card-head"><h2>Preferências permanentes</h2></div>
            <div class="card-body">
              <textarea id="global-notes" rows="5" placeholder="Ex: sempre TypeScript estrito; não usar ORM; responder curto.">${esc(settings.globalNotes || '')}</textarea>
              <div class="grid" style="grid-template-columns:1fr auto;gap:10px;margin-top:10px;align-items:end">
                <label class="field"><span>Como o Teko te chama</span><input id="apelido" maxlength="40" placeholder="Ex: seu nome ou apelido" value="${esc(settings.apelido || '')}"></label>
                <label class="row small" style="gap:6px;padding-bottom:8px"><input type="checkbox" id="resumo-auto" ${settings.resumoAutomatico !== false ? 'checked' : ''}> Resumo do dia por voz ao chegar</label>
              </div>
              <button class="btn primary sm" style="margin-top:10px" id="save-notes">Salvar</button>
            </div>
          </div>
        </div>
      </div>

      <div class="card" style="margin-top:14px">
        <div class="card-head"><h2>Usar no OpenCode</h2></div>
        <div class="card-body">
          <p class="small muted" style="margin-top:0">O teko expõe uma API local. Pra usar o mesmo contexto e roteamento dentro do OpenCode, aponte um MCP/proxy pra <code>http://127.0.0.1:4780/api/chat</code> ou copie a configuração abaixo como referência.</p>
          <pre class="mono" style="background:#05070a;border:1px solid var(--line);padding:12px;border-radius:10px;overflow:auto;font-size:11.5px">${esc(`// ~/.config/opencode/config.json (exemplo)
{
  "mcp": {
    "google-drive": {
      "type": "local",
      "command": ["<comando-do-servidor-mcp-de-drive>"],
      "environment": {
        "GOOGLE_APPLICATION_CREDENTIALS": "/caminho/credenciais.json"
      }
    }
  }
}`)}</pre>
        </div>
      </div>
    </div>`;

  $$('[data-save-key]').forEach((btn) => {
    btn.onclick = async () => {
      const id = btn.dataset.saveKey;
      const input = $(`[data-key="${id}"]`);
      if (!input.value.trim()) return toast('Cole a chave primeiro', 'err');
      await api('/api/keys', { method: 'POST', body: { providerId: id, apiKey: input.value.trim() } });
      input.value = '';
      await loadBootstrap();
      mountConnections();
      toast('Chave salva', 'ok');
    };
  });
  $$('[data-clear-key]').forEach((btn) => {
    btn.onclick = async () => {
      await api(`/api/keys?providerId=${encodeURIComponent(btn.dataset.clearKey)}`, { method: 'DELETE' });
      await loadBootstrap();
      mountConnections();
    };
  });

  $('#google-connect').onclick = async () => {
    try {
      const { url } = await api('/api/google/auth');
      window.open(url, '_blank', 'width=520,height=680');
    } catch (err) {
      toast(err.message, 'err');
    }
  };
  $('#google-test').onclick = async () => {
    try {
      const files = await api('/api/google/search?q=');
      toast(`${files.length} arquivos encontrados`, 'ok');
    } catch (err) {
      toast(err.message, 'err');
    }
  };
  $('#figma-save').onclick = async () => {
    const token = $('#figma-token').value.trim();
    if (!token) return toast('Cole o token do Figma', 'err');
    await api('/api/figma/token', { method: 'POST', body: { token } });
    await loadBootstrap();
    mountConnections();
    toast('Figma conectado', 'ok');
  };
  if ($('#figma-clear')) {
    $('#figma-clear').onclick = async () => {
      await api('/api/figma/token', { method: 'POST', body: { token: '' } });
      await loadBootstrap();
      mountConnections();
    };
  }
  $('#figma-import').onclick = async () => {
    const figmaUrl = $('#figma-url').value.trim();
    if (!figmaUrl) return toast('Cole a URL do arquivo', 'err');
    const btn = $('#figma-import');
    btn.disabled = true;
    btn.textContent = 'Importando…';
    try {
      const out = await api('/api/figma/import', {
        method: 'POST',
        body: { url: figmaUrl, projectId: $('#figma-project').value || null },
      });
      toast(`Importado: ${out.name} (${out.chars} chars)`, 'ok');
      $('#figma-url').value = '';
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Importar';
    }
  };

  $('#save-notes').onclick = async () => {
    await api('/api/settings', {
      method: 'PUT',
      body: { globalNotes: $('#global-notes').value, apelido: $('#apelido').value, resumoAutomatico: $('#resumo-auto').checked },
    });
    await loadBootstrap();
    toast('Preferências salvas', 'ok');
  };
}

/* ---------------- boot ---------------- */

$('#nav').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-view]');
  if (btn) setView(btn.dataset.view);
});

(async function boot() {
  try {
    await loadBootstrap();
    const initial = location.hash.replace('#', '');
    if (initial && TITLES[initial]) setView(initial);
    else renderView();
    setInterval(() => {
      if (!state.chat.streaming) refreshUsage();
    }, 60_000);
    // O Total também pode ser ligado pela CLI ou desligado pela ilha: confere sempre.
    setInterval(refreshPermissao, 5_000);
    atualizarBadgeMissoes();
    setInterval(() => state.view !== 'missoes' && atualizarBadgeMissoes(), 15_000);
    $('#total-badge').onclick = desligarTotal;
  } catch (err) {
    $('#view').innerHTML = `<div class="view-pad"><div class="banner">Falha ao carregar: ${esc(err.message)}</div></div>`;
  }
})();
