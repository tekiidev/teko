import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contasCli, saidaCli } from '../src/providers/cli.ts';
import { modelHealth, runChat } from '../src/router.ts';

test('CLI oficial isolada, cooldown e troca de conta sem enviar chaves', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'teko-test-'));
  try {
    process.env.TEKO_CLI = 'codex,gemini';
    process.env.CODEX_BIN = join(dir, 'codex');
    process.env.GEMINI_BIN = join(dir, 'gemini');
    process.env.OPENAI_API_KEY = 'nao-repassar';
    writeFileSync(
      process.env.CODEX_BIN,
      `#!/bin/sh
if [ "$1" = login ]; then echo "Logged in using ChatGPT"; exit; fi
cat >/dev/null
echo 'usage limit' >&2; exit 1`,
      { mode: 0o755 },
    );
    writeFileSync(
      process.env.GEMINI_BIN,
      `#!/bin/sh
[ -z "$OPENAI_API_KEY" ] || exit 1
cat >/dev/null
echo '{"response":"ok"}'`,
      { mode: 0o755 },
    );
    const events = await Array.fromAsync(
      runChat({ preferCli: true, noCache: true, messages: [{ role: 'user', content: 'teste' }] }),
    );
    assert.equal(events.at(-1).modelId, 'cli/gemini');
    assert.equal(modelHealth('cli/codex').reason, 'limite de uso');
    assert.deepEqual(contasCli('voice'), []);
    assert.equal(
      saidaCli('codex', '{"type":"item.completed","item":{"type":"agent_message","text":"oi"}}').text,
      'oi',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
