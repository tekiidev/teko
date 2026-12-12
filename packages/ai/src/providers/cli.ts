import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

export const limiteCli = (s: string) =>
  /usage limit|rate.limit|quota exceeded|exhausted.*quota|resource_exhausted|too many requests|\b429\b|hit your .*limit|limite de uso/i.test(
    s,
  );

// Só o binário oficial acessa o login. Não repassar ao subprocesso as chaves do .env.
const ambiente = () =>
  Object.fromEntries(
    ['PATH', 'HOME', 'USER', 'LANG', 'TMPDIR', 'CODEX_HOME', 'GOOGLE_CLOUD_PROJECT']
      .filter((k) => process.env[k])
      .map((k) => [k, process.env[k]]),
  );

function executar(bin: string, args: string[], cwd: string, input = '', signal?: AbortSignal) {
  return new Promise<{ ok: boolean; stdout: string; stderr: string }>((resolve) => {
    const child = execFile(
      bin,
      args,
      {
        cwd,
        env: ambiente(),
        signal,
        timeout: input ? 180000 : 5000,
        maxBuffer: 4 * 1024 * 1024,
      },
      (err, stdout, stderr) => resolve({ ok: !err, stdout, stderr }),
    );
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });
}

export async function assinaturaClaude(bin: string) {
  const dir = await mkdtemp(join(tmpdir(), 'teko-conta-'));
  try {
    const r = await executar(bin, ['auth', 'status', '--json'], dir);
    const status = JSON.parse(r.stdout);
    return r.ok && status.authMethod === 'claude.ai' && !!status.subscriptionType;
  } catch {
    return false;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export function contasCli(profileId: string) {
  if (!['code', 'review', 'bug'].includes(profileId)) return [];
  const enabled = (process.env.TEKO_CLI ?? 'codex').split(',').map((s) => s.trim());
  return ['codex', 'gemini']
    .filter((name) => enabled.includes(name))
    .map((name) => ({
      modelId: 'cli/' + name,
      label: name === 'codex' ? 'Codex CLI' : 'Gemini CLI',
      status: 'ready',
    }));
}

export function saidaCli(name: string, stdout: string) {
  if (name === 'codex') {
    const events = stdout
      .trim()
      .split('\n')
      .map((s) => JSON.parse(s));
    const msg = events.filter((e) => e.type === 'item.completed' && e.item?.type === 'agent_message').at(-1);
    const usage = events.find((e) => e.type === 'turn.completed')?.usage;
    return {
      text: msg?.item.text,
      inputTokens: usage?.input_tokens,
      outputTokens: usage?.output_tokens,
      cachedInputTokens: usage?.cached_input_tokens,
    };
  }
  const data = JSON.parse(stdout);
  let inputTokens = 0,
    outputTokens = 0;
  for (const m of Object.values<any>(data.stats?.models || {})) {
    inputTokens += Number(m.tokens?.prompt || 0);
    outputTokens += Number(m.tokens?.candidates || 0);
  }
  return { text: data.response, inputTokens, outputTokens };
}

export async function cli({ model, messages, system, tools, onDelta, signal }) {
  const dir = await mkdtemp(join(tmpdir(), 'teko-cli-'));
  try {
    const codex = model === 'codex';
    const bin = codex
      ? process.env.CODEX_BIN || process.env.TEKO_DESKTOP_CODEX || 'codex'
      : process.env.GEMINI_BIN || 'gemini';
    if (codex) {
      const login = await executar(bin, ['login', 'status'], dir, '', signal);
      if (!login.ok || !/logged in (using|with) chatgpt/i.test(login.stdout + login.stderr))
        throw new Error('Codex sem login ChatGPT confirmado');
    } else {
      await writeFile(join(dir, 'deny.toml'), '[[rule]]\ntoolName = "*"\ndecision = "deny"\npriority = 999\n');
    }
    const args = codex
      ? [
          'exec',
          '--json',
          '--ephemeral',
          '--ignore-user-config',
          '--sandbox',
          'read-only',
          '--disable',
          'shell_tool',
          '--skip-git-repo-check',
          '-',
        ]
      : [
          '-p',
          'Atenda ao pedido recebido na entrada padrão.',
          '--output-format',
          'json',
          '--policy',
          join(dir, 'deny.toml'),
        ];
    const prompt = [
      system,
      'Não execute ações nativas. Trabalhe só com os dados fornecidos.',
      tools?.length
        ? 'Para chamar uma ferramenta do Teko devolva SOMENTE {"teko_tool":"nome","args":{}}. Para responder, escreva o texto final. Ferramentas: ' +
          JSON.stringify(tools)
        : '',
      JSON.stringify(messages.map(({ role, content, name, toolCalls }) => ({ role, content, name, toolCalls }))),
    ].join('\n');
    const r = await executar(bin, args, dir, prompt, signal);
    let data;
    try {
      data = saidaCli(model, r.stdout);
    } catch {
      /* não expor stderr nem o prompt */
    }
    if (
      typeof data?.text === 'string' &&
      /^(you.ve hit your|usage limit|rate limit|quota exceeded)/i.test(data.text)
    )
      throw Object.assign(new Error('limite de uso da CLI'), { status: 429 });
    if (!r.ok || !data?.text || signal.aborted) {
      if (limiteCli(r.stderr + r.stdout)) throw Object.assign(new Error('limite de uso da CLI'), { status: 429 });
      throw new Error('CLI indisponível ou sem resposta válida');
    }
    if (tools?.length) {
      let call;
      try {
        call = JSON.parse(data.text);
      } catch {
        /* resposta em texto */
      }
      if (call?.teko_tool)
        return { ...data, toolCalls: [{ id: randomUUID(), name: call.teko_tool, args: call.args }] };
    }
    onDelta(data.text);
    return data;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
