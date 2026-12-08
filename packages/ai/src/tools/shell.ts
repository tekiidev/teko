import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { resolveInside } from './fs.js';
import { arquivoSecreto } from '../privacy.js';

const BLOCKED = [
  /\brm\s+-rf\s+\/(\s|$)/,
  /\bsudo\b/,
  /\bmkfs\b/,
  /\bdd\s+if=/,
  /\bshutdown\b/,
  /\breboot\b/,
  /:\(\)\s*\{/,
  /\bchmod\s+-R\s+777\s+\//,
];

// Lugares fora do projeto que comandos comuns usam sem risco.
const FORA_PERMITIDO = ['/dev/null', '/dev/stdout', '/dev/stderr', '/tmp', '/private/tmp', '/usr', '/bin', '/opt/homebrew', '/etc/hosts'];

/**
 * Por que este comando não pode rodar (ou null). Vale em qualquer modo de permissão,
 * inclusive no total. É uma guarda contra engano, não uma caixa de areia: o comando roda
 * com o seu usuário.
 */
export function motivoBloqueio(command: string, root: string, cwd: string = root): string | null {
  if (BLOCKED.some((re) => re.test(command))) return 'comando bloqueado por segurança (destrutivo ou privilegiado)';
  const palavras = command.match(/"[^"]*"|'[^']*'|[^\s;|&<>()]+/g) || [];
  for (const bruta of palavras) {
    const palavra = bruta.replace(/^['"]|['"]$/g, '').replace(/^[a-zA-Z_][\w-]*=/, '');
    if (!palavra) continue;
    if (arquivoSecreto(palavra)) return `comando bloqueado: mexe em arquivo de segredo (${path.basename(palavra)})`;
    if (/^(~|\$HOME|\$\{HOME\})(\/|$)/.test(palavra)) return 'comando bloqueado: usa a pasta pessoal, fora do projeto';
    const parece = palavra.startsWith('/') || palavra.startsWith('..') || palavra.includes('/../');
    if (!parece) continue;
    const abs = path.resolve(cwd, palavra);
    if (FORA_PERMITIDO.some((p) => abs === p || abs.startsWith(`${p}/`))) continue;
    if (abs === os.tmpdir() || abs.startsWith(`${os.tmpdir()}/`)) continue;
    const rel = path.relative(root, abs);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return `comando bloqueado: caminho fora do projeto (${palavra})`;
  }
  return null;
}

const MAX_OUTPUT = 20_000;

export async function runCommand(args: any = {}, ctx) {
  const { command, cwd = '.', timeoutMs = 120000 } = args;
  if (!command) throw new Error('informe o comando');
  const dir = resolveInside(ctx.root, cwd);
  const motivo = motivoBloqueio(command, ctx.root, dir);
  if (motivo) return { ok: false, output: motivo };

  const timeout = Math.min(Math.max(Number(timeoutMs) || 120000, 1000), 300000);

  return new Promise((resolve) => {
    execFile(
      '/bin/sh',
      ['-lc', command],
      { cwd: dir, timeout, maxBuffer: 4 * 1024 * 1024, env: process.env },
      (err, stdout, stderr) => {
        const merged = [stdout, stderr].filter(Boolean).join('\n').trim();
        const clipped = merged.length > MAX_OUTPUT ? `${merged.slice(0, MAX_OUTPUT)}\n[saída truncada]` : merged;
        const exitCode = err?.code ?? 0;
        const timedOut = err?.killed || err?.signal === 'SIGTERM';
        resolve({
          ok: !err,
          output: `${clipped || '(sem saída)'}\n[exit ${exitCode}${timedOut ? ' · timeout' : ''}]`,
        });
      },
    );
  });
}
