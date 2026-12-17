<p align="center">
  <img src="apps/teko/public/brand/teko-chrome.png" alt="Teko" width="520" />
</p>

<p align="center">
  <b>Orquestrador de IAs local: vários modelos, uma memória, voz e gestos no Mac.</b><br />
  Seu JARVIS de código aberto. Várias IAs, uma memória, zero Ultron. 🦾
</p>

<p align="center">
  <a href="https://github.com/tekiidev/teko/actions/workflows/ci.yml"><img src="https://github.com/tekiidev/teko/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/licença-AGPL--3.0-blue" alt="AGPL-3.0" /></a>
  <img src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/Node.js-22%20%7C%2024-339933?logo=node.js&logoColor=white" alt="Node.js 22 e 24" />
  <img src="https://img.shields.io/badge/Rust-Tauri%202-000000?logo=rust&logoColor=white" alt="Rust + Tauri 2" />
  <img src="https://img.shields.io/badge/SQLite-FTS5-003B57?logo=sqlite&logoColor=white" alt="SQLite FTS5" />
</p>

<p align="center">
  <a href="#rodar">Rodar</a> ·
  <a href="#destaques">Destaques</a> ·
  <a href="#como-funciona">Como funciona</a> ·
  <a href="#decisões-de-engenharia">Decisões</a> ·
  <a href="#voz-no-mac">Voz e gestos</a> ·
  <a href="https://github.com/tekiidev/cofu">Cofu</a>
</p>

> Sabe o Visão, que carrega o JARVIS, a Sexta-Feira, a E.D.I.T.H. e até o Idiota e o Você dentro do próprio código?
> O Teko é isso, só que pra IA no mundo real: Claude, GPT, Gemini, DeepSeek, Grok, Groq, Ollama e companhia morando no mesmo lugar, dividindo a mesma memória e passando a bola quando uma delas cai.
> O Ultron fica de fora. Nenhuma IA escreve um arquivo ou roda um comando sem você dizer "pode".

Feito no Maranhão por **Felipe Oliveira** ([@tekiidev](https://github.com/tekiidev)). Teki Industries.

## Destaques

- 🔀 **Roteamento entre 11 provedores de LLM**: Anthropic, OpenAI, Google, DeepSeek, Qwen, Zhipu, Moonshot, xAI, Groq, OpenRouter e Ollama, com fila por tipo de tarefa (código, arquitetura, revisão, bug, voz, econômico)
- 🔁 **Fallback com cooldown por tipo de erro**: 429, cota, chave inválida, 5xx e timeout tiram o modelo da fila pelo tempo certo e o próximo assume na mesma resposta
- 💸 **Engenharia de custo**: prompt caching, cache local de respostas, compressão do histórico, orçamento por modelo e carregamento de ferramentas sob demanda
- 🤝 **Multi-agente com revisão cruzada**: o Claude Code implementa e um modelo de outra empresa revisa o diff antes de entregar, com teto de custo por tarefa
- 🧠 **Memória e RAG local**: índice FTS5 (BM25) sobre código, docs, decisões e bugs; o mesmo contexto vai pra Claude Code, Codex e Antigravity via **MCP**
- 🛡️ **Segurança na prática**: escrita e comandos só com aprovação, ferramentas presas à pasta do projeto, segredos mascarados antes de sair do Mac, desfazer alterações, servidor só local com bloqueio de CSRF
- 🎙️ **App desktop em Rust (Tauri 2)**: wake word e transcrição locais (whisper.cpp), chamada com áudio do provedor ou voz clonada local em MLX, ilha no notch, comandos sem IA e detecção de estalo de dedos por análise de sinal
- ✋ **Gestos por câmera (MediaPipe)**: abrir o mapa, mover e redimensionar a aura, aprovar com pinça, navegar com o dedo

**Em números:** monorepo TypeScript + Rust, 100+ testes automatizados (`node:test`), CI em Node 22 e 24 a cada PR, todo o trabalho em issues e PRs revisados.

## Como funciona

```mermaid
flowchart LR
  subgraph Entradas
    CLI[CLI teko]
    WEB[Painel web]
    MAC[App desktop<br/>voz, gestos, ilha]
    MCP[Agentes via MCP<br/>Claude Code, Codex]
  end

  subgraph Core["@teko/ai (orquestrador)"]
    CHAT[chat.ts<br/>turno completo]
    CTX[Contexto + RAG<br/>FTS5 BM25]
    ROUTER[router.ts<br/>fila, fallback,<br/>cooldown, orçamento]
    PRIV[privacy.ts<br/>mascara segredos]
    TOOLS[Ferramentas<br/>com aprovação e desfazer]
    DB[(SQLite local<br/>node:sqlite)]
  end

  subgraph Modelos
    CLOUD[Provedores na nuvem<br/>Anthropic, OpenAI, Google,<br/>Groq, DeepSeek...]
    LOCAL[Ollama<br/>no próprio Mac]
  end

  CLI --> CHAT
  WEB --> CHAT
  MAC --> CHAT
  MCP --> CTX
  CHAT --> CTX --> ROUTER
  ROUTER --> PRIV --> CLOUD
  ROUTER --> LOCAL
  ROUTER <--> TOOLS
  CHAT <--> DB
  CTX <--> DB
```

1. A mensagem chega por qualquer entrada (terminal, painel, voz ou MCP) e vira um turno em `chat.ts`
2. O contexto do projeto e os trechos mais relevantes da busca local entram no prompt, com a parte estável no começo pra aproveitar o cache do provedor
3. O router monta a fila do perfil, tira o que está sem chave, em cooldown ou sem orçamento, e tenta em ordem
4. Antes de sair do Mac, segredos (chaves, tokens, PEM, JWT) são mascarados
5. Ferramentas que alteram algo param e esperam sua aprovação; o que a IA escreveu pode ser desfeito
6. Tokens, custo, cache e economia ficam registrados por chamada

## Decisões de engenharia

| Decisão | Por quê |
| --- | --- |
| `node:sqlite` em vez de um banco separado | Zero dependência nativa, tudo num arquivo local, FTS5 pronto pra busca |
| FTS5 (BM25) antes de embeddings | Rápido, sem serviço externo e bom o bastante pra código; embeddings ficam como segunda perna |
| TypeScript com `tsx`, sem etapa de build | Menos coisa pra quebrar; o typecheck roda na CI via Turborepo |
| System prompt estável e dados variáveis na mensagem | Mantém o prefixo idêntico entre chamadas e aproveita o prompt caching dos provedores |
| Cooldown por tipo de erro | Um 429 passa em minutos, cota esgotada leva horas; tratar igual desperdiça tentativas |
| Revisor de outra empresa no fluxo multi-agente | Modelos da mesma família tendem a errar igual; outro fornecedor pega coisas diferentes |
| Wake word, estalo e gestos sempre locais | Áudio e câmera não saem do Mac; só o texto da pergunta vai pro modelo |
| Requisições do app desktop passam pelo Rust | O WebView bloqueia `fetch` de `tauri://` pra `http://`; o Rust faz a ponte com segurança |

## Por que "Teko"

- 🗣️ **Pronúncia:** "TÉ-ko", com a força na primeira sílaba, rimando com Teki (não é "te-KÔ")
- Vem de **Teki**, o apelido de quem fez
- Em guarani, *teko* quer dizer algo como "modo de ser, jeito de viver"
- A ideia é essa: um jeito só de trabalhar com todas as IAs, em vez de uma aba pra cada

> O Teko está em desenvolvimento e é fornecido **sem garantia**, como diz a [AGPL 3.0](LICENSE) nas seções 15 e 16. Revise o que as IAs propõem antes de aprovar e use por sua conta e risco.
> Roda local: banco e busca ficam na sua máquina. O que você manda no chat vai para o provedor de IA que você configurou, sob os termos dele.

Backend TypeScript executado com `tsx`, sem etapa de build. Requer Node 22.5+ (`node:sqlite`).

## Rodar

```bash
git clone https://github.com/tekiidev/teko.git && cd teko
npm install
cp .env.example .env      # opcional: preencha as chaves que você tem
npm start                 # npm run dev recarrega sozinho
npm run typecheck         # checa todos os pacotes via Turborepo
npm test                  # testes (node:test); a CI roda estes dois em cada PR
npm run index             # reindexa os projetos com caminho local
npm run teko -- "oi"      # Teko no terminal (veja abaixo)
```

Abre `http://127.0.0.1:4780`.

As chaves também podem ser cadastradas pela aba **Conexões** — ficam no SQLite local (`data/teko.db`, com permissão do seu usuário).

## Terminal

O mesmo Teko (modelos, memória, chaves, cache e skills) direto no terminal:

```bash
cd apps/cli && npm link   # uma vez: instala o comando `teko`
teko                      # abre a conversa
teko "como reverto o último commit sem perder as mudanças?"
cat erro.log | teko "explica esse erro"
teko -c                   # continua a última conversa
teko uso                  # tokens, custo e economia
teko modelos              # fila do perfil e o que está pronto
teko limpar               # apaga conversas (todas, só voz ou só do projeto), pede confirmação
```

Sem `npm link`: `npm run teko -- "pergunta"`.

- Dentro de uma pasta cadastrada na aba Projetos, o projeto entra no contexto sozinho (e as ferramentas de arquivo ficam ativas)
- Ferramentas que alteram algo pedem confirmação no próprio terminal
- `/desfazer` (ou "Teko, desfaz isso" na voz) volta o que a IA escreveu nesta conversa, com aprovação; se você mexeu no arquivo depois, ele não passa por cima
- `teko limpar` apaga só do banco local (`data/teko.db`); o histórico de custo fica, e o que cada provedor guarda das chamadas de API segue a política dele
- Na conversa: `/modelo` (`/model`, `/models`, `/switch`), `/perfil` (`/profile`), `/projeto` (`/project`), `/nova` (`/new`, `/clear`), `/uso` (`/usage`), `/limpar` (`/apagar`), `/skills`, `/semcache` (`/nocache`), `/sair` (`/exit`, `/quit`) e qualquer skill (`/vagas ...`)
- Escolhas (modelo, perfil, aprovações, limpar) são com ↑ ↓ e Enter; Esc cancela
- `/models` lista os modelos com chave (`/models todos` mostra tudo); `/modelo gemini-flash-latest` troca direto e aceita o nome curto; Tab completa comandos, modelos, perfis e projetos; ↑ volta mensagens
- Linha terminando em `\` continua na próxima; Ctrl+C interrompe a resposta
- `NO_COLOR=1` desliga as cores

## Ajuda: comandos e gestos

Tudo que dá pra fazer (voz, gestos, mapa, terminal, delegar, skills) fica numa lista só, em `packages/ai/src/help.ts`:

- Terminal: `teko ajuda`, `teko --help` ou `/help` na conversa
- Mapa: botão **?** ou tecla **?**
- `GET /api/help` devolve a lista em JSON

## Voz no Mac

Fale **"Teko"** (ou segure **⌥ Espaço**): o Teko transcreve no próprio Mac, responde e fala, com uma aura de pixels por cima da tela que muda quando ele ouve, pensa e fala.

- "Teko, qual a capital do Maranhão?" numa frase só já vai direto
- "Teko" sozinho: um bipe, e ele espera você falar (termina quando você para)
- **Microfone ligado/desligado**: botão de microfone na ilha, item "Microfone ligado" no menu da barra ou "Teko, desligar microfone". Desligado, o microfone fecha de verdade (o ponto laranja do macOS some) e nada abre ele, nem ⌥ Espaço, até você ligar de novo
- Comandos que o app resolve na hora, sem IA (falando ou digitando na ilha): "Teko, abrir mapa neural", "Teko, farmar aura" (liga a aura), "Teko, brochar" (desliga), "Teko, ativar gestos" / "desativar gestos" e "Teko, autodestruir" (responde "Foi um prazer, senhor." e fecha o Teko)
- **Abrir junto com o Mac**: no menu da barra. Ao abrir, o app sobe sozinho o servidor do Teko e a voz clonada (se estiver instalada) quando eles não estiverem rodando; logs em `data/logs/`. Ao sair, encerra só o que ele mesmo abriu
- **Estalo de dedos** também chama: precisa ser um estalo agudo e sozinho, então voz, batida na mesa, digitação e estalos em ritmo (música) não disparam. Desliga em "Ligar com estalo de dedos" no menu da barra. O estalo também liga a aura, que fica na tela (parada, girando devagar); juntar as mãos (palma com palma) desliga
- "Teko, abre o Spotify": abre apps instalados pelo nome (Mac, Linux e Windows), sem aprovação, só o que estiver instalado; a resposta diz se ele viu o app abrir
- **Mover a aura**: pinça com uma mão segura e arrasta; pinça com as duas mãos afastando ou aproximando troca entre 3 tamanhos (pequena, padrão, grande), com a câmera acompanhando. A posição fica salva; "Centralizar aura" no menu da barra volta pro meio
- **Ilha no notch**: no topo da tela, colada no notch da câmera. Parada, some no notch; em conversa, cresce com o estado e a legenda; com o mouse em cima, abre Falar, Mapa, Parar, um campo pra pedir digitando e o gasto do dia. Sem notch, vira uma pílula pequena no topo. Liga e desliga no menu da barra

```bash
brew install whisper-cpp rust   # uma vez
npm run voice:setup             # baixa os modelos de transcrição (~615 MB, uma vez)
npm start                       # o servidor do Teko precisa estar rodando
npm run voz                     # abre o app (ícone na barra de menu)
```

### Resumo do dia

O Teko puxa a conversa: cumprimenta pelo horário e pelo apelido, diz o que está pendente e sugere por onde começar. Ele fala sozinho ao abrir o app e quando o Mac acorda, no máximo uma vez por período (manhã, tarde, noite), sem interromper conversa. Também responde a "Teko, o que tenho pra hoje?", "o que falta?", "o que priorizar?" e "bom dia".

- Fontes: PRs abertos seus e pedindo sua revisão, e issues suas (via `gh`, fora as com label `backlog`), mais os bugs abertos do Teko
- Ordem: revisão esperando você, PR esperando merge, bug crítico ou alto, issue mais mexida
- Sem IA: regras fixas, na hora. Depois dá pra perguntar "por quê?" ou "e depois?": o resumo entra no contexto da voz
- Apelido e liga/desliga em **Conexões > Preferências permanentes** no painel

### Modo chamada

O modo chamada começa ligado. Desmarque **Modo chamada** no menu ou na ilha para usar a fila de texto e a síntese local. O servidor guarda essa preferência. O modo chamada exige uma chave OpenAI com acesso ao [Realtime](https://developers.openai.com/api/docs/models/gpt-realtime-2.1). O uso de áudio é cobrado pela API.

Com a voz clonada no ar (`npm run voz:clone`), a chamada responde com ela: o Realtime ouve a fala e responde em texto, e o app manda cada frase pra voz clonada assim que ela termina de chegar. A primeira frase toca enquanto as próximas ainda são geradas. Com a voz clonada configurada (`engine: clone`), nenhuma outra voz fala: se ela estiver fora do ar, a resposta fica só em texto com o aviso. A voz do provedor (`cedar`; `TEKO_REALTIME_VOICE` troca) só é usada com `engine: say`.

A vigia roda no Mac. Quando “Teko” e a pergunta vêm juntos, só a pergunta transcrita segue para o provedor. Nas falas iniciadas após a ativação, o app espera o fim da fala e confere o locutor e os comandos locais antes de encaminhar o áudio. A resposta toca conforme chega. Cada fala abre uma conexão que termina após a resposta e as aprovações. O Teko preserva o contexto da conversa localmente e envia os turnos recentes ao provedor.

- Fale por cima para interromper. Esc, “Teko, parar” ou juntar as mãos encerram a conversa.
- Forme um T para falar. Descole as mãos para abrir o mapa.
- Comandos locais e perguntas de aprovação usam a voz do sistema durante a chamada. A voz clonada fica no modo normal.
- Para comparar, execute `npm run voz:medir` e `npm run voz:medir -- --chamada` no mesmo Mac e na mesma rede. O teste usa a voz sintética do macOS, Whisper, um banco temporário e chamadas reais de API. Mede da entrega do WAV pronto ao primeiro áudio disponível, sem a espera do detector de silêncio e sem a saída de som. Com `GOOGLE_API_KEY`, use também `npm run voz:medir -- --gemini` para testar o [Gemini Live](https://ai.google.dev/gemini-api/docs/live). Esse último é um teste isolado de áudio.

### Vozes cadastradas

A verificação começa desligada. Cada pessoa precisa consentir no terminal. Instale o FFmpeg com `brew install ffmpeg`, rode `npm run voz:cadastrar` e siga as três frases. Repita com um segundo microfone. Para listar os índices, use `ffmpeg -f avfoundation -list_devices true -i ""`. Para rouquidão, rode `npm run voz:cadastrar -- --rapido` com o mesmo nome. As três amostras extras valem por 72 horas.

Antes de ligar, compare amostras consentidas no Mac. Use uma gravação de referência e outras frases para testar. Repita os argumentos para incluir várias amostras de cada grupo.

```bash
npm run voz:comparar -- base.wav dono=normal.wav rouco=rouco.wav outra=outra.wav
```

O teste compara CAMPPlus (padrão) e WeSpeaker, baixados com verificação SHA-256. Os áudios de teste permanecem sob seu controle. Os limiares iniciais de similaridade são `TEKO_VOZ_BAIXO=0.35` e `TEKO_VOZ_ALTO=0.55`. Calibre com os microfones reais.

- Em **Só vozes cadastradas**, a melhor correspondência decide. Abaixo do limite baixo o Teko ignora. Na dúvida, ações que alteram o projeto, executam comandos ou abrem aplicativos pedem pinça, estalo ou clique na ilha, mesmo no modo Total. Acima do limite alto valem as permissões normais.
- Em **Verificar só ações de risco**, qualquer pessoa pode fazer perguntas. Ações de risco de uma voz desconhecida exigem confirmação física.
- ⌥ Espaço e o painel funcionam sem verificação. Uma gravação ou um clone pode enganar o reconhecimento. Preserve as aprovações de ações sensíveis.
- Até oito exemplos recentes complementam os originais. Só uma correspondência forte com os originais autoriza aprendizado. Os vetores ficam criptografados em `data/locutores`, com chave restrita ao usuário na mesma pasta. Quem acessa os dois arquivos pode decifrá-los. **Apagar vozes** exige dois cliques em até cinco segundos e remove cadastro e chave. O Teko não salva áudio de cadastro.

### Voz clonada (local)

O Teko pode falar com a sua voz e o seu sotaque, usando o [Chatterbox](https://github.com/resemble-ai/chatterbox) multilíngue (licença MIT) em MLX ([mlx-audio](https://github.com/Blaizzy/mlx-audio)), nativo do chip da Apple, a partir de uns 30 segundos de gravação. Na primeira vez o modelo é baixado.

```bash
python3.11 -m venv data/voice-mlx && data/voice-mlx/bin/pip install mlx-audio   # uma vez
npm run voz:referencia                          # mostra o texto sugerido pra gravar
npm run voz:referencia -- ~/Downloads/voz.m4a   # converte a gravação
npm run voz:clone                               # deixe rodando junto com o npm start
```

- A gravação fica em `data/voice` (fora do git) e o servidor de voz escuta só em `127.0.0.1`
- Grave só a sua voz, ou a de alguém que autorizou por escrito
- Velocidade: num MacBook M5 com 16 GB, o modelo 8-bit (padrão) gera a fala mais rápido do que ela é falada (~0,7 a 1 s por segundo de fala), então não sobra pausa entre frases; na versão PyTorch levava de 15 a 60 s por frase. `TEKO_TTS_MODEL=mlx-community/chatterbox-4bit` é ainda mais rápido
- Semelhança: o modelo usa só ~10 s da gravação, então grave falando direto, sem pausas longas e sem música; áudio comprimido (tirado de vídeo ou gravação de tela) piora o resultado
- Ajustes: `TEKO_TTS_CFG` (0.5), `TEKO_TTS_TEMPERATURE` (0.8), `TEKO_TTS_EXAGGERATION` (0.1); modelo em `TEKO_TTS_MODEL`

## Cofu

O **[Cofu](https://github.com/tekiidev/cofu)**, app da feira com IA que funciona offline, foi feito com o Teko e agora tem repositório próprio.

## Recursos em detalhe

- **Chat com roteamento por perfil** — `código`, `projeto/arquitetura`, `documentação`, `revisão`, `bug`, `caveman (econômico)`.
- **Modo Caveman (Econômico)** — respostas telegráficas e ultra-densas que cortam até ~75% de tokens sem perder substância técnica.
- **Ferramentas no chat** — o modelo lista e lê arquivos, busca com regex, escreve, edita e roda comandos. Escrita e execução pedem **aprovação** na própria bolha.
- **Busca no projeto** — índice local FTS5 (BM25) sobre código, docs, memória, decisões e bugs. Os melhores trechos entram automaticamente no contexto da conversa.
- **Fallback automático** — 429, cota esgotada, chave inválida, 5xx, timeout: o modelo entra em cooldown e a fila continua.
- **Prompt caching**: o system prompt fica estável entre mensagens (data e trechos da busca vão junto da mensagem), com breakpoints de cache na Anthropic e aproveitamento do cache automático de OpenAI, Gemini e DeepSeek. Tokens em cache, latência e economia estimada ficam registrados por chamada.
- **Cache local de respostas**: a mesma pergunta no mesmo contexto volta do SQLite, sem nova chamada ao modelo. Vale só para conversas sem ferramentas, expira em 24 h (configurável) e o botão "Sem cache" força uma resposta nova. Cada acerto fica registrado como `cache_hit`, com o custo poupado.
- **Compressão do histórico**: quando a parte não resumida da conversa passa de ~12 mil tokens (configurável), as mensagens antigas viram um resumo feito por um modelo barato e só as últimas vão inteiras. O resumo fica salvo na sessão e só muda na próxima compressão, então o começo da conversa continua aproveitando o cache do provider.
- **Escolha manual + fallback** — se você escolher um modelo e ele cair, os seguintes do perfil continuam valendo.
- **Uso** — tokens e custo por sessão, hoje, semana, mês e total; série de 14 dias; quebra por modelo e provider.
- **Orçamento por modelo** — limite de tokens por semana/mês; ao estourar, o modelo sai da fila.
- **Projetos** — descrição, stack, caminho do repo (`git ls-files` entra no contexto), decisões (ADR-lite) e memória/documentos.
- **Bugs** — severidade, status, reprodução, esperado/atual, logs, tags; export JSON e Markdown pro projeto separado de bugs.
- **Memória contínua e resumo de sessão** — condensa a conversa e persiste aprendizados na memória do projeto.
- **Google Drive/Docs** — OAuth, busca e importação de Docs/Sheets como memória do projeto.
- **Figma** — token pessoal, leitura de páginas/frames/textos e importação como memória do projeto.
- **Sync de modelos** — puxa a lista real de cada provider e deixa os novos desativados pra revisão.

## Arquitetura

Monorepo com npm workspaces + Turborepo.

```
packages/
  ai/                     @teko/ai: o orquestrador
    src/
      config.ts           .env, data/ e porta (lidos da raiz do repo)
      db.ts               schema SQLite + seed
      chat.ts             um turno completo de chat (usado pelo painel e pelo terminal)
      catalog.ts          providers, modelos, perfis e preços iniciais
      router.ts           fila, fallback, cooldown, orçamento e loop de ferramentas
      context.ts          monta o system prompt do projeto
      approvals.ts        aprovações pendentes de ferramentas
      search-index.ts     índice FTS5 + busca BM25 + trechos pro prompt
      tools/              fs | search | shell | catálogo de ferramentas
      usage.ts            agregações de tokens/custo
      sync.ts             descoberta de modelos por provider
      providers/          anthropic | openai-compatible | google
      connectors/         google (OAuth + Drive) | figma (token + outline)
    scripts/              index | reset
apps/
  teko/                   @teko/app: painel local e servidor MCP
    src/server.ts         HTTP + SSE + rotas
    src/mcp.ts            contexto compartilhado com agentes via MCP stdio
    src/discover-projects.ts
    public/               SPA vanilla (sem build)
  cli/                    @teko/cli: comando `teko` no terminal
    bin/teko.mjs          entrada (carrega o TypeScript via tsx)
    src/cli.ts            conversa, pergunta única e comandos
  teko-desktop/           @teko/desktop: voz no Mac (Tauri) com a aura
    web/                  aura (canvas) e fluxo de voz
    src-tauri/            atalho global, janela transparente, barra de menu
```

Os apps importam o orquestrador por subcaminho, por exemplo `@teko/ai/router`.

Próximos espaços previstos: `packages/career-core`, `packages/finance-core`.

### Como o fallback decide

1. Monta a fila do perfil (ou começa pelo modelo escolhido).
2. Remove desativados, sem chave, em cooldown e acima do orçamento.
3. Tenta em ordem. Em falha, grava cooldown conforme o erro:
   - `429` → usa `Retry-After` ou 15 min
   - `401/403` → 30 min
   - `402` / "quota"/"insufficient" → 12–24h
   - `5xx`/rede → 3 min
4. Em sucesso, limpa o cooldown e registra uso.

O cliente recebe eventos SSE (`attempt`, `delta`, `fallback`, `tool_call`, `tool_decision`, `tool_running`, `tool_result`, `done`, `error`) e mostra a troca de modelo e as ferramentas na própria bolha.

## Ferramentas no chat

Com um projeto que tem caminho local, o modelo ganha estas ferramentas (mais `open_app`, `undo_changes`, `use_skill` e `delegate_agent`, explicadas abaixo):

| Ferramenta | Aprovação | O que faz |
| --- | --- | --- |
| `list_files` | não | árvore de arquivos (profundidade 1–6) |
| `read_file` | não | lê arquivo com números de linha |
| `grep` | não | regex no conteúdo, com filtro de glob |
| `search_project` | não | busca por relevância no índice do projeto |
| `write_file` | **sim** | cria/sobrescreve arquivo |
| `edit_file` | **sim** | substitui trecho exato |
| `run_command` | **sim** | shell dentro do projeto (timeout 120s) |

É aqui que o Ultron fica preso. Tudo fica restrito ao caminho do projeto: `../` e caminhos externos são bloqueados. Comandos destrutivos óbvios (`rm -rf /`, `sudo`, `mkfs`, `dd if=`) são recusados antes da aprovação. Aprovações expiram em 5 minutos; se você fechar a aba, a execução é cancelada.

### Modos de permissão

Cada projeto escolhe quanto os agentes fazem sem perguntar: `/permissao` no terminal, o seletor ao lado do projeto no chat ou o card **Permissão dos agentes** em Projetos (que também mostra o checkpoint e volta a pasta pra antes da tarefa):

| Modo | O que roda sem perguntar |
| --- | --- |
| **Perguntar** (padrão) | só leitura e busca |
| **Automático** | também criar e editar arquivos do projeto |
| **Total** | tudo, até fechar o Teko (liga só com confirmação) |

Em qualquer modo continuam valendo: checkpoint do projeto no git antes da primeira alteração sem pergunta (`/desfazer tudo` volta; não mexe no seu índice nem nas branches), bloqueio de comando destrutivo, de arquivo de segredo e de caminho fora do projeto, aprovação pra publicar (`git push`, `npm publish`, deploy) e teto por tarefa (`TEKO_TAREFA_MAX_USD`, padrão US$ 2; `TEKO_TAREFA_MAX_MIN`, padrão 30).

Com o Total ligado em qualquer projeto, dá pra ver e desligar de três lugares: selo vermelho no topo do painel, LED vermelho na ilha do notch (com botão de desligar ao passar o mouse) e o primeiro item do menu da barra. Desligar volta cada projeto pro modo salvo (`POST /api/permissao/desligar`).

### Escolha do modelo e custo

O perfil **Automático por tarefa** escolhe por palavras-chave e, na dúvida, pede uma classificação curta à fila econômica. Veja o motivo na resposta. Use `/perfil auto` para voltar ao automático. `/rapido pergunta` ou “Teko, rapidinho” usa apenas a pergunta e até 360 caracteres do resumo existente. Sem ferramentas, o texto segue por ordem de preço de entrada mais saída da fila econômica. Um modelo fixado e a voz da chamada têm precedência.

- Para código, bugs e revisão, o Teko tenta [Codex CLI](https://developers.openai.com/codex/noninteractive/) com login ChatGPT antes da API. Use `CODEX_BIN` se o executável estiver fora do PATH. `TEKO_CLI=0` remove as CLIs dessa fila.
- `TEKO_CLI=codex,gemini` também tenta o binário `gemini` com uma conta compatível já configurada. O [Google encerrou o acesso pessoal pelo Gemini CLI](https://developers.google.com/gemini-code-assist/docs/deprecations/code-assist-individuals). Só habilite essa opção se a conta tiver acesso organizacional. Essa origem é declarada pela configuração.
- O [Claude Code](https://code.claude.com/docs/en/legal-and-compliance) continua em `delegate_agent`. O Teko consulta o status do binário oficial para separar assinatura de API. Faça login nas próprias CLIs. O Teko não lê cookies nem copia credenciais de sessão. A cota e cobranças adicionais dependem do plano. `/uso` mostra origens na semana e a economia estimada das perguntas rápidas.
- Leitura e busca chegam ao modelo de imediato. `load_tools` carrega os esquemas de outras ferramentas autorizadas para o turno. As permissões continuam valendo quando a ação é executada.
- `npm run check:contexto` mede os perfis do catálogo em banco temporário, com uma skill de exemplo e o catálogo de ferramentas disponível. A estimativa usa quatro caracteres por token. A CI verifica os limites de `packages/ai/contexto.json`. Explique qualquer aumento no PR.

## Maestro: Teko delega pro Claude Code

O Teko não tenta programar melhor que um agente de código: ele **delega**. Com um projeto com caminho local ativo, a ferramenta `delegate_agent` roda o [Claude Code](https://docs.anthropic.com/en/docs/claude-code) sem interface (`claude -p`) dentro do projeto e devolve o resumo, o custo e os arquivos que mudaram.

**Dupla com revisão cruzada:** depois que o Claude Code implementa, uma IA de **outra empresa** (GPT-5.5, ou Gemini Pro de reserva) revisa o diff. Se ela apontar problema médio ou grave, o Claude Code corrige uma vez. O relatório traz o que mudou, o que o revisor pegou e o custo de cada agente (que também vai pra aba Uso). Num teste, implementar uma função custou US$ 0,36 no Claude Code e US$ 0,002 na revisão. `TEKO_AGENT_REVIEW=0` desliga a revisão; `TEKO_REVIEWER` escolhe o revisor.

- A delegação segue o modo de permissão do projeto. Perguntar e Automático exigem confirmação para delegar.
- O Claude Code só edita arquivos (`--permission-mode acceptEdits`), não roda comandos por conta própria e não commita
- Limite por tarefa: `TEKO_AGENT_MAX_USD` (padrão US$ 2) e `TEKO_AGENT_TIMEOUT_MS` (padrão 15 min)
- Precisa do Claude Code instalado (`claude` no PATH ou `CLAUDE_BIN`)
- Num teste, corrigir um bug de uma linha custou ~US$ 0,19 e levou ~11 s
- Trocar de projeto falando ou escrevendo: "Teko, trabalha no projeto Cofu", "sai do projeto" (resolvido localmente, sem gastar IA)
- Na voz: o Teko pergunta "Posso mandar pro Claude Code: …?" e você responde **"sim"/"pode"** ou **"não"**, ou faz **pinça** (polegar no indicador) pra confirmar. Sem resposta clara, ele nega. **Esc** cancela

## Missões: um time de IAs

Pra tarefa maior que uma resposta, o Teko monta uma **missão**: objetivo, tipo, critério de pronto e teto de custo e tempo. Ele divide em passos e cada passo vai pra uma IA. Quem critica é sempre de **outra empresa** que quem gerou: modelos diferentes erram em lugares diferentes.

| Tipo | Passos |
| --- | --- |
| Código | plano → Claude Code implementa, outra empresa revisa e ele corrige |
| Código em time | plano e divisão → até 3 agentes ao mesmo tempo, cada um na sua branch → juiz junta, testa e revisa |
| Negócios | análise → advogado do diabo → versão final com próximos passos |
| Brainstorm | ideias A → ideias B (outra empresa) → crítica cruzada → top 5 |
| Hackathon | ideias e escolha → jurado → plano do MVP e pitch |
| Ideathon | problema e público → ideias divergentes → validação → pitch |
| Maratona (treino) | solução A → solução B → conferência → solução final |

- **Só começa com aprovação:** criar deixa a missão em "proposta". Pelo chat ou pela voz, o Teko propõe (`start_mission`) e pergunta antes, em qualquer modo de permissão.
- **Código numa branch separada:** a missão roda num git worktree próprio, na branch `teko/missao-*`, e commita lá. A pasta de trabalho fica intacta, e nada é enviado nem mergeado.
- **Teto:** passou do custo ou do tempo, para e avisa. Os padrões dependem do tipo e dá pra mudar na criação.
- **Fila que sobrevive a reinício:** se o Teko fechar no meio, a missão volta como "interrompida" e retomar não refaz os passos prontos.
- **Sem outra empresa com chave:** o passo roda mesmo assim e avisa que a crítica veio da mesma empresa.
- No painel, a aba **Missões** mostra a fila, cada passo com modelo, custo, tempo e saída, e o relatório final.
- **Código em time:** o planejador divide em tarefas sem arquivo em comum (as que dividem arquivo viram uma só; máximo `TEKO_TIME_MAX`, padrão 3). Cada agente trabalha ao mesmo tempo no próprio worktree e branch (`teko/missao-<id>-a<n>`). O **juiz** junta tudo na branch da missão, roda o comando de teste (detectado pelo projeto, mostrado e editável antes de aprovar), pede **uma** correção se falhar e manda o resultado pra revisão de outra empresa. Só aprova com testes passando e sem problema grave; conflito entre agentes para a missão e deixa as branches pra você olhar.
- Uma missão local por vez.

### Missões no GitHub Actions (com o computador desligado)

A missão de **Código** pode rodar no GitHub Actions do repositório do projeto em vez do Mac. Na criação, marque "Rodar no GitHub Actions" (ou peça por voz/chat: `start_mission` com `nuvem: true`).

1. **Preparar o repositório** (uma vez, pelo painel; cada botão pergunta antes):
   - **Instalar:** o Teko abre um PR com `.github/workflows/teko-missao.yml` e `.github/teko/missao.mjs`. Ele só passa a valer depois que você faz o merge. Precisa do escopo `workflow` no gh (`gh auth refresh -s workflow`).
   - **Secrets:** `ANTHROPIC_API_KEY` ou `CLAUDE_CODE_OAUTH_TOKEN` (obrigatório), e `OPENAI_API_KEY` (opcional, pra revisão de outra empresa). O painel pode copiar a chave que o Teko já tem pro secret do repositório. A chave fica só nos secrets do GitHub.
2. **Aprovar** dispara o workflow. Lá:
   - o Claude Code trabalha na branch `teko/missao-<id>` só lendo e editando arquivos (sem shell), com `--max-budget-usd` no teto da missão;
   - o script roda o comando de teste **sem nenhum segredo no ambiente** e descarta o que o teste gerou;
   - a OpenAI revisa o diff; se o teste falhar ou a revisão apontar problema médio ou grave, o Claude Code corrige **uma vez** com o que sobrou do teto;
   - nada em `.github/` entra na branch; sai um **PR em rascunho**. Nunca faz merge.
   - O teto de tempo é o `timeout-minutes` do job (até 360 min); o script para 4 minutos antes pra enviar o que fez.
3. **Quando o Teko volta** (ao abrir, a cada minuto e antes do resumo do dia), ele lê o resultado do run (artefato `teko-missao`), abre o PR em rascunho se o repositório não deixar o Actions abrir, soma o custo, registra revisão e testes no placar e conta no resumo do dia.

Retomar uma missão que falhou dispara de novo, continuando da branch já enviada. Cancelar cancela o run no GitHub.

### Placar das IAs

Cada revisão vira dado, guardado na tabela `placar` do banco local:

- **Revisão de código** (`delegate_agent`, missão de código e juiz do time): quem fez, quem revisou, aprovado ou não, quantos problemas de cada gravidade, tipo de tarefa e a área do código com mais problema (`packages/ai`, `src`...).
- **Crítica nas missões de texto:** o crítico, sempre de outra empresa, termina com `NOTAS: passo 1 = 7; passo 2 = 5`. A nota vai pro modelo que gerou aquele passo. Crítico da mesma empresa não dá nota.
- **Testes do juiz:** a primeira rodada conta como acerto ou erro de quem escreveu o código.

O roteamento usa o placar com amostra mínima, senão vale a fila fixa dos perfis:

- **Quem revisa:** com 5 revisões ou mais de um revisor, ele troca de lugar na fila com os outros que também têm dado. Vem primeiro quem responde no formato e acha mais problema médio ou grave; o custo desempata.
- **Quem gera texto nas missões:** troca o primeiro da fila por outro modelo pronto que tenha pelo menos 3 notas no mesmo tipo de missão e média meio ponto maior.

O painel mostra o placar no fim da aba **Missões**. O resumo do dia conta as missões que entregaram ou pararam nas últimas 24 h e as que esperam tua aprovação.

## GitHub no contexto dos projetos

O Teko usa o `gh` já logado no teu computador (o token fica com o `gh`, não com o Teko).

- **Projeto ligado ao repo:** com pasta local, ele lê o `git remote` e liga sozinho. Sem pasta, coloque `dono/repo` no projeto ou use **Importar do GitHub** na aba Projetos, que lista teus repos (inclusive privados e de organizações).
- **Contexto:** descrição, linguagens, CI da branch padrão, PRs e issues abertos, últimos commits e o começo do README entram no contexto do projeto, no chat e na voz. A foto fica em cache e atualiza a cada 15 min (`TEKO_GITHUB_TTL_MIN`).
- **Local x GitHub:** projeto com pasta e repo mostra o que está diferente entre os dois: branch atual, arquivos não commitados, commits que não subiram, commits do GitHub que não estão na pasta e PR aberto da branch. Sem `git fetch`: o lado do GitHub vem pela API e a pasta não é alterada.
- **Ferramentas:** `github_read` lê arquivo ou pasta de qualquer repo e branch sem clonar; `github_search` busca issues, PRs e código (a busca de código da API do GitHub não cobre todo repositório); `github_write` comenta ou cria issue e **sempre pergunta**, em qualquer modo.

## Busca local

O índice usa **FTS5 do próprio SQLite** (`unicode61`, sem acento), com BM25 e trechos destacados. Sem embeddings, sem serviço externo, sem dependência.

- Indexa código e docs do repo + memória, decisões e bugs do projeto.
- `POST /api/search/index` reindexa; o índice também é criado ao salvar o caminho do projeto.
- Na conversa, os 5 trechos mais relevantes da sua mensagem entram no system prompt (RAG local).
- A aba **Projetos** tem busca com `arquivo:linha` e trecho destacado.

## Skills

Skills são pastas com um `SKILL.md` (mesmo formato das skills do Claude): frontmatter com `name` e `description`, e as instruções em Markdown.

- Ficam em `data/skills/`, **fora do git**, porque costumam ter dados pessoais
- O system prompt leva só o índice (nome + descrição), que é estável e fica no cache do provider
- `/nome` no começo da mensagem ativa a skill só naquela mensagem, sem chamada extra ao modelo. Ex.: `/vagas <texto da vaga>`
- Em projetos com ferramentas, a IA pode carregar a skill sozinha com `use_skill`

Importar do Claude (`~/.claude/skills`):

```bash
npm run skills:import                 # lista o que dá pra importar
npm run skills:import -- vagas        # importa por nome
```

Pela API: `GET /api/skills`, `GET /api/skills/importable`, `POST /api/skills/import` (`{ "names": [...] }`), `DELETE /api/skills/:nome`.

## API

| Método | Rota | Uso |
| --- | --- | --- |
| GET | `/api/bootstrap` | estado completo do dashboard |
| POST | `/api/chat` | SSE: conversa com fallback |
| GET | `/api/route?profileId=&modelId=` | prévia da fila e motivos de skip |
| GET | `/api/usage` | agregações de uso |
| GET | `/api/search?q=&projectId=` | busca no índice (BM25) |
| GET | `/api/search/status?projectId=` | estado do índice |
| POST | `/api/search/index` | reindexar projeto |
| GET | `/api/approvals` | aprovações pendentes |
| GET | `/api/github/status` | `gh` instalado e logado |
| GET | `/api/github/repos` | teus repositórios |
| POST | `/api/github/importar` | repo vira projeto (`{ repo }`) |
| GET | `/api/projects/:id/github` | foto do repo do projeto (`?novo=1` atualiza) |
| GET | `/api/missoes/tipos` | tipos de missão e seus passos |
| GET | `/api/missoes/comando?projectId=` | comando de teste que o juiz do time rodaria |
| GET/POST | `/api/missoes` | listar e criar missão (nasce em "proposta") |
| GET | `/api/missoes/:id` | missão com passos e relatório |
| POST | `/api/missoes/:id/aprovar\|cancelar\|retomar` | controlar a missão |
| GET | `/api/missoes/nuvem?projectId=` | o repositório está pronto pro GitHub Actions? (workflow, secrets, o que falta) |
| POST | `/api/missoes/nuvem/instalar` | abre PR com o workflow no repositório do projeto |
| POST | `/api/missoes/nuvem/segredo` | copia a chave do Teko pro secret do repositório (`ANTHROPIC_API_KEY` ou `OPENAI_API_KEY`) |
| GET | `/api/placar?dias=90` | placar das IAs: autores por modelo e tipo, revisores por modelo |
| POST | `/api/approvals/:id` | aprovar/negar (`{ approved }`) |
| GET/POST/PATCH/DELETE | `/api/sessions…` | conversas |
| POST | `/api/sessions/:id/summarize` | resumo da sessão |
| GET/POST/PATCH/DELETE | `/api/projects…` | projetos |
| GET/POST/PATCH/DELETE | `/api/decisions…` | decisões |
| GET/POST/PATCH/DELETE | `/api/bugs…` | bugs |
| GET | `/api/bugs/export?format=json\|md` | export pro app de bugs |
| GET/POST/DELETE | `/api/memory…` | memória/documentos |
| PATCH | `/api/models?id=` | ativar, preço, orçamento |
| POST | `/api/models/sync` | descobrir modelos |
| POST | `/api/keys` | salvar chave por provider |
| GET | `/api/google/auth` | iniciar OAuth |
| GET | `/api/google/search?q=` | buscar no Drive |
| POST | `/api/google/import` | importar doc como memória |
| GET | `/api/figma/status` | estado da conexão |
| GET | `/api/figma/file?url=` | outline do arquivo (sem salvar) |
| POST | `/api/figma/import` | importar arquivo como memória |

## Google Drive

1. Crie um OAuth client **Desktop app** no Google Cloud Console.
2. Ative a Drive API.
3. Coloque `GOOGLE_CLIENT_ID` e `GOOGLE_CLIENT_SECRET` no `.env`.
4. Aba **Conexões → Conectar**.

Redirect URI usado: `http://localhost:4780/api/google/callback`.

## Figma

1. Gere um **Personal Access Token** em Figma → Settings → Security (escopo de leitura de arquivo).
2. Cole na aba **Conexões → Figma** ou defina `FIGMA_TOKEN` no `.env`.
3. Cole a URL do arquivo (`https://www.figma.com/design/<key>/...`) e importe para um projeto.

O que entra no contexto: nome das páginas, tipos e nomes dos frames, dimensões e os textos encontrados (até ~1200 nós).

## Integração com o OpenCode

O teko é um serviço local. Pra reaproveitar o roteamento dentro do OpenCode, o caminho mais direto é um plugin/MCP que chame `POST http://127.0.0.1:4780/api/chat` (SSE) — as sessões e o uso continuam sendo registrados aqui.

## Contexto para Claude Code, Codex e Antigravity

O Teko inclui um servidor MCP local (`npm run mcp`) para compartilhar projetos, preferências, decisões, bugs e notas duráveis entre agentes. A busca retorna poucos trechos do índice local; o servidor não envia o histórico completo das conversas. Configure o mesmo servidor em cada cliente e cadastre os caminhos dos repositórios na aba Projetos.

Veja [como conectar os agentes e organizar o contexto](docs/CONTEXTO_UNIFICADO.md).

## Próximos passos sugeridos

- Embeddings locais (Ollama) como segunda perna da busca, mantendo o FTS5 como fallback.
- Regras de roteamento por intenção (detectar review/bug automaticamente).
- Webhooks: bug criado → abre issue no GitHub.
- Chaves no Chaveiro do sistema em vez do SQLite local (#145).
- Diff visual antes de aprovar escrita/edição.

## Licença

O Teko é open source sob a **[AGPL 3.0](LICENSE)**. Criado por **Felipe Oliveira** (Teki Industries).

- ✅ Pode usar, estudar, modificar e compartilhar à vontade
- ✅ Pode rodar pra você, pro seu time ou pra sua empresa
- 📌 Toda cópia ou fork mantém o crédito ao autor e o aviso do [NOTICE](NOTICE)
- 🔓 Se modificar e distribuir, ou oferecer como serviço online, o código tem que continuar aberto sob a AGPL
- 🏷️ Os nomes **Teko**, **Teki**, **Teki Industries** e **Cofu** não vêm junto com o código: fork tem que ter outro nome (nada de "Meu Teko"). Veja [TRADEMARKS.md](TRADEMARKS.md)
- 💼 Quer usar num produto fechado ou vender sem abrir o código? Isso pede uma **licença comercial**. Fala com [@tekiidev](https://github.com/tekiidev)

Contribuições são bem-vindas. Ao abrir um PR, você concorda que sua contribuição pode ser distribuída sob a AGPL 3.0 e sob a licença comercial do Teko.

## Reset

```bash
npm run reset -- --yes
```

Apaga o banco local. É o protocolo "Casa Limpa" do Teko: use com consciência.

---

Teko não tem relação com a Marvel. A gente só é fã mesmo. 🦾

<p align="center">
  Feito por<br />
  <a href="https://github.com/tekiidev"><img src="apps/teko/public/brand/tekidev-chrome.png" alt="tekidev" width="200" /></a>
</p>
