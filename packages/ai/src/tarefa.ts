import { runChat } from './router.js';

const normalizar = (s:string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g,'').trim().toLowerCase();
const motivos = {
  code:'implementação de código', review:'revisão de mudanças', bug:'diagnóstico de erro',
  docs:'documentação', plan:'planejamento e arquitetura', terse:'pergunta simples',
};

export function regra(text:string) {
  const t = normalizar(text);
  if (/\b(revis[ae]|revisar|revisao|review|pull request|audite|auditar|diff)\b/.test(t)) return 'review';
  if (/\b(bug|erro|error|falha|quebrou|depur[ae]|debug|corrig[ae]|corrigir|nao funciona|stack trace)\b/.test(t)) return 'bug';
  if (/\b(readme|documente|documenta|docs|adr|documentacao|changelog)\b/.test(t)) return 'docs';
  if (/\b(arquitetura|planeje|estrategia|trade-offs|roadmap)\b/.test(t)) return 'plan';
  if (/\b(implement\w*|refator\w*|program\w*|codigo|funcao|testes?|commit|script|api|arquivo|rodar|execute|edite|crie)\b/.test(t) || t.includes('```')) return 'code';
  if (t.length < 100 && (/^(oi|ola|bom dia|obrigad[oa]|explique|resuma)\b/.test(t) || t.endsWith('?'))) return 'terse';
  return null;
}

export async function rotear(text:string,signal,registrar) {
  const perfil = regra(text);
  if (perfil) return {perfil,motivo:motivos[perfil]};
  for await (const ev of runChat({
    profileId:'terse', economico:true, tentativas:1, maxTokens:12, signal, noCache:true,
    system:'Classifique a tarefa. Responda só com um identificador. ' + JSON.stringify(motivos),
    messages:[{role:'user',content:text.slice(0,600)}],
  })) {
    if (ev.type !== 'done') continue;
    registrar(ev);
    const id = ev.text.trim().toLowerCase();
    if (Object.hasOwn(motivos,id)) return {perfil:id,motivo:'classificador · ' + motivos[id]};
  }
  return {perfil:'code', motivo:'tarefa ambígua · fila de código'};
}
