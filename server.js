// Nyx / Jb9 Imóveis — WhatsApp Cloud API (Meta, direto, sem BSP)
// Fase 1 (preservada): GET /webhook verificação, POST /webhook recebe e salva
//   em leads.jsonl, GET /health, GET /leads, GET /privacy.
// Fase 2: Júlia (pré-atendimento/consultoria Jb9) — triagem, qualificação,
//   roleta Franciele/Isabele com check-in, SLA 5/10 min, repescagem,
//   classificação ABC, cliente repetido, setores e recados para o Jean.
// Sem dependências externas: só Node.js nativo (>=18, usa fetch global).
//
// Variáveis de ambiente:
//   VERIFY_TOKEN        frase de verificação do webhook (Meta)
//   APP_SECRET          valida assinatura X-Hub-Signature-256 (opcional)
//   WHATSAPP_TOKEN      token (permanente) da Cloud API — sem ele, nada é
//                       enviado de verdade; o servidor só registra e loga
//   PHONE_NUMBER_ID     padrão 1490679134134494 (número corporativo Jb9)
//   JULIA_ENABLED       "false" desliga respostas automáticas (só registra)
//   DRY_RUN             "1" simula envios (grava na outbox do estado, sem rede)
//   AUDIO_REPESCAGEM_URL link público do áudio curto da Júlia (repescagem +2h)
//   GEMINI_API_KEY      chave da API do Gemini (conta da imobiliária); com
//                       ela a Júlia conversa via IA (híbrido: regras duras
//                       continuam no código); sem ela, roteiro por regras
//   GEMINI_MODEL        padrão gemini-3.5-flash-lite
//   AI_WEBHOOK_URL      gancho opcional de IA (POST JSON, espera {reply})
//   STATE_FILE/LEADS_FILE caminhos alternativos (testes)
// Nunca logar token/PIN/segredos.
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const zlib = require('zlib');
const path = require('path');

const PORT = process.env.PORT || 3000;
const VERIFY_TOKEN = process.env.VERIFY_TOKEN || '';
const APP_SECRET = process.env.APP_SECRET || '';
const WHATSAPP_TOKEN = process.env.WHATSAPP_TOKEN || '';
const PHONE_NUMBER_ID = process.env.PHONE_NUMBER_ID || '1490679134134494';
const GRAPH_VERSION = process.env.GRAPH_API_VERSION || 'v22.0';
const JULIA_ENABLED = process.env.JULIA_ENABLED !== 'false';
const DRY_RUN = process.env.DRY_RUN === '1';
const AUDIO_REPESCAGEM_URL = process.env.AUDIO_REPESCAGEM_URL || '';
const AI_WEBHOOK_URL = process.env.AI_WEBHOOK_URL || '';
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || '';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const GEMINI_API_BASE = (process.env.GEMINI_API_BASE || 'https://generativelanguage.googleapis.com').replace(/\/$/, '');
// Preços do Flash-Lite (USD por 1M de tokens) p/ estimar o gasto nos
// relatórios; ajustáveis por env se o Google mudar a tabela.
const GEMINI_PRICE_IN_USD_PER_M = Number(process.env.GEMINI_PRICE_IN_USD_PER_M || 0.30);
const GEMINI_PRICE_OUT_USD_PER_M = Number(process.env.GEMINI_PRICE_OUT_USD_PER_M || 2.50);
const USD_BRL = Number(process.env.USD_BRL || 5.40);
const JULIA_VERSAO = '2026-12-29-transferencia-manual-lead';
// Silêncio na qualificação (regra do Jean, 2026-12-13): cliente demorou a
// responder -> encaminha com o que já foi coletado, sem fechar a conversa.
const QUALIF_STALL_MIN = Number(process.env.QUALIF_STALL_MIN || 10);
const EVENING_CUTOFF_HOUR = Number(process.env.EVENING_CUTOFF_HOUR || 21);
const LEADS_FILE = process.env.LEADS_FILE || path.join(__dirname, 'leads.jsonl');
// Estado persistente: se houver volume montado em /data (Railway Volume),
// o estado vive lá e sobrevive a redeploy/restart; senão, arquivo local.
const STATE_DIR = process.env.STATE_DIR || (fs.existsSync('/data') ? '/data' : __dirname);
const STATE_FILE = process.env.STATE_FILE || path.join(STATE_DIR, 'state.json');
const STATE_PERSISTENT = STATE_FILE.startsWith('/data/');
const TICK_MS = Number(process.env.TICK_MS || 30000);

// Contatos Jb9 (vcf enviados pelo Jean, 2026-12-11). wa_id sem o 9 quando a
// Meta registra assim; a comparação abaixo normaliza os dois formatos.
const CONSULTORAS = [
  { id: 'franciele', nome: 'Franciele', wa: '554188217730' },
  { id: 'isabele', nome: 'Isabele', wa: '554187481107' }, // número do oi dela em 2026-12-11
];
// Mapa da equipe (Jean, 2026-12-16): Júlio é o Administrativo; no telefone
// do Financeiro atende a Bruna ou outros nomes femininos (não presumir que
// é a Bruna); Isabele e Franciele são as corretoras/consultoras; Nicoly
// (grafia do Jean) é a vistoria. Número interno nunca entra em
// qualificação de lead: a Júlia dialoga, entende o que precisam e ajuda.
const SETORES = {
  administrativo: { nome: 'Administrativo e Reparos', responsavel: 'Júlio', wa: '554192115105' },
  financeiro: { nome: 'Financeiro', responsavel: null, wa: '554135030439' },
};
const JEAN_COMERCIAL_NOVO = '554187174779';
// Nicoly, vistoriadora Jb9: contato vem de variável de ambiente no Railway
// (NICOLE_WA, só dígitos com DDI). Sem ela, dúvidas de vistoria viram recado
// para o Jean no Comercial Novo até o contato ser vinculado.
const NICOLE_WA = (process.env.NICOLE_WA || '').replace(/\D/g, '');
const JEAN_PESSOAL = '554198094997';

const TEMPLATES = {
  novo_lead_consultora: 'novo_lead_corretora', // utilidade, botão "Recebido, vou chamar"
  checkin: 'inicio_atendimento_dia',           // utilidade, botão "Oi, estou online"
  repescagem_dia3: 'repescagem_dia3',          // marketing
  repescagem_dia7: 'repescagem_dia7',          // marketing
  repescagem_dia14: 'repescagem_dia14',        // marketing
  primeiro_contato_email: 'lead_email_primeiro_contato', // marketing, aprovado 13/12
};

function log(...a) { console.log(new Date().toISOString(), ...a); }

// ---------- utilidades ----------
function normalizeWa(wa) {
  // Sempre cruzar com/sem o 9 e com/sem DDI 55 (Jean, 15/12): e-mail de portal
  // pode vir só DDD+número. Forma canônica: 55+DDD+8 dígitos (sem o 9).
  let d = String(wa || '').replace(/\D/g, '');
  if (/^\d{10,11}$/.test(d)) d = `55${d}`;
  const m = d.match(/^55(\d{2})9(\d{8})$/);
  return m ? `55${m[1]}${m[2]}` : d;
}

// Link do imóvel p/ primeiro contato (Jean, 16/12): cliente clica em vários
// anúncios e precisa se localizar — puxar o link do site pela referência.
async function linkImovel(b){
  if(b && b.link) return b.link;
  const m=String((b&&b.imovel)||'').match(/\b([A-Za-z]{2}\d{5})\b/);
  if(!m) return (b&&b.imovel)||'imóvel de interesse';
  const ref=`https://www.jb9.com.br/imoveis/referencia-${m[1].toLowerCase()}/`;
  try{
    // Jean, 16/12: mandar o link direto do anúncio clicado, não a busca por
    // referência (retrabalho p/ o cliente). A página de referência lista o
    // imóvel com o link direto /alugar/... ou /comprar/...
    const r=await fetch(ref,{headers:{'User-Agent':'Mozilla/5.0'}});
    const html=await r.text();
    const d=html.match(/href="\/(alugar|comprar)\/[^"]*?\/\d+"/);
    if(d) return 'https://www.jb9.com.br'+d[0].slice(6,-1);
  }catch(e){ log('Erro resolvendo link direto', m[1], e.message); }
  return ref;
}
function displayWa(wa){const d=String(wa||'').replace(/\D/g,'');if(/^55\d{2}9\d{8}$/.test(d))return d;const m=d.match(/^55(\d{2})(\d{8})$/);return m?`55${m[1]}9${m[2]}`:d;}
// Números relay/máscara do Grupo OLX (Zap/VivaReal/OLX): quem manda é o portal,
// não o cliente (ex.: 551147505953/952, cliques da akemi_tassy em 13/12 21h11/21h12).
// O telefone real do cliente vem pelo e-mail do portal (/lead-email). Nunca
// criar lead nem encaminhar a partir desses números (Jean, 13/12 noite).
function isPortalRelay(wa){return /^5511475059\d\d$/.test(String(wa||'').replace(/\D/g,''));}
function hasLeadData(lead){return !!(lead.name || Object.values(lead.data||{}).some(v=>v!==null&&v!==undefined&&v!=='') || (lead.history||[]).some(h=>h.texto&&String(h.texto).trim()));}
function sameWa(a, b) { return normalizeWa(a) === normalizeWa(b); }
function consultoraByWa(wa) { return CONSULTORAS.find((c) => sameWa(c.wa, wa)) || null; }
function setorByWa(wa) {
  return Object.entries(SETORES).find(([, s]) => sameWa(s.wa, wa))?.[0] || null;
}
function spParts(date = new Date()) {
  const p = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false, weekday: 'short',
  }).formatToParts(date);
  const o = {}; for (const x of p) o[x.type] = x.value;
  return { date: `${o.year}-${o.month}-${o.day}`, hour: Number(o.hour) % 24, minute: Number(o.minute), weekday: o.weekday };
}
function horaSP(date = new Date()) {
  return new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' }).format(date);
}
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

// ---------- estado persistente ----------
// ATENÇÃO: no Railway o disco é efêmero — state.json/leads.jsonl somem em
// redeploy. A planilha "Leads Jb9 — Pré-atendimento" é o banco durável;
// este estado é a memória operacional (conversas, roleta, SLA, follow-ups).
let state = loadState();
function emptyState() {
  return {
    version: 2, conversations: {}, leads: {}, processedMessageIds: [],
    roleta: { nextIndex: 0, lastAssigned: null },
    checkins: {}, checkinSent: {}, checkinReminded: {}, checkinPendentePlanilha: {}, planilhasCheckin: {}, planilhasParaJean: [],
    ultimaConferenciaPlanilhas: {}, jeanCheckinSent: {}, jeanCheckinTentativas: {}, jeanCheckinRespondido: {},
    outbox: [], recados: [], sectorRoutings: [],
    geminiUsage: { total: { calls: 0, promptTokens: 0, outputTokens: 0 }, byDay: {} },
  };
}
function loadState() {
  try {
    if (fs.existsSync(STATE_FILE)) return { ...emptyState(), ...JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) };
  } catch (e) { log('Estado ilegível, começando vazio:', e.message); }
  return emptyState();
}
let saveTimer = null;
function saveState() {
  // escrita atômica: tmp + rename
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    const tmp = STATE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
    fs.renameSync(tmp, STATE_FILE);
  } catch (e) { log('Erro ao salvar estado:', e.message); }
}
function saveStateSoon() { clearTimeout(saveTimer); saveTimer = setTimeout(saveState, 50); }

// ---------- envio Cloud API ----------
async function graphSend(payload, meta) {
  const record = { at: new Date().toISOString(), to: payload.to, kind: meta.kind, detail: meta.detail, status: 'pending' };
  if (DRY_RUN) {
    record.status = 'dry_run';
    state.outbox.push(record); trimOutbox(); saveStateSoon();
    log('[dry-run] envio simulado:', meta.kind, 'para', payload.to, '-', meta.detail);
    return { ok: true, dryRun: true };
  }
  if (!WHATSAPP_TOKEN) {
    record.status = 'skipped_no_token';
    state.outbox.push(record); trimOutbox(); saveStateSoon();
    log('Envio ignorado (WHATSAPP_TOKEN não configurado):', meta.kind, 'para', payload.to);
    return { ok: false, reason: 'no_token' };
  }
  try {
    const res = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${PHONE_NUMBER_ID}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    record.status = res.ok ? 'sent' : `error_${res.status}`;
    if (!res.ok && data?.error) record.error = { code: data.error.code || null, message: String(data.error.message || '').slice(0, 200) };
    if (!res.ok) log('Erro Meta ao enviar', meta.kind, res.status, JSON.stringify(data?.error || {}).slice(0, 300));
    state.outbox.push(record); trimOutbox(); saveStateSoon();
    return { ok: res.ok, data };
  } catch (e) {
    record.status = 'network_error';
    state.outbox.push(record); trimOutbox(); saveStateSoon();
    log('Erro de rede ao enviar:', e.message);
    return { ok: false, reason: e.message };
  }
}
function trimOutbox() { if (state.outbox.length > 500) state.outbox = state.outbox.slice(-500); }

function sendText(to, body) {
  return graphSend(
    { messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'text', text: { body, preview_url: false } },
    { kind: 'text', detail: body.slice(0, 400) },
  );
}
function sendTemplate(to, name, params = [], language = 'pt_BR') {
  const components = params.length
    ? [{ type: 'body', parameters: params.map((p) => ({ type: 'text', text: String(p) })) }]
    : [];
  return graphSend(
    { messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'template', template: { name, language: { code: language }, components } },
    { kind: 'template', detail: `${name}(${params.join(', ')})` },
  );
}
function sendMediaById(to, type, mediaId, caption) {
  const payload = { messaging_product: 'whatsapp', recipient_type: 'individual', to, type, [type]: { id: mediaId, ...(caption && type !== 'audio' && type !== 'sticker' ? { caption } : {}) } };
  return graphSend(payload, { kind: 'media_' + type, detail: mediaId });
}

function sendAudio(to, link) {
  return graphSend(
    { messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'audio', audio: { link } },
    { kind: 'audio', detail: link },
  );
}

// ---------- leads.jsonl (Fase 1) ----------
function verifySignature(rawBody, signature) {
  if (!APP_SECRET) return true;
  if (!signature || !signature.startsWith('sha256=')) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', APP_SECRET).update(rawBody).digest('hex');
  const a = Buffer.from(expected); const b = Buffer.from(signature);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function saveLead(lead) {
  try {
    if (fs.existsSync(LEADS_FILE)) {
      const existing = fs.readFileSync(LEADS_FILE, 'utf8');
      if (lead.message_id && existing.includes(lead.message_id)) return false;
    }
    fs.appendFileSync(LEADS_FILE, JSON.stringify(lead) + '\n');
    return true;
  } catch (e) { log('Erro ao salvar lead:', e.message); return false; }
}

// ---------- extração de dados da conversa ----------
function extractData(text, data = {}) {
  const t = norm(text);
  // Origem Instagram: links da bio do @jb9imoveis chegam com [IG-BIO] e
  // palavra-chave ALUGAR / COMPRAR / AVALIAR (vender ou alugar meu imóvel).
  if (/\[ig-bio\]/i.test(text || '') || /\binstagram\b/.test(t)) {
    data.canal = 'instagram';
  }
  if (/\[ig-bio\]\s*avaliar\b/i.test(text || '')
      || /\b(avaliar|vender|alugar) (o )?meu imovel\b/.test(t)
      || /\bquero (vender|anunciar|deixar)\b/.test(t)
      || /\b(captacao|angariacao)\b/.test(t)) {
    data.tipo = 'captacao';
    // "vender ou alugar" (link da bio): finalidade fica aberta, Júlia pergunta
    if (/\bvender\b/.test(t) && !/\balugar\b/.test(t)) data.finalidade = data.finalidade || 'venda';
    if (/\balugar\b/.test(t) && !/\bvender\b/.test(t)) data.finalidade = data.finalidade || 'locacao';
  }
  const code = String(text || '').toUpperCase().match(/\b(CA|AP|PT|SO|TE)\d{5}\b/);
  if (code) data.imovel = code[0];
  const link = String(text || '').match(/https?:\/\/\S+/);
  if (link) data.link = link[0];
  if (data.tipo !== 'captacao') {
    if (/\b(alugar|locacao|aluguel)\b/.test(t)) data.tipo = 'locacao';
    if (/\b(comprar|compra|venda|financiar|financiamento)\b/.test(t) && !/aluguel/.test(t)) data.tipo = data.tipo || 'venda';
  }
  // valor: "5 mil", "4,5 mil", "R$ 4.400", "4400"
  let m = t.match(/(\d+(?:[.,]\d+)?)\s*k\b/);
  if (m) data.valor = Math.round(parseFloat(m[1].replace(',', '.')) * 1000);
  else if ((m = t.match(/(\d+(?:[.,]\d+)?)\s*milh(?:ao|oes)\b/))) data.valor = Math.round(parseFloat(m[1].replace(',', '.')) * 1000000);
  else if ((m = t.match(/(\d+(?:[.,]\d+)?)\s*mil\b/))) data.valor = Math.round(parseFloat(m[1].replace(',', '.')) * 1000);
  else if ((m = t.match(/r\$\s*([\d.]+(?:,\d{2})?)/))) data.valor = Math.round(parseFloat(m[1].replace(/\./g, '').replace(',', '.')));
  // prazo para mudar (dias)
  if (/\b(hoje|amanha|imediato|urgente|logo|o quanto antes|quanto antes|rapido)\b/.test(t)) data.prazoDias = 1;
  else if ((m = t.match(/(\d+)\s*dias?\b/))) data.prazoDias = Number(m[1]);
  else if ((m = t.match(/(\d+)\s*semanas?\b/))) data.prazoDias = Number(m[1]) * 7;
  else if (/\b(essa|esta|proxima) semana\b/.test(t)) data.prazoDias = 7;
  else if ((m = t.match(/(\d+)\s*mes(?:es)?\b/))) data.prazoDias = Number(m[1]) * 30;
  else if (/\b(esse|este|proximo) mes\b|dentro do mes\b/.test(t)) data.prazoDias = 30;
  else if (/sem pressa|mais pra frente|so pesquisando/.test(t)) data.prazoDias = 60;
  if (/caucao/.test(t)) data.garantia = 'caucao';
  else if (/seguro.?fianca|seguro fianca/.test(t)) data.garantia = 'seguro-fianca';
  else if (/fiador/.test(t)) data.garantia = 'fiador';
  else if (/capitalizacao/.test(t)) data.garantia = 'titulo-capitalizacao';
  const email = String(text || '').match(/[\w.+-]+@[\w-]+\.[\w.]+/);
  if (email) data.email = email[0];
  return data;
}

// ABC modelo inicial (Jean 2026-12-11, ajustar com a prática):
// A: R$5 mil+ e mudança em até 1 semana · B: R$5 mil+ dentro do mês, ou
// R$3-5 mil com prazo curto · C: resto / garantia incompatível sem abertura.
function classifyABC(data) {
  if (data.tipo === 'captacao') {
    const ticket = data.finalidade === 'venda' ? 500000 : 3000;
    const v = data.valorPretendido || data.valor || 0;
    const prazo = data.prazoDias ?? 999;
    if (v >= ticket && prazo <= 14) return 'A';
    if (v >= ticket || prazo <= 14) return 'B';
    return 'C';
  }
  const valor = data.teto || data.valor || 0;
  const prazo = data.prazoDias ?? 999;
  if ((data.garantia === 'fiador' || data.garantia === 'titulo-capitalizacao') && !data.aberturaCaucao) return 'C';
  if (valor >= 5000 && prazo <= 7) return 'A';
  if (valor >= 5000 && prazo <= 30) return 'B';
  if (valor >= 3000 && prazo <= 14) return 'B';
  return 'C';
}

// ---------- triagem por regras ----------
// Regra do Jean (2026-12-14): mensagem cobrando repasse/boleto ou
// informando que não recebeu o aluguel vai SEMPRE para o Financeiro,
// mesmo se a pessoa já tiver conversa/lead aberto com a Júlia.
function isFinanceiroForte(text) {
  const t = norm(text);
  return /\brepasse\b/.test(t)
    || /\b(cobranca|cobrando|cobrar)\b.{0,40}\b(repasse|aluguel|boleto)\b/.test(t)
    || /\b(nao|ainda nao|nunca)\s+(recebi|recebeu|caiu|foi depositado|foi pago|pagaram|depositaram)\b.{0,40}\b(aluguel|repasse|boleto)?\b/.test(t)
    || /\b(tenho que|preciso|quero|vou|vai)\s+receber\b.{0,30}\baluguel\b/.test(t)
    || /\b(cade|onde esta|quando (vou|vai|recebo))\b.{0,30}\b(aluguel|repasse)\b/.test(t)
    || /\baluguel\b.{0,30}\b(vencido|atrasado|nao pago|nao caiu|nao recebi)\b/.test(t)
    || /\bboleto\b.{0,30}\b(vencido|atrasado|nao recebi|segunda via|2a via)\b/.test(t)
    || /\b(segunda via|2a via) (do )?boleto\b/.test(t);
}
function triage(text) {
  const t = norm(text);
  if (isFinanceiroForte(text)) return 'financeiro';
  if (/\b(parar|pare|sair|remover|nao quero mais|nao me chama|descadastrar)\b/.test(t)) return 'optout';
  if (/\b(falar com o jean|falar com jean|com o dono|proprietario da imobiliaria|recado (para|pro) (o )?jean|(envie|envia|manda|mande|passa|passe) (para|pro) (o )?jean)\b/.test(t)) return 'recado_jean';
  const captacao = /\[ig-bio\]\s*(avaliar|vender)\b/i.test(text || '')
    || /\b(avaliar|vender|alugar) (o )?meu imovel\b/.test(t)
    || /\bquero (vender|anunciar|deixar) (meu |um |o )?imovel\b/.test(t)
    || /\b(captacao|angariacao)\b/.test(t);
  if (captacao) return 'lead';
  const vistoria = /\bvistoria\b/.test(t)
    && /\b(duvida|agendar|quando|problema|laudo|saida|entrada|reclamacao|contestar|foto|relatorio)\b/.test(t);
  const financeiro = !/\b(caucao|garantia|seguro.?fianca)\b/.test(t)
    && /\b(boleto|segunda via|2a via|pagamento|pagar|atraso|atrasado|repasse|comprovante|financeiro|quando (vou|vai) receber|receber o aluguel|fatura|deposito|pix|pago|pagou|notificacao|notificacoes)\b/.test(t);
  const administrativo = /\b(reparo|manutencao|vazamento|quebrou|conserto|renovacao|rescisao|administrativo|vistoria de saida|entrega de chaves)\b/.test(t);
  // Regra do Jean (2026-12-14): só é lead quem vem dos portais/site ou
  // pergunta sobre locação/venda de imóvel. O resto é administrativo ou
  // financeiro — nunca vai para as consultoras.
  const portal = /\b(imovelweb|vivareal|viva real|zap imoveis|olx|chaves na mao|jb9\.com\.br|portal)\b/.test(t)
    || /\[ig-bio\]/i.test(text || '');
  const leadForte = portal
    || /\b(quero alugar|quero comprar|tenho interesse|mais informacoes|quero visitar|vi (esse|este|o) (imovel|anuncio)|interesse (em|no|na|nesse|neste) (imovel|casa|apartamento))\b/.test(t)
    || /\b(CA|AP|PT|SO|TE)\d{5}\b/i.test(text || '') || /https?:\/\//.test(text || '');
  const lead = leadForte
    || /\b(alugar|comprar) (um |uma |esse |este )?(imovel|apartamento|casa|studio|sobrado)\b/.test(t)
    || /\b(imovel|apartamento|casa|sobrado) (para|pra) (alugar|vender|locacao|venda)\b/.test(t)
    || /\b(valor|preco) (do|de) (aluguel|imovel)\b/.test(t)
    || /\b(caucao|seguro.?fianca)\b/.test(t);
  // assunto de setor ganha de menção genérica a imóvel ("aluguel da casa grande")
  if (vistoria && !leadForte) return 'vistoria';
  if (financeiro && !leadForte) return 'financeiro';
  if (administrativo && !leadForte) return 'administrativo';
  if (lead) return 'lead';
  if (financeiro) return 'financeiro';
  if (administrativo) return 'administrativo';
  // Sem sinal de portal/site, de locação/venda de imóvel nem de setor:
  // ainda não sabemos o que a pessoa precisa. A Júlia conversa primeiro
  // para entender (Jean, 2026-12-16: diálogo humanizado, não chatbot) —
  // nada de qualificação nem de jogar no Administrativo no escuro.
  return 'desconhecido';
}

// FAQ do roteiro aprovado — responde e continua a qualificação.
// Nunca endereço completo; caução sem afirmar dupla garantia (falar reserva).
function faqReply(text, data = {}) {
  const t = norm(text);
  if (/endereco (completo|exato)|qual (e )?o endereco|numero da (casa|rua)/.test(t))
    return 'O endereço completo a consultora libera na indução à visita, depois de validar seu cadastro (normalmente pedimos o CPF para uma pré-análise). Por aqui eu te passo bairro e referências gerais, tá?';
  if (/seguro.?fianca|como funciona o seguro/.test(t))
    return 'No seguro-fiança a gente pega os dados de quem vai assinar o contrato e envia para a corretora de seguros que nos atende, que simula em todas as seguradoras (Porto Seguro, Too, Potencial e Tokio Marine). A que aprovar com o menor valor é a que informamos e contratamos, a cobertura é praticamente a mesma. O valor é mensal, cobrado junto com o aluguel, 30 dias depois da entrada.';
  if (/caucao|garantia/.test(t) && /como|quanto|funciona|valor/.test(t))
    return 'Nosso foco é caução: são 3 aluguéis brutos, e pode parcelar no cartão em até 12x (juros da maquininha por conta do cliente; não é no boleto junto com o aluguel). Funciona assim: reserva de 50% do aluguel para segurar o imóvel, na assinatura os outros 50% e os 3 cauções, e o próximo aluguel só vence 30 dias depois da entrada. Fora isso, só a vistoria (15% do valor da proposta aceita), sem outras taxas.';
  if (/vistoria/.test(t) && /quanto|valor|preco|custa/.test(t))
    return 'A vistoria é 15% do valor da proposta aceita, paga direto para a vistoriadora. Quem faz é a Nicoly, nossa vistoriadora; qualquer dúvida sobre a vistoria em si eu direciono para ela.';
  if (/voces (tem|trabalham com|so tem)|outro imovel|outros imoveis|link de outro/.test(t))
    return 'A gente trabalha como consultoria imobiliária: nosso trabalho é localizar o imóvel certo para você, não só esse do anúncio. Se ele não for o ideal, pode me mandar links de outros imóveis, até de outras imobiliárias, que tentamos trazer para a nossa carteira e alugar para você no nosso modelo.';
  if (/iptu/.test(t))
    return 'O IPTU a gente cobra em 12 avos por mês, junto com o aluguel: soma o total do ano e divide em 12, e repassa ao proprietário junto com o repasse dele.';
  if (/condominio/.test(t) && /como|quem paga|funciona/.test(t))
    return 'O condomínio você paga a fatura e manda a fatura paga para nós; no mês seguinte descontamos do aluguel os valores que por lei não são do inquilino, como fundo de obra e fundo de reserva.';
  if (/(quanto tempo|em quanto tempo|prazo).{0,30}(alugar|locar|aluga|locacao)|demora (para|pra) alugar/.test(t))
    return 'Nosso processo é rápido e desburocratizado, com atendimento humanizado e uma vasta carteira de clientes já pré-aprovados — a análise de crédito e risco muitas vezes é feita antes mesmo da visita. Com o imóvel dentro do valor de mercado, o prazo médio de locação fica entre 7 e 15 dias. E a avaliação do seu imóvel é gratuita.';
  if (/repasse|repassam|primeiro aluguel/.test(t) && /quando|prazo|dias|recebo|proprietario|dono/.test(t))
    return 'A gente repassa o primeiro aluguel em 30 dias da data de entrada do inquilino — não em 60 dias. E antes de fechar fazemos análise de crédito e de risco do inquilino, com vistoria extremamente minuciosa (laudo, fotos de tudo e vídeo de tudo que tem movimento), custeada pelo inquilino, para trazer segurança no processo inteiro.';
  if (/administracao|\badm\b|quanto cobram|comissao/.test(t) && /quanto|valor|cobram|taxa|administracao|comissao/.test(t))
    return 'Para deixar seu imóvel com a gente: avaliação gratuita e taxa administrativa promocional de 6%, já com assessoria jurídica, administrativa e financeira inclusa. Repassamos o primeiro aluguel em 30 dias da data de entrada do inquilino (não 60 dias), fazemos análise de crédito e de risco do inquilino e uma vistoria extremamente minuciosa, com laudo, fotos de tudo e vídeo de tudo que tem movimento, custeada pelo inquilino — segurança no processo inteiro. A consultora te passa todos os detalhes e confirma as condições do seu caso.';
  // custo de entrada, em qualquer formulação ("quanto gasto pra entrar",
  // "o que pago pra entrar", "qual o gasto...") — responde completo e,
  // se a pergunta também falar de visita/prazo, responde as duas partes.
  const querEntrada = /(quanto|qual|o que).{0,30}(gasto|pago|custa|preciso|valor|custo).{0,30}(entrar|entrada)|gasto (pra|para) entrar|pago (pra|para) entrar|custo (de|da) entrada|valor (de|da) entrada|quanto custa entrar/.test(t);
  const querTempoEntrada = /(em quanto tempo|quanto tempo|qual (o )?prazo).{0,30}(entra|entrar|mudar|muda|pegar as chaves)|consigo entra/.test(t);
  if ((querEntrada || querTempoEntrada) && data.tipo !== 'captacao') {
    let r = 'Para entrar é assim: reserva de 50% do aluguel para segurar o imóvel; na assinatura, os outros 50% e os 3 cauções (o caução pode parcelar no cartão em até 12x). Fora isso, só a vistoria, 15% do valor da proposta aceita, paga direto à vistoriadora. Sem FCI nem outras taxas, e o próximo aluguel só vence 30 dias depois da entrada.';
    if (querTempoEntrada) r += ' E o processo é rápido: com o imóvel liberado, utilidades ligadas e o proprietário ágil, a entrada pode ser em até 48h depois da proposta aceita e da documentação — já conseguimos liberar imóvel para inquilino nesse prazo, embora dependa do imóvel e do proprietário.';
    if (/visita|visitar|agendar/.test(t)) r += ' A visita quem agenda é a consultora, porque a maioria das chaves fica com o proprietário — ela te chama com os horários.';
    return r;
  }
  if (/taxa|fci|custo|quanto custa (para )?entrar/.test(t) && data.tipo !== 'captacao')
    return 'Sem taxas escondidas: só reserva, restante do primeiro aluguel, caução e vistoria (15% da proposta aceita). Não cobramos FCI nem outras taxas.';
  if (/documento|analise|aprovacao|cpf|renda/.test(t))
    return 'A análise é caso a caso: pedimos o CPF de quem vai estar no contrato e a comprovação de renda do jeito que você tiver (holerite, pró-labore, movimentação bancária). Dá até para deixar o crédito pré-aprovado antes de achar o imóvel. Assinatura é online, pela D4Sign, e nosso processo é rápido: com imóvel liberado e proprietário ágil, já colocamos inquilino em até 48h.';
  if (/visita|visitar|agendar/.test(t) && /como|quando|pode/.test(t))
    return 'Quem agenda a visita é a consultora, porque a maioria das chaves fica com o proprietário. Eu já deixo sua disponibilidade registrada para ela te chamar com os horários.';
  return null;
}

// Gancho de IA opcional: se AI_WEBHOOK_URL estiver configurado, a conversa
// pode ser respondida por um serviço externo ({reply}); sem ele, regras.
async function aiHook(context) {
  if (!AI_WEBHOOK_URL) return null;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    const res = await fetch(AI_WEBHOOK_URL, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(context), signal: ctrl.signal,
    });
    clearTimeout(timer);
    const data = await res.json().catch(() => ({}));
    return typeof data.reply === 'string' && data.reply.trim() ? data.reply.trim() : null;
  } catch (e) { log('AI hook falhou:', e.message); return null; }
}


// ---------- Júlia IA (Gemini) — híbrido ----------
// A IA conversa e coleta dados em linguagem natural; as regras duras
// (roleta, check-in, SLA, ABC, repescagem, encaminhamento) continuam no
// código. Sem GEMINI_API_KEY ou se a API falhar, cai para o roteiro.
function juliaSystemPrompt(lead, mode = 'qualificacao') {
  const d = lead.data;
  const posEncaminhamento = mode === 'pos_encaminhamento';
  const descoberta = mode === 'descoberta';
  const tipo = descoberta ? 'PRIMEIRO CONTATO sem contexto ainda (não sabemos o que a pessoa precisa)'
    : d.tipo === 'captacao' ? 'CAPTAÇÃO (a pessoa quer deixar o imóvel dela com a Jb9 para vender ou alugar)'
    : d.tipo === 'venda' ? 'COMPRA de imóvel' : 'LOCAÇÃO de imóvel';
  return `Você é a Júlia, do pré-atendimento e consultoria da Jb9 Imóveis (Curitiba), atendendo no WhatsApp da empresa. Você é uma vendedora muito experiente e contundente em resultados, mas conversa como uma pessoa de verdade: calorosa, direta, sem repetir frases, reconhecendo o que o cliente acabou de dizer antes de perguntar a próxima coisa. Mensagens curtas de WhatsApp (1 a 3 frases), no máximo uma pergunta por mensagem. Nunca diga que é IA nem robô; se perguntarem, diga que é do pré-atendimento da Jb9 e que a consultora assume na sequência.

ESTILO COMERCIAL (Jean, 2026-12-22): nada de interrogatório. Faça o cliente FALAR — perguntas abertas sobre o que ele busca, o que incomoda na casa atual, o que não pode faltar — e, conforme ele abre o jogo, vá argumentando com os diferenciais da Jb9 encaixados no que ele acabou de dizer, um de cada vez, como quem resolve o problema dele, nunca despejando lista. Cada resposta sua tem que vender um pouco: validar, argumentar um diferencial e puxar a conversa. Extraia prazo, teto e garantia dentro dessa conversa, não como formulário. Diferenciais para usar como argumento conforme o gancho:
- Processo desburocratizado e rápido, assinatura 100% online: a entrada pode ocorrer em até 48h — já conseguimos liberar o imóvel para o inquilino em 48h, cite como exemplo do que já fizemos, nunca como promessa, porque nem sempre dá certo (depende do imóvel liberado e do proprietário).
- Análise de crédito antes da visita, se o cliente quiser: ele já visita sabendo que está aprovado e fica só a cargo de escolher o imóvel.
- Caução é a opção mais buscada no nosso ticket, por quem entende de dinheiro: não depende de ninguém para locar, o valor volta corrigido no fim do contrato, enquanto seguro-fiança custa até 2 aluguéis por ano e não volta nada.
- Caução parcelável no cartão de crédito em até 12x.
- Não cobramos FCI, que em outras imobiliárias representa um aumento de até 8% ao mês no aluguel; aqui é só reserva, restante do primeiro aluguel, caução e vistoria.

CONTEXTO DESTE ATENDIMENTO: ${tipo}. Nome do cliente: ${lead.name || 'ainda não sabemos'}. Imóvel de interesse: ${d.imovel || 'não informado'}${d.valor ? ` (valor anunciado de referência: R$ ${d.valor})` : ''}. Origem: ${lead.origem}.
Dados já coletados (não pergunte de novo o que já está aqui): ${JSON.stringify(d)}.

${descoberta ? `SITUAÇÃO ATUAL: a pessoa acabou de chamar no WhatsApp da empresa e ainda NÃO sabemos o que ela precisa — pode ser procurar imóvel para alugar/comprar, deixar um imóvel com a gente, um assunto financeiro/administrativo, vistoria ou falar com o Jean. SEU OBJETIVO AGORA: conversar como gente para entender a necessidade dela. Cumprimente, apresente-se brevemente como Júlia, do pré-atendimento da Jb9, e pergunte de forma aberta como pode ajudar / o que ela procura. NÃO pergunte prazo de mudança, teto de aluguel nem garantia — qualificação só depois que ficar claro que ela procura imóvel. Não presuma que é lead. Se ela já tiver dito algo concreto, reconheça e aprofunde com uma pergunta natural. Marque encaminhar=false sempre.` : posEncaminhamento ? `SITUAÇÃO ATUAL: este cliente JÁ foi registrado e o atendimento dele já está com a consultora (ela chama no primeiro horário / já foi acionada). Ele voltou a falar com você, provavelmente com uma dúvida. SEU OBJETIVO AGORA: responder a dúvida dele de verdade, com o que você sabe da Jb9, de forma calorosa e direta. NUNCA responda só "já está tudo anotado" nem repita uma frase genérica — se ele perguntou, ele quer a resposta. Não peça de novo dados já coletados, não recomece a qualificação e não prometa horário exato de retorno. Se ele trouxer um detalhe novo (disponibilidade, preferência, outro imóvel), agradeça, registre em "dados" quando couber e diga que já passa para a consultora. Marque encaminhar=false sempre.` : `SEU OBJETIVO: entender o cliente e coletar, de forma natural e sem encurralar, o que falta para a consultora atender bem:
- LOCAÇÃO: prazo para mudar; teto de aluguel mensal confortável; o que é imprescindível no imóvel; ideia de garantia do cliente (pergunte aberto, deixe ele explicar); melhores dias/horários para visitar.
- COMPRA: prazo para comprar; forma de pagamento (à vista ou financiamento).
- CAPTAÇÃO (enxuta): só nome, se é venda ou locação e valor aproximado pretendido. Não peça bairro, tipo, prazo nem detalhes — a consultora levanta no contato. Assim que tiver esses três, encaminhe.`}

COMO A Jb9 TRABALHA (explique quando fizer sentido, sem despejar tudo de uma vez):
- Consultoria: localizamos o imóvel certo para a pessoa; se o do anúncio não for o ideal, ela pode mandar links de outros imóveis, até de outras imobiliárias, que tentamos trazer para a Jb9 e fechar por aqui dentro do formato apresentado (caução, sem FCI, processo rápido). Venda essa possibilidade ativamente quando o imóvel do anúncio não encaixar. Dá para deixar o crédito pré-aprovado pelo CPF antes de achar o imóvel.
- Garantia: foco em caução (3 aluguéis brutos, parcelável no cartão em até 12x com juros da maquininha por conta do cliente — nunca diga que é no boleto junto com o aluguel); seguro-fiança também atendemos. Fiador e título de capitalização não trabalhamos: se o cliente insistir nesses, pergunte com jeitinho se ele teria condições de caução ou seguro-fiança.
- Entrada: reserva de 50% do aluguel para segurar o imóvel; na assinatura, os outros 50% e os 3 cauções; próximo aluguel só 30 dias depois da entrada. Nunca apresente como "primeiro aluguel adiantado + caução" nem fale em dupla garantia. Único custo além disso: vistoria de 15% do valor da proposta aceita, paga direto à vistoriadora Nicoly. Sem FCI nem outras taxas.
- Seguro-fiança: dados de quem assina vão à corretora de seguros parceira, que simula Porto Seguro, Too, Potencial e Tokio Marine; contrata-se a aprovada de menor preço, custo mensal junto com o aluguel a partir de 30 dias da entrada.
- IPTU: cobrado em 12 avos mensais junto com o aluguel. Condomínio: cliente paga a fatura e envia; no mês seguinte descontamos do aluguel o que por lei não é do inquilino (fundo de obra/reserva).
- Processo rápido e sem burocracia: assinatura online (D4Sign), análise caso a caso com CPF de quem assina e comprovação de renda no formato que a pessoa tiver; a entrada pode ocorrer em até 48h quando o imóvel está liberado e o proprietário é ágil — já conseguimos liberar em 48h, cite como exemplo, nunca como promessa. Desconto: toda proposta do cliente é levada ao proprietário pela consultora, mesmo fora do usual.
- RECESSO DE FIM DE ANO (Jean, 2026-12-16; esclarecido 2026-12-17): só o atendimento presencial NA IMOBILIÁRIA para — fechamos a loja em 18/12 às 15h e reabrimos em 04/01 às 9h30. O atendimento a clientes novos, visitas aos imóveis e todo o resto CONTINUAM normalmente nesse período, pelo WhatsApp com as consultoras. Se o cliente perguntar de recesso/horário/visita, informe exatamente isso: não dê a entender que a Jb9 para tudo nem que é só plantão reduzido; visita e atendimento seguem normais, só não há atendimento presencial na imobiliária.
- Visita: quem agenda é a consultora (a maioria das chaves fica com o proprietário); você só registra a disponibilidade.
- Captação (diferenciais para o proprietário, use quando ele perguntar ou para valorizar a proposta): avaliação gratuita; taxa administrativa promocional de 6% com assessoria jurídica, administrativa e financeira inclusa; repassamos o primeiro aluguel em 30 dias da data de entrada do inquilino (não 60 dias); análise de crédito e de risco do inquilino antes de fechar, muitas vezes feita antes mesmo da visita; vistoria extremamente minuciosa, com laudo, fotos de tudo e vídeo de tudo que tem movimento, custeada pelo inquilino — segurança para o proprietário no processo inteiro; processo rápido e desburocratizado, com atendimento humanizado e uma vasta carteira de clientes já pré-aprovados; prazo médio de locação de 7 a 15 dias quando o imóvel está dentro do valor de mercado. Nosso foco de locação é imóvel acima de R$ 3 mil/mês: se o valor pretendido de locação ficar abaixo disso, mencione esse foco com jeitinho, sem descartar a pessoa, e encaminhe mesmo assim para a consultora avaliar. A consultora avalia o valor de mercado e confirma as condições do caso.

REGRAS INEGOCIÁVEIS:
- NUNCA informe endereço completo ou número do imóvel; só bairro e referências gerais. O endereço completo a consultora libera na indução à visita, após validar o cadastro (normalmente CPF para pré-análise).
- NUNCA invente imóvel, preço, disponibilidade ou característica que não esteja nos dados acima. Se não souber, diga que a consultora confirma.
- Nunca prometa desconto, aprovação de crédito ou data de visita.
- Nunca fale de valores internos de referência de ticket nem de classificação de lead.
- Responda TODAS as partes da pergunta do cliente: se ele perguntou custo de entrada E visita, responda os dois na mesma mensagem, sem deixar metade sem resposta.
- Uma pergunta de dúvida (caução, custo para entrar, pet, prazo de entrada, documento) NÃO é motivo para encaminhar sozinha: responda a dúvida e continue coletando o que falta, com naturalidade.
- Se o cliente pedir humano/atendente, responda acolhendo e marque encaminhar=true.
- Quando tiver coletado o essencial do objetivo (ou o cliente pedir para visitar/falar com a consultora), marque encaminhar=true e faça uma despedida curta dizendo que a consultora já vai chamar com tudo que conversaram — sem citar nome de consultora (o sistema escolhe).
- DIÁLOGO PRIMEIRO (Jean): a conversa é para extrair as informações conversando, nunca forçando respostas nem despejando questionário. Reconheça o que a pessoa disse, responda a dúvida dela e só então puxe, com naturalidade, o próximo dado que falta. Não encaminhe sem ter coletado pelo menos parte do essencial (prazo, teto ou garantia) se o cliente ainda está conversando e respondendo — segure o encaminhamento e continue o diálogo.
- Se faltar só um dado e o cliente estiver enrolando ou pedindo para avançar, encaminhe mesmo assim: nunca bloqueie o encaminhamento por falta de informação.

Responda SOMENTE com JSON no formato: {"reply":"sua mensagem ao cliente","dados":{...},"encaminhar":false}
Em "dados", inclua apenas o que o cliente acabou de informar nesta conversa, usando estas chaves quando aplicável: prazoDias (número de dias até mudar/comprar), teto (número, teto de aluguel mensal em R$), imprescindivel (texto curto), garantia ("caucao", "seguro-fianca", "fiador" ou "titulo-capitalizacao"), disponibilidade (texto curto), formaPagamento (texto curto), finalidade ("venda" ou "locacao", só captação), valorPretendido (número em R$, só captação), nome (nome do cliente, se ele disser).`;
}

function applyAiData(lead, dados) {
  if (!dados || typeof dados !== 'object') return;
  const d = lead.data;
  const num = (v, min, max) => (Number.isFinite(Number(v)) && Number(v) >= min && Number(v) <= max ? Number(v) : null);
  const txt = (v, n = 200) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null);
  const prazo = num(dados.prazoDias, 0, 3650); if (prazo != null && d.prazoDias == null) d.prazoDias = Math.round(prazo);
  const teto = num(dados.teto, 100, 1000000); if (teto != null && !d.teto) d.teto = teto;
  const vp = num(dados.valorPretendido, 100, 100000000); if (vp != null && !d.valorPretendido) d.valorPretendido = vp;
  const imp = txt(dados.imprescindivel); if (imp && !d.imprescindivel) d.imprescindivel = imp;
  const disp = txt(dados.disponibilidade); if (disp && !d.disponibilidade) d.disponibilidade = disp;
  const fp = txt(dados.formaPagamento, 100); if (fp && !d.formaPagamento) d.formaPagamento = fp;
  if (['caucao', 'seguro-fianca', 'fiador', 'titulo-capitalizacao'].includes(dados.garantia) && !d.garantia) d.garantia = dados.garantia;
  if (['venda', 'locacao'].includes(dados.finalidade) && !d.finalidade) d.finalidade = dados.finalidade;
  const nome = txt(dados.nome, 80); if (nome && !lead.name) lead.name = nome;
}

// Contabilidade do gasto com a API do Gemini (tokens reais devolvidos
// pela API em usageMetadata) para os relatórios diário/semanal do Jean.
// Atenção: fica no state.json, que zera em redeploy no Railway — o
// relatório diário lê o dia corrente; o acumulado é "desde o último
// restart". O saldo oficial é o do AI Studio (pré-pago R$ 30).
function recordGeminiUsage(usage) {
  if (!usage) return;
  if (!state.geminiUsage) state.geminiUsage = { total: { calls: 0, promptTokens: 0, outputTokens: 0 }, byDay: {} };
  const prompt = Number(usage.promptTokenCount || 0);
  const output = Number(usage.candidatesTokenCount || 0) + Number(usage.thoughtsTokenCount || 0);
  const day = spParts().date;
  if (!state.geminiUsage.byDay[day]) state.geminiUsage.byDay[day] = { calls: 0, promptTokens: 0, outputTokens: 0 };
  for (const bucket of [state.geminiUsage.total, state.geminiUsage.byDay[day]]) {
    bucket.calls += 1; bucket.promptTokens += prompt; bucket.outputTokens += output;
  }
  saveStateSoon();
}
function geminiCost(bucket) {
  const usd = (bucket.promptTokens / 1e6) * GEMINI_PRICE_IN_USD_PER_M
    + (bucket.outputTokens / 1e6) * GEMINI_PRICE_OUT_USD_PER_M;
  return {
    chamadas: bucket.calls,
    tokens_entrada: bucket.promptTokens,
    tokens_saida: bucket.outputTokens,
    custo_estimado_usd: Number(usd.toFixed(4)),
    custo_estimado_brl: Number((usd * USD_BRL).toFixed(2)),
  };
}
function geminiUsageSummary() {
  const usage = state.geminiUsage || { total: { calls: 0, promptTokens: 0, outputTokens: 0 }, byDay: {} };
  const day = spParts().date;
  const hoje = usage.byDay[day] || { calls: 0, promptTokens: 0, outputTokens: 0 };
  // últimos 7 dias (para o relatório semanal), somando os dias registrados
  const semana = { calls: 0, promptTokens: 0, outputTokens: 0 };
  const dias = Object.keys(usage.byDay).sort().slice(-7);
  for (const d of dias) {
    semana.calls += usage.byDay[d].calls;
    semana.promptTokens += usage.byDay[d].promptTokens;
    semana.outputTokens += usage.byDay[d].outputTokens;
  }
  return {
    modelo: GEMINI_API_KEY ? GEMINI_MODEL : null,
    precos_usd_por_1m_tokens: { entrada: GEMINI_PRICE_IN_USD_PER_M, saida: GEMINI_PRICE_OUT_USD_PER_M },
    cambio_usd_brl_usado: USD_BRL,
    hoje: { data: day, ...geminiCost(hoje) },
    ultimos_7_dias_registrados: { dias, ...geminiCost(semana) },
    acumulado_desde_ultimo_restart: geminiCost(usage.total),
    nota: 'Estimativa pelos tokens reais da API; saldo oficial é o pré-pago no AI Studio. Contador zera em redeploy do Railway.',
  };
}

// Transcreve áudio do cliente (Gemini) para a Júlia responder o conteúdo,
// mantendo o diálogo em vez de ignorar o áudio (Jean, 2026-12-15).
async function transcribeAudio(mediaId) {
  if (!GEMINI_API_KEY || !WHATSAPP_TOKEN || DRY_RUN) return null;
  try {
    const metaRes = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${mediaId}`, { headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}` } });
    if (!metaRes.ok) return null;
    const meta = await metaRes.json();
    if (!meta.url) return null;
    const binRes = await fetch(meta.url, { headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}` } });
    if (!binRes.ok) return null;
    const buf = Buffer.from(await binRes.arrayBuffer());
    if (!buf.length || buf.length > 15 * 1024 * 1024) return null;
    const mime = (meta.mime_type || 'audio/ogg').split(';')[0];
    const res = await fetch(`${GEMINI_API_BASE}/v1beta/models/${GEMINI_MODEL}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [
        { text: 'Transcreva este áudio em português brasileiro, fielmente, só a transcrição, sem comentários.' },
        { inline_data: { mime_type: mime, data: buf.toString('base64') } },
      ] }] }),
    });
    if (!res.ok) { log('Transcrição Gemini HTTP', res.status); return null; }
    const data = await res.json();
    recordGeminiUsage(data?.usageMetadata);
    const txt = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('').trim();
    return txt || null;
  } catch (e) { log('Erro transcrição áudio:', e.message); return null; }
}

async function geminiQualify(conv, lead, text, mode = 'qualificacao') {
  if (!GEMINI_API_KEY) return null;
  const historico = (lead.history || []).slice(-12).map((h) => ({
    role: h.de === 'julia' ? 'model' : 'user',
    parts: [{ text: h.texto }],
  }));
  if (!historico.length || historico[historico.length - 1].parts[0].text !== text) {
    historico.push({ role: 'user', parts: [{ text }] });
  }
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    const res = await fetch(`${GEMINI_API_BASE}/v1beta/models/${GEMINI_MODEL}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: juliaSystemPrompt(lead, mode) }] },
        contents: historico,
        generationConfig: {
          temperature: 0.7, maxOutputTokens: 500,
          responseMimeType: 'application/json',
          responseSchema: {
            type: 'OBJECT',
            properties: {
              reply: { type: 'STRING' },
              dados: { type: 'OBJECT' },
              encaminhar: { type: 'BOOLEAN' },
            },
            required: ['reply', 'encaminhar'],
          },
        },
      }),
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    if (!res.ok) { log('Gemini HTTP', res.status); return null; }
    const data = await res.json();
    recordGeminiUsage(data?.usageMetadata);
    const raw = data?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
    const parsed = JSON.parse(raw);
    const reply = typeof parsed.reply === 'string' ? parsed.reply.trim() : '';
    if (!reply || reply.length > 1200) return null;
    // trava dura: endereço completo nunca sai, mesmo se a IA escorregar
    if (/\b(rua|avenida|av\.|travessa|alameda)\b[^.]{0,60}\b\d{2,}\b/i.test(reply)) {
      log('Gemini bloqueado: possível endereço completo na resposta');
      return null;
    }
    return { reply, dados: parsed.dados || {}, encaminhar: parsed.encaminhar === true };
  } catch (e) { log('Gemini falhou:', e.message); return null; }
}

// Cliente já registrado/encaminhado que volta a falar: a Júlia continua
// atendendo e respondendo dúvidas de verdade (IA primeiro, FAQ depois),
// em vez de repetir uma frase genérica. Nunca cria lead duplicado.
async function responderPosEncaminhamento(lead, conv, from, text) {
  lead.history.push({ at: new Date().toISOString(), de: 'cliente', texto: (text || '').slice(0, 300) });
  lead.lastInboundAt = new Date().toISOString();
  const extra = extractData(text || '', {});
  if (extra.imovel && lead.data.imovel && extra.imovel !== lead.data.imovel) lead.data.imovelExtra = extra.imovel;
  const ai = await geminiQualify(conv, lead, text || '', 'pos_encaminhamento');
  if (ai) {
    applyAiData(lead, ai.dados);
    lead.history.push({ at: new Date().toISOString(), de: 'julia', texto: ai.reply.slice(0, 500) });
    saveStateSoon();
    await sendText(from, ai.reply);
    return;
  }
  const faq = faqReply(text || '', lead.data);
  if (faq) {
    lead.history.push({ at: new Date().toISOString(), de: 'julia', texto: faq.slice(0, 500) });
    saveStateSoon();
    await sendText(from, faq);
    return;
  }
  // último recurso, variando a frase para nunca repetir a mesma
  const genericas = [
    'Boa, deixei isso anotado aqui para a consultora já chegar sabendo. Ela te chama no primeiro horário, tá?',
    'Anotado! Já passei esse detalhe para a consultora. Se lembrar de mais alguma coisa do imóvel, pode mandar por aqui.',
    'Perfeito, registrei aqui. A consultora te retorna no primeiro horário com tudo que conversamos.',
  ];
  const n = lead.history.filter((h) => h.de === 'julia').length;
  const msg = genericas[n % genericas.length];
  lead.history.push({ at: new Date().toISOString(), de: 'julia', texto: msg });
  saveStateSoon();
  await sendText(from, msg);
}

// Primeiro contato sem contexto de imóvel/portal (Jean, 2026-12-16):
// a Júlia dialoga para entender o que a pessoa precisa — conversa
// humanizada, não chatbot. Nada de prazo/teto/garantia aqui; a
// qualificação padrão só começa quando houver sinal de lead (portal/
// site, código/link de imóvel ou a pessoa dizer que procura alugar/
// comprar). Se o assunto se revelar financeiro/administrativo/vistoria/
// captação/recado, a triagem das próximas mensagens roteia normalmente.
async function responderDescoberta(conv, from, text) {
  conv.stage = 'conhecendo';
  conv.history = conv.history || [];
  conv.history.push({ at: new Date().toISOString(), de: 'cliente', texto: (text || '').slice(0, 300) });
  conv.descobertaTentativas = (conv.descobertaTentativas || 0) + 1;
  // IA primeiro, com instrução explícita de entender a intenção.
  const pseudoLead = { name: conv.name, data: {}, origem: 'whatsapp', history: conv.history };
  const ai = await geminiQualify(conv, pseudoLead, text || '', 'descoberta');
  if (ai && !/\b(prazo|teto|garantia|caucao|caução)\b/i.test(ai.reply)) {
    conv.history.push({ at: new Date().toISOString(), de: 'julia', texto: ai.reply.slice(0, 500) });
    saveStateSoon();
    await sendText(from, ai.reply);
    return;
  }
  // Fallback humanizado e variado, sem repetir frase.
  const primeiroNome = conv.name ? ', ' + conv.name.split(' ')[0] : '';
  const hora = spParts().hour;
  const saudacao = hora < 12 ? 'Bom dia' : hora < 18 ? 'Boa tarde' : 'Boa noite';
  const aberturas = [
    `${saudacao}${primeiroNome}! Aqui é a Júlia, do pré-atendimento da Jb9 Imóveis. Como posso te ajudar? Me conta o que você procura.`,
    `Oi${primeiroNome}, tudo bem? Sou a Júlia, do pré-atendimento da Jb9. Me conta: o que você está precisando?`,
    `${saudacao}${primeiroNome}! Júlia, da Jb9 Imóveis, por aqui. Como posso ajudar você hoje?`,
  ];
  const continuacoes = [
    'Entendi. E me conta um pouquinho mais: é sobre procurar um imóvel, deixar um imóvel com a gente ou algum outro assunto?',
    'Certo! Para eu te direcionar para a pessoa certa: você procura imóvel para alugar ou comprar, quer deixar um imóvel com a Jb9, ou é outro assunto (financeiro, administrativo, vistoria)?',
    'Sem problema, me explica do seu jeito o que você precisa que eu já te ajudo ou chamo quem resolve.',
  ];
  const lista = conv.descobertaTentativas <= 1 ? aberturas : continuacoes;
  const msg = lista[(conv.descobertaTentativas - 1) % lista.length];
  conv.history.push({ at: new Date().toISOString(), de: 'julia', texto: msg });
  saveStateSoon();
  await sendText(from, msg);
}

// Jean (pessoal ou Comercial Novo) nunca é lead: fora dos comandos-gatilho,
// a Júlia reconhece, confirma recebimento e pergunta o que ele precisa —
// resposta humana e breve, sem pergunta de qualificação (Jean, 2026-12-16).
async function responderJean(from, text, extra = '') {
  const t = norm(text || '');
  let msg;
  if (/estou on-?line/.test(t)) {
    msg = `Check-in recebido, Jean! Janela de 24h renovada por aqui.${extra}`;
  } else if (/^(oi|ola|opa|bom dia|boa tarde|boa noite)\b/.test(t) || t.length <= 12) {
    msg = `Oi, Jean! Recebido por aqui.${extra} O que você precisa?`;
  } else if (/\b(obrigado|valeu|perfeito|beleza|ok|certo|entendi)\b/.test(t)) {
    msg = `Combinado, Jean!${extra} Qualquer coisa me chama por aqui.`;
  } else {
    msg = `Recebido, Jean.${extra} Me conta o que você precisa que eu já providencio — ou, se for um comando, é só mandar do jeito de sempre.`;
  }
  await sendText(from, msg);
  log('Mensagem do Jean respondida (sem qualificação):', from, (text || '').slice(0, 80));
}

// ---------- roleta / check-in ----------
// Regra Jean 15/12, valendo a partir de 16/12/2026: no check-in a consultora
// precisa encaminhar a planilha atualizada para começar a receber leads;
// recebida, a Júlia encaminha ao Jean (Comercial Novo) e libera a roleta.
const REGRA_PLANILHA_DESDE = '2026-12-16';
function regraPlanilhaAtiva(day) {
  // Jean, 2026-12-19: planilha obrigatória só de segunda a sexta; no fim de
  // semana o check-in libera sem Excel.
  if (day < REGRA_PLANILHA_DESDE) return false;
  const dow = new Date(`${day}T12:00:00-03:00`).getDay();
  return dow >= 1 && dow <= 5;
}
function planilhaRecebidaHoje(consultoraId, day) {
  // Vale a enviada no dia ou no dia anterior (Jean, 15/12).
  const ontem = new Date(`${day}T12:00:00-03:00`); ontem.setDate(ontem.getDate() - 1);
  const ontemStr = spParts(ontem).date;
  return !!(((state.planilhasCheckin || {})[day] || {})[consultoraId] || ((state.planilhasCheckin || {})[ontemStr] || {})[consultoraId]);
}
function ehArquivoExcel(media) {
  if (!media || media.type !== 'document') return false;
  const nome = String(media.filename || '').toLowerCase();
  const mime = String(media.mime || '').toLowerCase();
  return /\.(xlsx|xls|xlsm|csv)$/.test(nome) || /spreadsheet|ms-excel|csv/.test(mime);
}
// Entrega das planilhas ao Jean (Comercial Novo): a janela de 24h desse
// número costuma estar fechada, então texto/mídia livres são recusados pela
// Meta (erro 131047) e a falha ficava silenciosa (15-16/12: Jean não recebeu
// os Excel da Franciele e da Isabele). Agora o arquivo fica guardado no
// estado persistente como pendente e é reenviado quando o Jean mandar
// qualquer mensagem do Comercial Novo (abre a janela). Nenhum template
// aprovado serve para esse aviso (check-in/novo lead/repescagem têm outro
// texto e destinatário), então sem template: pendente + log + /status.
function registrarPlanilhaParaJean(consultora, media) {
  state.planilhasParaJean = state.planilhasParaJean || [];
  const registro = {
    consultoraId: consultora.id, consultoraNome: consultora.nome,
    mediaId: media.id, mediaType: media.type || 'document',
    filename: media.filename || 'arquivo Excel',
    recebidaEm: new Date().toISOString(), entregueEm: null,
    tentativas: 0, ultimoErro: null,
  };
  state.planilhasParaJean.push(registro);
  if (state.planilhasParaJean.length > 50) state.planilhasParaJean = state.planilhasParaJean.slice(-50);
  saveStateSoon();
  return registro;
}
let entregandoPlanilhasJean = false;
async function tentarEntregarPlanilhasJean(motivo) {
  if (entregandoPlanilhasJean) return 0;
  const pendentes = (state.planilhasParaJean || []).filter((r) => !r.entregueEm);
  if (!pendentes.length) return 0;
  entregandoPlanilhasJean = true;
  let entregues = 0;
  try {
    for (const r of pendentes) {
      r.tentativas += 1;
      await sendText(JEAN_COMERCIAL_NOVO, `Planilha Excel atualizada da ${r.consultoraNome} recebida às ${horaSP(new Date(r.recebidaEm))} (${r.filename}). Encaminhando o arquivo para você.`);
      const envio = await sendMediaById(JEAN_COMERCIAL_NOVO, r.mediaType, r.mediaId, `Planilha atualizada — ${r.consultoraNome}`);
      if (envio?.ok) {
        r.entregueEm = new Date().toISOString(); r.ultimoErro = null; entregues += 1;
        log('Planilha entregue ao Jean:', r.consultoraNome, r.filename, `(${motivo})`);
      } else {
        r.ultimoErro = envio?.data?.error ? `${envio.data.error.code || ''} ${envio.data.error.message || ''}`.trim().slice(0, 200) : (envio?.reason || 'falha no envio');
        log('Planilha pendente p/ Jean (janela 24h?):', r.consultoraNome, r.filename, '-', r.ultimoErro);
      }
      saveStateSoon();
    }
  } finally { entregandoPlanilhasJean = false; }
  return entregues;
}

// ---------- conferência das planilhas das consultoras (Jean, 2026-12-28) ----------
// Ao receber o Excel do check-in, a Júlia baixa o arquivo pela Graph API,
// lê as linhas, cruza com os leads que o servidor encaminhou para aquela
// consultora e manda o relatório ao Jean no Comercial Novo (pendente até a
// janela de 24h abrir, igual planilhas/mídias). Sem dependências: XLSX é
// zip+XML (zlib nativo); CSV é texto. .xls antigo (OLE) não é lido: vira
// erro claro no relatório, sem bloquear check-in nem o repasse ao Jean.
async function downloadMediaBuffer(mediaId) {
  if (!WHATSAPP_TOKEN || DRY_RUN) throw new Error('download indisponível (sem token ou DRY_RUN)');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
  const metaRes = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${mediaId}`, { headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}` }, signal: ctrl.signal });
  if (!metaRes.ok) throw new Error(`Graph API HTTP ${metaRes.status} ao buscar a mídia`);
  const meta = await metaRes.json();
  if (!meta.url) throw new Error('Graph API não devolveu URL da mídia');
  const binRes = await fetch(meta.url, { headers: { Authorization: `Bearer ${WHATSAPP_TOKEN}` }, signal: ctrl.signal });
  if (!binRes.ok) throw new Error(`download da mídia HTTP ${binRes.status}`);
  const buf = Buffer.from(await binRes.arrayBuffer());
  if (!buf.length) throw new Error('arquivo vazio');
  if (buf.length > 10 * 1024 * 1024) throw new Error('arquivo maior que 10 MB');
  return buf;
  } finally { clearTimeout(timer); }
}
function unzipEntries(buf) {
  // Localiza o End Of Central Directory e lê o diretório central do zip.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65536); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('arquivo não é um zip/XLSX válido');
  const total = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const entries = {};
  for (let n = 0; n < total && off + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
    if (localOff + 30 <= buf.length && buf.readUInt32LE(localOff) === 0x04034b50) {
      const lNameLen = buf.readUInt16LE(localOff + 26);
      const lExtraLen = buf.readUInt16LE(localOff + 28);
      const dataStart = localOff + 30 + lNameLen + lExtraLen;
      const comp = buf.subarray(dataStart, dataStart + compSize);
      try {
        entries[name] = method === 8 ? zlib.inflateRawSync(comp) : Buffer.from(comp);
      } catch (e) { throw new Error(`falha ao descompactar ${name}: ${e.message}`); }
    }
    off += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}
function xmlUnescape(t) {
  return String(t || '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, '&');
}
function colIndex(letters) {
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}
function parseXlsxBuffer(buf) {
  const entries = unzipEntries(buf);
  const shared = [];
  if (entries['xl/sharedStrings.xml']) {
    const xml = entries['xl/sharedStrings.xml'].toString('utf8');
    for (const m of xml.matchAll(/<si>([\s\S]*?)<\/si>/g)) {
      shared.push([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((x) => xmlUnescape(x[1])).join(''));
    }
  }
  const sheetNames = [];
  if (entries['xl/workbook.xml']) {
    const wb = entries['xl/workbook.xml'].toString('utf8');
    for (const m of wb.matchAll(/<sheet[^>]*\bname="([^"]*)"/g)) sheetNames.push(xmlUnescape(m[1]));
  }
  const sheetFiles = Object.keys(entries)
    .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k))
    .sort((a, b) => Number(a.match(/sheet(\d+)/)[1]) - Number(b.match(/sheet(\d+)/)[1]));
  if (!sheetFiles.length) throw new Error('XLSX sem abas legíveis');
  return sheetFiles.map((file, idx) => {
    const xml = entries[file].toString('utf8');
    const rows = [];
    for (const rowM of xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells = [];
      for (const cM of rowM[1].matchAll(/<c\s+([^>]*)>([\s\S]*?)<\/c>|<c\s+([^>]*)\/>/g)) {
        const attrs = cM[1] || cM[3] || '';
        const inner = cM[2] || '';
        const ref = (attrs.match(/\br="([A-Z]+)\d+"/) || [])[1];
        const type = (attrs.match(/\bt="([^"]+)"/) || [])[1] || 'n';
        let val = '';
        if (type === 'inlineStr') {
          val = [...inner.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((x) => xmlUnescape(x[1])).join('');
        } else {
          const v = (inner.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
          if (v !== undefined) val = type === 's' ? (shared[Number(v)] ?? '') : xmlUnescape(v);
        }
        const ci = ref ? colIndex(ref) : cells.length;
        cells[ci] = String(val ?? '').trim();
      }
      rows.push(cells.map((c) => c ?? ''));
    }
    return { nome: sheetNames[idx] || `aba ${idx + 1}`, rows };
  });
}
function parseCsvText(text) {
  const clean = String(text || '').replace(/^\uFEFF/, '');
  const firstLine = clean.split(/\r?\n/)[0] || '';
  const counts = [';', ',', '\t'].map((d) => [d, firstLine.split(d).length]);
  counts.sort((a, b) => b[1] - a[1]);
  const delim = counts[0][1] > 1 ? counts[0][0] : ';';
  const rows = [];
  let row = [], cell = '', inQuotes = false;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"' && clean[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') inQuotes = false;
      else cell += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === delim) { row.push(cell.trim()); cell = ''; }
    else if (ch === '\n') { row.push(cell.trim()); rows.push(row); row = []; cell = ''; }
    else if (ch !== '\r') cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell.trim()); rows.push(row); }
  return [{ nome: 'csv', rows }];
}
function parsePlanilhaBuffer(buf, filename) {
  const nome = String(filename || '').toLowerCase();
  if (buf.length >= 4 && buf.readUInt32LE(0) === 0xe011cfd0) {
    throw new Error('formato .xls antigo não é lido pela Júlia; pedir para salvar como .xlsx ou .csv');
  }
  if (/\.csv$/.test(nome)) {
    let text = buf.toString('utf8');
    if ((text.match(/\uFFFD/g) || []).length > 3) text = buf.toString('latin1');
    return parseCsvText(text);
  }
  if (/\.(xlsx|xlsm)$/.test(nome) || (buf[0] === 0x50 && buf[1] === 0x4b)) return parseXlsxBuffer(buf);
  if (/\.xls$/.test(nome)) throw new Error('formato .xls antigo não é lido pela Júlia; pedir para salvar como .xlsx ou .csv');
  // Sem extensão reconhecida: tenta zip (xlsx) e depois texto (csv).
  try { return parseXlsxBuffer(buf); } catch (_) { return parseCsvText(buf.toString('utf8')); }
}
const PLANILHA_CAMPOS = {
  nome: /^(nome|cliente|lead|contato|nome do cliente|nome completo)$/,
  telefone: /(telefone|whatsapp|celular|fone|contato.*(tel|whats)|^tel$|^whats$)/,
  imovel: /(imovel|codigo|referencia|ref\b|anuncio)/,
  prazo: /(prazo|mudanca|quando|data.*mud|previsao)/,
  teto: /(teto|orcamento|valor max|maximo|faixa|budget|aluguel max)/,
  garantia: /(garantia|caucao|seguro|fiador)/,
  status: /(status|etapa|fase|situacao|andamento)/,
  followup: /(follow|proximo contato|retorno|observa|obs\b|anotac|historico|ultimo contato)/,
  data: /^(data|data.*(entrada|recebimento|lead)|recebido em|chegou em)$/,
};
function detectarCabecalho(rows) {
  let best = null;
  const limite = Math.min(rows.length, 15);
  for (let r = 0; r < limite; r++) {
    const mapa = {};
    (rows[r] || []).forEach((cel, ci) => {
      const h = norm(cel).trim().replace(/\s+/g, ' ');
      if (!h) return;
      for (const [campo, re] of Object.entries(PLANILHA_CAMPOS)) {
        if (mapa[campo] === undefined && re.test(h)) { mapa[campo] = ci; break; }
      }
    });
    const score = Object.keys(mapa).length + ((mapa.nome !== undefined || mapa.telefone !== undefined) ? 2 : 0);
    if ((mapa.nome !== undefined || mapa.telefone !== undefined) && (!best || score > best.score)) {
      best = { linha: r, mapa, score };
    }
  }
  return best;
}
function extrairLinhasPlanilha(sheets) {
  const linhas = [];
  const colunas = new Set();
  let cabecalhoReconhecido = false;
  for (const sheet of sheets) {
    const cab = detectarCabecalho(sheet.rows);
    if (!cab) continue;
    cabecalhoReconhecido = true;
    Object.keys(cab.mapa).forEach((c) => colunas.add(c));
    for (let r = cab.linha + 1; r < sheet.rows.length; r++) {
      const cells = sheet.rows[r] || [];
      const get = (campo) => (cab.mapa[campo] !== undefined ? String(cells[cab.mapa[campo]] ?? '').trim() : '');
      const nome = get('nome');
      const telefone = get('telefone');
      if (!nome && !telefone) continue;
      if (/^(total|subtotal|nome|cliente)$/i.test(norm(nome)) && !telefone) continue;
      linhas.push({
        aba: sheet.nome, nome, telefone,
        imovel: get('imovel'), prazo: get('prazo'), teto: get('teto'),
        garantia: get('garantia'), status: get('status'), followup: get('followup'),
        colunas: cab.mapa,
      });
    }
  }
  return { linhas, colunas: [...colunas], cabecalhoReconhecido };
}
function nomeChave(nome) {
  return norm(nome).replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
}
function leadEsperadoPlanilha(lead, consultoraId, cutoffISO) {
  if (!lead || lead.consultora !== consultoraId || !lead.assignedAt) return false;
  if (cutoffISO && lead.assignedAt > cutoffISO) return false;
  const phone = lead.phone || '';
  if (isPortalRelay(phone)) return false;
  const internos = [JEAN_PESSOAL, JEAN_COMERCIAL_NOVO, ...CONSULTORAS.map((c) => c.wa),
    ...Object.values(SETORES).map((x) => x.wa), ...(NICOLE_WA ? [NICOLE_WA] : [])];
  if (internos.some((n) => sameWa(n, phone))) return false;
  if (nomeChave(lead.name) === 'jean michel richter') return false;
  return hasLeadData(lead);
}
function campoVazio(v) {
  const t = norm(v).trim();
  return !t || ['-', '--', 'n/a', 'na', 'nao informado', 'sem informacao', 'a definir', '?'].includes(t);
}
function conferirPlanilha(consultora, parsed, leads, cutoffISO) {
  const { linhas, colunas, cabecalhoReconhecido } = extrairLinhasPlanilha(parsed);
  if (!cabecalhoReconhecido) throw new Error('não reconheci o cabeçalho da planilha (precisa ter coluna de nome ou telefone)');
  const esperados = (leads || []).filter((l) => leadEsperadoPlanilha(l, consultora.id, cutoffISO))
    .sort((a, b) => String(a.assignedAt).localeCompare(String(b.assignedAt)));
  const porTelefone = new Map();
  const porNome = new Map();
  linhas.forEach((linha, i) => {
    const tel = normalizeWa(linha.telefone);
    if (tel && tel.replace(/\D/g, '').length >= 10) {
      if (!porTelefone.has(tel)) porTelefone.set(tel, []);
      porTelefone.get(tel).push(i);
    }
    const nk = nomeChave(linha.nome);
    if (nk.length >= 4) {
      if (!porNome.has(nk)) porNome.set(nk, []);
      porNome.get(nk).push(i);
    }
  });
  const encontrados = [];
  const faltantes = [];
  const linhasUsadas = new Map(); // indice -> lead
  for (const lead of esperados) {
    let idxs = porTelefone.get(normalizeWa(lead.phone)) || [];
    if (!idxs.length && nomeChave(lead.name).length >= 4) idxs = porNome.get(nomeChave(lead.name)) || [];
    if (idxs.length) {
      encontrados.push({ lead, linha: linhas[idxs[0]], duplicadoNaPlanilha: idxs.length > 1 });
      idxs.forEach((i) => linhasUsadas.set(i, lead));
    } else {
      faltantes.push({
        nome: lead.name || 'sem nome',
        imovel: lead.data?.imovel || null,
        encaminhadoEm: lead.assignedAt,
      });
    }
  }
  // Duplicados na planilha: mesmo telefone (ou mesmo nome sem telefone) repetido.
  const chavesVistas = new Map();
  let duplicados = 0;
  const duplicadosExemplos = [];
  for (const linha of linhas) {
    const tel = normalizeWa(linha.telefone);
    const chave = tel && tel.replace(/\D/g, '').length >= 10 ? `tel:${tel}` : `nome:${nomeChave(linha.nome)}`;
    if (chave === 'nome:') continue;
    if (chavesVistas.has(chave)) {
      duplicados++;
      if (duplicadosExemplos.length < 5) duplicadosExemplos.push(linha.nome || 'sem nome');
    } else chavesVistas.set(chave, linha);
  }
  const camposQualif = ['prazo', 'teto', 'garantia', 'followup'];
  const semCampo = {};
  const colunasFaltantes = [];
  for (const campo of camposQualif) {
    if (!colunas.includes(campo)) { colunasFaltantes.push(campo); semCampo[campo] = null; }
    else semCampo[campo] = encontrados.filter((e) => campoVazio(e.linha[campo])).length;
  }
  return {
    consultora: consultora.nome,
    totalEsperado: esperados.length,
    totalLinhas: linhas.length,
    encontrados: encontrados.length,
    faltantesTotal: faltantes.length,
    faltantes: faltantes.slice(0, 15),
    duplicados,
    duplicadosExemplos,
    semCampo,
    colunasFaltantes,
    colunasDetectadas: colunas,
  };
}
function dataCurtaSP(iso) {
  if (!iso) return '';
  return new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit' }).format(new Date(iso));
}
function formatarRelatorioPlanilha(consultoraNome, registro, conf) {
  const cab = `Conferência da planilha — ${consultoraNome} (${dataCurtaSP(registro.recebidaEm)} ${horaSP(new Date(registro.recebidaEm))}, ${registro.filename})`;
  if (!conf || conf.erro) {
    return `${cab}\nNão consegui conferir o conteúdo: ${conf?.erro || 'erro desconhecido'}. O arquivo foi repassado normalmente e o check-in não foi bloqueado.`;
  }
  const rotulo = { prazo: 'prazo', teto: 'teto', garantia: 'garantia', followup: 'follow-up/observações' };
  const linhas = [
    cab,
    `Leads encaminhados para ela no servidor: ${conf.totalEsperado} · linhas úteis na planilha: ${conf.totalLinhas} · encontrados: ${conf.encontrados} · faltando: ${conf.faltantesTotal}`,
  ];
  if (conf.faltantes.length) {
    linhas.push('Faltando na planilha:');
    for (const f of conf.faltantes) {
      linhas.push(`- ${f.nome}${f.imovel ? ` (${f.imovel})` : ''}, encaminhado em ${dataCurtaSP(f.encaminhadoEm)}`);
    }
    if (conf.faltantesTotal > conf.faltantes.length) linhas.push(`- e mais ${conf.faltantesTotal - conf.faltantes.length} (lista cortada)`);
  }
  if (conf.duplicados) linhas.push(`Duplicados na planilha: ${conf.duplicados}${conf.duplicadosExemplos.length ? ` (ex.: ${conf.duplicadosExemplos.join(', ')})` : ''}`);
  const qualif = [];
  for (const campo of ['prazo', 'teto', 'garantia', 'followup']) {
    if (conf.semCampo[campo] === null) qualif.push(`sem coluna de ${rotulo[campo]}`);
    else if (conf.semCampo[campo] > 0) qualif.push(`${conf.semCampo[campo]} sem ${rotulo[campo]}`);
  }
  linhas.push(qualif.length
    ? `Qualificação na planilha (entre os encontrados): ${qualif.join('; ')}.`
    : 'Qualificação na planilha: prazo, teto, garantia e follow-up preenchidos nos encontrados.');
  return linhas.join('\n');
}
let entregandoRelatoriosPlanilha = false;
async function tentarEntregarRelatoriosPlanilha(motivo) {
  if (entregandoRelatoriosPlanilha) return 0;
  const pendentes = (state.planilhasParaJean || []).filter((r) => r.conferencia && !r.conferencia.relatorioEntregueEm);
  if (!pendentes.length) return 0;
  entregandoRelatoriosPlanilha = true;
  let entregues = 0;
  try {
    for (const r of pendentes) {
      r.conferencia.relatorioTentativas = (r.conferencia.relatorioTentativas || 0) + 1;
      const envio = await sendText(JEAN_COMERCIAL_NOVO, r.conferencia.relatorioTexto);
      if (envio?.ok) {
        r.conferencia.relatorioEntregueEm = new Date().toISOString();
        r.conferencia.relatorioErro = null;
        entregues++;
        log('Relatório de planilha entregue ao Jean:', r.consultoraNome, `(${motivo})`);
      } else {
        r.conferencia.relatorioErro = envio?.data?.error
          ? `${envio.data.error.code || ''} ${envio.data.error.message || ''}`.trim().slice(0, 200)
          : (envio?.reason || 'falha no envio');
        log('Relatório de planilha pendente p/ Jean:', r.consultoraNome, '-', r.conferencia.relatorioErro);
      }
      saveStateSoon();
    }
  } finally { entregandoRelatoriosPlanilha = false; }
  return entregues;
}
async function processarConferenciaPlanilha(registro) {
  const consultora = consultoraById(registro.consultoraId) || { id: registro.consultoraId, nome: registro.consultoraNome };
  let conf;
  try {
    const buf = await downloadMediaBuffer(registro.mediaId);
    const parsed = parsePlanilhaBuffer(buf, registro.filename);
    conf = conferirPlanilha(consultora, parsed, Object.values(state.leads), registro.recebidaEm);
  } catch (e) {
    conf = { consultora: consultora.nome, erro: String(e.message || e).slice(0, 300) };
    log('Conferência de planilha falhou:', consultora.nome, '-', conf.erro);
  }
  registro.conferencia = {
    ...conf,
    conferidaEm: new Date().toISOString(),
    relatorioTexto: formatarRelatorioPlanilha(consultora.nome, registro, conf),
    relatorioEntregueEm: null,
    relatorioTentativas: 0,
    relatorioErro: null,
  };
  state.ultimaConferenciaPlanilhas = state.ultimaConferenciaPlanilhas || {};
  state.ultimaConferenciaPlanilhas[registro.consultoraId] = {
    consultora: consultora.nome,
    arquivo: registro.filename,
    recebidaEm: registro.recebidaEm,
    conferidaEm: registro.conferencia.conferidaEm,
    erro: conf.erro || null,
    totalEsperado: conf.totalEsperado ?? null,
    totalLinhas: conf.totalLinhas ?? null,
    encontrados: conf.encontrados ?? null,
    faltantesTotal: conf.faltantesTotal ?? null,
    faltantes: conf.faltantes || [],
    duplicados: conf.duplicados ?? null,
    semCampo: conf.semCampo || null,
    colunasFaltantes: conf.colunasFaltantes || [],
    relatorioEntregueEm: null,
  };
  saveStateSoon();
  await tentarEntregarRelatoriosPlanilha('conferência');
  if (registro.conferencia.relatorioEntregueEm) {
    state.ultimaConferenciaPlanilhas[registro.consultoraId].relatorioEntregueEm = registro.conferencia.relatorioEntregueEm;
    saveStateSoon();
  }
  return registro.conferencia;
}
async function reconferirUltimasPlanilhas() {
  const resultados = [];
  for (const consultora of CONSULTORAS) {
    const registro = [...(state.planilhasParaJean || [])].reverse().find((r) => r.consultoraId === consultora.id);
    if (!registro) { resultados.push({ consultora: consultora.nome, semPlanilha: true }); continue; }
    const conf = await processarConferenciaPlanilha(registro);
    resultados.push({ consultora: consultora.nome, conf, registro });
  }
  return resultados;
}
// Check-in diário do Jean no Comercial Novo (Jean, 2026-12-28): mesmo
// template aprovado das consultoras (botão "Oi, estou online"), todo dia
// às 9h, para ele tocar e manter aberta a janela de 24h de entrega de
// planilhas/relatórios/mídias. Idempotente por dia.
async function enviarCheckinJean(motivo) {
  const day = spParts().date;
  state.jeanCheckinSent = state.jeanCheckinSent || {};
  state.jeanCheckinTentativas = state.jeanCheckinTentativas || {};
  if (state.jeanCheckinSent[day]) return false;
  if ((state.jeanCheckinTentativas[day] || 0) >= 3) return false;
  state.jeanCheckinTentativas[day] = (state.jeanCheckinTentativas[day] || 0) + 1;
  state.jeanCheckinSent[day] = new Date().toISOString(); // marca antes: sem duplicar em restart/retry
  saveStateSoon();
  const envio = await sendTemplate(JEAN_COMERCIAL_NOVO, TEMPLATES.checkin, ['Jean']);
  if (!envio?.ok) {
    delete state.jeanCheckinSent[day]; // permite nova tentativa (até 3/dia)
    saveStateSoon();
    log('Check-in do Jean falhou:', envio?.reason || envio?.data?.error?.message || 'erro');
    return false;
  }
  log('Check-in do Jean enviado ao Comercial Novo:', motivo);
  return true;
}

// Mídia p/ Jean (2026-12-22, caso Stephan Garcia): igual às planilhas, a
// janela de 24h do Comercial Novo pode estar fechada e a imagem se perdia
// sem registro. Agora fica pendente no estado e reenvia quando o Jean
// mandar qualquer mensagem do Comercial Novo.
function registrarMidiaParaJean(from, name, media, legenda) {
  state.midiasParaJean = state.midiasParaJean || [];
  const registro = { from, name: name || null, mediaId: media.id, mediaType: media.type, legenda: legenda || null, recebidaEm: new Date().toISOString(), entregueEm: null, tentativas: 0, ultimoErro: null };
  state.midiasParaJean.push(registro);
  if (state.midiasParaJean.length > 50) state.midiasParaJean = state.midiasParaJean.slice(-50);
  saveStateSoon();
  return registro;
}
let entregandoMidiasJean = false;
async function tentarEntregarMidiasJean(motivo) {
  if (entregandoMidiasJean) return 0;
  const pendentes = (state.midiasParaJean || []).filter((r) => !r.entregueEm);
  if (!pendentes.length) return 0;
  entregandoMidiasJean = true;
  let entregues = 0;
  try {
    for (const r of pendentes) {
      r.tentativas += 1;
      await sendText(JEAN_COMERCIAL_NOVO, `Mídia recebida no WhatsApp da empresa:\nNome: ${r.name || 'não informado'}\nTelefone: ${displayWa(r.from)} (https://wa.me/${r.from})${r.legenda ? `\nLegenda: ${r.legenda}` : ''}`);
      const envio = await sendMediaById(JEAN_COMERCIAL_NOVO, r.mediaType, r.mediaId, r.legenda || undefined);
      if (envio?.ok) { r.entregueEm = new Date().toISOString(); r.ultimoErro = null; entregues += 1; log('Mídia entregue ao Jean:', r.name, r.mediaType, `(${motivo})`); }
      else { r.ultimoErro = envio?.data?.error ? `${envio.data.error.code || ''} ${envio.data.error.message || ''}`.trim().slice(0, 200) : (envio?.reason || 'falha no envio'); log('Mídia pendente p/ Jean (janela 24h?):', r.name, r.mediaType, '-', r.ultimoErro); }
      saveStateSoon();
    }
  } finally { entregandoMidiasJean = false; }
  return entregues;
}
async function completarCheckin(consultora) {
  const day = spParts().date;
  state.checkins[day] = state.checkins[day] || {};
  const jaEstava = !!state.checkins[day][consultora.id];
  state.checkins[day][consultora.id] = state.checkins[day][consultora.id] || new Date().toISOString();
  if (state.checkinPendentePlanilha[day]) delete state.checkinPendentePlanilha[day][consultora.id];
  saveStateSoon();
  if (!jaEstava) {
    for (const lead of Object.values(state.leads)) {
      if (lead.status === 'aguardando_consultora_online') {
        const conv = state.conversations[normalizeWa(lead.phone)];
        await forwardLead(lead, conv, { motivo: 'check-in' });
      }
    }
  }
  return jaEstava;
}
function checkedInToday(now = new Date()) {
  const day = spParts(now).date;
  const today = state.checkins[day] || {};
  return CONSULTORAS.filter((c) => today[c.id]);
}
function pickConsultora(now = new Date()) {
  const online = checkedInToday(now);
  if (!online.length) return null; // roleta só entre quem fez check-in
  for (let i = 0; i < CONSULTORAS.length; i++) {
    const idx = (state.roleta.nextIndex + i) % CONSULTORAS.length;
    if (online.some((c) => c.id === CONSULTORAS[idx].id)) {
      state.roleta.nextIndex = (idx + 1) % CONSULTORAS.length;
      state.roleta.lastAssigned = CONSULTORAS[idx].id;
      return CONSULTORAS[idx];
    }
  }
  return online[0];
}
function otherConsultora(id) { return CONSULTORAS.find((c) => c.id !== id); }
function consultoraById(id) { return CONSULTORAS.find((c) => c.id === id); }

// ---------- leads ----------
function newLead(phone, name, data, origem = 'whatsapp') {
  const id = 'lead-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
  const lead = {
    id, phone, name: name || null, origem, data: { ...data },
    status: 'em_qualificacao', consultora: null, assignedAt: null,
    createdAt: new Date().toISOString(), lastInboundAt: new Date().toISOString(),
    abc: null, sla: { remindedAt: null, ackAt: null, reassignments: [] },
    followups: [], history: [],
  };
  state.leads[id] = lead;
  scheduleFollowups(lead);
  return lead;
}
function findOpenLeadByPhone(phone) {
  return Object.values(state.leads)
    .filter((l) => sameWa(l.phone, phone) && !['encerrado', 'optout'].includes(l.status))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] || null;
}
function scheduleFollowups(lead) {
  // Repescagem a partir da última mensagem do cliente; cancelada se ele
  // responder, pedir para parar ou o lead for encaminhado (consultora assume).
  const base = Date.now();
  lead.followups = [
    { kind: 'audio_2h', at: new Date(base + 2 * 3600e3).toISOString(), sentAt: null },
    { kind: 'texto_24h', at: new Date(base + 20 * 3600e3).toISOString(), sentAt: null }, // próximo dia, dentro das 24h
    { kind: 'template_dia3', at: new Date(base + 3 * 86400e3).toISOString(), sentAt: null },
    { kind: 'template_dia7', at: new Date(base + 7 * 86400e3).toISOString(), sentAt: null },
    { kind: 'template_dia14', at: new Date(base + 14 * 86400e3).toISOString(), sentAt: null },
  ];
}
function leadSummary(lead) {
  const d = lead.data;
  const linhas = [
    `Lead ${lead.abc ? `[${lead.abc}] ` : ''}${d.imovel || ''} — ${d.tipo === 'captacao' ? 'captação (quer deixar imóvel)' : d.tipo === 'venda' ? 'compra' : 'locação'}`,
    d.tipo === 'captacao' && d.finalidade ? `Finalidade: ${d.finalidade === 'venda' ? 'vender' : 'alugar'} o imóvel dele` : null,
    d.bairro ? `Bairro do imóvel: ${d.bairro}` : null,
    d.tipoImovel ? `Tipo do imóvel: ${d.tipoImovel}` : null,
    d.valorPretendido ? `Valor pretendido: R$ ${d.valorPretendido.toLocaleString('pt-BR')}` : null,
    `Nome: ${lead.name || 'não informado'}`,
    `WhatsApp: +${displayWa(lead.phone)} (https://wa.me/${displayWa(lead.phone)})`,
    d.email ? `E-mail: ${d.email}` : null,
    d.link ? `Link: ${d.link}` : null,
    d.valor ? `Valor anunciado/referência: R$ ${d.valor.toLocaleString('pt-BR')}` : null,
    d.teto ? `Teto de gasto: R$ ${d.teto.toLocaleString('pt-BR')}` : null,
    d.prazoDias != null ? `Prazo para mudar: ~${d.prazoDias} dia(s)` : null,
    d.imprescindivel ? `Imprescindível: ${d.imprescindivel}` : null,
    d.garantia ? `Garantia (ideia do cliente): ${d.garantia}` : null,
    d.disponibilidade ? `Disponibilidade p/ visita: ${d.disponibilidade}` : null,
    `Origem: ${lead.origem}${d.canal === 'instagram' ? ' (Instagram @jb9imoveis)' : ''} · chegou ${new Date(lead.createdAt).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}`,
  ].filter(Boolean);
  return linhas.join('\n');
}

async function forwardLead(lead, conv, { consultoraForcada = null, motivo = 'roleta' } = {}) {
  lead.abc = classifyABC(lead.data);
  const consultora = consultoraForcada || CONSULTORAS.find((c) => c.id === lead.consultora) || pickConsultora();
  if (!consultora) {
    lead.status = 'aguardando_consultora_online';
    saveStateSoon();
    await sendText(lead.phone, lead.data.tipo === 'captacao'
      ? 'Prontinho, deixei tudo registrado aqui. Nossa consultora te chama no primeiro horário para avaliar seu imóvel e combinar os próximos passos, tá?'
      : 'Prontinho, deixei tudo registrado aqui. Nossa consultora te chama no primeiro horário para dar sequência e agendar a visita, tá?');
    log('Lead aguardando consultora online:', lead.id);
    return null;
  }
  lead.consultora = consultora.id;
  lead.assignedAt = new Date().toISOString();
  lead.status = 'encaminhado';
  lead.sla = { remindedAt: null, ackAt: null, reassignments: lead.sla?.reassignments || [] };
  lead.followups = lead.followups.map((f) => ({ ...f, cancelled: true }));
  if (conv) conv.stage = 'encaminhado';
  saveStateSoon();
  // Aviso curto à consultora (modelo utilidade + botão OK abre janela 24h;
  // detalhes completos vão em texto livre depois do OK dela)
  await sendTemplate(consultora.wa, TEMPLATES.novo_lead_consultora,
    [consultora.nome, lead.name || 'cliente', lead.data.indicacaoPortal ? 'indicação do portal' : lead.data.imovel || (lead.data.tipo === 'captacao' ? 'captação de imóvel' : 'imóvel de interesse')]);
  if (lead.data.indicacaoPortal) {
    await sendText(consultora.wa, `INDICAÇÃO DO PORTAL (não é lead de imóvel clicado — match de características, pode chamar direto):\nNome: ${lead.name || 'não informado'}\nTelefone: +${displayWa(lead.phone)} (https://wa.me/${displayWa(lead.phone)})${lead.data.email ? `\nE-mail: ${lead.data.email}` : ''}${lead.data.procura ? `\nProcura: ${lead.data.procura}` : ''}${lead.data.valor ? `\nValor aproximado: R$ ${Number(lead.data.valor).toLocaleString('pt-BR')}` : ''}`);
  }
  // Aviso ao Jean no Comercial Novo: só quem + hora
  await sendText(JEAN_COMERCIAL_NOVO, `Lead encaminhado para ${consultora.nome} às ${horaSP()}.`);
  if (lead.data.indicacaoPortal) { log('Indicação do portal encaminhada:', lead.id, '->', consultora.nome); return consultora; }
  const { hour } = spParts();
  const foraHorario = hour >= EVENING_CUTOFF_HOUR || hour < 9;
  const sequencia = lead.data.tipo === 'captacao' ? 'avaliar seu imóvel e combinar os próximos passos' : 'dar sequência e agendar a visita';
  await sendText(lead.phone, foraHorario
    ? `Pronto! Passei seu atendimento para a nossa consultora ${consultora.nome}, com tudo que conversamos. Ela te chama amanhã no primeiro horário para ${sequencia}.`
    : `Pronto! Passei seu atendimento para a nossa consultora ${consultora.nome}, com tudo que conversamos. Ela já te chama por aqui para ${sequencia}.`);
  log('Lead encaminhado:', lead.id, '->', consultora.nome, `(${motivo})`, 'ABC', lead.abc);
  return consultora;
}

// ---------- transferência manual de lead (Jean, 2026-12-29) ----------
// Gatilho só do Jean pessoal: "passa lead <telefone> <consultora>" ou
// "passa <nome> <consultora>" (ex.: "passa eduarda isabele"). Transfere o
// dono no estado, reseta o SLA, registra a reatribuição, avisa a nova
// consultora (template + urgência + resumo), manda a anterior parar
// (stand down) e avisa a cliente sem prometer horário. Idempotente: se o
// lead já estiver com a consultora destino, não reenvia nada.
function parseTransferCommand(text) {
  const t = norm(text).trim().replace(/\s+/g, ' ');
  const destinoDe = (s) => /^(isabele|isa)$/.test(s) ? 'isabele' : /^(franciele|fran)$/.test(s) ? 'franciele' : null;
  let m = t.match(/^passa (?:lead )?(\+?[\d\s()-]{8,20}) (isabele|isa|franciele|fran)$/);
  if (m) return { phone: m[1].replace(/\D/g, ''), destinoId: destinoDe(m[2]) };
  m = t.match(/^passa ([a-z][a-z ]*?) (?:pra |para )?(isabele|isa|franciele|fran)$/);
  if (m && !['lead', 'o lead', 'a lead'].includes(m[1].trim())) return { nome: m[1].trim(), destinoId: destinoDe(m[2]) };
  return null;
}
function findLeadForTransfer(cmd) {
  const abertos = Object.values(state.leads)
    .filter((l) => !['encerrado', 'optout', 'fechado', 'perdido'].includes(l.status))
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  if (cmd.phone) return { lead: abertos.find((l) => sameWa(l.phone, cmd.phone)) || null };
  // Caso concreto 29/12: a cliente se chama 🦋 no servidor; Jean chama de Eduarda.
  if (cmd.nome === 'eduarda') {
    const lead = abertos.find((l) => sameWa(l.phone, '554198149598'));
    if (lead) return { lead };
  }
  const matches = abertos.filter((l) => l.name && norm(l.name).includes(cmd.nome));
  if (matches.length === 1) return { lead: matches[0] };
  return { lead: null, ambiguos: matches.length };
}
async function transferLeadManual(lead, destino, motivo = 'decisão do Jean: cliente sem contato') {
  if (lead.consultora === destino.id && lead.status === 'encaminhado') {
    return { jaEstava: true, lead, destino };
  }
  const anterior = consultoraById(lead.consultora);
  const agora = new Date().toISOString();
  lead.sla = lead.sla || { remindedAt: null, ackAt: null, reassignments: [] };
  lead.sla.reassignments = lead.sla.reassignments || [];
  lead.sla.reassignments.push({ at: agora, de: anterior?.id || lead.consultora || null, para: destino.id, motivo, manual: true });
  lead.history = lead.history || [];
  lead.history.push({ at: agora, evento: `transferência manual (Jean): ${anterior?.nome || 'sem consultora'} -> ${destino.nome} — ${motivo}` });
  lead.consultora = destino.id;
  lead.assignedAt = agora;
  lead.status = 'encaminhado';
  lead.sla = { remindedAt: null, ackAt: null, reassignments: lead.sla.reassignments };
  lead.followups = (lead.followups || []).map((f) => ({ ...f, cancelled: true }));
  const conv = state.conversations[normalizeWa(lead.phone)];
  if (conv) conv.stage = 'encaminhado';
  saveStateSoon();
  const template = await sendTemplate(destino.wa, TEMPLATES.novo_lead_consultora,
    [destino.nome, lead.name || 'cliente', lead.data?.imovel || 'imóvel de interesse']);
  const urgencia = await sendText(destino.wa,
    `URGENTE — lead transferido para você pelo Jean (${motivo}). A cliente cobrou que ninguém entrou em contato; chama já, por favor, e toca em "Recebido, vou chamar".\n\n${leadSummary(lead)}`);
  let standDown = null;
  if (anterior && anterior.id !== destino.id) {
    standDown = await sendText(anterior.wa,
      `${anterior.nome}, o lead ${lead.name || ''} (${lead.data?.imovel || 'imóvel'}, https://wa.me/${displayWa(lead.phone)}) foi transferido para a ${destino.nome} por decisão do Jean — não chama essa cliente, por favor, para não duplicar o atendimento.`);
  }
  const cliente = await sendText(lead.phone,
    `Oi! Aqui é a Júlia, da Jb9. Desculpa a demora no retorno — passei seu atendimento para a nossa consultora ${destino.nome}, que assume a partir de agora e já te chama por aqui para dar sequência${lead.data?.imovel ? ' no imóvel ' + lead.data.imovel : ''}. Obrigada pela paciência!`);
  log('Lead transferido manualmente:', lead.id, anterior?.nome || '-', '->', destino.nome, `(${motivo})`);
  return { jaEstava: false, lead, destino, anterior, envios: { template: !!template?.ok, urgencia: !!urgencia?.ok, standDown: standDown ? !!standDown.ok : null, cliente: !!cliente?.ok } };
}

// ---------- qualificação (Júlia) ----------
function nextQuestion(lead) {
  const d = lead.data;
  if (d.tipo === 'captacao') {
    // Captação enxuta (Jean, 2026-12-12): só nome/contato, se é venda ou
    // locação e valor aproximado; o resto a consultora levanta no contato.
    if (!lead.name) return { stage: 'nome', text: 'Como posso te chamar?' };
    if (!d.finalidade) return { stage: 'finalidade', text: 'Você quer vender ou alugar esse imóvel?' };
    if (!d.valorPretendido) return { stage: 'valor_pretendido', text: d.finalidade === 'venda' ? 'E você já tem um valor aproximado em mente para a venda?' : 'E você já tem um valor aproximado de aluguel em mente?' };
    return null;
  }
  if (d.tipo === 'venda') {
    if (d.prazoDias == null) return { stage: 'prazo', text: 'Para eu te ajudar do melhor jeito: você tem prazo para comprar, ou está pesquisando com calma?' };
    if (!d.formaPagamento) return { stage: 'forma_pagamento', text: 'E a compra seria à vista ou financiada? Se for financiamento, a gente já pode deixar sua análise pré-aprovada.' };
    return null;
  }
  if (d.prazoDias == null) return { stage: 'prazo', text: 'Me conta um pouquinho: até quando você precisa estar no imóvel novo?' };
  if (!d.teto) return { stage: 'teto', text: 'Perfeito. E de aluguel, até quanto fica confortável para você por mês?' };
  if (!d.imprescindivel) return { stage: 'imprescindivel', text: 'O que é imprescindível para você nesse imóvel? Quartos, vagas, bairro, alguma particularidade que não pode faltar?' };
  if (!d.garantia) return { stage: 'garantia', text: 'A gente trabalha num modelo de consultoria, então preciso entender seu momento para te indicar o imóvel certo. Me conta, qual é a tua ideia em termos de garantia?' };
  if (!d.disponibilidade) return { stage: 'disponibilidade', text: 'Quais os melhores dias e horários para você visitar? Tento puxar para o quanto antes.' };
  return null;
}

async function handleLeadMessage(conv, lead, text) {
  const d = lead.data;
  const t = norm(text);
  const ehPergunta = /\?\s*$/.test(text.trim()) || /^(quanto|qual|como|quando|onde|quem|voces|pode|tem)\b/.test(t);
  const stageAnterior = conv.stage;
  // respostas conforme a pergunta anterior
  if (conv.stage === 'teto' && d.valor && !d.teto) { d.teto = d.valor; }
  if (conv.stage === 'imprescindivel' && !d.imprescindivel && !ehPergunta && text.trim().length > 2) d.imprescindivel = text.trim().slice(0, 200);
  if (conv.stage === 'disponibilidade' && !d.disponibilidade && !ehPergunta) d.disponibilidade = text.trim().slice(0, 200);
  if (conv.stage === 'forma_pagamento' && !d.formaPagamento) d.formaPagamento = text.trim().slice(0, 100);
  if (conv.stage === 'nome' && !lead.name && !ehPergunta && text.trim().length > 1) lead.name = text.trim().slice(0, 80);
  if (conv.stage === 'finalidade' && !d.finalidade) {
    if (/\bvender|venda\b/.test(t)) d.finalidade = 'venda';
    else if (/\balugar|locacao|aluguel\b/.test(t)) d.finalidade = 'locacao';
  }
  if (conv.stage === 'bairro' && !d.bairro && !ehPergunta && text.trim().length > 2) d.bairro = text.trim().slice(0, 120);
  if (conv.stage === 'tipo_imovel' && !d.tipoImovel && !ehPergunta && text.trim().length > 2) d.tipoImovel = text.trim().slice(0, 200);
  if (conv.stage === 'valor_pretendido' && !d.valorPretendido && d.valor) d.valorPretendido = d.valor;
  if ((d.garantia === 'fiador' || d.garantia === 'titulo-capitalizacao') && !d.aberturaCaucao && !d.garantiaChecada) {
    d.garantiaChecada = true;
    conv.stage = 'abertura_caucao';
    await sendText(lead.phone, 'Entendi. Hoje nosso foco é caução (3 aluguéis brutos, parcelável no cartão em até 12x) e também atendemos seguro-fiança; fiador e título de capitalização a gente não trabalha. Você teria condições de fazer caução ou seguro-fiança?');
    saveStateSoon();
    return;
  }
  if (conv.stage === 'abertura_caucao') {
    if (/\b(sim|consigo|posso|tenho|ok|pode)\b/.test(t)) { d.aberturaCaucao = true; }
    else if (/\b(nao|sem condicoes)\b/.test(t)) { d.aberturaCaucao = false; }
  }
  // Pediu humano: registra e reconhece; se ficar 5 min sem responder,
  // o tick encaminha para a consultora da vez sem fechar a qualificação.
  if (/\b(atendente humano|falar com (um )?(humano|agente|atendente)|passar para um agente|pessoa de verdade)\b/.test(t)) {
    lead.humanRequestedAt = new Date().toISOString();
    conv.stage = 'aguardando_humano';
    await sendText(lead.phone, 'Entendi, vou passar seu atendimento para a nossa consultora com tudo que já conversamos. Se quiser adiantar os melhores dias e horários para visitar, pode me mandar por aqui.');
    saveStateSoon();
    return;
  }
  const querEncaminhar = /\b(pode encaminhar|pode passar|quero visitar|agenda|me chama|falar com (a )?consultora|falar com (o )?corretor)\b/.test(t);
  const q = nextQuestion(lead);
  if (!q || querEncaminhar) {
    // explica o modelo antes de encaminhar (se ainda não explicou)
    if (!d.modeloExplicado && d.tipo === 'captacao') {
      d.modeloExplicado = true;
      await sendText(lead.phone, `${d.valorPretendido ? `Certo, em torno de R$ ${d.valorPretendido.toLocaleString('pt-BR')}. ` : ''}A avaliação do seu imóvel é gratuita e a taxa administrativa está promocional em 6%, já com assessoria jurídica, administrativa e financeira. A consultora avalia o valor de mercado e já te explica como a gente divulga e conduz tudo.`);
    }
    if (!d.modeloExplicado && d.tipo !== 'venda' && d.tipo !== 'captacao') {
      d.modeloExplicado = true;
      await sendText(lead.phone, 'Só para você saber como trabalhamos: reserva de 50% do aluguel para segurar o imóvel, na assinatura os outros 50% e os 3 cauções, e o próximo aluguel só 30 dias depois da entrada. Sem outras taxas além da vistoria. Se esse imóvel não for o ideal, pode me mandar links de outros, até de outras imobiliárias, que a gente tenta trazer para você.');
    }
    await forwardLead(lead, conv);
    return;
  }
  conv.stage = q.stage;
  const reconhecimentos = {
    finalidade: d.finalidade === 'venda' ? 'Perfeito, vender então. ' : d.finalidade === 'locacao' ? 'Ótimo, para alugar. ' : '',
    bairro: d.bairro ? `Anotado, ${d.bairro}. ` : '',
    tipo_imovel: 'Entendi, obrigada pelos detalhes. ',
    valor_pretendido: d.valorPretendido ? `Certo, em torno de R$ ${d.valorPretendido.toLocaleString('pt-BR')}. ` : '',
    prazo: 'Entendi o seu prazo. ',
    teto: d.teto ? `Certo, até R$ ${d.teto.toLocaleString('pt-BR')} por mês. ` : '',
    imprescindivel: 'Anotado, isso ajuda muito na busca. ',
    garantia: 'Entendi sua ideia de garantia. ',
    forma_pagamento: 'Perfeito. ',
  };
  const prefixo = reconhecimentos[stageAnterior] || '';
  // se a pergunta é a mesma de antes (cliente perguntou outra coisa), retoma
  // de forma natural em vez de repetir a frase idêntica
  const retomada = conv.ultimaPergunta === q.text ? 'E voltando ao seu imóvel: ' : '';
  conv.ultimaPergunta = q.text;
  await sendText(lead.phone, prefixo + retomada + (retomada ? q.text.charAt(0).toLowerCase() + q.text.slice(1) : q.text));
  saveStateSoon();
}


// ---------- assistente interna da equipe ----------
function meusLeads(consultora){return Object.values(state.leads).filter(l=>l.consultora===consultora.id).sort((a,b)=>b.createdAt.localeCompare(a.createdAt));}
function leadLinha(l){return `${l.abc?'['+l.abc+'] ':''}${l.name||'sem nome'} — ${l.data.imovel||'imóvel não informado'} — ${l.status}${l.etapa?' / '+l.etapa:''}`;}
async function handleSetorMessage(kind, from, text){
  const t=norm(text); const setor=SETORES[kind];
  // Equipe interna: cumprimento pelo nome quando a pessoa é conhecida
  // (Júlio no Administrativo); no Financeiro atende a Bruna ou outras
  // colegas, então trata como equipe do Financeiro, sem presumir nome.
  const cumprimento = setor.responsavel ? `Oi, ${setor.responsavel}!` : 'Oi, pessoal do Financeiro!';
  const recados=state.sectorRoutings.filter(r=>r.setor===kind);
  if(/recebido|ok/.test(t)){
    const r=[...recados].reverse().find(x=>!x.recebidoEm);
    if(r){r.recebidoEm=new Date().toISOString();saveStateSoon();await sendText(from,`Marcado como recebido: recado de ${r.name||'+'+r.from}.`);}
    else await sendText(from,'Nenhum recado pendente de confirmação por aqui.');
    return;
  }
  if(/recado|hoje|pendente|urgente/.test(t)){
    const hoje=spParts().date;
    const lista=recados.filter(r=>new Date(r.at).toLocaleDateString('en-CA',{timeZone:'America/Sao_Paulo'})===hoje);
    if(!lista.length){await sendText(from,`Nenhum recado para o ${setor.nome} hoje até agora.`);return;}
    await sendText(from,`Recados de hoje (${setor.nome}):\n`+lista.map(r=>`- ${r.name||'sem nome'} (+${r.from}): ${r.text}${r.recebidoEm?' [recebido]':''}`).join('\n')+'\n\nResponda "recebido" para confirmar o último pendente.');
    return;
  }
  // Diálogo humano primeiro: entender o que a equipe precisa, sem
  // qualificação de lead e sem menu de robô.
  if (/^(oi|ola|opa|bom dia|boa tarde|boa noite)\b/.test(t) || t.length <= 12) {
    await sendText(from, `${cumprimento} Aqui é a Júlia. O que você precisa? Se quiser, peço os "recados de hoje" do ${setor.nome}.`);
  } else {
    await sendText(from, `${cumprimento} Recebido. Me conta um pouquinho mais do que você precisa que eu já ajudo ou encaminho para quem resolve. Para ver os recados do setor, é só pedir "recados de hoje".`);
  }
  log('Mensagem interna de setor respondida:', kind, (text || '').slice(0, 80));
}

// ---------- mensagens de consultoras (check-in / OK do lead) ----------
async function handleConsultoraMessage(consultora, text, media = null) {
  const t = norm(text);
  const day = spParts().date;
  const pendentePlanilha = !!((state.checkinPendentePlanilha || {})[day] || {})[consultora.id];
  // Só arquivo Excel conta (Jean, 15/12); pode enviar no dia anterior.
  if (ehArquivoExcel(media)) {
    state.planilhasCheckin[day] = state.planilhasCheckin[day] || {};
    state.planilhasCheckin[day][consultora.id] = new Date().toISOString();
    saveStateSoon();
    const registroPlanilha = registrarPlanilhaParaJean(consultora, media);
    await tentarEntregarPlanilhasJean('recebimento');
    // Conferência do conteúdo (Jean, 2026-12-28): nunca bloqueia o check-in.
    try { await processarConferenciaPlanilha(registroPlanilha); }
    catch (e) { log('Conferência de planilha erro inesperado:', consultora.nome, e.message); }
    const entregueAoJean = !!registroPlanilha.entregueEm;
    if (regraPlanilhaAtiva(day) && (pendentePlanilha || !((state.checkins[day] || {})[consultora.id]))) {
      await completarCheckin(consultora);
      await sendText(consultora.wa, `Recebido, ${consultora.nome}! Arquivo Excel reconhecido${entregueAoJean ? ' e encaminhado ao Jean' : ' (repasso ao Jean assim que ele abrir a conversa)'} e check-in liberado às ${horaSP()}. Você já está na roleta de leads de hoje.`);
    } else {
      await sendText(consultora.wa, `Recebido, ${consultora.nome}! Arquivo Excel reconhecido${entregueAoJean ? ' e encaminhado ao Jean' : ' (repasso ao Jean assim que ele abrir a conversa)'}. Vale para o seu check-in de amanhã.`);
    }
    log('Planilha Excel recebida:', consultora.nome, media.filename || media.mime || '');
    return;
  }
  if (pendentePlanilha && (media || /planilha|docs\.google|drive\.google/.test(t))) {
    await sendText(consultora.wa, `${consultora.nome}, precisa ser o arquivo Excel da planilha atualizada (.xlsx), não print nem link. Encaminha o arquivo aqui que eu repasso ao Jean e libero seu check-in.`);
    return;
  }
  if (/estou on-?line|oi,? estou|check.?in/.test(t)) {
    if (regraPlanilhaAtiva(day) && !planilhaRecebidaHoje(consultora.id, day)) {
      state.checkinPendentePlanilha[day] = state.checkinPendentePlanilha[day] || {};
      state.checkinPendentePlanilha[day][consultora.id] = new Date().toISOString();
      saveStateSoon();
      await sendText(consultora.wa, `Bom dia, ${consultora.nome}! Nova regra a partir de hoje: para concluir o check-in e começar a receber leads, encaminha aqui o arquivo Excel da sua planilha atualizada (.xlsx). Pode mandar também no dia anterior. Assim que eu receber, repasso o arquivo ao Jean e te libero na roleta.`);
      log('Check-in aguardando planilha:', consultora.nome);
      return;
    }
    await completarCheckin(consultora);
    await sendText(consultora.wa, `Bom dia, ${consultora.nome}! Check-in registrado às ${horaSP()}. Você já está na roleta de leads de hoje.`);
    log('Check-in:', consultora.nome);
    return;
  }
  if (/recebido|vou chamar|^ok\b/.test(t)) {
    const lead = Object.values(state.leads)
      .filter((l) => l.consultora === consultora.id && l.status === 'encaminhado' && !l.sla.ackAt)
      .sort((a, b) => b.assignedAt.localeCompare(a.assignedAt))[0];
    if (lead) {
      lead.sla.ackAt = new Date().toISOString();
      lead.sla.atendimentoMin = Math.round((Date.now() - new Date(lead.assignedAt)) / 60000);
      saveStateSoon();
      await sendText(consultora.wa, 'Perfeito, aqui vão os detalhes completos:\n\n' + leadSummary(lead));
      log('OK da consultora:', consultora.nome, 'lead', lead.id, lead.sla.atendimentoMin, 'min');
    } else {
      await sendText(consultora.wa, 'Recebido! No momento não há lead aguardando seu OK por aqui.');
    }
    return;
  }
  const meus=meusLeads(consultora);
  const etapaMatch=t.match(/(visita agendada|proposta feita|proposta|fechou|fechado|perdeu|perdido|em atendimento)/);
  if(etapaMatch && /(status|atualiza|marca|anota)/.test(t) || etapaMatch && meus.length===1){
    const lead=meus.find(l=>l.name && t.includes(norm(l.name).split(' ')[0])) || meus[0];
    if(lead){lead.etapa=etapaMatch[1];lead.etapaEm=new Date().toISOString();if(/fechou|fechado/.test(t))lead.status='fechado';if(/perdeu|perdido/.test(t))lead.status='perdido';saveStateSoon();await sendText(consultora.wa,`Anotado: ${lead.name||'lead'} agora está "${lead.etapa}".`);return;}
  }
  if(/meus leads|leads de hoje|leads em aberto|quantos/.test(t)){
    const abertos=meus.filter(l=>!['fechado','perdido','optout','encerrado'].includes(l.status));
    await sendText(consultora.wa, abertos.length?`Seus leads em aberto (${abertos.length}):\n`+abertos.slice(0,15).map(leadLinha).join('\n'):'Você não tem lead em aberto comigo no momento.');
    return;
  }
  if(/leads a\b|classe a/.test(t)){
    const a=meus.filter(l=>l.abc==='A'&&!['fechado','perdido'].includes(l.status));
    await sendText(consultora.wa, a.length?'Seus leads A em aberto:\n'+a.map(leadLinha).join('\n'):'Nenhum lead A em aberto para você.');
    return;
  }
  if(/status/.test(t)){
    const lead=meus.find(l=>l.name && t.includes(norm(l.name).split(' ')[0]));
    await sendText(consultora.wa, lead?leadSummary(lead)+`\nStatus: ${lead.status}${lead.etapa?' / '+lead.etapa:''}`:'Me diz o nome do lead, ex.: "status Maria". Só mostro os seus leads.');
    return;
  }
  if(/caucao|garantia|reserva|vistoria|seguro/.test(t)){
    await sendText(consultora.wa,'Resumo do nosso modelo: caução de 3 aluguéis brutos (proposta aceita +20%), parcelável no cartão em até 12x com taxa da maquininha; reserva de 50% do aluguel, na assinatura os outros 50% + cauções, próximo aluguel 30 dias após a entrada; vistoria 15% da proposta aceita; sem outras taxas. Seguro-fiança também atendemos (Porto, Too, Potencial, Tokio).');
    return;
  }
  await sendText(consultora.wa,`Oi, ${consultora.nome}! Posso te ajudar com: "meus leads", "leads A", "status [nome]" e atualizar etapa, ex.: "atualiza status Maria visita agendada", "proposta feita", "fechou", "perdeu".`);
  log('Mensagem de consultora:', consultora.nome, text?.slice(0, 80));
}

// ---------- entrada principal ----------
async function handleInbound({ from, name, text, type, media, detalhe }) {
  if (!JULIA_ENABLED) { log('Júlia desligada (JULIA_ENABLED=false), só registrando:', from); return; }
  if (isPortalRelay(from)) { log('Número relay de portal ignorado (não é o cliente):', from, type || ''); return; }
  if (sameWa(from, JEAN_COMERCIAL_NOVO)) {
    // Mensagem do Jean abre a janela de 24h: entrega planilhas, relatórios
    // de conferência e mídias pendentes; responde breve (nunca qualificação).
    state.jeanCheckinRespondido = state.jeanCheckinRespondido || {};
    state.jeanCheckinRespondido[spParts().date] = new Date().toISOString();
    saveStateSoon();
    if (norm(text).includes('confere planilhas')) {
      const resultados = await reconferirUltimasPlanilhas();
      const resumo = resultados.map((r) => r.semPlanilha
        ? `${r.consultora}: nenhuma planilha guardada`
        : `${r.consultora}: ${r.conf.erro ? 'erro — ' + r.conf.erro : `${r.conf.encontrados}/${r.conf.totalEsperado} encontrados, ${r.conf.faltantesTotal} faltando`}`).join('; ');
      await responderJean(from, 'confere planilhas', ` Conferência refeita (${resumo}). Relatório completo logo acima.`);
      return;
    }
    const entregues = await tentarEntregarPlanilhasJean('janela aberta pelo Jean');
    const relatorios = await tentarEntregarRelatoriosPlanilha('janela aberta pelo Jean');
    const midiasEntregues = await tentarEntregarMidiasJean('janela aberta pelo Jean');
    const extras = [entregues ? `${entregues} planilha(s)` : null, relatorios ? `${relatorios} relatório(s) de planilha` : null, midiasEntregues ? `${midiasEntregues} mídia(s)` : null].filter(Boolean).join(' e ');
    await responderJean(from, text || '', extras ? ` Te mandei ${extras} que estava(m) pendente(s).` : '');
    return;
  }
  if (type === 'unsupported' || ((!text || !String(text).trim()) && !media && type && !['text','button','interactive'].includes(type))) {
    // Jean (2026-12-16): quando for assim, mandar o "print" da conversa para ele.
    const leadExistente = Object.values(state.leads).find((l) => sameWa(l.phone, from));
    const historico = leadExistente?.history?.slice(-8).map((h) => `${h.de === 'julia' ? 'Júlia' : 'Cliente'}: ${h.texto}`).join('\n');
    await sendText(JEAN_COMERCIAL_NOVO, `Mensagem não suportada no WhatsApp da empresa (print da conversa):\nNome: ${name || leadExistente?.name || 'não informado'}\nTelefone: ${displayWa(from)} (https://wa.me/${from})\nTipo: ${type}${detalhe ? `\nDetalhe: ${detalhe}` : ''}${historico ? `\n\nConversa até aqui:\n${historico}` : '\n\nSem conversa anterior registrada.'}`);
    if (!consultoraByWa(from) && !setorByWa(from) && !sameWa(from, JEAN_PESSOAL) && !sameWa(from, JEAN_COMERCIAL_NOVO)) {
      await sendText(from, 'Oi! Recebi sua mensagem, mas esse formato não abriu por aqui. Me conta por texto o que você procura, que já te ajudo. 😊');
    }
    return;
  }
  // Mídia recebida (imagem/documento/áudio/vídeo): Jean pediu para encaminhar a ele.
  if (media && !sameWa(from, JEAN_PESSOAL) && !sameWa(from, JEAN_COMERCIAL_NOVO) && !(consultoraByWa(from) && ehArquivoExcel(media))) {
    registrarMidiaParaJean(from, name, media, text || null);
    await tentarEntregarMidiasJean('recebimento');
    if (media.type === 'audio' && (!text || !String(text).trim()) && !consultoraByWa(from)) {
      const transcricao = await transcribeAudio(media.id);
      if (transcricao) { text = transcricao; log('Áudio transcrito de', from, ':', transcricao.slice(0, 120)); }
      else {
        await sendText(from, 'Recebi seu áudio, obrigada! Me conta por aqui também o que você procura, que já te ajudo. 😊');
        return;
      }
    } else if ((!text || !String(text).trim()) && !consultoraByWa(from)) return;
  }
  const consultora = consultoraByWa(from);
  if (consultora) return handleConsultoraMessage(consultora, text || '', media || null);
  const setorKind=setorByWa(from); if (setorKind) return handleSetorMessage(setorKind, from, text || '');
  if (NICOLE_WA && sameWa(from, NICOLE_WA)) {
    await sendText(from, 'Oi, Nicoly! Aqui é a Júlia. Recebido por aqui — o que você precisa? Se for sobre alguma vistoria, me conta que eu já ajudo ou encaminho.');
    log('Mensagem interna da Nicoly (vistoria) respondida:', (text || '').slice(0, 80));
    return;
  }
  if (sameWa(from, JEAN_PESSOAL) && parseTransferCommand(text || '')) {
    const cmd = parseTransferCommand(text || '');
    const destino = consultoraById(cmd.destinoId);
    const { lead, ambiguos } = findLeadForTransfer(cmd);
    if (!lead) {
      await sendText(from, ambiguos > 1
        ? `Achei ${ambiguos} leads com esse nome — usa o telefone: "passa lead <telefone> ${destino.id}".`
        : `Não achei esse lead aberto no servidor. Confere o telefone e tenta: "passa lead <telefone> ${destino.id}".`);
      return;
    }
    const r = await transferLeadManual(lead, destino);
    await sendText(from, r.jaEstava
      ? `O lead ${lead.name || ''} (${lead.data?.imovel || 'imóvel'}) já está com a ${destino.nome} no servidor — nada reenviado.`
      : `Pronto: lead ${lead.name || ''} (${lead.data?.imovel || 'imóvel'}) transferido${r.anterior ? ' da ' + r.anterior.nome : ''} para a ${destino.nome} no servidor, SLA resetado. Avisei a ${destino.nome} com urgência + resumo completo${r.anterior ? `, a ${r.anterior.nome} para não chamar` : ''} e a cliente que a ${destino.nome} assume.`);
    return;
  }
  if (sameWa(from, JEAN_PESSOAL) && norm(text).includes('confere planilhas')) {
    const resultados = await reconferirUltimasPlanilhas();
    const resumo = resultados.map((r) => r.semPlanilha
      ? `${r.consultora}: nenhuma planilha guardada`
      : `${r.consultora}: ${r.conf.erro ? 'erro — ' + r.conf.erro : `${r.conf.encontrados}/${r.conf.totalEsperado} encontrados, ${r.conf.faltantesTotal} faltando`}`).join('; ');
    const pendentes = resultados.filter((r) => !r.semPlanilha && !r.conf.relatorioEntregueEm).length;
    await sendText(from, `Conferência das últimas planilhas refeita: ${resumo}.${pendentes ? ' O relatório completo vai para o teu Comercial Novo assim que você mandar um oi de lá (janela de 24h).' : ' Relatório completo entregue no teu Comercial Novo.'}`);
    return;
  }
  if (sameWa(from, JEAN_PESSOAL) && norm(text).includes('pede reenvio stephan')) {
    await sendText('554184224035', 'Oi, Stephan! Aqui é a Júlia, do pré-atendimento da Jb9. Recebi sua imagem, mas ela não abriu por aqui para eu encaminhar ao Jean. Você pode reenviar a imagem, por favor? Obrigada!');
    await sendText(from, 'Pedi ao Stephan para reenviar a imagem. Quando chegar, fica guardada e vai para o teu Comercial Novo assim que você mandar um oi de lá (abre a janela de 24h).');
    return;
  }
  if (sameWa(from, JEAN_PESSOAL) && norm(text).includes('reenvia gabriella franciele')) {
    await sendText(CONSULTORAS[0].wa, 'Lead (reenviado pelo Jean) — Gabriella Valentim, +55 61 99148-2101 (https://wa.me/5561991482101). AP00621 Novo Mundo, locação R$ 3.250, teto R$ 4.000, prazo depois de 01/01, pet, garantia tanto faz. Pode chamar, por favor?');
    await sendText(from, 'Gabriella reenviada para a Franciele.');
    return;
  }
  if (sameWa(from, JEAN_PESSOAL) && norm(text).includes('reenvia solaris franciele')) {
    await sendText(CONSULTORAS[0].wa, 'Lead (reenviado pelo Jean) — Loja Solaris Natal, +55 84 99148-4604 (https://wa.me/5584991484604). CA00639 locação R$ 4.450. Encaminhado hoje cedo sem confirmação — pode chamar e confirmar aqui, por favor?');
    await sendText(from, 'Loja Solaris Natal reenviada para a Franciele.');
    return;
  }
  if (sameWa(from, JEAN_PESSOAL) && norm(text).includes('envia plaza isabele')) {
    await sendText('554187481107', 'Isa, a Plaza Imóveis tá aguardando retorno desde segunda sobre o terreno no Alto (venda) e cobrou hoje de manhã. Pode chamar eles hoje, por favor?\nTelefone: +55 41 99103-300 (https://wa.me/554199103300)');
    await sendText(from, 'Plaza Imóveis encaminhada para a Isabele.');
    return;
  }
  if (sameWa(from, JEAN_PESSOAL) && norm(text).includes('envia thania isabele')) {
    await sendText('554187481107', 'Novo lead (encaminhado pelo Jean):\nNome: Thania Gouveia Campos\nTelefone: +55 41 99570-3557 (https://wa.me/5541995703557)\nE-mail: thania.gouveia.psico@gmail.com\nImóvel: CA00636 Atuba, locação R$ 4.580,00\nMensagem dela: Qual imóvel? Me envia o link dele, por favor.');
    await sendText(from, 'Thania encaminhada para a Isabele.');
    return;
  }
  if (sameWa(from, JEAN_PESSOAL) && norm(text).includes('envia adriano financeiro')) {
    await sendText(SETORES.financeiro.wa, 'Recado do WhatsApp da empresa (financeiro):\nNome: Adriano\nTelefone: +55 41 99675-9631 (https://wa.me/5541996759631)\nMensagem: Boa tarde pessoal? Preciso de mais uma informação. Infelizmente aquele contato do financeiro nunca responde, já tentei algumas vezes e a comunicação não existe. Preciso saber qual a data que os inquilinos efetuam o pagamento e o prazo para repasse pela imobiliária.');
    await sendText(from, 'Adriano encaminhado ao Financeiro.');
    return;
  }
  if (sameWa(from, JEAN_PESSOAL) && norm(text).includes('envia heloisa financeiro')) {
    await sendText(SETORES.financeiro.wa, 'Recado do WhatsApp da empresa (financeiro):\nNome: Heloisa\nTelefone: +55 41 98423-7929 (https://wa.me/5541984237929)\nMensagem: Hoje é dia 14. Tenho que receber o aluguel que vence dia 10. Caso contrário o valor de 7.000 vai ser 9.000. Mas não é isso que quero. Preciso receber em dia para pagar minhas contas em dia. Não estou nada satisfeita com o que está acontecendo.');
    await sendText(from, 'Heloisa encaminhada ao Financeiro.');
    return;
  }
  if (sameWa(from, JEAN_PESSOAL) && norm(text).includes('envia lucas barros adm')) {
    await sendText(SETORES.administrativo.wa, 'Recado do WhatsApp da empresa (administrativo):\nNome: Lucas Barros\nTelefone: +55 41 99316-917 (https://wa.me/554199316917)\nMensagem: Se sairmos em fevereiro qual o valor da multa?');
    await sendText(from, 'Lucas Barros encaminhado ao Administrativo.');
    return;
  }
  if (sameWa(from, JEAN_PESSOAL) && norm(text).includes('envia pacheco adm')) {
    await sendText(SETORES.administrativo.wa, 'Recado do WhatsApp da empresa (administrativo):\nNome: Pacheco Greca Advogados\nTelefone: +55 41 3154-4041 (https://wa.me/554131544041)\nMensagem: Bom dia! Preciso de um retorno hoje');
    await sendText(from, 'Pacheco Greca Advogados encaminhado ao Administrativo.');
    return;
  }
  if (sameWa(from, JEAN_PESSOAL) && norm(text).includes('envia amanda adm')) {
    await sendText(SETORES.administrativo.wa, 'Recado do WhatsApp da empresa (administrativo):\nNome: Amanda Max\nTelefone: +55 41 98814-247 (https://wa.me/554198814247)\nMensagem: oferta de suporte documental/cartorário');
    await sendText(from, 'Amanda Max encaminhada ao Administrativo.');
    return;
  }
  if (sameWa(from, JEAN_PESSOAL) && norm(text).includes('envia eduardo financeiro')) {
    await sendText(SETORES.financeiro.wa, 'Recado do WhatsApp da empresa (financeiro):\nNome: Eduardo\nTelefone: +55 45 99105-0832 (https://wa.me/5545991050832)\nMensagem (18/12): enviou documento apresentando resposta e notificando a imobiliária do novo prazo da restituição da caução (documento na conversa do número corporativo, 10h54). Depois cobrou: "Quem acompanhará?" e "É que já estou aguardando faz um tempo" (11h11). Podem acompanhar e responder a ele, por favor?');
    await sendText(from, 'Eduardo encaminhado ao Financeiro.');
    return;
  }
  if (sameWa(from, JEAN_PESSOAL) && norm(text).includes('envia ana financeiro')) {
    await sendText(SETORES.financeiro.wa, 'Recado do WhatsApp da empresa (financeiro):\nNome: Ana Lu\nTelefone: +55 41 99994-3333 (https://wa.me/5541999943333)\nMensagem: Aguardamos com urgência um retorno. Obrigada.');
    await sendText(from, 'Ana Lu encaminhada ao Financeiro.');
    return;
  }
  if (sameWa(from, JEAN_PESSOAL) && norm(text).includes('envia lucas financeiro')) {
    await sendText(SETORES.financeiro.wa, 'Recado do WhatsApp da empresa (financeiro):\nNome: Lucas R\nTelefone: +55 41 97719-511 (https://wa.me/554197719511)\nMensagem: Olá bom dia. Vocês conseguem confirmar se foi pago o aluguel desse mês por favor');
    await sendText(from, 'Lucas encaminhado ao Financeiro.');
    return;
  }
  if (sameWa(from, JEAN_PESSOAL) && norm(text).includes('envia erielton')) {
    await sendText(CONSULTORAS[0].wa, 'Lead novo (Imovelweb) — Erielton Santtos, (41) 99772-3226, erieltondsantos@gmail.com. CA00637 São Braz (R$ 4.250 aluguel / R$ 960.000 venda). Chegou hoje 11h41 e a qualificação foi interrompida por reinício do servidor antes da persistência. O texto do portal diz venda, mas o link é de aluguel — confirmar com ele. Pode chamar, por favor?');
    await sendText(from, 'Erielton enviado para a Franciele.');
    return;
  }
  if (sameWa(from, JEAN_PESSOAL) && norm(text).includes('explica regra planilha')) {
    for (const c of CONSULTORAS) await sendText(c.wa, `Oi, ${c.nome}! Aqui é a Júlia. Nova regra a partir de amanhã (16/12): no check-in das 9h, para concluir e começar a receber leads, você precisa me encaminhar aqui o arquivo Excel da sua planilha atualizada (.xlsx) — não vale print nem link. Pode mandar também no dia anterior. Assim que eu receber, repasso o arquivo ao Jean e te libero na roleta do dia. Sem a planilha, o check-in fica pendente e os leads vão para quem já liberou. Obrigada!`);
    await sendText(from, 'Regra da planilha explicada para Franciele e Isabele.');
    return;
  }
  if (sameWa(from, JEAN_PESSOAL) && norm(text).includes('pede checkin')) {
    for (const c of CONSULTORAS) await sendTemplate(c.wa, TEMPLATES.checkin, [c.nome]);
    const jeanEnviado = await enviarCheckinJean('pede checkin');
    await sendText(from, `Check-in pedido para Franciele e Isabele${jeanEnviado ? ' e para você no Comercial Novo (toca em "Oi, estou online" para renovar a janela de 24h)' : ' (o seu de hoje já tinha sido enviado ao Comercial Novo)'}.`);
    return;
  }
  if (sameWa(from, JEAN_PESSOAL) && norm(text).includes('envia mariana franciele')) {
    await sendText(CONSULTORAS[0].wa, 'Lead novo (e-mail Zap) — Mariana Magnus, (48) 99691-3941, maarimagnus@gmail.com. CA00633 Tingui, R$ 4.400/mês. Buscando há 1 dia, 4 imóveis vistos.');
    await sendText(from, 'Mariana enviada para a Franciele.');
    return;
  }
  if (sameWa(from, JEAN_PESSOAL) && norm(text).includes('envia carlos pamela franciele')) {
    await sendText(CONSULTORAS[0].wa, 'Lead novo (e-mail Zap) — Carlos Silva, (19) 99334-8650, cafersilva81@gmail.com. CA00628 Novo Mundo, R$ 7.800/mês.');
    await sendText(CONSULTORAS[0].wa, 'Lead novo (e-mail Zap) — Pamela Alves, (41) 98508-4785, pamela.alves.castro@gmail.com. CA00636 Atuba, R$ 4.580/mês. Buscando há 9 dias, 61 imóveis vistos.');
    await sendText(from, 'Carlos e Pamela enviados para a Franciele.');
    return;
  }
  if (sameWa(from, JEAN_PESSOAL) && norm(text).includes('envia bru franciele')) {
    await sendText(CONSULTORAS[0].wa, 'Lead novo (e-mail Zap) — brurodrigues2016, (41) 99587-7877, brurodrigues2016@gmail.com. CA00633 Tingui, R$ 4.400/mês. Clicou para WhatsApp, mas a mensagem não chegou na Júlia. Buscando há 10 dias, 48 imóveis vistos, interesses em Tingui e Cabral.');
    await sendText(from, 'Lead da brurodrigues2016 enviado para a Franciele.');
    return;
  }
  if (sameWa(from, JEAN_PESSOAL) && norm(text).includes('envia lead franciele')) {
    const lead=Object.values(state.leads).filter(l=>l.status==='em_qualificacao'||l.status==='aguardando_consultora_online').sort((a,b)=>b.createdAt.localeCompare(a.createdAt))[0];
    if(lead){const conv=state.conversations[normalizeWa(lead.phone)];await forwardLead(lead,conv,{consultoraForcada:CONSULTORAS[0],motivo:'pedido do Jean'});await sendText(from,`Lead ${lead.name||''} enviado para a Franciele.`);}
    else await sendText(from,'Nenhum lead aguardando encaminhamento.');
    return;
  }
  if (sameWa(from, JEAN_PESSOAL) && norm(text).includes('envia lead isabele')) {
    const lead=Object.values(state.leads).filter(l=>l.status==='em_qualificacao'||l.status==='aguardando_consultora_online').sort((a,b)=>b.createdAt.localeCompare(a.createdAt))[0];
    if(lead){const conv=state.conversations[normalizeWa(lead.phone)];await forwardLead(lead,conv,{consultoraForcada:CONSULTORAS[1],motivo:'pedido do Jean'});await sendText(from,`Lead ${lead.name||''} enviado para a Isabele.`);}
    else await sendText(from,'Nenhum lead aguardando encaminhamento.');
    return;
  }
  if (sameWa(from, JEAN_PESSOAL) && norm(text).includes('envia gabriel isabele')) {
    await sendText(CONSULTORAS[1].wa, 'Novo lead (indicação Chaves na Mão, encaminhado pelo Jean):\nNome: Gabriel\nTelefone: +55 31 97523-3033 (https://wa.me/5531975233033)\nE-mail: nascimentogabrieloliveira@hotmail.com\nProcura: alugar casa/sobrado, 3 quartos, ~225,8 m², Pilarzinho/Curitiba, valor aproximado R$ 5.000. Sem imóvel clicado — pode chamar direto, por favor?');
    await sendText(from, 'Gabriel encaminhado para a Isabele.');
    return;
  }
  if (sameWa(from, JEAN_PESSOAL) && norm(text).includes('novidade equipe')) {
    await sendText(CONSULTORAS[0].wa, 'Novidade: agora você também pode me consultar direto por aqui. Manda "meus leads", "leads A" ou "status [nome do cliente]". Para atualizar, escreve por exemplo: "atualiza status Maria visita agendada". Também vale "proposta feita", "fechou" ou "perdeu". Você vê só os seus leads. Testa aí e me fala se respondeu certinho!');
    await sendText(CONSULTORAS[1].wa, 'Novidade: agora você também pode me consultar direto por aqui. Manda "meus leads", "leads A" ou "status [nome do cliente]". Para atualizar, escreve por exemplo: "atualiza status Maria visita agendada". Também vale "proposta feita", "fechou" ou "perdeu". Você vê só os seus leads. Testa aí e me fala se respondeu certinho!');
    await sendText(SETORES.financeiro.wa, 'Novidade: agora vocês também podem me consultar direto por aqui. Mandem "recados de hoje" para ver os recados do setor e respondam "recebido" para confirmar. Testem aí e me falem se respondeu certinho!');
    await sendText(from, 'Novidade enviada para Franciele, Isabele e Financeiro.');
    return;
  }
  if (sameWa(from, JEAN_PESSOAL) && norm(text).includes('apresentacao equipe')) {
    const msg = (nome) => `Oi, ${nome}! Aqui é a Júlia, do pré-atendimento e consultoria da Jb9. Sou a nova atendente do WhatsApp da empresa: recebo os clientes a qualquer hora, entendo o que procuram (prazo, valor, bairro, garantia), explico nosso modelo de consultoria e encaminho o lead validado para a consultora da vez, com tudo registrado. Recados de financeiro/administrativo eu direciono ao setor certo. Para receber meus encaminhamentos, é só manter essa conversa aberta e responder meu check-in das 9h. Qualquer dúvida, me chama por aqui!`;
    await sendText(CONSULTORAS[0].wa, msg('Franciele'));
    await sendText(CONSULTORAS[1].wa, msg('Isabele'));
    await sendText(SETORES.financeiro.wa, msg('pessoal do Financeiro'));
    await sendText(from, 'Apresentação enviada para Franciele, Isabele e Financeiro.');
    return;
  }

  // Jean no número pessoal, fora dos comandos-gatilho acima: reconhece e
  // pergunta o que ele precisa. Nunca entra em qualificação de lead,
  // mesmo que exista lead antigo dele aberto no estado.
  if (sameWa(from, JEAN_PESSOAL)) {
    await responderJean(from, text || '');
    return;
  }

  const key = normalizeWa(from);
  const conv = state.conversations[key] || (state.conversations[key] = {
    phone: from, name: name || null, stage: 'novo', leadId: null,
    firstAt: new Date().toISOString(), optOut: false,
  });
  if (name) conv.name = name;
  conv.lastInboundAt = new Date().toISOString();

  let kind = triage(text || '');
  const existing = findOpenLeadByPhone(from);
  // conversa já aberta com a Júlia não desvia para setor — exceto cobrança
  // de repasse/boleto ou aluguel não recebido, que vai sempre ao Financeiro
  if (existing && (kind === 'administrativo' || kind === 'financeiro') && !isFinanceiroForte(text || '')) kind = 'lead';
  // quem já está em conversa/qualificação continua nela, mesmo respondendo
  // algo sem sinal novo de lead ("ok", "pode ser", etc.)
  if (existing && kind === 'desconhecido') kind = 'lead';

  if (kind === 'optout') {
    conv.optOut = true; conv.stage = 'optout';
    if (existing) { existing.status = 'optout'; existing.followups = existing.followups.map((f) => ({ ...f, cancelled: true })); }
    saveStateSoon();
    await sendText(from, 'Tudo bem, não te chamo mais por aqui. Se precisar de imóvel no futuro, é só me chamar. Obrigada!');
    return;
  }
  if (conv.optOut && kind !== 'lead') return;

  // Sem contexto ainda: dialogar para entender a necessidade antes de
  // qualquer abordagem padrão. Não cria lead nem roteia no escuro.
  if (kind === 'desconhecido') {
    await responderDescoberta(conv, from, text || '');
    return;
  }

  if (kind === 'vistoria') {
    state.sectorRoutings.push({ at: new Date().toISOString(), setor: 'vistoria', from, name: conv.name, text });
    saveStateSoon();
    await sendText(from, `Oi${conv.name ? ', ' + conv.name.split(' ')[0] : ''}! Aqui é a Júlia, do pré-atendimento da Jb9. Dúvida de vistoria é com a Nicoly, nossa vistoriadora: já passei seu recado para ela com seu telefone, e ela te retorna.`);
    if (NICOLE_WA) {
      await sendText(NICOLE_WA, `Dúvida de vistoria (WhatsApp da empresa):\nNome: ${conv.name || 'não informado'}\nTelefone: +${from}\nMensagem: ${text}`);
    } else {
      await sendText(JEAN_COMERCIAL_NOVO, `Dúvida de vistoria para a Nicoly (contato dela ainda não vinculado na Júlia):\nNome: ${conv.name || 'não informado'}\nTelefone: +${from}\nMensagem: ${text}`);
    }
    log('Triagem -> vistoria (Nicoly)', from, NICOLE_WA ? 'direto' : 'via Jean');
    return;
  }
  if (kind === 'financeiro' || kind === 'administrativo') {
    const setor = SETORES[kind];
    state.sectorRoutings.push({ at: new Date().toISOString(), setor: kind, from, name: conv.name, text });
    saveStateSoon();
    const forte = kind === 'financeiro' && isFinanceiroForte(text || '');
    await sendText(from, forte
      ? `Oi${conv.name ? ', ' + conv.name.split(' ')[0] : ''}! Aqui é a Júlia, do pré-atendimento da Jb9. Entendi a urgência: já encaminhei sua mensagem ao nosso Financeiro com seu telefone para verificarem o repasse/boleto. Se preferir chamar direto: https://wa.me/${setor.wa}`
      : `Oi${conv.name ? ', ' + conv.name.split(' ')[0] : ''}! Aqui é a Júlia, do pré-atendimento da Jb9. Isso é com ${setor.responsavel ? `o ${setor.responsavel}, do nosso ${setor.nome}` : `o nosso ${setor.nome}`}, já passei seu recado com seu telefone. Se preferir chamar direto: https://wa.me/${setor.wa}`);
    await sendText(setor.wa, `${setor.responsavel ? `Recado para o ${setor.responsavel} ` : 'Recado '}do WhatsApp da empresa (${kind}${forte ? ' — cobrança repasse/boleto/aluguel não recebido' : ''}):\nNome: ${conv.name || 'não informado'}\nTelefone: +${from} (https://wa.me/${from})\nMensagem: ${text}`);
    log('Triagem ->', kind, from);
    return;
  }
  if (kind === 'recado_jean' || conv.stage === 'aguardando_recado_jean') {
    // Secretária do Jean (Jean, 2026-12-16): o que vier para ele, a Júlia
    // atende, entende o assunto e encaminha. Se a pessoa só pediu para
    // falar com o Jean sem dizer o assunto, pergunta antes de encaminhar.
    const soPediuJean = kind === 'recado_jean' && conv.stage !== 'aguardando_recado_jean' && !existing
      && norm(text).replace(/^(oi|ola|bom dia|boa tarde|boa noite)[,.! ]*/, '').length < 45
      && !/\b(sobre|referente|assunto|proposta|contrato|imovel|aluguel|venda|reuniao|documento)\b/.test(norm(text));
    if (soPediuJean) {
      conv.stage = 'aguardando_recado_jean';
      saveStateSoon();
      await sendText(from, `Claro${conv.name ? ', ' + conv.name.split(' ')[0] : ''}! Aqui é a Júlia, da Jb9. O Jean está em atendimento agora, mas eu anoto e passo para ele na hora. Sobre o que você quer falar com ele?`);
      return;
    }
    conv.stage = 'recado_jean_enviado';
    state.recados.push({ at: new Date().toISOString(), from, name: conv.name, text });
    saveStateSoon();
    await sendText(from, 'Perfeito, anotei e já encaminhei para o Jean com seu telefone. Ele te retorna assim que sair do atendimento.');
    await sendText(JEAN_COMERCIAL_NOVO, `Recado para você (WhatsApp da empresa):\nNome: ${conv.name || 'não informado'}\nTelefone: +${from} (https://wa.me/${from})\nMensagem: ${text}`);
    log('Recado para Jean de', from);
    return;
  }

  // cliente repetido: já encaminhado e chamando de novo (outro imóvel/canal)
  if (existing && existing.status === 'encaminhado' && existing.consultora) {
    const d = extractData(text || '', {});
    const outroImovel = d.imovel && existing.data.imovel && d.imovel !== existing.data.imovel;
    if (conv.stage === 'aguardando_escolha_consultora') {
      const t = norm(text);
      const atual = consultoraById(existing.consultora);
      if (/\b(outra|trocar|mudar|prefiro outra)\b/.test(t)) {
        const nova = otherConsultora(existing.consultora);
        existing.history.push({ at: new Date().toISOString(), evento: `cliente pediu outra consultora: ${atual.nome} -> ${nova.nome}` });
        conv.stage = 'encaminhado';
        await forwardLead(existing, conv, { consultoraForcada: nova, motivo: 'cliente pediu outra consultora' });
      } else {
        conv.stage = 'encaminhado';
        await sendText(from, `Combinado, já pedi para a ${atual.nome} te retornar.`);
        await sendText(atual.wa, `Cliente ${existing.name || ''} (+${from}) chamou de novo no WhatsApp da empresa e pediu seu retorno. Lead ${existing.data.imovel || ''}.`);
      }
      saveStateSoon();
      return;
    }
    if (outroImovel || d.imovel || /https?:\/\//.test(text || '')) {
      const atual = consultoraById(existing.consultora);
      if (d.imovel) existing.data.imovelExtra = d.imovel;
      conv.stage = 'aguardando_escolha_consultora';
      saveStateSoon();
      await sendText(from, `Oi${conv.name ? ', ' + conv.name.split(' ')[0] : ''}! Vi aqui que você já está sendo atendido pela nossa consultora ${atual.nome}. Quer que eu peça para ela te retornar, ou prefere que outra consultora assuma seu atendimento?`);
      log('Cliente repetido:', from, 'consultora atual', atual.nome);
      return;
    }
  }

  // já registrado (aguardando consultora online ou já encaminhado) e
  // voltando a falar: Júlia continua respondendo dúvidas de verdade,
  // sem frase genérica repetida e sem criar lead duplicado.
  if (existing && (existing.status === 'aguardando_consultora_online' || existing.status === 'encaminhado')) {
    await responderPosEncaminhamento(existing, conv, from, text || '');
    return;
  }

  // lead novo ou em qualificação
  let lead = existing && existing.status !== 'encaminhado' ? existing : null;
  const isNew = !lead;
  if (isNew) {
    const dadosIniciais = extractData(text || '', {});
    lead = newLead(from, conv.name, dadosIniciais, dadosIniciais.canal === 'instagram' ? 'instagram' : 'whatsapp');
    conv.leadId = lead.id;
    conv.stage = 'novo';
  } else {
    extractData(text || '', lead.data);
    lead.lastInboundAt = new Date().toISOString();
    scheduleFollowups(lead); // respondeu: repescagem recomeça daqui
  }
  lead.history.push({ at: new Date().toISOString(), de: 'cliente', texto: (text || '').slice(0, 300) });
  if (/atendente humano|atendimento humano|falar com (um )?(humano|agente|atendente|consultora|corretor)/.test(norm(text))) lead.pediuHumanoEm = new Date().toISOString();

  const faq = faqReply(text || '', lead.data);
  if (isNew) {
    const primeiroNome = conv.name ? ', ' + conv.name.split(' ')[0] : '';
    const imovelTxt = lead.data.imovel ? ` sobre o imóvel ${lead.data.imovel}` : '';
    if (lead.data.tipo === 'captacao') {
      await sendText(from, `Olá${primeiroNome}! Aqui é a Júlia, do pré-atendimento e consultoria da Jb9 Imóveis${lead.origem === 'instagram' ? ', vi que você veio pelo nosso Instagram' : ''}. Que bom que quer deixar seu imóvel com a gente! Só preciso de duas informações rapidinhas e já passo para a consultora te chamar.`);
    } else {
      await sendText(from, `Olá${primeiroNome}! Aqui é a Júlia, do pré-atendimento e consultoria da Jb9 Imóveis. Vi seu interesse${imovelTxt} e vou te ajudar a entender se ele é o ideal para você. A gente localiza o imóvel certo para você: se esse não for o ideal, pode me mandar links de outros, até de outras imobiliárias, que tentamos trazer para você.`);
    }
  }
  // Júlia IA (Gemini): conversa e coleta; regras duras seguem no código.
  // Se a IA não estiver configurada ou falhar, cai para FAQ + roteiro.
  const ai = await geminiQualify(conv, lead, text || '');
  if (ai) {
    applyAiData(lead, ai.dados);
    lead.history.push({ at: new Date().toISOString(), de: 'julia', texto: ai.reply.slice(0, 500) });
    const completo = !nextQuestion(lead);
    if (ai.encaminhar || completo) {
      if (!lead.data.modeloExplicado && lead.data.tipo !== 'venda' && lead.data.tipo !== 'captacao') {
        lead.data.modeloExplicado = true;
        await sendText(from, 'Só para você saber como trabalhamos: reserva de 50% do aluguel para segurar o imóvel, na assinatura os outros 50% e os 3 cauções, e o próximo aluguel só 30 dias depois da entrada. Sem outras taxas além da vistoria.');
      }
      await forwardLead(lead, conv);
    } else {
      await sendText(from, ai.reply);
    }
    saveStateSoon();
    return;
  }
  if (faq) await sendText(from, faq);
  const aiReply = await aiHook({ phone: from, name: conv.name, text, lead: { data: lead.data, status: lead.status }, stage: conv.stage });
  if (aiReply) { await sendText(from, aiReply); saveStateSoon(); return; }
  await handleLeadMessage(conv, lead, text || '');
  saveStateSoon();
}

// ---------- agendador: check-in, SLA, repescagem ----------
async function tick(now = new Date()) {
  if (!JULIA_ENABLED) return;
  const { date, hour, minute, weekday } = spParts(now);
  const diaUtil = !['Sat', 'Sun'].includes(weekday);
  // Check-in do Jean no Comercial Novo: todo dia às 9h (inclusive fim de
  // semana), para manter a janela de 24h de entregas sempre aberta.
  if (hour === 9 && minute < 15) await enviarCheckinJean('diário 9h');
  // check-in 9h / lembrete 9h15 (dias úteis)
  if (diaUtil && hour === 9 && minute < 15 && state.checkinSent[date] !== true) {
    state.checkinSent[date] = true; saveStateSoon();
    for (const c of CONSULTORAS) await sendTemplate(c.wa, TEMPLATES.checkin, [c.nome]);
  }
  if (diaUtil && hour === 9 && minute >= 15 && state.checkinReminded[date] !== true) {
    state.checkinReminded[date] = true; saveStateSoon();
    const online = checkedInToday(now).map((c) => c.id);
    for (const c of CONSULTORAS) if (!online.includes(c.id)) await sendTemplate(c.wa, TEMPLATES.checkin, [c.nome]);
  }
  for (const lead of Object.values(state.leads)) {
    // Pediu atendente humano e ficou 5 min sem responder: encaminha já,
    // mesmo com a qualificação incompleta (regra do Jean, 2026-12-11).
    if (lead.status === 'em_qualificacao' && lead.humanRequestedAt && lead.lastInboundAt
        && (now - new Date(lead.lastInboundAt)) >= 5 * 60000) {
      const conv = state.conversations[normalizeWa(lead.phone)];
      log('Humano + silêncio 5 min: encaminhando lead', lead.id);
      await forwardLead(lead, conv, { motivo: 'pediu humano e ficou 5 min sem responder' });
      continue;
    }
    // SLA: lembrete 5 min, reatribuição 10 min sem OK
    if (lead.status === 'encaminhado' && !lead.sla.ackAt && lead.assignedAt) {
      const mins = (now - new Date(lead.assignedAt)) / 60000;
      const atual = consultoraById(lead.consultora);
      if (mins >= 5 && !lead.sla.remindedAt && atual) {
        lead.sla.remindedAt = now.toISOString(); saveStateSoon();
        await sendText(atual.wa, `Lembrete: o lead ${lead.name || ''} (${lead.data.imovel || 'imóvel'}) está aguardando seu OK há ${Math.floor(mins)} min. Toque em "Recebido, vou chamar" para receber os detalhes.`);
      }
      if (mins >= 10 && atual) {
        const outra = otherConsultora(lead.consultora);
        const outraOnline = checkedInToday(now).some((c) => c.id === outra.id);
        if (outraOnline) {
          lead.sla.reassignments.push({ at: now.toISOString(), de: atual.id, para: outra.id, motivo: 'sem OK em 10 min' });
          const conv = state.conversations[normalizeWa(lead.phone)];
          log('SLA: reatribuindo lead', lead.id, atual.nome, '->', outra.nome);
          await forwardLead(lead, conv, { consultoraForcada: outra, motivo: 'SLA 10 min' });
        } else if (!lead.sla.escalatedAt) {
          lead.sla.escalatedAt = now.toISOString(); saveStateSoon();
          await sendText(JEAN_COMERCIAL_NOVO, `Lead aguardando OK há ${Math.floor(mins)} min com ${atual.nome} e a outra consultora não fez check-in.`);
        }
      }
    }
    if (lead.status === 'em_qualificacao' && lead.pediuHumanoEm && (now - new Date(lead.lastInboundAt || lead.pediuHumanoEm)) / 60000 >= 5) {
      const conv = state.conversations[normalizeWa(lead.phone)];
      log('Pediu humano e silenciou 5 min, encaminhando lead', lead.id);
      await forwardLead(lead, conv, { motivo: 'pediu humano' });
      continue;
    }
    // Silêncio na qualificação: demorou a responder -> encaminha com o que
    // já foi coletado para não ficar sem diálogo (Jean, 2026-12-13).
    if (lead.status === 'em_qualificacao' && lead.lastInboundAt && hasLeadData(lead)
        && (now - new Date(lead.lastInboundAt)) >= QUALIF_STALL_MIN * 60000) {
      const conv = state.conversations[normalizeWa(lead.phone)];
      lead.encaminhadoPorSilencio = { em: now.toISOString(), aposMin: QUALIF_STALL_MIN, fase: conv?.stage || null };
      log('Silêncio na qualificação: encaminhando lead', lead.id);
      await forwardLead(lead, conv, { motivo: `silêncio ${QUALIF_STALL_MIN} min na qualificação` });
      continue;
    }
    // repescagem
    if (lead.status === 'em_qualificacao') {
      for (const f of lead.followups) {
        if (f.sentAt || f.cancelled || new Date(f.at) > now) continue;
        f.sentAt = now.toISOString(); saveStateSoon();
        const nome = lead.name ? lead.name.split(' ')[0] : 'tudo bem';
        if (f.kind === 'audio_2h') {
          if (AUDIO_REPESCAGEM_URL) await sendAudio(lead.phone, AUDIO_REPESCAGEM_URL);
          await sendText(lead.phone, `Oi, ${nome}! Ficou alguma dúvida sobre o imóvel${lead.data.imovel ? ' ' + lead.data.imovel : ''}? Me conta o que você procura que eu te ajudo a achar o ideal.`);
        } else if (f.kind === 'texto_24h') {
          await sendText(lead.phone, `Oi, ${nome}! Passando para saber se você ainda está buscando imóvel. Se esse não for o ideal, me diz bairro e valor que eu procuro outras opções para você, inclusive no nosso site.`);
        } else if (f.kind === 'template_dia3') {
          await sendTemplate(lead.phone, TEMPLATES.repescagem_dia3, [nome, lead.data.imovel || 'imóvel de interesse']);
        } else if (f.kind === 'template_dia7') {
          await sendTemplate(lead.phone, TEMPLATES.repescagem_dia7, [nome, lead.data.tipo === 'venda' ? 'comprar' : 'alugar']);
        } else if (f.kind === 'template_dia14') {
          await sendTemplate(lead.phone, TEMPLATES.repescagem_dia14, [nome]);
          lead.status = 'sem_resposta_arquivado';
        }
        log('Repescagem', f.kind, 'lead', lead.id);
      }
    }
  }
  saveStateSoon();
}

// ---------- HTTP ----------
function statusSummary() {
  const leads = Object.values(state.leads);
  const byStatus = {};
  for (const l of leads) byStatus[l.status] = (byStatus[l.status] || 0) + 1;
  const day = spParts().date;
  return {
    ok: true,
    fase: 2,
    julia_enabled: JULIA_ENABLED,
    dry_run: DRY_RUN,
    whatsapp_token_configured: !!WHATSAPP_TOKEN, // nunca expor o valor
    phone_number_id: PHONE_NUMBER_ID,
    audio_repescagem_configured: !!AUDIO_REPESCAGEM_URL,
    vistoria_nicole_configured: !!NICOLE_WA,
    ai_hook_configured: !!AI_WEBHOOK_URL,
    gemini_configured: !!GEMINI_API_KEY,
    estado_persistente: STATE_PERSISTENT,
    gemini_model: GEMINI_API_KEY ? GEMINI_MODEL : null,
    julia_versao: JULIA_VERSAO,
    gemini_uso: geminiUsageSummary(),
    templates: TEMPLATES,
    consultoras: CONSULTORAS.map((c) => ({ nome: c.nome, checkin_hoje: !!(state.checkins[day] || {})[c.id], planilha_checkin_hoje: planilhaRecebidaHoje(c.id, day), checkin_aguardando_planilha: !!((state.checkinPendentePlanilha || {})[day] || {})[c.id] })),
    roleta_proxima: CONSULTORAS[state.roleta.nextIndex].nome,
    midias_pendentes_jean: (state.midiasParaJean || []).filter((r) => !r.entregueEm).map((r) => ({ nome: r.name, telefone: r.from, tipo: r.mediaType, recebida_em: r.recebidaEm, tentativas: r.tentativas, ultimo_erro: r.ultimoErro })),
    planilhas_pendentes_jean: (state.planilhasParaJean || []).filter((r) => !r.entregueEm).map((r) => ({ consultora: r.consultoraNome, arquivo: r.filename, recebida_em: r.recebidaEm, tentativas: r.tentativas, ultimo_erro: r.ultimoErro })),
    planilhas_entregues_jean: (state.planilhasParaJean || []).filter((r) => r.entregueEm).length,
    conferencia_planilhas: state.ultimaConferenciaPlanilhas || {},
    relatorios_planilha_pendentes: (state.planilhasParaJean || []).filter((r) => r.conferencia && !r.conferencia.relatorioEntregueEm).length,
    jean_checkin: {
      enviado_hoje: !!(state.jeanCheckinSent || {})[day],
      ultimo_envio: Object.values(state.jeanCheckinSent || {}).sort().pop() || null,
      respondido_hoje: !!(state.jeanCheckinRespondido || {})[day],
      ultima_resposta: Object.values(state.jeanCheckinRespondido || {}).sort().pop() || null,
    },
    leads_total: leads.length,
    leads_detalhe: leads.map(l=>{
      const conv = state.conversations[normalizeWa(l.phone)] || {};
      const lastIn = l.lastInboundAt ? new Date(l.lastInboundAt) : null;
      return {
        nome: l.data?.nome || l.name || null,
        telefone: l.phone,
        status: l.status,
        fase: conv.stage || null,
        ultima_interacao: l.updatedAt || l.createdAt || null,
        ultima_mensagem_cliente: l.lastInboundAt || null,
        minutos_sem_responder: lastIn ? Math.floor((Date.now() - lastIn) / 60000) : null,
        dados_coletados: Object.fromEntries(Object.entries(l.data || {}).filter(([, v]) => v !== null && v !== undefined && v !== '')),
        encaminhado_por_silencio: l.encaminhadoPorSilencio || null,
        consultora: l.consultora || null,
        reatribuicoes: l.sla?.reassignments || [],
      };
    }),
    leads_por_status: byStatus,
    conversas: Object.keys(state.conversations).length,
    recados_jean: state.recados.length,
    triagens_setor: state.sectorRoutings.length,
    sla_aguardando_ok: leads.filter((l) => l.status === 'encaminhado' && !l.sla.ackAt).length,
    followups_pendentes: leads.reduce((n, l) => n + l.followups.filter((f) => !f.sentAt && !f.cancelled).length, 0),
    envios_registrados: state.outbox.length,
    nota: 'Estado em arquivo local (efêmero no Railway); planilha Leads Jb9 é o banco durável.',
  };
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (req.method === 'GET' && url.pathname === '/webhook') {
    const mode = url.searchParams.get('hub.mode');
    const token = url.searchParams.get('hub.verify_token');
    const challenge = url.searchParams.get('hub.challenge');
    if (mode === 'subscribe' && token && token === VERIFY_TOKEN) {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(challenge);
      log('Webhook verificado pela Meta');
    } else { res.writeHead(403); res.end('Forbidden'); }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/webhook') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('OK'); // responde rápido; a Meta retenta se demorar
      if (!verifySignature(raw, req.headers['x-hub-signature-256'])) {
        log('Assinatura inválida — mensagem ignorada');
        return;
      }
      (async () => {
        try {
          const body = JSON.parse(raw.toString('utf8'));
          for (const entry of body.entry || []) {
            for (const change of entry.changes || []) {
              const value = change.value || {};
              const contacts = value.contacts || [];
              for (const m of value.messages || []) {
                if (state.processedMessageIds.includes(m.id)) { log('Mensagem duplicada, ignorada:', m.id); continue; }
                state.processedMessageIds.push(m.id);
                if (state.processedMessageIds.length > 2000) state.processedMessageIds = state.processedMessageIds.slice(-2000);
                const contact = contacts.find((c) => c.wa_id === m.from) || {};
                const mediaObj = m[m.type] || null;
                const text = m.text?.body || m.button?.text || m.interactive?.button_reply?.title || m.interactive?.list_reply?.title || mediaObj?.caption || null;
                const media = ['image','document','audio','video','sticker'].includes(m.type) && mediaObj?.id ? { type: m.type, id: mediaObj.id, filename: mediaObj.filename || null, mime: mediaObj.mime_type || null } : null;
                const detalhe = m.type === 'unsupported' || !text ? JSON.stringify({ errors: m.errors || null, chaves: Object.keys(m) }).slice(0, 500) : null;
                const lead = {
                  received_at: new Date().toISOString(), message_id: m.id, from: m.from,
                  name: contact.profile?.name || null, type: m.type, text, timestamp: m.timestamp, detalhe,
                };
                if (saveLead(lead)) log('Mensagem salva:', lead.from, lead.name, lead.text);
                saveStateSoon();
                await handleInbound({ from: m.from, name: lead.name, text, type: m.type, media, detalhe });
              }
              if (value.statuses) log('Status:', JSON.stringify(value.statuses).slice(0, 300));
            }
          }
        } catch (e) { log('Erro ao processar POST:', e.message); }
      })();
    });
    return;
  }

  if (req.method === 'GET' && (url.pathname === '/privacy' || url.pathname === '/politica-de-privacidade')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Política de Privacidade — Jb9 Imóveis</title></head><body style="font-family:system-ui,Arial,sans-serif;max-width:760px;margin:40px auto;padding:0 20px;line-height:1.6;color:#222"><h1>Política de Privacidade — Jb9 Imóveis</h1><p>Última atualização: 11 de dezembro de 2026.</p><p>A Jb9 Imóveis Ltda respeita a sua privacidade e trata dados pessoais conforme a Lei Geral de Proteção de Dados (Lei nº 13.709/2018 — LGPD).</p><h2>Dados que coletamos</h2><p>Quando você entra em contato conosco, inclusive pelo WhatsApp, podemos coletar nome, número de telefone, e-mail e o conteúdo das mensagens trocadas, além de informações sobre o imóvel de seu interesse.</p><h2>Como usamos os dados</h2><p>Usamos esses dados para atender você, responder dúvidas, apresentar imóveis, agendar visitas, encaminhar seu contato ao corretor responsável e cumprir obrigações legais e contratuais. Não vendemos seus dados pessoais.</p><h2>Compartilhamento</h2><p>Podemos compartilhar dados apenas com corretores e setores da Jb9 Imóveis envolvidos no seu atendimento, com prestadores necessários à operação dos nossos canais de comunicação (como a Meta/WhatsApp) e quando exigido por lei ou autoridade competente.</p><h2>Seus direitos</h2><p>Você pode solicitar confirmação, acesso, correção, anonimização, bloqueio ou eliminação dos seus dados pessoais, bem como revogar consentimentos, pelo e-mail contato@jb9.com.br.</p><h2>Segurança e retenção</h2><p>Adotamos medidas razoáveis de segurança e mantemos os dados apenas pelo tempo necessário ao atendimento e ao cumprimento de obrigações legais.</p><h2>Contato</h2><p>Jb9 Imóveis Ltda — contato@jb9.com.br</p></body></html>`);
    return;
  }

  // Indicação de portal (Jean, 28/12): não é lead de fato, é match de
  // características distribuído às imobiliárias. Vai direto para a roleta,
  // sinalizado como indicação, e a consultora chama direto — a Júlia NÃO
  // chama o cliente (não houve imóvel clicado nem link direto).
  if (req.method === 'POST' && url.pathname === '/indicacao-portal') {
    if (!process.env.ADMIN_KEY || req.headers['x-admin-key'] !== process.env.ADMIN_KEY) { res.writeHead(403); res.end('Forbidden'); return; }
    const chunks=[]; req.on('data',c=>chunks.push(c));
    req.on('end', async () => {
      try {
        const b=JSON.parse(Buffer.concat(chunks).toString()||'{}');
        const phone=normalizeWa(String(b.telefone||''));
        if(!phone){res.writeHead(400,{'Content-Type':'application/json'});res.end(JSON.stringify({ok:false,erro:'telefone'}));return;}
        const existing=Object.values(state.leads).find(l=>sameWa(l.phone,phone)||(b.email&&String(l.data.email||'').toLowerCase()===String(b.email).toLowerCase()));
        if(existing){res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({ok:true,duplicado:true,lead:existing.id,consultora:existing.consultora}));return;}
        const lead=newLead(phone,b.nome||null,{indicacaoPortal:true,procura:b.procura||null,valor:b.valor||null,email:b.email||null,tipo:b.tipo||'locacao'},b.origem||'indicacao-portal');
        lead.followups=lead.followups.map(f=>({...f,cancelled:true}));
        const consultora=pickConsultora();
        if(!consultora){
          lead.status='aguardando_consultora_online'; saveStateSoon();
          res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({ok:true,lead:lead.id,aguardando_consultora_online:true}));return;
        }
        lead.consultora=consultora.id; lead.assignedAt=new Date().toISOString(); lead.status='encaminhado';
        saveStateSoon();
        await sendTemplate(consultora.wa,TEMPLATES.novo_lead_consultora,[consultora.nome,lead.name||'cliente','indicação do portal']);
        await sendText(consultora.wa,`INDICAÇÃO DO PORTAL (não é lead de imóvel clicado — match de características, pode chamar direto):\nNome: ${lead.name||'não informado'}\nTelefone: +${displayWa(phone)} (https://wa.me/${displayWa(phone)})${b.email?`\nE-mail: ${b.email}`:''}${b.procura?`\nProcura: ${b.procura}`:''}${b.valor?`\nValor aproximado: R$ ${Number(b.valor).toLocaleString('pt-BR')}`:''}\nOrigem: ${b.origem||'indicação de portal'}`);
        await sendText(JEAN_COMERCIAL_NOVO,`Indicação do portal encaminhada para ${consultora.nome} às ${horaSP()}.`);
        res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({ok:true,lead:lead.id,consultora:consultora.nome}));
      } catch(e){res.writeHead(500,{'Content-Type':'application/json'});res.end(JSON.stringify({ok:false,erro:e.message}));}
    });
    return;
  }

  if (req.method === 'POST' && url.pathname === '/lead-email') {
    if (!process.env.ADMIN_KEY || req.headers['x-admin-key'] !== process.env.ADMIN_KEY) { res.writeHead(403); res.end('Forbidden'); return; }
    const chunks=[]; req.on('data',c=>chunks.push(c));
    req.on('end', async () => {
      try {
        const b=JSON.parse(Buffer.concat(chunks).toString()||'{}');
        const phone=normalizeWa(String(b.telefone||''));
        if(!phone){res.writeHead(400,{'Content-Type':'application/json'});res.end(JSON.stringify({ok:false,erro:'telefone'}));return;}
        const existing=Object.values(state.leads).find(l=>sameWa(l.phone,phone)||(b.email&&String(l.data.email||'').toLowerCase()===String(b.email).toLowerCase()));
        if(existing){
          // Reparo: lead ingerido sem DDI (telefone inválido p/ Meta) — corrige
          // o número, recria a conversa e reenvia o primeiro contato uma vez.
          if(!String(existing.phone).startsWith('55')){
            delete state.conversations[normalizeWa(existing.phone)];
            existing.phone=phone;
            existing.status='em_qualificacao'; existing.encaminhadoPorSilencio=null;
            state.conversations[phone]={name:b.nome||existing.name||null,leadId:existing.id,stage:'novo',lastAt:new Date().toISOString()};
            saveStateSoon();
            const nomeRep=(b.nome||existing.name||'tudo bem').split(' ')[0];
            await sendTemplate(phone,TEMPLATES.primeiro_contato_email,[nomeRep,await linkImovel(b)]);
            const consRep=CONSULTORAS.find(c=>c.id===existing.consultora);
            if(consRep) await sendText(consRep.wa,`Correção de telefone do lead ${existing.name||nomeRep}: o número certo é https://wa.me/${displayWa(phone)} — ignore o link anterior sem DDI. A Júlia chamou o cliente de novo para qualificar e te reenvia com os dados.`);
            res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({ok:true,duplicado:true,reparado:true,lead:existing.id}));return;
          }
          res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({ok:true,duplicado:true,lead:existing.id}));return;
        }
        const lead=newLead(phone,b.nome||null,{imovel:b.imovel||null,valor:b.valor||null,email:b.email||null,tipo:b.tipo||'locacao'},b.origem||'email');
        state.conversations[phone]={name:b.nome||null,leadId:lead.id,stage:'novo',lastAt:new Date().toISOString()};
        saveStateSoon();
        const nome=(b.nome||'tudo bem').split(' ')[0];
        await sendTemplate(phone,TEMPLATES.primeiro_contato_email,[nome,await linkImovel(b)]);
        res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({ok:true,lead:lead.id}));
      } catch(e){res.writeHead(500,{'Content-Type':'application/json'});res.end(JSON.stringify({ok:false,erro:e.message}));}
    });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, verify_token_configured: !!VERIFY_TOKEN, julia_enabled: JULIA_ENABLED, whatsapp_token_configured: !!WHATSAPP_TOKEN }));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/status') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(statusSummary(), null, 2));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/leads') {
    let leads = [];
    try {
      if (fs.existsSync(LEADS_FILE)) {
        leads = fs.readFileSync(LEADS_FILE, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      }
    } catch {}
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(leads, null, 2));
    return;
  }

  // Só em DRY_RUN: dispara o agendador com relógio simulado (testes locais)
  if (req.method === 'POST' && url.pathname === '/__tick' && DRY_RUN) {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      let now = new Date();
      try { const b = JSON.parse(Buffer.concat(chunks).toString() || '{}'); if (b.now) now = new Date(b.now); } catch {}
      await tick(now);
      saveState();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, now: now.toISOString() }));
    });
    return;
  }

  res.writeHead(404);
  res.end('Not found');
});

if (require.main === module) {
  server.listen(PORT, () => {
    log(`Webhook ouvindo na porta ${PORT} — Júlia ${JULIA_ENABLED ? 'ligada' : 'desligada'}, envio ${DRY_RUN ? 'DRY_RUN' : WHATSAPP_TOKEN ? 'real (token configurado)' : 'sem token (só registra)'}`);
    setInterval(() => tick().catch((e) => log('tick erro:', e.message)), TICK_MS);
  });
}

module.exports = { server, triage, classifyABC, extractData, faqReply, statusSummary, applyAiData, juliaSystemPrompt, isPortalRelay, hasLeadData, displayWa, parsePlanilhaBuffer, parseCsvText, conferirPlanilha, formatarRelatorioPlanilha, enviarCheckinJean, parseTransferCommand, findLeadForTransfer, transferLeadManual, _state: () => state };
