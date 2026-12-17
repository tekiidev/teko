import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/**
 * O script que roda no GitHub Actions, de ponta a ponta: git de verdade (com um "GitHub"
 * que é um repositório bare), Claude Code, gh e revisor da OpenAI falsos.
 */

const SCRIPT = fileURLToPath(new URL('../nuvem/missao.mjs', import.meta.url));
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

const CLAUDE = `#!/usr/bin/env node
const fs = require('fs');
let entrada = '';
process.stdin.on('data', (d) => { entrada += d; });
process.stdin.on('end', () => {
  const fix = /Corrija/.test(entrada);
  if (process.env.CLAUDE_MODO !== 'nada') {
    fs.writeFileSync('feito.txt', fix ? 'corrigido\\n' : 'feito\\n');
    fs.mkdirSync('.github', { recursive: true });
    fs.writeFileSync('.github/intruso.yml', 'x');
  }
  fs.appendFileSync(process.env.LOG_CLAUDE, JSON.stringify({ fix, args: process.argv.slice(2), openai: Boolean(process.env.OPENAI_API_KEY), gh: Boolean(process.env.GH_TOKEN), entrada }) + '\\n');
  console.log(JSON.stringify({ type: 'result', result: fix ? 'corrigi' : 'fiz', total_cost_usd: fix ? 0.1 : 0.5, is_error: false }));
});
`;

const GH = `#!/usr/bin/env node
const fs = require('fs');
let entrada = '';
const args = process.argv.slice(2);
const fim = () => {
  fs.appendFileSync(process.env.LOG_GH, JSON.stringify({ args, entrada }) + '\\n');
  if (args[0] === 'pr' && args[1] === 'create') console.log('https://github.com/eu/app/pull/42');
};
if (args.includes('--body-file')) { process.stdin.on('data', (d) => { entrada += d; }); process.stdin.on('end', fim); } else fim();
`;

function preparar() {
  const raiz = fs.mkdtempSync(path.join(os.tmpdir(), 'teko-nuvem-script-'));
  const origem = path.join(raiz, 'origem.git');
  const trabalho = path.join(raiz, 'trabalho');
  const bin = path.join(raiz, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'claude'), CLAUDE, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'gh'), GH, { mode: 0o755 });
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origem]);
  execFileSync('git', ['clone', '-q', origem, trabalho]);
  git(trabalho, 'config', 'user.email', 't@t');
  git(trabalho, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(trabalho, 'README.md'), '# app\n');
  git(trabalho, 'add', '-A');
  git(trabalho, 'commit', '-q', '-m', 'inicio');
  git(trabalho, 'push', '-q', 'origin', 'main');
  return { raiz, origem, trabalho, bin };
}

/** Revisor falso: aponta um problema médio (pra forçar a correção). */
function revisorFalso() {
  const pedidos: any[] = [];
  const server = http.createServer((req, res) => {
    let corpo = '';
    req.on('data', (d) => { corpo += d; });
    req.on('end', () => {
      pedidos.push({ url: req.url, auth: req.headers.authorization, corpo: JSON.parse(corpo) });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ aprovado: false, resumo: 'falta caso', problemas: [{ arquivo: 'feito.txt', problema: 'escreva corrigido', gravidade: 'media' }] }) } }],
        usage: { prompt_tokens: 1000, completion_tokens: 100 },
      }));
    });
  });
  return new Promise<{ url: string; pedidos: any[]; fechar: () => void }>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${(server.address() as any).port}`, pedidos, fechar: () => server.close() }));
  });
}

function rodarScript(cwd: string, env: Record<string, string>) {
  return new Promise<{ code: number }>((resolve) => {
    const filho = execFile(process.execPath, [SCRIPT], { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env }, timeout: 60_000 }, () => {});
    filho.on('close', (code) => resolve({ code }));
  });
}

const linhas = (arq: string) => (fs.existsSync(arq) ? fs.readFileSync(arq, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

test('script do Actions: implementa, testa sem segredos, revisa, corrige uma vez, envia a branch e abre PR em rascunho', async () => {
  const { raiz, origem, trabalho, bin } = preparar();
  const revisor = await revisorFalso();
  const arq = (n: string) => path.join(raiz, n);
  try {
    const { code } = await rodarScript(trabalho, {
      MISSAO: 'msn_teste1', TITULO: 'arquivo feito', OBJETIVO: 'crie feito.txt', PRONTO: 'teste passa',
      TETO_USD: '3', TETO_MIN: '30', BASE: 'main',
      // Teste só passa depois da correção; e grava o ambiente pra conferir que não tem segredo.
      COMANDO: 'env > "$ENV_OUT"; grep -q corrigido feito.txt',
      ENV_OUT: arq('env.txt'),
      CLAUDE_BIN: path.join(bin, 'claude'), GH_BIN: path.join(bin, 'gh'),
      ANTHROPIC_API_KEY: 'sk-ant-segredo', OPENAI_API_KEY: 'sk-openai-segredo', OPENAI_BASE_URL: revisor.url, GH_TOKEN: 'gho-segredo',
      LOG_CLAUDE: arq('claude.log'), LOG_GH: arq('gh.log'),
      TEKO_RESULTADO: arq('resultado.json'), GITHUB_STEP_SUMMARY: arq('summary.md'),
    });
    assert.equal(code, 0);
    const r = JSON.parse(fs.readFileSync(arq('resultado.json'), 'utf8'));
    assert.equal(r.ok, true, r.relatorio);
    assert.equal(r.mudancas, true);
    assert.equal(r.testes, true);
    assert.equal(r.branch, 'teko/missao-teste1');
    assert.equal(r.pr, 'https://github.com/eu/app/pull/42');
    assert.ok(Math.abs(r.custo - 0.60225) < 0.0001, `Claude 0,50 + correção 0,10 + revisão: ${r.custo}`);
    assert.equal(r.revisao.modelo, 'gpt-5.5');
    assert.match(r.relatorio, /Testes depois da correção:\*\* passaram/);

    // Claude: duas vezes (implementa e corrige), sem shell, com teto, sem chave da OpenAI nem token do GitHub.
    const claude = linhas(arq('claude.log'));
    assert.deepEqual(claude.map((c) => c.fix), [false, true]);
    assert.ok(claude.every((c) => !c.openai && !c.gh));
    assert.equal(claude[0].args[claude[0].args.indexOf('--max-budget-usd') + 1], '2.10');
    assert.equal(claude[0].args[claude[0].args.indexOf('--tools') + 1], 'Read,Glob,Grep,Edit,Write');
    assert.match(claude[1].entrada, /falharam/);
    assert.match(claude[1].entrada, /escreva corrigido/);

    // Comando de teste sem nenhum segredo no ambiente.
    const ambiente = fs.readFileSync(arq('env.txt'), 'utf8');
    assert.doesNotMatch(ambiente, /segredo/);

    // Revisor recebeu o diff com a chave dele.
    assert.equal(revisor.pedidos.length, 1);
    assert.equal(revisor.pedidos[0].auth, 'Bearer sk-openai-segredo');
    assert.match(revisor.pedidos[0].corpo.messages[1].content, /feito\.txt/);

    // No "GitHub": a branch com o trabalho, sem nada em .github/, e a main intacta.
    assert.equal(git(origem, 'show', 'teko/missao-teste1:feito.txt'), 'corrigido');
    assert.equal(git(origem, 'ls-tree', '-r', '--name-only', 'teko/missao-teste1').split('\n').filter((f) => f.startsWith('.github')).length, 0);
    assert.equal(git(origem, 'ls-tree', '-r', '--name-only', 'main'), 'README.md');

    // PR em rascunho com o marcador; nada de merge.
    const gh = linhas(arq('gh.log'));
    const pr = gh.find((c) => c.args[0] === 'pr' && c.args[1] === 'create');
    assert.ok(pr.args.includes('--draft'));
    assert.match(pr.entrada, /<!-- teko-missao \{"missao":"msn_teste1","ok":true/);
    assert.ok(!gh.some((c) => c.args.includes('merge')));
    assert.equal(fs.readFileSync(arq('summary.md'), 'utf8').match(/## Teko:/g).length, 1);
  } finally {
    revisor.fechar();
    fs.rmSync(raiz, { recursive: true, force: true });
  }
});

test('script do Actions: sem mudança não envia nada; sem chave do Claude para com erro', async () => {
  const { raiz, origem, trabalho, bin } = preparar();
  const arq = (n: string) => path.join(raiz, n);
  const base = {
    TITULO: 't', OBJETIVO: 'nada', TETO_USD: '1', TETO_MIN: '10', BASE: 'main',
    CLAUDE_BIN: path.join(bin, 'claude'), GH_BIN: path.join(bin, 'gh'), LOG_CLAUDE: arq('claude.log'), LOG_GH: arq('gh.log'),
  };
  try {
    await rodarScript(trabalho, { ...base, MISSAO: 'msn_vazia', CLAUDE_MODO: 'nada', ANTHROPIC_API_KEY: 'x', TEKO_RESULTADO: arq('r1.json') });
    const r1 = JSON.parse(fs.readFileSync(arq('r1.json'), 'utf8'));
    assert.equal(r1.mudancas, false);
    assert.equal(r1.ok, false);
    assert.match(r1.relatorio, /Revisão:\*\* pulada \(sem mudanças\)/);
    assert.equal(git(origem, 'branch', '--list', 'teko/*'), '', 'nada enviado');

    const semChave = await new Promise<number>((resolve) => {
      const filho = execFile(process.execPath, [SCRIPT], {
        cwd: trabalho, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...base, CLAUDE_BIN: '', MISSAO: 'msn_semchave', TEKO_RESULTADO: arq('r2.json') },
      }, () => {});
      filho.on('close', (code) => resolve(code));
    });
    assert.equal(semChave, 1);
    assert.match(JSON.parse(fs.readFileSync(arq('r2.json'), 'utf8')).erro, /ANTHROPIC_API_KEY ou CLAUDE_CODE_OAUTH_TOKEN/);

    await rodarScript(trabalho, { ...base, MISSAO: 'x;rm -rf', ANTHROPIC_API_KEY: 'x', TEKO_RESULTADO: arq('r3.json') });
    assert.match(JSON.parse(fs.readFileSync(arq('r3.json'), 'utf8')).erro, /id de missão inválido/);
  } finally {
    fs.rmSync(raiz, { recursive: true, force: true });
  }
});
