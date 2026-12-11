# Fase 2 — Júlia (pré-atendimento Jb9): como ativar

Implementado em `server.js` em 2026-12-11, sem dependências novas.
Fase 1 preservada: `GET/POST /webhook`, `/health`, `/leads`, `/privacy`.
Novo: `GET /status` (resumo sem segredos).

## O que já funciona no código
- Envio Cloud API: texto, modelo (template) e áudio por link.
  Sem `WHATSAPP_TOKEN`, nada é enviado: registra na outbox e loga.
- Triagem: lead novo x financeiro x administrativo/reparos x recado p/ Jean
  x opt-out. Setor recebe resumo; cliente recebe o link direto do setor.
- Júlia (pré-atendimento/consultoria Jb9): qualificação prazo → teto →
  imprescindível → garantia → disponibilidade; venda mais simples.
  FAQ: caução/reserva (sem afirmar dupla garantia), seguro-fiança
  (Porto/Too/Potencial/Tokio), IPTU 12 avos, condomínio, taxas, documentos,
  visita. Nunca endereço completo (só consultora, após CPF/pré-análise).
  Garantia fiador/título: checa abertura para caução, sem travar o lead.
- Cliente repetido: avisa que já está com a consultora X e pergunta se pede
  retorno dela ou prefere outra; age conforme a resposta.
- Roleta Franciele/Isabele só entre quem fez check-in (modelo 9h, lembrete
  9h15, dias úteis). Lead sem consultora online fica em fila e entra no
  check-in. Aviso à consultora por modelo `novo_lead_corretora` + botão OK;
  detalhes completos em texto livre após o OK. Aviso ao Jean no Comercial
  Novo só com quem + hora.
- SLA: lembrete em 5 min sem OK, reatribuição em 10 min para a outra
  consultora online (registra a pulada); se a outra não fez check-in, escala
  para o Jean.
- Repescagem: +2h áudio (se `AUDIO_REPESCAGEM_URL`) + texto, próximo dia
  dentro das 24h (+20h), dias 3/7/14 por modelo. Para na hora em opt-out,
  resposta do cliente reinicia o relógio, encaminhamento cancela.
- ABC modelo: A = R$5 mil+ e até 1 semana; B = R$5 mil+ dentro do mês ou
  R$3-5 mil prazo curto; C = resto/garantia incompatível sem abertura.
- Estado em `state.json` (escrita atômica). ATENÇÃO: disco do Railway é
  efêmero — some em redeploy. A planilha "Leads Jb9 — Pré-atendimento" é o
  banco durável; escrever nela automaticamente ainda é passo seguinte
  (fora deste servidor, via Nyx/Sheets).
- Gancho de IA opcional: `AI_WEBHOOK_URL` recebe POST JSON da conversa e
  pode responder `{ "reply": "..." }`; sem ele, valem as regras acima.

## Variáveis no Railway (Variables do serviço)
| Variável | Valor |
|---|---|
| `VERIFY_TOKEN` | já configurada (não mexer) |
| `WHATSAPP_TOKEN` | token permanente do System User (ver abaixo) |
| `PHONE_NUMBER_ID` | `1490679134134494` (já é o padrão no código) |
| `APP_SECRET` | App Settings > Basic (recomendado) |
| `AUDIO_REPESCAGEM_URL` | link público do áudio curto da Júlia (opcional) |
| `JULIA_ENABLED` | `false` só se quiser desligar respostas automáticas |
| `DRY_RUN` | NÃO definir em produção (só testes locais) |

## Para ir ao ar (nesta ordem)
1. Modelos aprovados na Meta: `novo_lead_corretora`, `inicio_atendimento_dia`,
   `repescagem_dia3/7/14` (submetidos 2026-12-11, em análise) e conferir o
   banner "Nenhuma forma de pagamento válida" no Gerenciador do WhatsApp.
2. Token permanente: Business Settings > System Users > criar usuário do
   sistema, atribuir o app/WABA, gerar token com
   `whatsapp_business_messaging` + `whatsapp_business_management`, colar em
   `WHATSAPP_TOKEN` no Railway (nunca no chat/código).
3. Commit do novo `server.js` (+ `test-fase2.js`) no GitHub
   `RichterCWB/nyx-whatsapp-webhook` → Railway redeploya sozinho.
4. Conferir `GET /status`: `whatsapp_token_configured: true`.
5. Teste real controlado: Jean manda mensagem do número pessoal, Júlia
   qualifica, consultora recebe o modelo, toca OK, recebe detalhes, Jean
   recebe "quem + hora" no Comercial Novo.
6. Só então liberar para leads reais; simulação de conversa com Jean antes.

## Testes locais
```bash
cd ~/workspace/whatsapp-api && node test-fase2.js
```
Sobe o servidor em DRY_RUN (nenhum envio real), simula check-in, lead
completo, cliente repetido, financeiro, recado, repescagem e SLA.
