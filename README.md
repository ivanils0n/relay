# Relay de mensagens — leia-me

Site pessoal de notificações por HTTP, no estilo do ntfy.sh. Servidores, scripts e pessoas **publicam** mensagens em **salas privadas**; você e agentes de IA **leem** essas mensagens pelo navegador ou pela API.

- Endereço deste site: `https://SEU-SITE`
- Este texto também está em `https://SEU-SITE/leia-me` e `https://SEU-SITE/llms.txt`.

---

## Para agentes de IA (resumo)

Você recebeu (ou vai receber) o **nome de uma sala** e a **chave da sala** (`sk_...`). Com elas você lê e publica **somente** nessa sala.

**Autenticação:** cabeçalho `Authorization: Bearer sk_...` (ou `?auth=sk_...` na URL, quando não der para usar cabeçalho).

**Ler mensagens** (uma mensagem JSON por linha, da mais antiga para a mais nova):

```
GET https://SEU-SITE/<sala>/json                    -> tudo o que está guardado (últimos 7 dias)
GET https://SEU-SITE/<sala>/json?since=<id>         -> só as que chegaram depois da mensagem <id>
GET https://SEU-SITE/<sala>/json?since=24h          -> janela de tempo (s, m, h, d)
GET https://SEU-SITE/<sala>/json?since=latest       -> só a última
GET https://SEU-SITE/<sala>/json?since=<unix>       -> desde um timestamp unix (segundos)
```

**Leitura incremental recomendada:** guarde o `id` da última mensagem processada e, na próxima vez, peça `?since=<esse id>`. Os `id` são ordenáveis por tempo, então `since` funciona mesmo se aquela mensagem já tiver expirado. Resposta vazia significa que não há nada novo.

**Formato de cada linha:**

```json
{"id":"0mxkkwwk7k5_n","time":1797089878,"event":"message","topic":"logs-servidor",
 "title":"Backup","message":"Terminou em 3 min","priority":4,"tags":["white_check_mark","srv1"],
 "content_type":"text/markdown","click":"https://...",
 "attachment":{"name":"nginx.log","type":"text/plain","size":5120,"expires":1797100000,"url":"https://SEU-SITE/file/logs-servidor/abc123.log"},
 "actions":[{"id":"x","action":"view","label":"Abrir painel","url":"https://...","clear":false}]}
```

| Campo | Significado |
|---|---|
| `id` | identificador único, ordenável por tempo |
| `time` | quando foi publicada (unix, segundos, UTC) |
| `topic` | nome da sala |
| `message` | texto (até 4 KB). Se `content_type` for `text/markdown`, está em Markdown |
| `title` | título (opcional) |
| `priority` | 1 mínima, 2 baixa, 3 padrão (quando ausente), 4 alta, 5 máxima/urgente |
| `tags` | etiquetas; algumas viram emoji no site (`warning`, `white_check_mark`, `rotating_light`, `x`...) |
| `attachment` | arquivo anexado. Baixe `url` com a mesma chave (`Authorization` ou `?auth=`). Expira em `expires` |
| `click`, `actions` | links/botões sugeridos para quem lê; um agente pode ignorar |

**Publicar uma resposta ou parecer** (por exemplo, o seu resumo da situação):

```
POST https://SEU-SITE/<sala>
Authorization: Bearer sk_...
Title: Parecer do agente
Priority: 3
Tags: robot
Markdown: yes

**Situação:** ... texto em Markdown ...
```

Ou em JSON: `POST https://SEU-SITE/` com corpo `{"topic":"<sala>","title":"...","message":"...","priority":3,"tags":["robot"],"markdown":true}`.

**Boas práticas para o agente:**
- Interprete `priority` 4 e 5 e tags como `warning`/`rotating_light`/`x` como sinais de problema; prioridade 1-2 é informativa.
- Anexos `.log`/`.txt` costumam ter o detalhe completo; a `message` é só o resumo.
- Nunca repita a chave `sk_...` em mensagens publicadas, nem a envie para outros sites.
- Erros: `403` = sala não existe ou chave errada; `413` = conteúdo grande demais; `400` = opção inválida (o corpo JSON traz `error` explicando).

---

## Como funciona (para pessoas)

- **Sala:** um canal privado com nome (ex.: `logs-servidor`). Guarda as últimas 500 mensagens por até 7 dias e anexos por 3 dias.
- **Chave da sala** (`sk_...`): dá acesso de leitura e escrita **só àquela sala**. Quem não tem a chave não lê, não publica e nem descobre se a sala existe.
- **Token de administrador** (`ADMIN_TOKEN`): só serve para **criar salas**. Fica guardado como segredo na Cloudflare. Nunca vai em scripts de servidores nem para agentes.

### Criar uma sala

**Pelo site:** abra `https://SEU-SITE`, clique em **🔐 Criar sala**, escolha um nome (opcional) e cole o token de administrador. A chave aparece **uma única vez** (o servidor guarda só um hash dela) e fica salva no seu navegador.

**Pelo terminal:**

```
curl -X POST -H "Authorization: Bearer SEU_ADMIN_TOKEN" "https://SEU-SITE/v1/rooms?name=logs-servidor"
```

Resposta: `{"topic":"logs-servidor","key":"sk_...","link":"/logs-servidor#key=sk_..."}`.

O **link privado** (`https://SEU-SITE/logs-servidor#key=sk_...`) abre a sala direto no navegador. A chave fica depois do `#`, então não é enviada ao servidor nem aparece em logs.

### Publicar

```
curl -H "Authorization: Bearer sk_..." -d "Backup concluído" https://SEU-SITE/logs-servidor
curl -H "Authorization: Bearer sk_..." -H "Title: Disco cheio" -H "Priority: urgent" -H "Tags: warning,srv1" -d "/var em 95%" https://SEU-SITE/logs-servidor
curl -H "Authorization: Bearer sk_..." -T nginx.log -H "Filename: nginx.log" https://SEU-SITE/logs-servidor
```

Opções (cabeçalho **ou** parâmetro na URL):

| Opção | Cabeçalho / parâmetro | Exemplo |
|---|---|---|
| Título | `Title` / `t` | `Title: Backup` |
| Prioridade | `Priority` / `p` | `1`-`5` ou `min`, `low`, `default`, `high`, `max`/`urgent` |
| Tags / emojis | `Tags` / `ta` | `Tags: warning,srv1` |
| Markdown | `Markdown: yes` / `md=1` | negrito, listas, links, código |
| Link ao clicar | `Click` | `Click: https://painel` |
| Anexo por arquivo | corpo + `Filename` / `f` | `-T arquivo.log -H "Filename: arquivo.log"` |
| Anexo por URL | `Attach` / `a` | `Attach: https://.../foto.jpg` |
| Agendar | `Delay` / `In` / `At` | `In: 30m`, `At: 2026-12-25T10:00`, timestamp unix (10 s a 3 dias) |
| Botões de ação | `Actions` | `view, Abrir, https://x; http, Reiniciar, https://api/x, method=POST` |

Texto acima de 4 KB ou binário vira anexo automaticamente.

### Ler

- **Navegador:** abra o link privado. As mensagens chegam em tempo real, com notificação e som (ative em ⚙️ Configurações).
- **API:** `GET https://SEU-SITE/<sala>/json` (veja a seção para agentes). Tempo real: WebSocket em `wss://SEU-SITE/<sala>/ws?auth=sk_...`.

### Compartilhar entre servidores e pessoas

- **Vários servidores na mesma sala:** use a mesma chave em todos e identifique a origem com `Title` ou `Tags` (ex.: `Tags: srv-db`). O agente lê tudo junto, numa sala só.
- **Uma sala por servidor:** crie uma sala para cada um (`logs-web`, `logs-db`...). Isola o acesso: se a chave de um servidor vazar, só aquela sala fica exposta. O agente recebe a lista de salas e chaves e lê cada uma.
- **Com uma pessoa:** mande o link privado `https://SEU-SITE/<sala>#key=sk_...`. Ela abre e já está dentro.
- **Com um agente de IA:** passe a URL `https://SEU-SITE/leia-me`, o nome da sala e a chave.
- **Revogar acesso:** apague a sala (⚙️ da sala → **Apagar sala**, ou `DELETE https://SEU-SITE/<sala>` com a chave) e crie outra; distribua a chave nova só para quem deve continuar.

Exemplo de script no servidor (Linux), guardando a chave em `/etc/relay.env` com `chmod 600`:

```bash
# /etc/relay.env
RELAY="https://SEU-SITE"; SALA="logs-servidor"; CHAVE="sk_..."

# /usr/local/bin/relay-log   uso: relay-log "mensagem" [prioridade] [tags]   |   relay-log -f arquivo.log [mensagem]
#!/usr/bin/env bash
set -euo pipefail; source /etc/relay.env
if [ "${1:-}" = "-f" ]; then
  curl -fsS -H "Authorization: Bearer $CHAVE" -H "Filename: $(basename "$2")" -H "Message: ${3:-Log de $(hostname)}" -T "$2" "$RELAY/$SALA" >/dev/null
else
  curl -fsS -H "Authorization: Bearer $CHAVE" -H "Priority: ${2:-3}" -H "Tags: ${3:-}" -H "Title: $(hostname)" --data-binary "$1" "$RELAY/$SALA" >/dev/null
fi
```

Agrupe logs e envie de tempos em tempos (ex.: a cada 10 min via cron), em vez de uma requisição por linha.

---

## Especificações

| Item | Limite |
|---|---|
| Mensagens guardadas | 500 por sala, por 7 dias |
| Texto de uma mensagem | 4 KB (acima disso vira anexo) |
| Anexo | 15 MB cada, guardado por 3 dias, até 200 MB por sala |
| Agendamento | de 10 segundos a 3 dias |
| Ações por mensagem | até 3 (`view` ou `http`) |
| Nome de sala | 1 a 64 caracteres: letras, números, `-` e `_` |

Endpoints:

| Método e caminho | Para quê | Precisa de |
|---|---|---|
| `POST /v1/rooms?name=` | criar sala | `ADMIN_TOKEN` |
| `PUT` ou `POST /<sala>` | publicar | chave da sala |
| `POST /` (JSON com `topic`) | publicar | chave da sala |
| `GET /<sala>/json` | ler histórico | chave da sala |
| `GET /<sala>/ws` | tempo real (WebSocket) | chave (`?auth=`) |
| `GET /<sala>/auth` | testar a chave | chave da sala |
| `GET /file/<sala>/<id>` | baixar anexo | chave da sala |
| `DELETE /<sala>` | apagar a sala e tudo dela | chave da sala |
| `GET /leia-me`, `/llms.txt` | este documento | — |
| `GET /v1/health` | saúde | — |

## Segurança

- Chaves de sala têm 192 bits aleatórios: inviáveis de adivinhar. O servidor guarda só o hash SHA-256 da chave.
- O `ADMIN_TOKEN` precisa ter pelo menos 24 caracteres (o site recusa criar salas com token curto). Gere um assim: `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`.
- "Sala não existe" e "chave errada" dão a mesma resposta (`403`), então não dá para descobrir nomes de salas.
- Acessar nomes de sala que não existem não grava nada: bots varrendo nomes não consomem a cota de escrita.
- A página usa Content-Security-Policy com hash do script (bloqueia scripts injetados), não pode ser embutida em outros sites, e todo o conteúdo das mensagens é exibido como texto escapado.
- Anexos HTML/SVG e outros tipos perigosos são sempre baixados, nunca abertos no site.
- O site pede aos buscadores que não o indexem (`robots.txt` e `X-Robots-Tag`).
- Prefira o cabeçalho `Authorization` a `?auth=` na URL: URLs podem aparecer em logs e históricos.
- Para conter bots em excesso, use um domínio próprio na Cloudflare e ative uma regra de rate limiting (o plano gratuito inclui uma).

## Instalação (para quem mantém o site)

Cloudflare Workers + Durable Objects (SQLite), sem frameworks e sem dependências em produção. Cabe no plano gratuito.

```
npm install
npm run dev                              # http://localhost:8787 (token local em .dev.vars)
npm test                                 # com o dev rodando, em outro terminal
npx wrangler login
npx wrangler secret put ADMIN_TOKEN
npm run deploy
```

Publicação pelo GitHub: no painel da Cloudflare, **Workers & Pages → Create → Import a repository**, sem build command e com deploy command `npx wrangler deploy`. Depois cadastre o segredo `ADMIN_TOKEN` em **Settings → Variables and Secrets**.

Arquivos: `src/worker.js` (rotas, página, leia-me), `src/topic.js` (Durable Object de cada sala), `src/lib.js` (validação e formatos), `index.html` (site), `test/` (testes).
