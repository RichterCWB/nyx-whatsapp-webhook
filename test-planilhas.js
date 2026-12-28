// Testes da conferência de planilhas das consultoras + check-in do Jean
// (Jean, 2026-12-28). Fixtures fictícias, sem dados reais, sem rede:
// DRY_RUN=1 e estado em arquivo temporário. Uso: node test-planilhas.js
process.env.DRY_RUN = '1';
process.env.STATE_FILE = require('path').join(require('os').tmpdir(), `jb9-test-planilhas-${process.pid}.json`);
process.env.GEMINI_API_KEY = '';
const zlib = require('zlib');
const { parsePlanilhaBuffer, conferirPlanilha, formatarRelatorioPlanilha, enviarCheckinJean, statusSummary, _state } = require('./server.js');

let falhas = 0;
function check(nome, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${nome}${extra ? ' — ' + extra : ''}`);
  if (!cond) falhas++;
}

// --- mini construtor de XLSX (zip com deflate + sharedStrings) ---
const CRC_TABLE = (() => {
  const t = [];
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function zipStore(files) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content, 'utf8');
    const comp = zlib.deflateRawSync(data);
    const nameBuf = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(comp.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    chunks.push(local, nameBuf, comp);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(8, 10);
    cen.writeUInt32LE(crc32(data), 16);
    cen.writeUInt32LE(comp.length, 20); cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBuf);
    offset += 30 + nameBuf.length + comp.length;
  }
  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralBuf, eocd]);
}
function xlsxFixture(rows) {
  const shared = [];
  const idx = (v) => { const i = shared.indexOf(v); if (i >= 0) return i; shared.push(v); return shared.length - 1; };
  const col = (i) => String.fromCharCode(65 + i);
  const sheetRows = rows.map((r, ri) =>
    `<row r="${ri + 1}">` + r.map((v, ci) =>
      v === '' || v === null ? '' : `<c r="${col(ci)}${ri + 1}" t="s"><v>${idx(String(v))}</v></c>`).join('') + '</row>').join('');
  return zipStore({
    'xl/workbook.xml': '<?xml version="1.0"?><workbook><sheets><sheet name="Leads" sheetId="1"/></sheets></workbook>',
    'xl/sharedStrings.xml': `<?xml version="1.0"?><sst>${shared.map((s) => `<si><t>${s}</t></si>`).join('')}</sst>`,
    'xl/worksheets/sheet1.xml': `<?xml version="1.0"?><worksheet><sheetData>${sheetRows}</sheetData></worksheet>`,
  });
}

const consultora = { id: 'franciele', nome: 'Franciele' };
const cutoff = '2026-12-28T12:00:00.000Z';
const leads = [
  { id: '1', name: 'Maria Exemplo', phone: '5541999990001', consultora: 'franciele', assignedAt: '2026-12-27T14:00:00.000Z', data: { imovel: 'CA00001' }, history: [] },
  { id: '2', name: 'João Fictício', phone: '5541988880002', consultora: 'franciele', assignedAt: '2026-12-27T15:00:00.000Z', data: { imovel: 'CA00002' }, history: [] },
  { id: '3', name: 'Ana Ausente', phone: '5541977770003', consultora: 'franciele', assignedAt: '2026-12-28T10:00:00.000Z', data: { imovel: 'AP00003' }, history: [] },
  // fora do esperado: outra consultora, relay de portal e interno
  { id: '4', name: 'Outra Consultora', phone: '5541966660004', consultora: 'isabele', assignedAt: '2026-12-27T14:00:00.000Z', data: { imovel: 'CA00004' }, history: [] },
  { id: '5', name: 'Relay Portal', phone: '551147505953', consultora: 'franciele', assignedAt: '2026-12-27T14:00:00.000Z', data: { imovel: 'CA00005' }, history: [] },
  { id: '6', name: 'Jean Michel Richter', phone: '554198094997', consultora: 'franciele', assignedAt: '2026-12-27T14:00:00.000Z', data: {}, history: [{ texto: 'teste' }] },
  // encaminhado depois do recebimento da planilha: não entra
  { id: '7', name: 'Depois Do Corte', phone: '5541955550007', consultora: 'franciele', assignedAt: '2026-12-28T13:00:00.000Z', data: { imovel: 'CA00007' }, history: [] },
];

// XLSX: Maria com telefone sem o 9, João duplicado e sem garantia, Ana faltando
const xlsx = xlsxFixture([
  ['Nome', 'WhatsApp', 'Imóvel', 'Prazo', 'Teto', 'Garantia', 'Status', 'Follow-up'],
  ['Maria Exemplo', '(41) 9999-0001', 'CA00001', 'janeiro', '4500', 'caução', 'em atendimento', 'ligar amanhã'],
  ['João Fictício', '5541988880002', 'CA00002', 'fevereiro', '', '', 'novo', ''],
  ['João Fictício', '+55 41 98888-0002', 'CA00002', 'fevereiro', '5000', 'seguro', 'novo', 'retornar'],
]);
const parsedXlsx = parsePlanilhaBuffer(xlsx, 'planilha-franciele.xlsx');
check('xlsx parseia aba e linhas', parsedXlsx.length === 1 && parsedXlsx[0].rows.length === 4);
const conf = conferirPlanilha(consultora, parsedXlsx, leads, cutoff);
check('esperados excluem outra consultora/relay/interno/depois do corte', conf.totalEsperado === 3, `total=${conf.totalEsperado}`);
check('linhas úteis = 3', conf.totalLinhas === 3);
check('encontrados = 2 (telefone com/sem 9)', conf.encontrados === 2);
check('faltante é a Ana', conf.faltantesTotal === 1 && conf.faltantes[0].nome === 'Ana Ausente' && conf.faltantes[0].imovel === 'AP00003');
check('duplicado detectado', conf.duplicados === 1);
check('sem teto/garantia/follow-up conta campo vazio', conf.semCampo.teto === 1 && conf.semCampo.garantia === 1 && conf.semCampo.followup === 1 && conf.semCampo.prazo === 0);
check('nenhuma coluna faltante', conf.colunasFaltantes.length === 0);
const rel = formatarRelatorioPlanilha('Franciele', { recebidaEm: cutoff, filename: 'planilha-franciele.xlsx' }, conf);
check('relatório cita faltante e duplicado', /Ana Ausente/.test(rel) && /Duplicados na planilha: 1/.test(rel));

// CSV com ; e sem coluna de garantia/follow-up; match por nome sem acento
const csv = 'Cliente;Celular;Codigo;Prazo;Orcamento\nMaria Exemplo;;CA00001;janeiro;4500\nJoao Ficticio;41 98888-0002;CA00002;;5000\n';
const confCsv = conferirPlanilha(consultora, parsePlanilhaBuffer(Buffer.from(csv, 'utf8'), 'planilha.csv'), leads, cutoff);
check('csv: encontrados por nome/telefone', confCsv.encontrados === 2 && confCsv.faltantesTotal === 1);
check('csv: colunas faltantes apontadas', confCsv.colunasFaltantes.includes('garantia') && confCsv.colunasFaltantes.includes('followup') && confCsv.semCampo.garantia === null);
check('csv: prazo vazio contado', confCsv.semCampo.prazo === 1);

// .xls antigo: erro claro
let erroXls = '';
try { parsePlanilhaBuffer(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 1, 2, 3]), 'planilha.xls'); } catch (e) { erroXls = e.message; }
check('.xls antigo gera erro claro', /\.xls antigo/.test(erroXls), erroXls);
const relErro = formatarRelatorioPlanilha('Isabele', { recebidaEm: cutoff, filename: 'planilha.xls' }, { erro: erroXls });
check('relatório de erro não bloqueia check-in', /check-in não foi bloqueado/.test(relErro));

// Check-in do Jean: idempotente por dia (DRY_RUN, nenhum envio real)
(async () => {
  const primeiro = await enviarCheckinJean('teste');
  const segundo = await enviarCheckinJean('teste de novo');
  check('check-in do Jean envia 1x/dia', primeiro === true && segundo === false);
  const st = statusSummary();
  check('/status expõe jean_checkin e conferencia_planilhas',
    st.jean_checkin.enviado_hoje === true && typeof st.conferencia_planilhas === 'object' && st.relatorios_planilha_pendentes === 0);
  const out = _state().outbox.filter((o) => o.to === '554187174779' && o.kind === 'template');
  check('template de check-in foi para o Comercial Novo com nome Jean', out.length === 1 && /Jean/.test(out[0].detail), out[0]?.detail || '');
  console.log(falhas ? `\n${falhas} FALHA(S)` : '\nTODOS OS TESTES PASSARAM');
  process.exit(falhas ? 1 : 0);
})();
