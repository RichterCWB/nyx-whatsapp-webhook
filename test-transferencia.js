// Testes da transferência manual de lead (Jean, 2026-12-29).
// DRY_RUN=1, estado temporário, sem rede e sem dados reais de envio.
// Uso: node test-transferencia.js
process.env.DRY_RUN = '1';
process.env.STATE_FILE = require('path').join(require('os').tmpdir(), `jb9-test-transferencia-${process.pid}.json`);
process.env.GEMINI_API_KEY = '';
const { parseTransferCommand, findLeadForTransfer, transferLeadManual, displayWa, _state } = require('./server.js');

let falhas = 0;
function check(nome, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${nome}${extra ? ' — ' + extra : ''}`);
  if (!cond) falhas++;
}

(async () => {
  // parse
  check('parse telefone', JSON.stringify(parseTransferCommand('passa lead 554198149598 isabele')) === JSON.stringify({ phone: '554198149598', destinoId: 'isabele' }));
  check('parse nome eduarda', JSON.stringify(parseTransferCommand('passa eduarda isabele')) === JSON.stringify({ nome: 'eduarda', destinoId: 'isabele' }));
  check('parse pra fran', parseTransferCommand('passa maria pra fran')?.destinoId === 'franciele');
  check('não casa conversa comum', parseTransferCommand('passa lá amanhã') === null);
  check('displayWa com 9 não duplica', displayWa('5541998149598') === '5541998149598');
  check('displayWa wa_id sem 9 adiciona', displayWa('554198149598') === '5541998149598');

  const state = _state();
  state.leads['lead-teste'] = {
    id: 'lead-teste', phone: '554198149598', name: '🦋', origem: 'whatsapp',
    data: { imovel: 'CA00612', tipo: 'locacao' }, status: 'encaminhado',
    consultora: 'franciele', assignedAt: '2026-12-28T18:25:22.000Z',
    createdAt: '2026-12-28T18:08:35.000Z', lastInboundAt: '2026-12-29T12:09:16.000Z',
    abc: null, sla: { remindedAt: '2026-12-28T18:30:00.000Z', ackAt: '2026-12-28T18:32:00.000Z', reassignments: [] },
    followups: [{ kind: 'texto_24h', at: '2026-12-29T18:00:00.000Z', sentAt: null }], history: [],
  };
  state.conversations['55418149598'] = { phone: '554198149598', stage: 'encaminhado', leadId: 'lead-teste' };

  const { lead } = findLeadForTransfer(parseTransferCommand('passa eduarda isabele'));
  check('resolve eduarda -> lead CA00612', lead?.id === 'lead-teste');

  const destino = { id: 'isabele', nome: 'Isabele', wa: '554187481107' };
  const outboxAntes = state.outbox.length;
  const r = await transferLeadManual(lead, destino);
  check('transfere dono', lead.consultora === 'isabele' && lead.status === 'encaminhado');
  check('reseta SLA', lead.sla.ackAt === null && lead.sla.remindedAt === null);
  check('registra reatribuição', lead.sla.reassignments.length === 1
    && lead.sla.reassignments[0].de === 'franciele' && lead.sla.reassignments[0].para === 'isabele'
    && /sem contato/.test(lead.sla.reassignments[0].motivo));
  check('histórico do evento', lead.history.some((h) => /transferência manual/.test(h.evento || '')));
  const novos = state.outbox.slice(outboxAntes);
  check('template p/ Isabele', novos.some((o) => o.kind === 'template' && o.to === destino.wa));
  check('urgência+resumo p/ Isabele', novos.some((o) => o.kind === 'text' && o.to === destino.wa && /URGENTE/.test(o.detail) && /CA00612/.test(o.detail)));
  check('stand down p/ Franciele', novos.some((o) => o.kind === 'text' && o.to === '554188217730' && /não chama/.test(o.detail)));
  check('aviso curto à cliente', novos.some((o) => o.kind === 'text' && o.to === '554198149598' && /Isabele/.test(o.detail)));
  check('envios ok', r.envios.template && r.envios.urgencia && r.envios.standDown && r.envios.cliente);

  const outboxDepois = state.outbox.length;
  const r2 = await transferLeadManual(lead, destino);
  check('idempotente', r2.jaEstava === true && state.outbox.length === outboxDepois && lead.sla.reassignments.length === 1);

  console.log(falhas ? `\n${falhas} falha(s)` : '\nTodos os testes passaram');
  process.exit(falhas ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
