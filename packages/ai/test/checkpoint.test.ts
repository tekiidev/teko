import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { criarCheckpoint, previaCheckpoint, ultimoCheckpoint, voltarCheckpoint } from '../src/checkpoint.ts';
import { motivoBloqueio } from '../src/tools/shell.ts';

const git = (root, ...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();

function repo() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'teko-ckpt-test-')));
  git(root, 'init', '-q');
  git(root, 'config', 'user.email', 't@t');
  git(root, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(root, 'a.txt'), 'original');
  fs.writeFileSync(path.join(root, '.gitignore'), 'ignorado.txt\n');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'init');
  return root;
}

test('checkpoint volta edição, apagado e criado, sem mexer no índice nem nas branches', () => {
  const root = repo();
  fs.writeFileSync(path.join(root, 'novo-antes.txt'), 'não commitado ainda');
  const head = git(root, 'rev-parse', 'HEAD');
  const id = criarCheckpoint({ root, sessionId: 's1' });
  assert.ok(id);
  assert.equal(git(root, 'rev-parse', 'HEAD'), head);
  assert.equal(git(root, 'status', '--porcelain'), '?? novo-antes.txt');

  // Os agentes mexem.
  fs.writeFileSync(path.join(root, 'a.txt'), 'mudado');
  fs.rmSync(path.join(root, 'novo-antes.txt'));
  fs.writeFileSync(path.join(root, 'criado.txt'), 'da ia');
  fs.writeFileSync(path.join(root, 'ignorado.txt'), 'fica');

  const ckpt = ultimoCheckpoint({ root, sessionId: 's1' });
  assert.deepEqual(previaCheckpoint(ckpt).sort(), ['apagar criado.txt', 'recriar novo-antes.txt', 'voltar a.txt']);
  assert.equal(voltarCheckpoint(ckpt).ok, true);

  assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'original');
  assert.equal(fs.readFileSync(path.join(root, 'novo-antes.txt'), 'utf8'), 'não commitado ainda');
  assert.equal(fs.existsSync(path.join(root, 'criado.txt')), false);
  assert.equal(fs.readFileSync(path.join(root, 'ignorado.txt'), 'utf8'), 'fica');
  assert.equal(git(root, 'status', '--porcelain'), '?? novo-antes.txt');
  assert.equal(git(root, 'branch', '--list').includes('teko'), false);
});

test('sem git não tem checkpoint', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'teko-sem-git-'));
  assert.equal(criarCheckpoint({ root }), null);
});

test('bloqueios fixos do shell', () => {
  const root = '/projeto/app';
  assert.match(motivoBloqueio('cat .env', root), /segredo/);
  assert.match(motivoBloqueio('cp id_rsa x', root), /segredo/);
  assert.equal(motivoBloqueio('cat .env.example', root), null);
  assert.match(motivoBloqueio('rm -rf ~/Documents', root), /pasta pessoal/);
  assert.match(motivoBloqueio('ls /Users/outro', root), /fora do projeto/);
  assert.match(motivoBloqueio('cat ../../segredo.txt', root), /fora do projeto/);
  assert.match(motivoBloqueio('sudo ls', root), /destrutivo/);
  assert.equal(motivoBloqueio('npm test 2>/dev/null', root), null);
  assert.equal(motivoBloqueio('ls /projeto/app/src && cat ./README.md', root), null);
  assert.equal(motivoBloqueio('cd src && cat ../package.json', root, '/projeto/app/src'), null);
});
