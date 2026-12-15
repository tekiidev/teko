import { db, ensureColumns } from './db.js';

/**
 * Modos de permissão por projeto: quanto os agentes podem fazer sem perguntar.
 *
 *   perguntar   escrita e comandos pedem aprovação (padrão)
 *   automatico  criar e editar arquivos do projeto sem perguntar; comandos ainda pedem
 *   total       tudo sem perguntar
 *
 * "perguntar" e "automatico" ficam salvos no projeto. "total" fica só na memória do
 * processo: fechou o Teko, volta pro modo salvo. Ligar o total exige confirmação explícita.
 *
 * Em qualquer modo continuam valendo: os bloqueios do shell (destrutivo, segredo, fora do
 * projeto), aprovação obrigatória pra publicar (git push, npm publish...) e o teto por tarefa.
 */

export type Modo = 'perguntar' | 'automatico' | 'total';
export const MODOS: Modo[] = ['perguntar', 'automatico', 'total'];

ensureColumns('projects', { permissao: "TEXT NOT NULL DEFAULT 'perguntar'" });

/** projectId -> quando o modo total foi ligado (some ao fechar o processo). */
const totalLigado = new Map<string, number>();

export function modoDoProjeto(projectId: string | null | undefined): Modo {
  if (!projectId) return 'perguntar';
  if (totalLigado.has(projectId)) return 'total';
  const salvo = db.prepare('SELECT permissao FROM projects WHERE id = ?').get(projectId)?.permissao;
  return salvo === 'automatico' ? 'automatico' : 'perguntar';
}

export class ConfirmacaoNecessaria extends Error {}

/** Troca o modo. O total só liga com `confirmado: true` (a interface mostra o aviso antes). */
export function definirModo(projectId: string, modo: Modo, { confirmado = false } = {}): Modo {
  if (!MODOS.includes(modo)) throw new Error(`modo inválido: ${modo} (use ${MODOS.join(', ')})`);
  if (!db.prepare('SELECT 1 FROM projects WHERE id = ?').get(projectId)) throw new Error('projeto não encontrado');
  if (modo === 'total') {
    if (!confirmado) throw new ConfirmacaoNecessaria('o modo total precisa de confirmação');
    totalLigado.set(projectId, Date.now());
    return 'total';
  }
  totalLigado.delete(projectId);
  db.prepare('UPDATE projects SET permissao = ? WHERE id = ?').run(modo, projectId);
  return modo;
}

/** Projetos com o modo total ligado agora (a ilha usa pra acender o LED vermelho). */
export function projetosEmTotal(): string[] {
  return [...totalLigado.keys()];
}

/** Desliga o modo total de todos os projetos (botão da ilha, menu da barra, selo do painel).
 *  Cada projeto volta pro modo salvo. Devolve os projetos que estavam no total. */
export function desligarTotal(): string[] {
  const eram = projetosEmTotal();
  totalLigado.clear();
  return eram;
}

/** Ferramentas que mexem nos arquivos do projeto: o modo automático libera só estas. */
const EDICAO = new Set(['write_file', 'edit_file']);

/** Publicar sai do computador: pede aprovação em qualquer modo. */
const PUBLICAR = [
  /\bgit\s+push\b/,
  /\b(npm|pnpm|yarn|bun)\s+publish\b/,
  /\bgh\s+(release\s+create|pr\s+merge|repo\s+(create|delete))\b/,
  /\b(vercel|netlify|fly|railway)\b[^|;&]*\b(deploy|--prod|up)\b/,
  /\bcargo\s+publish\b/,
  /\btwine\s+upload\b/,
];

export function publica(comando: string): boolean {
  return PUBLICAR.some((re) => re.test(comando));
}

/** Essa chamada precisa de aprovação no modo atual? */
export function precisaAprovar(
  tool: { name: string; requiresApproval?: boolean },
  args: Record<string, any>,
  modo: Modo,
): boolean {
  if (tool.name === 'run_command' && publica(String(args?.command || ''))) return true;
  if (!tool.requiresApproval) return false;
  // Desfazer mexe no que você aprovou antes; abrir app mexe no computador, fora do projeto;
  // missão põe IAs pra trabalhar e gastar. Sempre perguntam, até no modo total.
  if (['undo_changes', 'open_app', 'start_mission', 'github_write'].includes(tool.name)) return true;
  if (modo === 'total') return false;
  if (modo === 'automatico') return !EDICAO.has(tool.name);
  return true;
}

/** Teto por tarefa quando nada pergunta: custo (US$) e tempo (minutos). */
export function tetoDaTarefa() {
  return {
    maxUsd: Number(process.env.TEKO_TAREFA_MAX_USD || 2),
    maxMs: Number(process.env.TEKO_TAREFA_MAX_MIN || 30) * 60_000,
  };
}
