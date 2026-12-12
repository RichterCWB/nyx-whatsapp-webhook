// Teste da Júlia IA (Gemini) com API simulada — nenhum envio real.
// Uso: node test-gemini.js
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 3108, MOCK = 3109;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jb9-gemini-'));
const STATE = path.join(dir, 'state.json');

// respostas simuladas do Gemini, em sequência
const respostas = [
  { reply: 'Que bom! Até quando você precisa estar no imóvel novo?', dados: {}, encaminhar: false },
  { reply: 'Entendi, rapidinho então. E de aluguel, até quanto fica confortável por mês?', dados: { prazoDias: 7 }, encaminhar: false },
  { reply: 'Perfeito. O que não pode faltar nesse imóvel para você?', dados: { teto: 5000 }, encaminhar: false },
  { reply: 'Anotado! E qual é a tua ideia em termos de garantia?', dados: { imprescindivel: '3 quartos e 2 vagas' }, encaminhar: false },
  { reply: 'Ótimo, caução é nosso foco. Quais dias e horários funcionam para visitar?', dados: { garantia: 'caucao' }, encaminhar: false },
  { reply: 'Combinado, já passo tudo para a consultora te chamar.', dados: { disponibilidade: 'sábado de manhã' }, encaminhar: true },
  // pós-encaminhamento: cliente volta com dúvida, IA responde de verdade
  { reply: 'Para entrar: reserva de 50% do aluguel, na assinatura os outros 50% e os 3 cauções, mais a vistoria de 15%. A visita a consultora agenda com você, porque as chaves ficam com o proprietário.', dados: {}, encaminhar: false },
];
let chamada = 0;
const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => body += c);
  req.on('end', () => {
    const r = respostas[Math.min(chamada++, respostas.length - 1)];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(r) }] } }], usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 100, totalTokenCount: 1100 } }));
  });
});

const env = {
  ...process.env, PORT: String(PORT), VERIFY_TOKEN: 'teste-verify', DRY_RUN: '1',
  STATE_FILE: STATE, LEADS_FILE: path.join(dir, 'leads.jsonl'), TICK_MS: '3600000',
  GEMINI_API_KEY: 'chave-de-teste', GEMINI_API_BASE: `http://localhost:${MOCK}`,
};
let srv;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let seq = 0;
async function webhook(from, name, text, type = 'text') {
  const m = { id: 'wamid.g' + (++seq), from, type, timestamp: String(Math.floor(Date.now() / 1000)) };
  if (type === 'button') m.button = { text, payload: text }; else m.text = { body: text };
  const body = { entry: [{ changes: [{ value: { contacts: [{ wa_id: from, profile: { name } }], messages: [m] } }] }] };
  await fetch(`http://localhost:${PORT}/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  await sleep(400);
}
const state = () => JSON.parse(fs.readFileSync(STATE, 'utf8'));
const outboxTo = (wa) => state().outbox.filter((o) => o.to === wa);
let falhas = 0;
function check(nome, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${nome}${extra ? ' — ' + extra : ''}`);
  if (!cond) falhas++;
}

(async () => {
  await new Promise((r) => mock.listen(MOCK, r));
  srv = spawn('node', [path.join(__dirname, 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  srv.stdout.on('data', (d) => logs += d);
  srv.stderr.on('data', (d) => logs += d);
  await sleep(700);

  const status = await (await fetch(`http://localhost:${PORT}/status`)).json();
  check('/status gemini_configured', status.gemini_configured === true && !!status.gemini_model);

  await webhook('554188217730', 'Franciele', 'Oi, estou online', 'button');

  const ana = '5541999990010';
  await webhook(ana, 'Ana', 'Oi, vi o CA00633 e quero alugar');
  check('IA respondeu a primeira mensagem', outboxTo(ana).some((o) => /precisa estar no imóvel novo/.test(o.detail)));
  await webhook(ana, 'Ana', 'preciso mudar em uma semana');
  await webhook(ana, 'Ana', 'até 5 mil por mês');
  await webhook(ana, 'Ana', '3 quartos e 2 vagas');
  await webhook(ana, 'Ana', 'penso em caução mesmo');
  await webhook(ana, 'Ana', 'sábado de manhã é o melhor');

  const lead = Object.values(state().leads).find((l) => l.phone === ana);
  check('dados coletados pela IA', lead && lead.data.prazoDias === 7 && lead.data.teto === 5000
    && lead.data.garantia === 'caucao' && /sábado/.test(lead.data.disponibilidade || ''),
    lead ? JSON.stringify(lead.data) : 'sem lead');
  check('lead encaminhado pela regra do código', lead && lead.status === 'encaminhado' && lead.consultora === 'franciele');
  check('ABC classificado (A)', lead && lead.abc === 'A', lead && lead.abc);
  check('modelo explicado antes de encaminhar', outboxTo(ana).some((o) => /reserva de 50%/.test(o.detail)));
  check('consultora avisada por template', outboxTo('554188217730').some((o) => o.kind === 'template'));

  // cliente já encaminhada volta com dúvida: responde, sem lead duplicado
  // e sem a frase genérica repetida
  await webhook(ana, 'Ana', 'Quanto gasto pra entrar nesse e como faço pra visitar?');
  check('pós-encaminhamento responde a dúvida (IA)', outboxTo(ana).some((o) => /reserva de 50% do aluguel, na assinatura/.test(o.detail) && /visita a consultora agenda/.test(o.detail)));
  check('sem frase genérica repetida', !outboxTo(ana).some((o) => /Já está tudo anotado aqui/.test(o.detail)));
  check('sem lead duplicado', Object.values(state().leads).filter((l) => l.phone === ana).length === 1);

  // gasto do Gemini contabilizado para os relatórios
  const status2 = await (await fetch(`http://localhost:${PORT}/status`)).json();
  check('gemini_uso no /status com custo', status2.gemini_uso && status2.gemini_uso.hoje.chamadas >= 7
    && status2.gemini_uso.hoje.tokens_entrada >= 7000 && status2.gemini_uso.hoje.custo_estimado_brl > 0,
    JSON.stringify(status2.gemini_uso && status2.gemini_uso.hoje));
  check('julia_versao no /status', typeof status2.julia_versao === 'string' && status2.julia_versao.length > 0);

  console.log(falhas ? `\n${falhas} FALHA(S)` : '\nTODOS OS TESTES GEMINI PASSARAM');
  if (falhas) console.log(logs.slice(-2000));
  srv.kill(); mock.close();
  process.exit(falhas ? 1 : 0);
})();
