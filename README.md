# WhatsApp Cloud API — webhook direto da Meta (grátis)

Servidor simples, sem dependências, só para receber as mensagens do WhatsApp Business e salvar os leads. É ele que a Meta chama no webhook.

## O que ele faz
- `GET /webhook` — responde o `hub.challenge` da Meta, só se o `VERIFY_TOKEN` bater
- `POST /webhook` — valida a assinatura `X-Hub-Signature-256` com o `APP_SECRET`, salva cada mensagem em `leads.jsonl` (deduplicado por id da mensagem) e responde 200 rápido
- `GET /health` — checagem
- `GET /leads` — lista os leads recebidos em JSON

## Variáveis de ambiente (nunca coloque segredo no código)
- `VERIFY_TOKEN` — uma frase que você inventa, ex.: `nyx-jean-2026` (a mesma que você digita no painel da Meta)
- `APP_SECRET` — em App Settings > Basic no painel da Meta (opcional no teste, recomendado em produção)
- `PORT` — a plataforma define sozinha no Railway; local, 3000

> **Status 2026-12-10 à noite:** GitHub e Railway prontos — https://nyx-whatsapp-webhook-production.up.railway.app — `/health` confirmado. Meta pausada para 2026-12-11: verificação da conta de desenvolvedor travada no SMS de 6 dígitos, nenhum app criado ainda. WhatsApp Business no número novo (eSIM) ainda em análise, resultado em até 24h; só registrar o corporativo antigo na API depois da aprovação, da conferência do histórico e de um backup novo.

## Rodar local (teste)
```bash
VERIFY_TOKEN=nyx-jean-2026 node server.js
# em outro terminal:
curl "http://localhost:3000/webhook?hub.mode=subscribe&hub.verify_token=nyx-jean-2026&hub.challenge=12345"
# deve devolver: 12345
curl http://localhost:3000/health
```

## Subir grátis no Railway (atual — URL fixa, HTTPS)
O Railway gratuito dá crédito de uso mensal, sem cartão. Ele dorme após alguns minutos sem tráfego e leva ~1 min para acordar — a Meta retenta a entrega, então para o volume de um corretor solo funciona.
1. Crie uma conta no Railway com GitHub e um repositório no GitHub com estes arquivos (`server.js`, `package.json`, `render.yaml`)
2. No Railway: crie um projeto a partir do repositório, Start Command `node server.js`
3. Em Variables, crie `VERIFY_TOKEN` com a frase que você inventou
4. Depois do deploy, copie a URL, ex.: `https://nyx-whatsapp-webhook-production.up.railway.app`
5. A Callback URL na Meta será `https://nyx-whatsapp-webhook-production.up.railway.app/webhook`

(O Render foi tentado antes e abandonado em 2026-12-10 porque pediu cartão para verificação.)

## Na Meta (developers.facebook.com)
1. Crie o app: Create App > “Connect with customers through WhatsApp”
2. Em WhatsApp > API Setup, registre o número comercial
3. Em WhatsApp > Configuration (ou Use cases > Customize > Configuration):
   - Callback URL: `https://SEU-SERVIDOR/webhook`
   - Verify token: a mesma frase do `VERIFY_TOKEN`
   - Salve — a Meta faz o GET de verificação
4. Assine o campo `messages` (sem isso, nada chega)
5. Gere o token permanente depois, em Business Settings > System Users, com `whatsapp_business_messaging` e `whatsapp_business_management` — só então dá para responder pelo Graph API

## Atenção
- O app precisa estar em modo Live para receber webhooks de números reais.
- Não use o número do app Business no celular ao mesmo tempo sem coexistência — o número registrado na API sai do app.
- Este servidor só recebe e guarda leads. Responder automaticamente (pré-atendimento) é o próximo passo, com o token permanente.

## Fase 2 — Júlia (2026-12-11)
Pré-atendimento implementado no mesmo `server.js`: triagem, qualificação,
roleta com check-in, SLA 5/10 min, repescagem, ABC, cliente repetido,
setores/recados e `GET /status`. Sem `WHATSAPP_TOKEN` nada é enviado.
Ativação passo a passo em `FASE-2-ATIVACAO.md`; testes em `test-fase2.js`.
