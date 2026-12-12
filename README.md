# Relay de mensagens

Notificações por HTTP no estilo ntfy.sh, para uso pessoal, em Cloudflare Workers + Durable Objects (plano gratuito).
Tudo acontece em **salas privadas**: cada sala tem uma chave que só abre ela. Só quem tem o `ADMIN_TOKEN` cria salas.
Cada sala é um Durable Object com SQLite próprio: mensagens (7 dias, até 500), anexos (3 dias, até 15 MB) e envios agendados.

## Rodar localmente

```
npm install
npm run dev          # http://localhost:8787  (o token local fica em .dev.vars)
npm test             # em outro terminal
```

## Publicar na Cloudflare (plano gratuito)

```
npx wrangler login
npx wrangler secret put ADMIN_TOKEN     # escolha um token longo
npm run deploy
```

Custos: tudo cabe no Workers Free (100 mil requisições/dia, Durable Objects com SQLite incluídos).
A página usa WebSocket com hibernação, então o Durable Object dorme enquanto você está conectado.
Não há alarmes de limpeza (a limpeza roda ao publicar); alarme só para mensagens agendadas.
No plano gratuito, se um limite diário estourar, as requisições falham até o dia seguinte: não há cobrança.

## Uso

Criar sala (devolve a chave uma única vez):

```
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" "https://seu-worker/v1/rooms?name=minha-sala"
```

Publicar:

```
curl -H "Authorization: Bearer sk_..." -H "Title: Backup" -H "Priority: high" -d "Terminou" https://seu-worker/minha-sala
curl -H "Authorization: Bearer sk_..." -T foto.jpg -H "Filename: foto.jpg" https://seu-worker/minha-sala
```

Opções (cabeçalho ou query): `Title/t`, `Priority/p` (1-5 ou min…max), `Tags/ta` (viram emoji), `Click`, `Attach/a`, `Filename/f`, `Actions` (view/http), `Markdown/md`, `Delay/In/At`. Também aceita `POST /` com JSON `{"topic": "minha-sala", "message": "..."}`.

## Para o agente

O agente lê o histórico em JSON (uma mensagem por linha) e guarda o `id` da última que leu:

```
GET https://seu-worker/minha-sala/json                      # tudo (últimos 7 dias)
GET https://seu-worker/minha-sala/json?since=<id>           # só as novas desde a última lida
GET https://seu-worker/minha-sala/json?since=24h            # janela de tempo
Authorization: Bearer sk_...                               # ou ?auth=sk_...
```

Cada linha: `{"id","time","event":"message","topic","message","title"?,"priority"?,"tags"?,"click"?,"attachment"?,"actions"?}`.

## Outros

`GET /<sala>/ws` (tempo real), `GET /<sala>/auth` (testa a chave), `DELETE /<sala>` (apaga a sala e tudo dela), `GET /v1/health`.
