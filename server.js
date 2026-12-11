// Nyx / Jean — WhatsApp Cloud API webhook (Meta, direto, sem BSP)
// Sem dependências externas: só Node.js nativo (http + crypto).
// GET  /webhook  -> verificação da Meta (hub.challenge)
// POST /webhook  -> recebe mensagens, valida assinatura, salva em leads.jsonl
// GET  /health   -> checagem rápida
// GET  /leads    -> lista os leads recebidos (JSON, uso interno)
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const VERIFY_TOKEN = process.env.VERIFY_TOKEN || '';
const APP_SECRET = process.env.APP_SECRET || ''; // App Settings > Basic, só para validar assinatura
const LEADS_FILE = path.join(__dirname, 'leads.jsonl');

function log(...a) { console.log(new Date().toISOString(), ...a); }

function verifySignature(rawBody, signature) {
  if (!APP_SECRET) return true; // sem app secret configurado: aceita (só para teste local)
  if (!signature || !signature.startsWith('sha256=')) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', APP_SECRET).update(rawBody).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function saveLead(lead) {
  // Deduplica por id da mensagem da Meta
  try {
    if (fs.existsSync(LEADS_FILE)) {
      const existing = fs.readFileSync(LEADS_FILE, 'utf8');
      if (lead.message_id && existing.includes(lead.message_id)) return false;
    }
    fs.appendFileSync(LEADS_FILE, JSON.stringify(lead) + '\n');
    return true;
  } catch (e) { log('Erro ao salvar lead:', e.message); return false; }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  // --- Verificação da Meta (GET) ---
  if (req.method === 'GET' && url.pathname === '/webhook') {
    const mode = url.searchParams.get('hub.mode');
    const token = url.searchParams.get('hub.verify_token');
    const challenge = url.searchParams.get('hub.challenge');
    if (mode === 'subscribe' && token && token === VERIFY_TOKEN) {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(challenge);
      log('Webhook verificado pela Meta');
    } else {
      res.writeHead(403);
      res.end('Forbidden');
    }
    return;
  }

  // --- Recebimento de mensagens (POST) ---
  if (req.method === 'POST' && url.pathname === '/webhook') {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      // Responde 200 rápido (a Meta retenta se demorar / não for 200)
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('OK');
      if (!verifySignature(raw, req.headers['x-hub-signature-256'])) {
        log('Assinatura inválida — mensagem ignorada');
        return;
      }
      try {
        const body = JSON.parse(raw.toString('utf8'));
        for (const entry of body.entry || []) {
          for (const change of entry.changes || []) {
            const value = change.value || {};
            const messages = value.messages || [];
            const contacts = value.contacts || [];
            for (const m of messages) {
              const contact = contacts.find((c) => c.wa_id === m.from) || {};
              const lead = {
                received_at: new Date().toISOString(),
                message_id: m.id,
                from: m.from,
                name: contact.profile?.name || null,
                type: m.type,
                text: m.text?.body || null,
                timestamp: m.timestamp,
              };
              if (saveLead(lead)) log('Lead salvo:', lead.from, lead.name, lead.text);
              else log('Lead duplicado, ignorado:', m.id);
            }
            if (value.statuses) log('Status:', JSON.stringify(value.statuses));
          }
        }
      } catch (e) { log('Erro ao processar POST:', e.message); }
    });
    return;
  }

  if (req.method === 'GET' && (url.pathname === '/privacy' || url.pathname === '/politica-de-privacidade')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Política de Privacidade — Jb9 Imóveis</title></head><body style="font-family:system-ui,Arial,sans-serif;max-width:760px;margin:40px auto;padding:0 20px;line-height:1.6;color:#222"><h1>Política de Privacidade — Jb9 Imóveis</h1><p>Última atualização: 11 de dezembro de 2026.</p><p>A Jb9 Imóveis Ltda respeita a sua privacidade e trata dados pessoais conforme a Lei Geral de Proteção de Dados (Lei nº 13.709/2018 — LGPD).</p><h2>Dados que coletamos</h2><p>Quando você entra em contato conosco, inclusive pelo WhatsApp, podemos coletar nome, número de telefone, e-mail e o conteúdo das mensagens trocadas, além de informações sobre o imóvel de seu interesse.</p><h2>Como usamos os dados</h2><p>Usamos esses dados para atender você, responder dúvidas, apresentar imóveis, agendar visitas, encaminhar seu contato ao corretor responsável e cumprir obrigações legais e contratuais. Não vendemos seus dados pessoais.</p><h2>Compartilhamento</h2><p>Podemos compartilhar dados apenas com corretores e setores da Jb9 Imóveis envolvidos no seu atendimento, com prestadores necessários à operação dos nossos canais de comunicação (como a Meta/WhatsApp) e quando exigido por lei ou autoridade competente.</p><h2>Seus direitos</h2><p>Você pode solicitar confirmação, acesso, correção, anonimização, bloqueio ou eliminação dos seus dados pessoais, bem como revogar consentimentos, pelo e-mail contato@jb9.com.br.</p><h2>Segurança e retenção</h2><p>Adotamos medidas razoáveis de segurança e mantemos os dados apenas pelo tempo necessário ao atendimento e ao cumprimento de obrigações legais.</p><h2>Contato</h2><p>Jb9 Imóveis Ltda — contato@jb9.com.br</p></body></html>`);
    return;
  }

  if (req.method === 'GET' && url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, verify_token_configured: !!VERIFY_TOKEN }));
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

  res.writeHead(404);
  res.end('Not found');
});

server.listen(PORT, () => log(`Webhook ouvindo na porta ${PORT} — GET /webhook para verificação, POST /webhook para mensagens`));
