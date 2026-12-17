import { listFiles, readFile, writeFile, editFile } from './fs.js';
import { grep } from './search.js';
import { runCommand } from './shell.js';
import { delegateAgent, findClaude } from './agent.js';
import { openApp } from './apps.js';
import { webDisponivel } from '../web.js';
import { ghInstalado } from '../github.js';
import { desfazer } from '../undo.js';
import { search } from '../search-index.js';
import { getSkill, renderSkill, listSkills } from '../skills.js';

const str = (description) => ({ type: 'string', description });
const int = (description) => ({ type: 'integer', description });

export const TOOLS = [
  {
    name: 'list_files',
    description: 'Lista arquivos e pastas dentro do projeto. Use pra descobrir a estrutura antes de ler.',
    parameters: {
      type: 'object',
      properties: {
        path: str('subpasta relativa ao projeto (padrão: raiz)'),
        depth: int('profundidade da árvore (1-6, padrão 3)'),
      },
      required: [],
    },
    requiresApproval: false,
    run: listFiles,
    preview: (args) => `listar ${args.path || '.'} (profundidade ${args.depth || 3})`,
  },
  {
    name: 'read_file',
    description: 'Lê um arquivo de texto do projeto com números de linha. Aceita intervalo de linhas.',
    parameters: {
      type: 'object',
      properties: {
        path: str('caminho relativo do arquivo'),
        start: int('linha inicial (1-based)'),
        end: int('linha final'),
      },
      required: ['path'],
    },
    requiresApproval: false,
    run: readFile,
    preview: (args) => `ler ${args.path}${args.start ? ` (linhas ${args.start}-${args.end || '…'})` : ''}`,
  },
  {
    name: 'grep',
    description: 'Busca por regex no conteúdo dos arquivos do projeto. Retorna arquivo:linha: trecho.',
    parameters: {
      type: 'object',
      properties: {
        pattern: str('expressão regular'),
        path: str('subpasta onde buscar (padrão: raiz)'),
        glob: str('filtro de arquivo, ex: *.ts ou src/**/*.js'),
        ignoreCase: { type: 'boolean', description: 'ignorar maiúsculas (padrão true)' },
      },
      required: ['pattern'],
    },
    requiresApproval: false,
    run: grep,
    preview: (args) => `buscar /${args.pattern}/${args.glob ? ` em ${args.glob}` : ''}`,
  },
  {
    name: 'search_project',
    description:
      'Busca por relevância no índice do projeto (código, docs, memória, decisões e bugs). Use quando não souber em qual arquivo está algo. Retorna arquivo:linha e trecho.',
    parameters: {
      type: 'object',
      properties: {
        query: str('o que procurar, em linguagem natural ou termos'),
        limit: int('quantidade de trechos (padrão 8)'),
      },
      required: ['query'],
    },
    requiresApproval: false,
    run: async ({ query, limit }, ctx) => {
      const out = search(query, { projectId: ctx.projectId, limit: limit || 8 });
      if (!out.results.length) return { ok: true, output: `nenhum trecho encontrado para "${query}"` };
      const lines = out.results.map((hit) => {
        const loc = hit.path
          ? `${hit.path}${hit.startLine ? `:${hit.startLine}-${hit.endLine}` : ''}`
          : hit.kind;
        const snippet = String(hit.snippet || '').replace(/<</g, '').replace(/>>/g, '').trim();
        return `— ${loc} (${hit.title || hit.kind})\n${snippet}`;
      });
      return { ok: true, output: lines.join('\n\n') };
    },
    preview: (args) => `buscar no índice: ${args.query}`,
  },
  {
    name: 'write_file',
    description: 'Cria ou sobrescreve um arquivo do projeto com o conteúdo informado. Cria pastas se precisar.',
    parameters: {
      type: 'object',
      properties: {
        path: str('caminho relativo do arquivo'),
        content: str('conteúdo completo do arquivo'),
      },
      required: ['path', 'content'],
    },
    requiresApproval: true,
    run: writeFile,
    preview: (args) => `escrever ${args.path}\n${String(args.content || '').slice(0, 700)}`,
  },
  {
    name: 'edit_file',
    description: 'Edita um arquivo substituindo um trecho exato por outro. Prefira isso a reescrever o arquivo inteiro.',
    parameters: {
      type: 'object',
      properties: {
        path: str('caminho relativo do arquivo'),
        old: str('trecho exato que existe hoje'),
        new: str('trecho que entra no lugar'),
        all: { type: 'boolean', description: 'substituir todas as ocorrências' },
      },
      required: ['path', 'old', 'new'],
    },
    requiresApproval: true,
    run: editFile,
    preview: (args) =>
      `editar ${args.path}\n- ${String(args.old || '').slice(0, 300)}\n+ ${String(args.new || '').slice(0, 300)}`,
  },
  {
    name: 'run_command',
    description: 'Executa um comando shell dentro do projeto (testes, build, git, ls). Retorna stdout/stderr e o exit code.',
    parameters: {
      type: 'object',
      properties: {
        command: str('comando shell a executar'),
        cwd: str('diretório de trabalho relativo ao projeto (padrão: raiz)'),
        timeoutMs: int('timeout em ms (padrão 120000, máx 300000)'),
      },
      required: ['command'],
    },
    requiresApproval: true,
    run: runCommand,
    preview: (args) => `$ ${args.command}${args.cwd ? `\n(em ${args.cwd})` : ''}`,
  },
  {
    name: 'delegate_agent',
    description:
      'Delega uma tarefa de código (implementar, corrigir bug, refatorar vários arquivos) pra uma dupla: o Claude Code implementa no projeto ativo e uma IA de outra empresa revisa; se ela achar problema, o Claude Code corrige. Devolve o relatório (o que mudou, o que o revisor pegou, custo). Para ajustes pequenos, prefira edit_file.',
    parameters: {
      type: 'object',
      properties: { task: str('tarefa completa, com contexto suficiente pra ser feita sem perguntas') },
      required: ['task'],
    },
    requiresApproval: true,
    run: delegateAgent,
    preview: (args) => `delegar pro Claude Code:\n${String(args.task || '').slice(0, 700)}`,
  },
  {
    name: 'open_app',
    description:
      'Abre um aplicativo instalado no computador pelo nome (ex.: Spotify, Visual Studio Code, Calculadora). Só o nome, sem caminho nem argumentos. A resposta diz se ele foi visto aberto.',
    parameters: {
      type: 'object',
      properties: { name: str('nome do aplicativo, como aparece no sistema') },
      required: ['name'],
    },
    // Mexe no teu computador: sempre pergunta antes, em qualquer modo.
    requiresApproval: true,
    // Não depende de projeto: vale também fora de uma pasta cadastrada.
    system: true,
    run: openApp,
    preview: (args) => `abrir ${args.name}`,
  },
  {
    name: 'web_search',
    description:
      'Busca na internet e devolve a resposta com fontes. Use sempre que a pergunta depender de algo atual ou que você pode não conhecer: '
      + 'pessoa, artista, música, lançamento, notícia, preço, agenda, placar, clima, ou qualquer coisa recente. Nesses casos não responda de memória.',
    parameters: {
      type: 'object',
      properties: { query: str('o que buscar, com nomes e contexto (ex.: "cantora X último lançamento")') },
      required: ['query'],
    },
    // Só lê a web: não mexe no computador nem em arquivo.
    requiresApproval: false,
    system: true,
    run: async (args, ctx) => {
      const { formatarWeb, pesquisarWeb } = await import('../web.js');
      const r = await pesquisarWeb(String(args.query || ''), { signal: ctx?.signal || null });
      if (r.custo || r.usage.inputTokens) {
        const { recordUsage } = await import('../usage.js');
        recordUsage({ sessionId: ctx?.sessionId || null, projectId: ctx?.projectId || null, modelId: `openai/${r.modelo}`, providerId: 'openai',
          inputTokens: r.usage.inputTokens, outputTokens: r.usage.outputTokens, cost: r.custo, kind: 'web' });
      }
      return { ok: r.ok, output: formatarWeb(r) };
    },
    preview: (args) => `buscar na web: ${args.query}`,
  },
  {
    name: 'start_mission',
    description:
      'Propõe uma missão: o Teko coordena IAs de empresas diferentes, uma conferindo a outra, e entrega um relatório. '
      + 'Tipos: codigo (implementa numa branch separada, sem merge; precisa de projeto), time (código grande: até 3 agentes em paralelo, juiz roda os testes; precisa de projeto), negocios, brainstorm, hackathon, ideathon, maratona (treino). '
      + 'Use quando o pedido for grande o bastante pra valer um time; pra pergunta simples, responda direto. Só começa se o usuário aprovar.',
    parameters: {
      type: 'object',
      properties: {
        tipo: { type: 'string', enum: ['codigo', 'time', 'negocios', 'brainstorm', 'hackathon', 'ideathon', 'maratona'] },
        objetivo: str('o que a missão tem que entregar, com todo o contexto que o usuário deu'),
        pronto: str('como saber que ficou pronto (opcional)'),
        teto_usd: { type: 'number', description: 'teto de custo em dólares (opcional; padrão do tipo)' },
        nuvem: { type: 'boolean', description: 'só codigo: roda no GitHub Actions, com o computador desligado' },
      },
      required: ['tipo', 'objetivo'],
    },
    // Põe IAs pra trabalhar e gastar: sempre pergunta.
    requiresApproval: true,
    system: true,
    run: async (args, ctx) => {
      const { aprovarMissao, criarMissao } = await import('../missoes.js');
      const nuvem = args.nuvem === true;
      const m = criarMissao({ tipo: args.tipo, objetivo: args.objetivo, pronto: args.pronto, tetoUsd: args.teto_usd, projectId: ctx?.projectId || null, nuvem });
      if (nuvem) {
        const { estadoNuvem } = await import('../nuvem.js');
        const e = await estadoNuvem(m.repo);
        if (!e.pronto) return { ok: false, output: `Missão ${m.id} criada, mas o repositório ${m.repo} ainda não está pronto pro GitHub Actions: falta ${e.falta.join('; ')}. Dá pra resolver no painel (Missões) e aprovar lá.` };
      }
      aprovarMissao(m.id);
      if (nuvem) return { ok: true, output: `Missão ${m.id} disparada no GitHub Actions (${m.repo}), teto US$ ${m.teto_usd} e ${m.teto_min} min. Sai um PR em rascunho na branch teko/missao-*; nada é mergeado. Pode desligar o computador: quando eu voltar, conto no resumo do dia.` };
      return { ok: true, output: `Missão ${m.id} na fila: ${m.nomeTipo}, ${m.passos.length} passos, teto US$ ${m.teto_usd} e ${m.teto_min} min${m.comando ? `; o juiz vai rodar: ${m.comando}` : ''}. Acompanhe no painel (Missões); o relatório sai lá.` };
    },
    preview: (args) => `missão ${args.tipo}: ${String(args.objetivo || '').slice(0, 500)}${args.teto_usd ? `\nteto US$ ${args.teto_usd}` : ''}${args.tipo === 'time' ? '\no juiz roda os testes do projeto num worktree separado' : ''}`,
  },
  {
    name: 'github_read',
    description: 'Lê um arquivo ou lista uma pasta de um repositório do GitHub (inclusive privado), sem clonar. Sem repo, usa o do projeto ativo.',
    parameters: {
      type: 'object',
      properties: {
        caminho: str('caminho do arquivo ou pasta (vazio = raiz)'),
        repo: str('dono/repo (opcional)'),
        ref: str('branch, tag ou commit (opcional)'),
      },
    },
    requiresApproval: false,
    system: true,
    run: async (args, ctx) => {
      const { lerNoRepo, repoDoProjeto } = await import('../github.js');
      const repo = String(args.repo || repoDoProjeto(ctx?.projectId) || '');
      return { ok: true, output: await lerNoRepo({ repo, caminho: args.caminho, ref: args.ref }) };
    },
    preview: (args) => `ler ${args.repo || 'repo do projeto'}/${args.caminho || ''}${args.ref ? `@${args.ref}` : ''}`,
  },
  {
    name: 'github_search',
    description: 'Busca código, issues ou PRs no GitHub: num repositório, ou em todos os do usuário se repo vier vazio e não houver projeto ligado.',
    parameters: {
      type: 'object',
      properties: {
        consulta: str('o que buscar'),
        tipo: { type: 'string', enum: ['codigo', 'issues', 'prs'] },
        repo: str('dono/repo (opcional)'),
      },
      required: ['consulta'],
    },
    requiresApproval: false,
    system: true,
    run: async (args, ctx) => {
      const { buscarNoGithub, repoDoProjeto } = await import('../github.js');
      const repo = String(args.repo || repoDoProjeto(ctx?.projectId) || '');
      return { ok: true, output: await buscarNoGithub({ consulta: args.consulta, tipo: args.tipo || 'codigo', repo }) };
    },
    preview: (args) => `buscar ${args.tipo || 'codigo'} no GitHub: ${args.consulta}`,
  },
  {
    name: 'github_write',
    description: 'Comenta numa issue ou PR, ou cria uma issue, no GitHub. Sempre pede aprovação antes.',
    parameters: {
      type: 'object',
      properties: {
        acao: { type: 'string', enum: ['comentar', 'criar_issue'] },
        repo: str('dono/repo (opcional: usa o do projeto)'),
        numero: int('número da issue ou PR (pra comentar)'),
        titulo: str('título (pra criar issue)'),
        corpo: str('texto do comentário ou da issue'),
      },
      required: ['acao', 'corpo'],
    },
    // Publica em nome do usuário: sempre pergunta, até no modo total.
    requiresApproval: true,
    system: true,
    run: async (args, ctx) => {
      const { escreverNoGithub, repoDoProjeto } = await import('../github.js');
      const repo = String(args.repo || repoDoProjeto(ctx?.projectId) || '');
      return { ok: true, output: await escreverNoGithub({ ...args, repo }) };
    },
    preview: (args) => args.acao === 'criar_issue'
      ? `criar issue em ${args.repo || 'repo do projeto'}: ${args.titulo}\n\n${String(args.corpo || '').slice(0, 600)}`
      : `comentar em ${args.repo || 'repo do projeto'}#${args.numero}:\n${String(args.corpo || '').slice(0, 600)}`,
  },
  {
    name: 'undo_changes',
    description:
      'Desfaz as últimas alterações de arquivo feitas pela IA nesta conversa (write_file/edit_file). Use quando o usuário pedir pra desfazer ou voltar. Não mexe em arquivo que o usuário alterou depois.',
    parameters: {
      type: 'object',
      properties: { n: int('quantas alterações desfazer, da mais recente pra trás (padrão 1, máx 20)') },
    },
    requiresApproval: true,
    run: (args, ctx) => desfazer({ sessionId: ctx.sessionId, root: ctx.root, n: args.n || 1 }),
    preview: (args) => `desfazer ${args.n || 1} alteração(ões) de arquivo desta conversa`,
  },
  {
    name: 'use_skill',
    description:
      'Carrega as instruções completas de uma skill listada em "Skills disponíveis". Use antes de responder quando o pedido combinar com a descrição de uma skill.',
    parameters: {
      type: 'object',
      properties: { name: str('nome exato da skill') },
      required: ['name'],
    },
    requiresApproval: false,
    run: async ({ name }) => {
      const skill = getSkill(String(name || ''));
      if (!skill) return { ok: false, output: `skill não encontrada: ${name}` };
      return { ok: true, output: renderSkill(skill) };
    },
    preview: (args) => `carregar skill ${args.name}`,
  },
];

/**
 * Definições das ferramentas pro modelo. `readOnly` deixa só as que não pedem aprovação;
 * `systemOnly` deixa só as que não precisam de projeto (ex.: abrir aplicativo).
 */
export function toolDefs({ readOnly = false, systemOnly = false } = {}) {
  const inuteis = ferramentasInuteis();
  return TOOLS.filter((tool) => (!readOnly || !tool.requiresApproval) && (!systemOnly || (tool as any).system) && !inuteis.has(tool.name)).map(({ name, description, parameters }) => ({ name, description, parameters }));
}

/**
 * Orçamento de ferramentas: cada definição custa tokens em toda chamada.
 * Os cortes dependem só da máquina e do modelo (nunca da mensagem), pra o prefixo
 * ferramentas + system continuar igual entre mensagens e o cache do provedor valer.
 */
function ferramentasInuteis() {
  const fora = new Set<string>();
  // Sem nenhuma skill instalada, use_skill não tem o que carregar.
  try { if (!listSkills().length) fora.add('use_skill'); } catch { fora.add('use_skill'); }
  // Sem o Claude Code no computador, delegar sempre falharia.
  if (!findClaude()) fora.add('delegate_agent');
  // Sem chave da OpenAI, não tem com o que buscar na web.
  if (!webDisponivel()) fora.add('web_search');
  // Sem o gh instalado, nada do GitHub funciona.
  if (!ghInstalado()) ['github_read', 'github_search', 'github_write'].forEach((n) => fora.add(n));
  return fora;
}

/** Modelos locais (tag offline) recebem só o básico: ler, editar, abrir app e desfazer. */
export const FERRAMENTAS_BASICAS = new Set(['list_files', 'read_file', 'grep', 'search_project', 'edit_file', 'write_file', 'open_app', 'undo_changes']);

/** Tokens aproximados das definições (≈ 4 caracteres por token). */
export const tokensDasFerramentas = (defs: any[] = []) => Math.ceil(JSON.stringify(defs).length / 4);

/**
 * Ferramentas pra um modelo específico da fila. Ferramentas já chamadas na conversa
 * continuam (o histórico cita elas, e o modelo seguinte precisa reconhecer).
 */
export function toolsForModel(defs: any[] | null, tags: string[] = [], usadas: Set<string> = new Set()) {
  if (!defs?.length) return defs;
  if (!tags.includes('offline')) return defs;
  return defs.filter((d) => FERRAMENTAS_BASICAS.has(d.name) || usadas.has(d.name));
}

export function getTool(name) {
  return TOOLS.find((tool) => tool.name === name) ?? null;
}

export function previewFor(name, args) {
  const tool = getTool(name);
  if (!tool) return `${name} ${JSON.stringify(args || {})}`.slice(0, 800);
  try {
    return tool.preview(args || {});
  } catch {
    return JSON.stringify(args || {}).slice(0, 800);
  }
}

export async function executeTool(name, args, ctx) {
  const tool = getTool(name);
  if (!tool) return { ok: false, output: `ferramenta desconhecida: ${name}` };
  // Sem projeto, as ferramentas de arquivo e shell não têm pasta onde ficar presas.
  if (!ctx?.root && !(tool as any).system) return { ok: false, output: `${name} precisa de um projeto ativo` };
  try {
    return await tool.run(args || {}, ctx);
  } catch (err) {
    return { ok: false, output: String(err.message || err) };
  }
}

const imediatas = new Set(['read_file','list_files','grep','search_project','web_search']);
const catalogo = {
  write_file:'criar ou sobrescrever', edit_file:'substituir trecho', run_command:'rodar comando',
  delegate_agent:'delegar implementação com revisão', open_app:'abrir aplicativo', start_mission:'missão em time', github_read:'ler repo GitHub', github_search:'buscar no GitHub', github_write:'escrever no GitHub',
  undo_changes:'desfazer mudanças', use_skill:'obter skill',
};

/** Só descreve ferramentas que este turno e modelo já têm permissão de solicitar. */
export function sobDemanda(defs:any[] | null, carregadas = new Set<string>()) {
  if (!defs || defs.length < 2) return defs;
  const ativas = defs.filter(d=>imediatas.has(d.name) || carregadas.has(d.name));
  const faltam = defs.filter(d=>!ativas.includes(d));
  if (faltam.length) ativas.push({
    name:'load_tools',
    description:'Carregue antes de usar:\n' + faltam.map(d=>d.name+' — '+catalogo[d.name]).join('\n'),
    parameters:{type:'object',properties:{names:{type:'array',items:{type:'string'}}},required:['names']},
  });
  return ativas;
}
