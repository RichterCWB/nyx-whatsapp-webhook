// Testes locais da Fase 2 — sobe o servidor em DRY_RUN (nenhum envio real),
// simula webhooks da Meta e confere estado/outbox. Uso: node test-fase2.js
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 3107;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jb9-fase2-'));
const STATE = path.join(dir, 'state.json');
const env = {
  ...process.env, PORT: String(PORT), VERIFY_TOKEN: 'teste-verify', DRY_RUN: '1',
  STATE_FILE: STATE, LEADS_FILE: path.join(dir, 'leads.jsonl'), GEMINI_API_KEY: '',
  AUDIO_REPESCAGEM_URL: 'https://exemplo.invalid/julia-repescagem.ogg', TICK_MS: '3600000',
};
const srv = spawn('node', [path.join(__dirname, 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
let logs = '';
srv.stdout.on('data', (d) => { logs += d; });
srv.stderr.on('data', (d) => { logs += d; });

let seq = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function webhook(from, name, text, type = 'text') {
  const m = { id: 'wamid.test' + (++seq), from, type, timestamp: String(Math.floor(Date.now() / 1000)) };
  if (type === 'button') m.button = { text, payload: text };
  else if (type === 'document') m.document = { id: 'media.test' + seq, filename: text, mime_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
  else m.text = { body: text };
  const body = { entry: [{ changes: [{ value: { contacts: [{ wa_id: from, profile: { name } }], messages: [m] } }] }] };
  await fetch(`http://localhost:${PORT}/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  await sleep(250);
}
async function tick(now) {
  await fetch(`http://localhost:${PORT}/__tick`, { method: 'POST', body: JSON.stringify({ now: now.toISOString() }) });
  await sleep(250);
}
const state = () => JSON.parse(fs.readFileSync(STATE, 'utf8'));
const outboxTo = (wa) => state().outbox.filter((o) => o.to === wa);
let falhas = 0;
function check(nome, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${nome}${extra ? ' — ' + extra : ''}`);
  if (!cond) falhas++;
}

(async () => {
  await sleep(600);
  // Fase 1 preservada
  const health = await (await fetch(`http://localhost:${PORT}/health`)).json();
  check('/health ok', health.ok === true);
  const verify = await fetch(`http://localhost:${PORT}/webhook?hub.mode=subscribe&hub.verify_token=teste-verify&hub.challenge=abc123`);
  check('webhook verify devolve challenge', (await verify.text()) === 'abc123');
  const priv = await fetch(`http://localhost:${PORT}/privacy`);
  check('/privacy 200', priv.status === 200);

  // check-in das consultoras (planilha Excel antes, regra de 16/12; botão do modelo)
  await webhook('554188217730', 'Franciele', 'planilha-franciele.xlsx', 'document');
  await webhook('554187481107', 'Isabele', 'planilha-isabele.xlsx', 'document');
  await webhook('554188217730', 'Franciele', 'Oi, estou online', 'button');
  await webhook('554187481107', 'Isabele', 'Oi, estou online', 'button');
  check('check-in registrado', outboxTo('554188217730').some((o) => /Check-in registrado/.test(o.detail)));

  // lead novo completo -> qualificação -> encaminhamento
  const maria = '5541999990001';
  await webhook(maria, 'Maria Silva', 'Olá, tenho interesse no imóvel AP00623 para alugar');
  check('Júlia se apresenta (consultoria Jb9)', outboxTo(maria).some((o) => /Júlia, do pré-atendimento e consultoria da Jb9/.test(o.detail)));
  await webhook(maria, 'Maria Silva', 'Preciso me mudar essa semana');
  await webhook(maria, 'Maria Silva', 'Posso gastar até 5 mil e meio');
  await webhook(maria, 'Maria Silva', 'Imprescindível sacada com churrasqueira e 1 vaga');
  await webhook(maria, 'Maria Silva', 'Minha ideia é caução mesmo');
  await webhook(maria, 'Maria Silva', 'Sábado de manhã ou domingo à tarde');
  let s = state();
  let lead = Object.values(s.leads).find((l) => l.phone === maria);
  check('lead encaminhado após qualificação', lead && lead.status === 'encaminhado', lead && lead.status);
  check('ABC = A (5,5 mil + essa semana)', lead && lead.abc === 'A', lead && lead.abc);
  check('roleta: primeira é Franciele', lead && lead.consultora === 'franciele');
  check('modelo novo_lead_corretora p/ consultora', outboxTo('554188217730').some((o) => o.kind === 'template' && /novo_lead_corretora/.test(o.detail)));
  check('aviso Jean só quem+hora', outboxTo('554187174779').some((o) => /^Lead encaminhado para Franciele às \d{2}:\d{2}\.$/.test(o.detail)));

  // OK da consultora -> detalhes completos
  await webhook('554188217730', 'Franciele', 'Recebido, vou chamar', 'button');
  s = state(); lead = Object.values(s.leads).find((l) => l.phone === maria);
  check('SLA ack registrado', !!lead.sla.ackAt);
  check('detalhes completos após OK', outboxTo('554188217730').some((o) => /detalhes completos/.test(o.detail)));

  // cliente repetido (outro imóvel) -> pergunta retorno ou outra
  await webhook(maria, 'Maria Silva', 'Oi, vi outro imóvel CA00633, tenho interesse também');
  check('repetido: pergunta retorno ou outra consultora',
    outboxTo(maria).some((o) => /já está sendo atendido pela nossa consultora Franciele/.test(o.detail) && /outra consultora/.test(o.detail)));
  await webhook(maria, 'Maria Silva', 'Prefiro que outra consultora atenda');
  s = state(); lead = Object.values(s.leads).find((l) => l.phone === maria);
  check('repetido: transferido para Isabele', lead.consultora === 'isabele');
  await webhook('554187481107', 'Isabele', 'Recebido, vou chamar', 'button');

  // triagem financeiro
  const heloisa = '554184237929';
  await webhook(heloisa, 'Heloisa', 'Boa tarde. Qual será o dia que vou receber o aluguel da casa grande? E o boleto?');
  s = state();
  check('financeiro roteado', s.sectorRoutings.some((r) => r.setor === 'financeiro'));
  check('resumo enviado ao Financeiro', outboxTo('554135030439').some((o) => /Recado do WhatsApp/.test(o.detail)));
  check('cliente avisada do setor', outboxTo(heloisa).some((o) => /Financeiro/.test(o.detail)));

  // recado para Jean
  await webhook('5541988880002', 'Carlos', 'Quero falar com o Jean, o dono, sobre uma proposta');
  s = state();
  check('recado Jean registrado e enviado ao Comercial Novo',
    s.recados.length === 1 && outboxTo('554187174779').some((o) => /Recado para você/.test(o.detail)));

  // lead sem resposta na qualificação -> regra do Jean (2026-12-13): o
  // silêncio de 30 min encaminha à consultora antes da repescagem de 2h.
  const joao = '5541977770003';
  await webhook(joao, 'João Pedro', 'Quero alugar o AP00623');
  const t0 = Date.now();
  await tick(new Date(t0 + 2.1 * 3600e3));
  s = state();
  const leadJoao = Object.values(s.leads).find((l) => l.phone === joao);
  check('sem resposta: silêncio encaminha à consultora (antes da repescagem 2h)',
    ['encaminhado', 'aguardando_consultora_online'].includes(leadJoao.status) && !!leadJoao.encaminhadoPorSilencio,
    `${leadJoao.status} fase=${leadJoao.encaminhadoPorSilencio?.fase}`);
  await tick(new Date(t0 + 21 * 3600e3));
  await tick(new Date(t0 + 3.1 * 86400e3));
  check('sem resposta: repescagem cancelada após encaminhar',
    leadJoao.followups.every((f) => f.cancelled || f.sentAt));

  // SLA: lead novo encaminhado sem OK -> lembrete 5min e reatribuição 10min
  const ana = '5541966660004';
  await webhook(ana, 'Ana Lima', 'Quero alugar o CA00631, preciso essa semana, até 6 mil, caução, sábado manhã');
  await webhook(ana, 'Ana Lima', 'Pode encaminhar');
  s = state();
  let leadAna = Object.values(s.leads).find((l) => l.phone === ana);
  check('lead Ana encaminhado', leadAna && leadAna.status === 'encaminhado', leadAna && leadAna.consultora);
  const antes = leadAna.consultora;
  await tick(new Date(Date.now() + 6 * 60000));
  check('SLA lembrete 5 min', state().outbox.some((o) => /aguardando seu OK/.test(o.detail)));
  await tick(new Date(Date.now() + 11 * 60000));
  s = state(); leadAna = Object.values(s.leads).find((l) => l.phone === ana);
  check('SLA reatribuição 10 min para a outra', leadAna.consultora !== antes && leadAna.sla.reassignments.length === 1,
    `${antes} -> ${leadAna.consultora}`);

  // check-in com hífen ("Estou on-line") também registra
  await webhook('554188217730', 'Franciele', 'Estou on-line');
  check('check-in "on-line" com hífen reconhecido',
    outboxTo('554188217730').filter((o) => /Check-in registrado/.test(o.detail)).length >= 2);

  // pediu humano + 5 min de silêncio -> encaminha sem fechar qualificação
  const luiz = '5541955550005';
  await webhook(luiz, 'Luiz Teste', 'Tenho interesse na casa CA00633 para alugar');
  await webhook(luiz, 'Luiz Teste', 'Preciso mudar em 30 dias, até 6 mil, seguro-fiança');
  await webhook(luiz, 'Luiz Teste', 'Falar com atendente humano');
  s = state();
  let leadLuiz = Object.values(s.leads).find((l) => l.phone === luiz);
  check('pedido de humano registrado, ainda em qualificação',
    !!leadLuiz.humanRequestedAt && leadLuiz.status === 'em_qualificacao', leadLuiz.status);
  await tick(new Date(Date.now() + 4 * 60000));
  s = state(); leadLuiz = Object.values(s.leads).find((l) => l.phone === luiz);
  check('antes de 5 min não encaminha', leadLuiz.status === 'em_qualificacao');
  await tick(new Date(Date.now() + 6 * 60000));
  s = state(); leadLuiz = Object.values(s.leads).find((l) => l.phone === luiz);
  check('humano + 5 min de silêncio encaminha', leadLuiz.status === 'encaminhado' && !!leadLuiz.consultora,
    `${leadLuiz.status} -> ${leadLuiz.consultora}`);

  // Instagram bio: [IG-BIO] ALUGAR + código -> origem instagram, locação
  const ig = '5541944440006';
  await webhook(ig, 'Rafa Instagram', '[IG-BIO] ALUGAR CA00633');
  s = state();
  let leadIg = Object.values(s.leads).find((l) => l.phone === ig);
  check('IG-BIO ALUGAR: origem instagram + locação + código',
    leadIg && leadIg.origem === 'instagram' && leadIg.data.tipo === 'locacao' && leadIg.data.imovel === 'CA00633',
    leadIg && `${leadIg.origem}/${leadIg.data.tipo}/${leadIg.data.imovel}`);
  check('saudação consultoria (links de outros imóveis)',
    outboxTo(ig).some((o) => /localiza o imóvel certo/.test(o.detail) && /outras imobiliárias/.test(o.detail)));

  // Captação pelo Instagram: AVALIAR -> qualifica e distribui na roleta
  const cap = '5541933330007';
  await webhook(cap, 'Dona Captação', '[IG-BIO] AVALIAR quero vender ou alugar meu imóvel');
  check('captação: pergunta vender ou alugar',
    outboxTo(cap).some((o) => /vender ou alugar esse imóvel/.test(o.detail)));
  await webhook(cap, 'Dona Captação', 'Quero vender');
  await webhook(cap, 'Dona Captação', 'Penso em 850 mil');
  s = state();
  let leadCap = Object.values(s.leads).find((l) => l.phone === cap);
  check('captação encaminhada na roleta', leadCap && leadCap.status === 'encaminhado' && !!leadCap.consultora,
    leadCap && `${leadCap.status} -> ${leadCap.consultora}`);
  check('captação origem instagram + ABC B (850 mil, sem pressa)',
    leadCap && leadCap.origem === 'instagram' && leadCap.abc === 'B', leadCap && leadCap.abc);
  check('captação enxuta: só finalidade + valor', leadCap && leadCap.data.finalidade === 'venda' && leadCap.data.valorPretendido === 850000);

  // FAQ caução: cartão, não boleto
  const faqNum = '5541922220008';
  await webhook(faqNum, 'Curioso', 'Quero alugar o CA00631');
  await webhook(faqNum, 'Curioso', 'Como funciona a caução, quanto é?');
  check('FAQ caução cartão 12x, não boleto',
    outboxTo(faqNum).some((o) => /cartão em até 12x/.test(o.detail) && /não é no boleto/.test(o.detail)));

  // Vistoria: dúvida vai para a Nicoly (sem contato vinculado -> recado Jean)
  const vis = '5541911110009';
  await webhook(vis, 'Inquilino', 'Tenho uma dúvida sobre a vistoria de saída, quando agendar?');
  s = state();
  check('vistoria roteada (Nicoly)', s.sectorRoutings.some((r) => r.setor === 'vistoria'));
  check('cliente avisado que é com a Nicoly', outboxTo(vis).some((o) => /Nicoly, nossa vistoriadora/.test(o.detail)));
  check('sem contato da Nicoly, recado cai no Comercial Novo',
    outboxTo('554187174779').some((o) => /Dúvida de vistoria para a Nicoly/.test(o.detail)));

  // Fluxo do print do Jean: pergunta de administração no meio, "4k", sem loop
  const cap2 = '5541900000010';
  await webhook(cap2, 'Teste Jean', '[IG-BIO] AVALIAR quero vender ou alugar meu imóvel');
  await webhook(cap2, 'Teste Jean', 'Alugar');
  await webhook(cap2, 'Teste Jean', 'Quanto cobram de adm?');
  check('FAQ administração 6% promocional', outboxTo(cap2).some((o) => /taxa administrativa.*6%/.test(o.detail)));
  s = state();
  let leadCap2 = Object.values(s.leads).find((l) => l.phone === cap2);
  check('pergunta não vira resposta', leadCap2 && !leadCap2.data.valorPretendido);
  await webhook(cap2, 'Teste Jean', '4k');
  s = state(); leadCap2 = Object.values(s.leads).find((l) => l.phone === cap2);
  check('"4k" entendido como R$ 4.000', leadCap2 && leadCap2.data.valorPretendido === 4000, leadCap2 && leadCap2.data.valorPretendido);
  check('reconhece a resposta (humanizado)', outboxTo(cap2).some((o) => /Certo, em torno de R\$ 4\.000/.test(o.detail)));
  s = state(); leadCap2 = Object.values(s.leads).find((l) => l.phone === cap2);
  check('captação 2 encaminhada/aguardando sem texto de visita',
    leadCap2 && ['encaminhado', 'aguardando_consultora_online'].includes(leadCap2.status)
    && !outboxTo(cap2).some((o) => /agendar a visita/.test(o.detail)), leadCap2 && leadCap2.status);
  const antesLoop = outboxTo(cap2).filter((o) => /deixei tudo registrado/.test(o.detail)).length;
  await webhook(cap2, 'Teste Jean', 'Ok');
  const depoisLoop = outboxTo(cap2).filter((o) => /deixei tudo registrado/.test(o.detail)).length;
  check('sem loop de mensagem repetida', depoisLoop === antesLoop, `${antesLoop} -> ${depoisLoop}`);
  await webhook(cap2, 'Teste Jean', 'Envie para o Jean');
  check('"Envie para o Jean" vira recado', state().recados.some((r) => r.from === cap2));

  // Silêncio na qualificação (Jean, 13/12): 10 min sem responder
  // encaminha com o que já foi coletado, sem pedir humano.
  const stall = '5541866660011';
  await webhook(stall, 'Silencio Teste', 'Tenho interesse na casa CA00637 para alugar');
  s = state();
  let leadStall = Object.values(s.leads).find((l) => l.phone === stall);
  check('silêncio: lead começa em qualificação', leadStall && leadStall.status === 'em_qualificacao', leadStall && leadStall.status);
  await tick(new Date(Date.now() + 9 * 60000));
  s = state(); leadStall = Object.values(s.leads).find((l) => l.phone === stall);
  check('silêncio: antes de 10 min não encaminha', leadStall.status === 'em_qualificacao', leadStall.status);
  await tick(new Date(Date.now() + 11 * 60000));
  s = state(); leadStall = Object.values(s.leads).find((l) => l.phone === stall);
  check('silêncio: 10 min encaminha para consultora', ['encaminhado', 'aguardando_consultora_online'].includes(leadStall.status) && !!leadStall.encaminhadoPorSilencio,
    `${leadStall.status} motivo=${leadStall.encaminhadoPorSilencio?.aposMin}min fase=${leadStall.encaminhadoPorSilencio?.fase}`);

  // Relay do portal (Grupo OLX): não cria lead vazio nem encaminha (Jean, 13/12)
  await webhook('551147505953', null, '', 'contacts');
  await webhook('551147505952', null, '', 'contacts');
  await tick(new Date(Date.now() + 15 * 60000));
  s = state();
  check('relay portal: nenhum lead criado dos números 4750-595x',
    !Object.values(s.leads).some((l) => /^5511475059/.test(l.phone)),
    Object.values(s.leads).filter((l) => /^5511475059/.test(l.phone)).length + ' leads');

  // Diálogo humanizado (Jean, 2026-12-16): Jean nunca é lead; contato sem
  // contexto é entendido conversando; qualificação só com sinal de lead.
  await webhook('554198094997', 'Jean Michel Richter', 'Oi, sou o Jean do Comercial Novo');
  const jeanMsgs = outboxTo('554198094997');
  check('Jean pessoal: resposta humana, sem qualificação',
    jeanMsgs.some((o) => /Jean/.test(o.detail) && /O que você precisa/.test(o.detail))
    && !jeanMsgs.some((o) => /planejando essa mudança|prazo|teto|garantia/i.test(o.detail)),
    jeanMsgs.map((o) => o.detail).join(' | ').slice(0, 120));
  check('Jean pessoal: nenhum lead criado para ele',
    !Object.values(state().leads).some((l) => l.phone === '554198094997'));
  await webhook('554187174779', 'Jb9 Comercial Novo', 'Oi');
  check('Comercial Novo: resposta humana curta (não silêncio)',
    outboxTo('554187174779').some((o) => /Oi, Jean! Recebido/.test(o.detail)));

  const desc = '5541855550012';
  await webhook(desc, 'Visitante', 'Boa tarde');
  const descMsgs = outboxTo(desc);
  check('desconhecido "boa tarde": pergunta aberta de como ajudar',
    descMsgs.some((o) => /Júlia/.test(o.detail) && /Como posso te ajudar|o que você procura|o que você está precisando|Como posso ajudar/.test(o.detail)),
    descMsgs.map((o) => o.detail).join(' | ').slice(0, 140));
  check('desconhecido: sem prazo/teto/garantia e sem lead criado',
    !descMsgs.some((o) => /prazo|teto|garantia|caução|mudar/i.test(o.detail))
    && !Object.values(state().leads).some((l) => l.phone === desc));
  check('desconhecido: não roteado ao Administrativo no escuro',
    !state().sectorRoutings.some((r) => r.from === desc));
  // ao revelar que procura imóvel, aí sim vira lead e qualifica
  await webhook(desc, 'Visitante', 'Estou procurando uma casa para alugar');
  s = state();
  const leadDesc = Object.values(s.leads).find((l) => l.phone === desc);
  check('descoberta -> lead ao dizer que procura alugar',
    !!leadDesc && leadDesc.status === 'em_qualificacao', leadDesc && leadDesc.status);

  const cod = '5541844440013';
  await webhook(cod, 'Lead Portal', 'Olá, vi o imóvel CA00640 no portal, tenho interesse');
  s = state();
  const leadCod = Object.values(s.leads).find((l) => l.phone === cod);
  check('lead com código de imóvel segue para qualificação',
    !!leadCod && leadCod.data.imovel === 'CA00640' && leadCod.status === 'em_qualificacao',
    leadCod && `${leadCod.data.imovel}/${leadCod.status}`);
  check('lead com código recebe abordagem padrão (prazo)',
    outboxTo(cod).some((o) => /quando|prazo|mudar/i.test(o.detail)),
    outboxTo(cod).map((o) => o.detail).join(' | ').slice(0, 160));

  // Mapa da equipe (Jean, 2026-12-16): Júlio = Administrativo; Financeiro
  // atende Bruna ou outras colegas (não presumir nome); nenhum dos dois
  // entra em qualificação de lead.
  await webhook('554192115105', 'Administrativo Jb9', 'Oi, Júlia');
  const admMsgs = outboxTo('554192115105');
  check('Administrativo (Júlio): cumprimento pelo nome, sem qualificação',
    admMsgs.some((o) => /Oi, Júlio!/.test(o.detail) && /O que você precisa/.test(o.detail))
    && !admMsgs.some((o) => /planejando essa mudança|prazo|teto|garantia/i.test(o.detail)),
    admMsgs.map((o) => o.detail).join(' | ').slice(0, 140));
  await webhook('554135030439', 'Financeiro Jb9', 'Bom dia');
  const finMsgs = outboxTo('554135030439').filter((o) => /Aqui é a Júlia/.test(o.detail));
  check('Financeiro: equipe, sem presumir Bruna, sem qualificação',
    finMsgs.some((o) => /pessoal do Financeiro/.test(o.detail) && /O que você precisa/.test(o.detail))
    && !finMsgs.some((o) => /Bruna|planejando essa mudança|prazo|teto|garantia/i.test(o.detail)),
    finMsgs.map((o) => o.detail).join(' | ').slice(0, 140));
  check('equipe interna: nenhum lead criado para adm/financeiro',
    !Object.values(state().leads).some((l) => ['554192115105', '554135030439'].includes(l.phone)));

  // /status sem segredos
  const status = await (await fetch(`http://localhost:${PORT}/status`)).json();
  check('/status resume estado', status.ok && status.leads_total >= 3 && status.whatsapp_token_configured === false);
  check('/status não expõe token', !JSON.stringify(status).includes('teste-verify'));

  console.log('\n--- outbox (envios simulados) ---');
  for (const o of state().outbox) console.log(`${o.kind.padEnd(8)} -> ${o.to}  ${o.detail.slice(0, 100)}`);
  console.log(falhas ? `\n${falhas} FALHA(S)` : '\nTODOS OS TESTES PASSARAM');
  srv.kill();
  process.exit(falhas ? 1 : 0);
})().catch((e) => { console.error(e); console.log(logs); srv.kill(); process.exit(1); });
