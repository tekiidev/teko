import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Mesmo cenário na CI e no Mac, sem ler o banco, as notas ou as skills pessoais.
const dir = mkdtempSync(join(tmpdir(), 'teko-contexto-'));
process.env.TEKO_ROOT = process.env.ORQ_DATA_DIR = dir;
process.env.CLAUDE_BIN = 'fixture';
const { db, listProfiles, getModel, getProvider } = await import('../src/db.js');
const { buildSystemPrompt } = await import('../src/context.js');
const { toolDefs, toolsForModel, sobDemanda, tokensDasFerramentas } = await import('../src/tools/index.js');
const { toolSchemas } = await import('../src/providers/format.js');
const { saveSkill, skillIndex } = await import('../src/skills.js');
const { estimateTokens } = await import('../src/compress.js');
const limites = JSON.parse(readFileSync(new URL('../contexto.json', import.meta.url), 'utf8'));
try {
  saveSkill('teste', '---\nname: teste\ndescription: Exemplo de instruções de projeto.\n---\nExemplo.');
  const skills = estimateTokens(skillIndex());
  const rows = [];
  for (const p of listProfiles()) {
    const sistema = estimateTokens(buildSystemPrompt({ profileId: p.id }).replace(skillIndex(), ''));
    for (const id of p.chain) {
      const model = getModel(id);
      if (!model) throw new Error('Modelo ausente: ' + id);
      const kind = getProvider(model.provider_id).kind;
      const defs = toolsForModel(toolDefs(), model.tags);
      const antes = tokensDasFerramentas(toolSchemas(defs)[kind]);
      const ferramentas = tokensDasFerramentas(toolSchemas(sobDemanda(defs))[kind]);
      const total = sistema + skills + ferramentas;
      const max = limites.perfis[p.id];
      rows.push({ perfil: p.id, modelo: id, sistema, skills, antes, ferramentas, total, max });
      if (!max || total > max || skills > limites.skills || ferramentas > limites.ferramentas)
        process.exitCode = 1;
    }
  }
  console.table(rows);
  if (process.exitCode) console.error('Orçamento excedido. Justifique qualquer aumento no PR.');
} finally {
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
