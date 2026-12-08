import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { db, newId, nowIso } from './db.js';

/**
 * Checkpoint do projeto antes de os agentes mexerem sem perguntar.
 *
 * Fotografa a pasta inteira (o que o git vê, respeitando o .gitignore, inclusive arquivos
 * novos) num commit solto, guardado numa ref escondida (refs/teko/checkpoints/...).
 * Não toca no seu índice, nos seus arquivos, nem no histórico das branches: usa um índice
 * temporário. Voltar restaura só a pasta de trabalho e apaga o que foi criado depois.
 * Sem git, não há checkpoint (o desfazer por arquivo continua valendo pra escrita).
 */

db.exec(`
CREATE TABLE IF NOT EXISTS checkpoints (
  id          TEXT PRIMARY KEY,
  session_id  TEXT,
  root        TEXT NOT NULL,
  sha         TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_checkpoints_session ON checkpoints(session_id, created_at);
`);

function git(root: string, args: string[], env: Record<string, string> = {}) {
  return execFileSync('git', args, {
    cwd: root,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
  }).trim();
}

export function temGit(root: string) {
  try {
    return git(root, ['rev-parse', '--show-toplevel']) !== '';
  } catch {
    return false;
  }
}

/** Árvore da pasta como está agora, sem mexer no índice de verdade. */
function arvoreAtual(root: string) {
  const indice = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'teko-ckpt-')), 'index');
  try {
    const env = { GIT_INDEX_FILE: indice };
    git(root, ['add', '-A', '--', '.'], env);
    return git(root, ['write-tree'], env);
  } finally {
    fs.rmSync(path.dirname(indice), { recursive: true, force: true });
  }
}

/** Cria o checkpoint e devolve o id, ou null quando não dá (sem git). */
export function criarCheckpoint({ root, sessionId = null }: { root: string; sessionId?: string | null }) {
  if (!root || !temGit(root)) return null;
  const arvore = arvoreAtual(root);
  let pai: string[] = [];
  try {
    pai = ['-p', git(root, ['rev-parse', '--verify', 'HEAD'])];
  } catch {
    // repositório sem commit ainda
  }
  const sha = git(root, ['commit-tree', arvore, ...pai, '-m', 'teko: checkpoint antes dos agentes'], {
    GIT_AUTHOR_NAME: 'Teko',
    GIT_AUTHOR_EMAIL: 'teko@localhost',
    GIT_COMMITTER_NAME: 'Teko',
    GIT_COMMITTER_EMAIL: 'teko@localhost',
  });
  const id = newId('ckpt');
  // A ref impede o git de apagar o commit solto na limpeza automática.
  git(root, ['update-ref', `refs/teko/checkpoints/${id}`, sha]);
  db.prepare('INSERT INTO checkpoints (id, session_id, root, sha, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, sessionId, root, sha, nowIso());
  return id;
}

export function ultimoCheckpoint({ root, sessionId = null }: { root: string; sessionId?: string | null }) {
  return sessionId
    ? db.prepare('SELECT * FROM checkpoints WHERE root = ? AND session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(root, sessionId)
    : db.prepare('SELECT * FROM checkpoints WHERE root = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(root);
}

/** O que mudou desde o checkpoint (pra mostrar antes de voltar). */
export function previaCheckpoint(ckpt: { root: string; sha: string }) {
  const agora = arvoreAtual(ckpt.root);
  const saida = git(ckpt.root, ['diff', '--name-status', '--no-renames', ckpt.sha, agora]);
  return saida ? saida.split('\n').map((l) => {
    const [st, arq] = l.split('\t');
    return `${st === 'A' ? 'apagar' : st === 'D' ? 'recriar' : 'voltar'} ${arq}`;
  }) : [];
}

/** Volta a pasta pro checkpoint: restaura o que mudou e apaga o que foi criado depois. */
export function voltarCheckpoint(ckpt: { id: string; root: string; sha: string }) {
  const lista = previaCheckpoint(ckpt);
  if (!lista.length) return { ok: false, output: 'nada mudou desde o checkpoint' };
  const agora = arvoreAtual(ckpt.root);
  const criados = git(ckpt.root, ['diff', '--name-only', '--no-renames', '--diff-filter=A', ckpt.sha, agora]);
  for (const rel of criados ? criados.split('\n') : []) {
    const abs = path.resolve(ckpt.root, rel);
    if (!path.relative(ckpt.root, abs).startsWith('..')) fs.rmSync(abs, { force: true });
  }
  // Só a pasta de trabalho: o índice (o que está no stage) fica como você deixou.
  git(ckpt.root, ['restore', `--source=${ckpt.sha}`, '--worktree', '--', '.']);
  return { ok: true, output: lista.join('\n') };
}
