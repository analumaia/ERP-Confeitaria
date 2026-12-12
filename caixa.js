/* ============================================================
   CONTROLE DE CAIXA — entradas e saídas da empresa: fluxo de
   caixa do período, relatório dos lançamentos em tabela,
   exportação em CSV e o lançamento manual (com categoria de
   verdade, não mais texto livre).

   - Período: um mês (com ‹ ›) ou um intervalo de datas qualquer,
     igual ao Relatório DRE. Em intervalo, cada mês vira uma coluna
     mais a coluna Total.

   Esta tela veio do antigo "Financeiro" (financeiro.js, que deixa
   de ser usado). A aba Financeiro ficou reservada para novos
   recursos. limitesDoMes também é usado pelo dashboard.js.

   Categorias financeiras (tabela categorias_financeiras) são
   cadastradas em Configurações (configuracoes.js) e cada uma
   pertence a um "grupo do DRE" — é esse agrupamento que monta a
   DRE resumida e o fluxo de caixa abaixo automaticamente.

   Usa buscarPaginado (dashboard.js, carregado antes deste).
   ============================================================ */

const filtroPeriodoCaixa = document.getElementById('filtroPeriodoCaixa');

const CAIXA = {
  de: null, ate: null, // AAAA-MM-DD do período em exibição
  fluxo: null,         // demonstração já calculada (tela e CSV usam a mesma)
  token: 0,            // descarta respostas antigas se o período mudar rápido
};

const CAIXA_MAX_MESES = 24;
const MESES_CURTOS_CAIXA = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];

// Vocabulário fixo de grupos do DRE — usado aqui e em configuracoes.js
// (configuracoes.js carrega DEPOIS de caixa.js no painel.html, então
// esta constante já existe quando ele precisar dela)
const GRUPOS_DRE = [
  { codigo: 'receita_vendas', label: 'Receita de Vendas' },
  { codigo: 'impostos', label: 'Impostos' },
  { codigo: 'cmv', label: 'CMV (Custo de Produção)' },
  { codigo: 'despesas_vendas', label: 'Despesas de Vendas' },
  { codigo: 'despesas_operacionais', label: 'Despesas Operacionais' },
  { codigo: 'receitas_diversas', label: 'Receitas Diversas' },
  { codigo: 'despesas_diversas', label: 'Despesas Diversas' },
];

function rotuloGrupoDre(codigo){
  const grupo = GRUPOS_DRE.find(g => g.codigo === codigo);
  return grupo ? grupo.label : codigo;
}

let categoriasFinanceirasAtivas = []; // cache pro <select> do lançamento manual

function limitesDoMes(mesAno){
  const [ano, mes] = mesAno.split('-').map(Number);
  const primeiroDia = `${mesAno}-01`;
  const ultimoDiaNum = new Date(ano, mes, 0).getDate();
  const ultimoDia = `${mesAno}-${String(ultimoDiaNum).padStart(2, '0')}`;
  return { primeiroDia, ultimoDia };
}

// Todo lançamento tem um grupo do DRE: o da categoria escolhida, ou —
// pra lançamentos automáticos antigos, gerados antes desta categorização
// existir — um palpite pela origem. O que não cai em nenhuma regra fica
// null, e aparece à parte na DRE (nunca escondido, nunca ignorado).
function grupoDoLancamento(l){
  if (l.categorias_financeiras) return l.categorias_financeiras.grupo_dre;
  if (l.origem === 'venda') return 'receita_vendas';
  if (l.origem === 'compra') return 'cmv';
  if (l.origem === 'taxa_venda') return 'despesas_vendas';
  if (l.categoria === 'frete de compra') return 'cmv'; // frete pago pra receber insumo é custo do estoque, não despesa de venda
  return null;
}

function nomeCategoriaCaixa(l){
  return l.categorias_financeiras ? l.categorias_financeiras.nome : (l.categoria ? capitalizar(l.categoria) : 'Sem categoria');
}

// --------------------------------------------------------
// RESULTADO DO MÊS (regime de competência) — ÚNICA fonte do lucro
// no sistema: a DRE aqui e o "Lucro" da Visão geral usam esta função.
//
// Por que não somar os lançamentos de caixa direto:
//  - compra de insumo é ESTOQUE (ativo), não despesa: o custo só vira
//    despesa (CMV) quando o produto é vendido. Por isso os lançamentos
//    automáticos de compra (origem 'compra', inclusive o frete de
//    compra, que já está rateado no custo do insumo) NÃO entram na DRE;
//  - a receita vem dos pedidos confirmados (data do pedido), com o
//    desconto como dedução e o frete cobrado como receita;
//  - a taxa de maquininha é despesa de venda, congelada no pedido (taxa_total);
//  - o CMV é o custo congelado no momento da venda (pedidos.cmv_total).
// Lançamentos MANUAIS entram pelo grupo da categoria escolhida.
// O fluxo de caixa (entradas/saídas) continua existindo à parte,
// nesta tela.
// --------------------------------------------------------
const SELECT_PEDIDOS_RESULTADO = '*, pedido_itens(quantidade, preco_unitario, produto_id, produtos(nome)), pedido_embalagens(quantidade, embalagens(custo_unitario)), formas_pagamento(taxa_percentual)';

// automáticos: venda (receita), compra (estoque + frete de compra) e taxa de maquininha. A DRE calcula
// tudo isso pelos pedidos/CMV, então não soma esses lançamentos (senão contaria duas vezes)
const ehLancamentoAutomatico = l => l.origem === 'venda' || l.origem === 'compra' || l.origem === 'taxa_venda';

// Pedidos antigos sem cmv_total (migração ainda não rodada) usam o custo
// atual da ficha técnica como estimativa — só busca se for preciso
async function buscarCustoUnitarioPorProduto(pedidos){
  if (!pedidos.some(p => p.cmv_total === null || p.cmv_total === undefined)) return {};
  const { data } = await supabaseClient.from('ficha_tecnica_itens').select('produto_id, quantidade, insumos(custo_unitario)');
  const custo = {};
  (data || []).forEach(item => {
    const custoInsumo = item.insumos ? Number(item.insumos.custo_unitario) : 0;
    custo[item.produto_id] = (custo[item.produto_id] || 0) + Number(item.quantidade) * custoInsumo;
  });
  return custo;
}

function cmvDoPedido(pedido, custoPorProduto){
  if (pedido.cmv_total !== null && pedido.cmv_total !== undefined) return Number(pedido.cmv_total);
  let custo = 0;
  pedido.pedido_itens.forEach(item => { custo += Number(item.quantidade) * (custoPorProduto[item.produto_id] || 0); });
  (pedido.pedido_embalagens || []).forEach(pe => { custo += Number(pe.quantidade) * (pe.embalagens ? Number(pe.embalagens.custo_unitario) : 0); });
  return custo;
}

function calcularResultadoMes(pedidos, lancamentos, custoPorProduto){
  const r = {
    quantidadePedidos: pedidos.length, produtosVendidos: 0,
    receitaBruta: 0, descontos: 0, receitaProdutos: 0, frete: 0, taxas: 0, cmvVendas: 0,
  };

  pedidos.forEach(pedido => {
    const bruto = pedido.pedido_itens.reduce((s, i) => s + Number(i.quantidade) * Number(i.preco_unitario), 0);
    const desconto = Math.min(bruto, Number(pedido.desconto || 0)); // desconto só incide sobre os itens
    const frete = Number(pedido.valor_frete || 0);
    // taxa congelada na venda (pedidos.taxa_total); sem ela (migração não rodada) recalcula pelo % atual
    const taxaPct = pedido.formas_pagamento ? Number(pedido.formas_pagamento.taxa_percentual) : 0;
    const taxaDoPedido = (pedido.taxa_total !== null && pedido.taxa_total !== undefined)
      ? Number(pedido.taxa_total)
      : (bruto - desconto + frete) * (taxaPct / 100);

    r.receitaBruta += bruto;
    r.descontos += desconto;
    r.receitaProdutos += bruto - desconto;
    r.frete += frete;
    r.taxas += taxaDoPedido; // a taxa incide sobre itens + frete
    r.cmvVendas += cmvDoPedido(pedido, custoPorProduto || {});
    pedido.pedido_itens.forEach(i => { r.produtosVendidos += Number(i.quantidade); });
  });

  // lançamentos manuais, por grupo da DRE. O que não encaixa em nenhuma
  // linha (sem categoria, ou tipo incoerente com o grupo) fica em "foraDaDre"
  const manuais = lancamentos.filter(l => !ehLancamentoAutomatico(l));
  const COMBINACOES = ['receita_vendas|entrada', 'impostos|saida', 'cmv|saida', 'despesas_vendas|saida', 'despesas_operacionais|saida', 'receitas_diversas|entrada', 'despesas_diversas|saida'];
  const somaManual = (grupo, tipo) => manuais
    .filter(l => grupoDoLancamento(l) === grupo && l.tipo === tipo)
    .reduce((s, l) => s + Number(l.valor), 0);

  r.outrasReceitasVendas = somaManual('receita_vendas', 'entrada');
  r.impostos = somaManual('impostos', 'saida');
  r.cmvManual = somaManual('cmv', 'saida');
  r.despesasVendasManuais = somaManual('despesas_vendas', 'saida');
  r.despesasOperacionais = somaManual('despesas_operacionais', 'saida');
  r.receitasDiversas = somaManual('receitas_diversas', 'entrada');
  r.despesasDiversas = somaManual('despesas_diversas', 'saida');
  r.foraDaDre = manuais
    .filter(l => !COMBINACOES.includes(`${grupoDoLancamento(l)}|${l.tipo}`))
    .reduce((s, l) => s + (l.tipo === 'entrada' ? Number(l.valor) : -Number(l.valor)), 0);

  r.receitaLiquida = r.receitaProdutos + r.outrasReceitasVendas + r.frete - r.impostos;
  r.cmv = r.cmvVendas + r.cmvManual;
  r.lucroBruto = r.receitaLiquida - r.cmv;
  r.despesasVendas = r.taxas + r.despesasVendasManuais;
  r.lucroOperacional = r.lucroBruto - r.despesasVendas - r.despesasOperacionais;
  r.resultadoDiversos = r.receitasDiversas - r.despesasDiversas;
  r.lucroPrejuizo = r.lucroOperacional + r.resultadoDiversos;
  // despesas manuais "líquidas" usadas no card da Visão geral (lucro = lucro bruto − taxas − isto)
  r.outrasDespesasLiquidas = r.despesasVendasManuais + r.despesasOperacionais + r.despesasDiversas - r.receitasDiversas;
  return r;
}

// --------------------------------------------------------
// Período
// --------------------------------------------------------
function somarMesesCaixa(chaveMes, n){
  const [a, m] = chaveMes.split('-').map(Number);
  const d = new Date(a, m - 1 + n, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function listarMesesCaixa(de, ate){
  const lista = [];
  let atual = de.slice(0, 7);
  const fim = ate.slice(0, 7);
  while (atual <= fim && lista.length <= CAIXA_MAX_MESES){
    lista.push(atual);
    atual = somarMesesCaixa(atual, 1);
  }
  return lista;
}

function lerPeriodoCaixa(){
  if (document.getElementById('caixaModo').value === 'mes'){
    const { primeiroDia, ultimoDia } = limitesDoMes(filtroPeriodoCaixa.value || mesAtualISO());
    return { de: primeiroDia, ate: ultimoDia };
  }
  return { de: document.getElementById('caixaDe').value, ate: document.getElementById('caixaAte').value };
}

function atualizarControlesCaixa(){
  const ehMes = document.getElementById('caixaModo').value === 'mes';
  document.getElementById('caixaBlocoMes').style.display = ehMes ? '' : 'none';
  document.getElementById('caixaBlocoPeriodo').style.display = ehMes ? 'none' : '';
}

function avisarPeriodoCaixa(texto){
  CAIXA.fluxo = null;
  CAIXA.token++;
  dadosCarregados.lancamentosCaixa = [];
  document.getElementById('cabecalhoFluxoCaixa').innerHTML = '';
  document.getElementById('resumoCaixa').innerHTML = `<tr><td class="lista-vazia">${texto}</td></tr>`;
  document.getElementById('corpoTabelaCaixa').innerHTML = `<tr><td colspan="6" class="lista-vazia">${texto}</td></tr>`;
  document.getElementById('resumoFiltroCaixa').innerHTML = '';
}

// --------------------------------------------------------
// Carregar
// --------------------------------------------------------
async function carregarCaixa(){
  const { de, ate } = lerPeriodoCaixa();

  if (!de || !ate || de < '2000-01-01') return avisarPeriodoCaixa('Informe a data inicial e a final.');
  if (de > ate) return avisarPeriodoCaixa('A data inicial é depois da final.');
  if (listarMesesCaixa(de, ate).length > CAIXA_MAX_MESES) return avisarPeriodoCaixa(`Período longo demais: escolha no máximo ${CAIXA_MAX_MESES} meses.`);

  const token = ++CAIXA.token;
  CAIXA.fluxo = null;
  const containerResumo = document.getElementById('resumoCaixa');
  const corpo = document.getElementById('corpoTabelaCaixa');
  document.getElementById('cabecalhoFluxoCaixa').innerHTML = '';
  containerResumo.innerHTML = '<tr><td class="lista-vazia">Carregando...</td></tr>';
  corpo.innerHTML = '<tr><td colspan="6" class="lista-vazia">Carregando...</td></tr>';

  const [respLancamentos, respCategorias, respAnteriores] = await Promise.all([
    buscarPaginado(() => supabaseClient
      .from('lancamentos_financeiros')
      .select('*, categorias_financeiras(nome, grupo_dre)')
      .gte('data', de)
      .lte('data', ate)
      .order('data', { ascending: false })
      .order('criado_em', { ascending: false })
      .order('id')),
    supabaseClient.from('categorias_financeiras').select('*').eq('ativo', true).order('nome'),
    buscarLancamentosAnterioresCaixa(de),
  ]);
  if (token !== CAIXA.token) return; // chegou uma consulta mais nova

  if (respLancamentos.error || respAnteriores.error){
    containerResumo.innerHTML = '<tr><td class="lista-vazia">Não foi possível carregar o fluxo de caixa.</td></tr>';
    corpo.innerHTML = '<tr><td colspan="6" class="lista-vazia">Não foi possível carregar os lançamentos. Se ainda não rodou, execute o SQL <strong>migracao-categorias-financeiras.sql</strong> no Supabase.</td></tr>';
    mostrarToast('Erro ao carregar o controle de caixa.', 'erro');
    return;
  }

  const data = respLancamentos.data;
  dadosCarregados.lancamentosCaixa = data;
  categoriasFinanceirasAtivas = respCategorias.data || [];

  const saldoInicial = respAnteriores.data.reduce((s, l) => s + (l.tipo === 'entrada' ? Number(l.valor) : -Number(l.valor)), 0);
  CAIXA.de = de;
  CAIXA.ate = ate;
  CAIXA.fluxo = montarFluxoCaixa(data, saldoInicial, de, ate);
  renderizarFluxoCaixa();

  montarOpcoesFiltroCategoriaCaixa(data);
  renderizarTabelaCaixa();
}

// --------------------------------------------------------
// FLUXO DE CAIXA (método direto, em formato de demonstração):
//   Saldo inicial + Entradas − Saídas = Saldo final
// O saldo inicial é a soma de todos os lançamentos anteriores ao
// período (não é conciliado com o extrato do banco). Entradas e saídas
// são agrupadas pelo grupo do DRE da categoria e, dentro dele, por
// categoria. Saídas aparecem entre parênteses, como nas planilhas contábeis.
//
// Cada linha guarda uma lista de valores, um por coluna: os meses do
// período e, se houver mais de um, o Total.
// --------------------------------------------------------
async function buscarLancamentosAnterioresCaixa(primeiroDia){
  return buscarPaginado(() => supabaseClient.from('lancamentos_financeiros')
    .select('tipo, valor').lt('data', primeiroDia).order('data').order('id'));
}

function montarFluxoCaixa(lancamentos, saldoInicial, de, ate){
  const meses = listarMesesCaixa(de, ate);
  const varios = meses.length > 1;
  const mesAtual = mesAtualISO();

  const colunas = meses.map(chave => {
    const [a, m] = chave.split('-').map(Number);
    const { primeiroDia, ultimoDia } = limitesDoMes(chave);
    const sub = chave > mesAtual ? 'futuro'
      : chave === mesAtual ? 'em andamento'
      : (de > primeiroDia || ate < ultimoDia) ? 'parcial' : '';
    return { rotulo: `${MESES_CURTOS_CAIXA[m - 1]}/${a}`, sub };
  });
  if (varios) colunas.push({ rotulo: 'Total', sub: '' });

  const zeros = () => colunas.map(() => 0);
  const acumular = (valores, indice, v) => {
    valores[indice] += v;
    if (varios) valores[colunas.length - 1] += v;
  };
  const ultimo = valores => valores[valores.length - 1];

  function secao(tipo){
    const grupos = {};
    const total = zeros();
    lancamentos.filter(l => l.tipo === tipo).forEach(l => {
      const indice = meses.indexOf(String(l.data).slice(0, 7));
      if (indice < 0) return;
      const valor = Number(l.valor);
      const codigo = grupoDoLancamento(l) || '__sem';
      const g = grupos[codigo] = grupos[codigo] || { codigo, valores: zeros(), cats: {} };
      const nome = nomeCategoriaCaixa(l);
      const chave = chaveCategoriaCaixa(l);
      const c = g.cats[chave + '|' + nome] = g.cats[chave + '|' + nome] || { chave, nome, valores: zeros(), qtd: 0 };
      acumular(c.valores, indice, valor);
      acumular(g.valores, indice, valor);
      acumular(total, indice, valor);
      c.qtd++;
    });
    const ordem = codigo => { const i = GRUPOS_DRE.findIndex(x => x.codigo === codigo); return i < 0 ? 99 : i; };
    const lista = Object.values(grupos).sort((a, b) => ordem(a.codigo) - ordem(b.codigo));
    lista.forEach(g => {
      g.rotulo = g.codigo === '__sem' ? '⚠ Sem grupo (categoria não definida)' : rotuloGrupoDre(g.codigo);
      g.categorias = Object.values(g.cats).sort((a, b) => ultimo(b.valores) - ultimo(a.valores));
    });
    return { grupos: lista, total };
  }

  const entradas = secao('entrada');
  const saidas = secao('saida');
  const variacao = colunas.map((_, i) => entradas.total[i] - saidas.total[i]);

  // o saldo final de um mês é o saldo inicial do seguinte; o Total vai do início ao fim do período
  const iniciais = zeros(), finais = zeros();
  let saldo = saldoInicial;
  meses.forEach((_, i) => {
    iniciais[i] = saldo;
    saldo += variacao[i];
    finais[i] = saldo;
  });
  if (varios){
    iniciais[meses.length] = saldoInicial;
    finais[meses.length] = saldo;
  }

  return { colunas, varios, iniciais, entradas, saidas, variacao, finais };
}

function renderizarFluxoCaixa(){
  const f = CAIXA.fluxo;
  const n = f.colunas.length;
  const largura = n + 2; // descrição + colunas + %
  const m = v => Math.abs(v).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  const pos = v => (v < -0.005 ? `<span class="fluxo-neg">(${m(v)})</span>` : m(v));   // positivo normal, negativo entre parênteses
  const neg = v => (v > 0.005 ? `<span class="fluxo-neg">(${m(v)})</span>` : m(0));    // saídas sempre entre parênteses
  const pct = (parte, todo) => (todo > 0.005 ? (parte / todo * 100).toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) + '%' : '');
  const celulas = (valores, formatar) => valores.map(v => `<td class="fluxo-num">${formatar(v)}</td>`).join('');
  const dataBr = iso => new Date(iso + 'T12:00:00').toLocaleDateString('pt-BR');

  const periodo = document.getElementById('caixaModo').value === 'mes'
    ? new Date(CAIXA.de + 'T12:00:00').toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' })
    : `${dataBr(CAIXA.de)} a ${dataBr(CAIXA.ate)}`;

  const cabecalho = document.getElementById('cabecalhoFluxoCaixa');
  cabecalho.innerHTML = `
    <tr>
      <th>Fluxo de caixa — ${periodo}</th>
      ${f.colunas.map(c => `<th class="fluxo-num">${f.varios ? c.rotulo : 'R$'}${c.sub ? `<span class="item-sub" style="display:block; text-transform:none;">${c.sub}</span>` : ''}</th>`).join('')}
      <th class="fluxo-num">% da seção${f.varios ? ' (total)' : ''}</th>
    </tr>`;
  // com várias colunas a tabela rola de lado em vez de espremer os valores
  cabecalho.closest('table').style.minWidth = f.varios ? `${380 + n * 130}px` : '';

  const linha = (classe, rotulo, valores, formatar, ultimaCelula) =>
    `<tr class="${classe}"><td>${rotulo}</td>${celulas(valores, formatar)}<td class="fluxo-num">${ultimaCelula || ''}</td></tr>`;

  const secao = (titulo, s, formatar) => {
    const cabeca = `<tr class="fluxo-secao"><td colspan="${largura}">${titulo}</td></tr>`;
    if (!s.grupos.length) return `${cabeca}<tr><td colspan="${largura}" class="item-sub" style="padding-left:28px;">Nenhum lançamento no período.</td></tr>`;
    const totalSecao = s.total[n - 1];
    return cabeca + s.grupos.map(g =>
      linha('fluxo-grupo', esc(g.rotulo), g.valores, formatar, pct(g.valores[n - 1], totalSecao)) +
      g.categorias.map(c => `
        <tr class="fluxo-cat" data-filtrar-categoria="${esc(c.chave)}" title="Filtrar lançamentos desta categoria">
          <td>${esc(c.nome)} <span class="fluxo-qtd">${c.qtd} lanç.</span></td>
          ${celulas(c.valores, formatar)}
          <td class="fluxo-num">${pct(c.valores[n - 1], totalSecao)}</td>
        </tr>`).join('')
    ).join('');
  };

  document.getElementById('resumoCaixa').innerHTML = `
    ${linha('fluxo-saldo', '(=) Saldo inicial', f.iniciais, pos)}
    ${secao('(+) ENTRADAS', f.entradas, v => m(v))}
    ${linha('fluxo-total', '(=) Total de entradas', f.entradas.total, v => `<span style="color:var(--verde);">${m(v)}</span>`)}
    ${secao('(−) SAÍDAS', f.saidas, neg)}
    ${linha('fluxo-total', '(=) Total de saídas', f.saidas.total, neg)}
    ${linha('fluxo-total', '(=) Variação líquida do caixa <span class="fluxo-qtd">entradas − saídas</span>', f.variacao, pos)}
    ${linha('fluxo-final', '(=) Saldo final', f.finais, pos)}
    <tr><td colspan="${largura}" class="item-sub" style="white-space:normal;">O saldo inicial é a soma de todos os lançamentos anteriores a ${dataBr(CAIXA.de)}, não um saldo conciliado com o banco. Se ele não bater com o dinheiro real, falta lançar algum valor antigo (ex.: saldo de abertura).</td></tr>`;

  document.querySelectorAll('#resumoCaixa [data-filtrar-categoria]').forEach(tr => {
    tr.addEventListener('click', () => {
      const select = document.getElementById('filtroCategoriaCaixa');
      select.value = tr.dataset.filtrarCategoria;
      renderizarTabelaCaixa();
      select.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  });
}

// --------------------------------------------------------
// Filtro por categoria (só na tabela de lançamentos; o fluxo de caixa
// continua mostrando o período inteiro)
// --------------------------------------------------------
const SEM_CATEGORIA_CAIXA = '__sem_categoria';
const chaveCategoriaCaixa = l => (l.categorias_financeiras && l.categoria_id) ? String(l.categoria_id) : SEM_CATEGORIA_CAIXA;

function montarOpcoesFiltroCategoriaCaixa(lancamentos){
  const select = document.getElementById('filtroCategoriaCaixa');
  const anterior = select.value;
  const mapa = {};
  lancamentos.forEach(l => {
    const chave = chaveCategoriaCaixa(l);
    const nome = chave === SEM_CATEGORIA_CAIXA ? '⚠ Sem categoria' : l.categorias_financeiras.nome;
    (mapa[chave] = mapa[chave] || { chave, nome, qtd: 0 }).qtd++;
  });
  const itens = Object.values(mapa).sort((x, y) => x.nome.localeCompare(y.nome, 'pt-BR'));
  select.innerHTML = `<option value="">Todas as categorias (${lancamentos.length})</option>` +
    itens.map(i => `<option value="${esc(i.chave)}">${esc(i.nome)} (${i.qtd})</option>`).join('');
  // mantém a escolha se a categoria ainda existe no período; senão volta para "todas"
  select.value = itens.some(i => i.chave === anterior) ? anterior : '';
}

function lancamentosFiltradosCaixa(){
  const todos = dadosCarregados.lancamentosCaixa || [];
  const filtro = document.getElementById('filtroCategoriaCaixa').value;
  return filtro ? todos.filter(l => chaveCategoriaCaixa(l) === filtro) : todos;
}

function renderizarTabelaCaixa(){
  const corpo = document.getElementById('corpoTabelaCaixa');
  const resumoFiltro = document.getElementById('resumoFiltroCaixa');
  const filtro = document.getElementById('filtroCategoriaCaixa').value;
  const data = lancamentosFiltradosCaixa();
  const formatarMoeda = v => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

  if (filtro){
    const ent = data.filter(l => l.tipo === 'entrada').reduce((s, l) => s + Number(l.valor), 0);
    const sai = data.filter(l => l.tipo === 'saida').reduce((s, l) => s + Number(l.valor), 0);
    resumoFiltro.innerHTML = `<strong>${data.length}</strong> lançamento(s) nesta categoria · entradas <span style="color:var(--verde); font-weight:700;">${formatarMoeda(ent)}</span> · saídas <span style="color:var(--vermelho); font-weight:700;">${formatarMoeda(sai)}</span> · saldo <strong>${(ent - sai) < 0 ? '− ' : ''}${formatarMoeda(Math.abs(ent - sai))}</strong>`;
  } else {
    resumoFiltro.innerHTML = '';
  }

  if (data.length === 0){
    corpo.innerHTML = '<tr><td colspan="6" class="lista-vazia">Nenhum lançamento neste período.</td></tr>';
    return;
  }

  corpo.innerHTML = data.map(l => {
    const dataFormatada = new Date(l.data + 'T00:00:00').toLocaleDateString('pt-BR');
    const ehEntrada = l.tipo === 'entrada';
    const nomeCategoria = nomeCategoriaCaixa(l);
    const semCategoria = !l.categorias_financeiras;
    return `
      <tr>
        <td>${dataFormatada}</td>
        <td class="celula-principal"${semCategoria ? ' style="color:var(--vermelho);"' : ''}>${semCategoria ? '⚠ ' : ''}${esc(nomeCategoria)}</td>
        <td>${capitalizar(l.origem)}</td>
        <td>${esc(l.observacao) || '—'}</td>
        <td style="color:${ehEntrada ? 'var(--verde)' : 'var(--vermelho)'}; font-weight:700; white-space:nowrap;">${ehEntrada ? '+ ' : '− '}${formatarMoeda(Number(l.valor))}</td>
        <td><button type="button" class="btn-acao" data-alterar-categoria-lancamento="${l.id}">Alterar categoria</button></td>
      </tr>
    `;
  }).join('');

  corpo.querySelectorAll('[data-alterar-categoria-lancamento]').forEach(botao => {
    botao.addEventListener('click', () => abrirModalAlterarCategoriaLancamento(botao.dataset.alterarCategoriaLancamento));
  });
}

// --------------------------------------------------------
// CSV (abre direto no Excel em pt-BR: separador ; e vírgula decimal).
// Saídas vão com sinal negativo, para somar direto na planilha.
// --------------------------------------------------------
function numeroCsvCaixa(v){
  const n = Math.abs(v) < 0.005 ? 0 : v;
  return n.toFixed(2).replace('.', ',');
}

// aspas dobradas e proteção contra fórmulas do Excel (=, +, -, @ no início)
function textoCsvCaixa(t){
  let s = String(t === null || t === undefined ? '' : t).replace(/\r?\n/g, ' ');
  if (/^[=+\-@]/.test(s)) s = "'" + s;
  return `"${s.replace(/"/g, '""')}"`;
}

function baixarArquivoCsvCaixa(linhas, nome){
  const blob = new Blob(['\uFEFF' + linhas.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = nome;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
}

// a demonstração, com as mesmas colunas da tela
function linhasCsvFluxoCaixa(){
  const f = CAIXA.fluxo;
  const linha = (descricao, categoria, valores, sinal = 1) =>
    [textoCsvCaixa(descricao), textoCsvCaixa(categoria), ...valores.map(v => numeroCsvCaixa(v * sinal))].join(';');

  const linhas = [['Demonstração', 'Categoria', ...f.colunas.map(c => f.varios ? c.rotulo : 'Valor (R$)')].map(textoCsvCaixa).join(';')];
  linhas.push(linha('Saldo inicial', '', f.iniciais));
  [['Entradas', f.entradas, 1], ['Saídas', f.saidas, -1]].forEach(([titulo, s, sinal]) => {
    s.grupos.forEach(g => {
      g.categorias.forEach(c => linhas.push(linha(`${titulo} - ${g.rotulo}`, c.nome, c.valores, sinal)));
    });
    linhas.push(linha(`Total de ${titulo.toLowerCase()}`, '', s.total, sinal));
  });
  linhas.push(linha('Variação líquida do caixa', '', f.variacao));
  linhas.push(linha('Saldo final', '', f.finais));
  return linhas;
}

function baixarCsvFluxoCaixa(){
  if (!CAIXA.fluxo){ mostrarToast('Carregue o fluxo de caixa primeiro.', 'erro'); return; }
  baixarArquivoCsvCaixa(linhasCsvFluxoCaixa(), `fluxo_de_caixa_${CAIXA.de}_a_${CAIXA.ate}.csv`);
}

// um lançamento por linha, respeitando o filtro de categoria
function linhasCsvLancamentosCaixa(lancamentos){
  const linhas = [['Data', 'Tipo', 'Categoria', 'Grupo da DRE', 'Origem', 'Observação', 'Valor (R$)'].map(textoCsvCaixa).join(';')];
  lancamentos.slice().sort((a, b) => String(a.data).localeCompare(String(b.data))).forEach(l => {
    const grupo = grupoDoLancamento(l);
    linhas.push([
      textoCsvCaixa(new Date(l.data + 'T12:00:00').toLocaleDateString('pt-BR')),
      textoCsvCaixa(l.tipo === 'entrada' ? 'Entrada' : 'Saída'),
      textoCsvCaixa(nomeCategoriaCaixa(l)),
      textoCsvCaixa(grupo ? rotuloGrupoDre(grupo) : 'Sem grupo'),
      textoCsvCaixa(capitalizar(l.origem)),
      textoCsvCaixa(l.observacao),
      numeroCsvCaixa(l.tipo === 'entrada' ? Number(l.valor) : -Number(l.valor)),
    ].join(';'));
  });
  return linhas;
}

function baixarCsvLancamentosCaixa(){
  const lista = CAIXA.fluxo ? lancamentosFiltradosCaixa() : [];
  if (!lista.length){ mostrarToast('Não há lançamentos para exportar neste período.', 'erro'); return; }
  baixarArquivoCsvCaixa(linhasCsvLancamentosCaixa(lista), `lancamentos_${CAIXA.de}_a_${CAIXA.ate}.csv`);
}

// --------------------------------------------------------
// Resumo por grupo — um card por grupo do DRE, com cada categoria
// dentro dele ordenada da maior pra menor (curva ABC simples: dá
// pra ver de cara o que mais pesa em cada grupo)
// --------------------------------------------------------
function resumoPorGrupo(lancamentos, grupo){
  const doGrupo = lancamentos.filter(l => grupoDoLancamento(l) === grupo);
  const porCategoria = {};
  doGrupo.forEach(l => {
    const nome = nomeCategoriaCaixa(l);
    porCategoria[nome] = (porCategoria[nome] || 0) + Number(l.valor);
  });
  return Object.entries(porCategoria).sort((a, b) => b[1] - a[1]);
}

function renderizarResumosPorGrupo(lancamentos){
  const grade = document.getElementById('gradeResumosCaixa');
  const m = v => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

  grade.innerHTML = GRUPOS_DRE.map(g => {
    const itens = resumoPorGrupo(lancamentos, g.codigo);
    const total = itens.reduce((s, [, v]) => s + v, 0);
    const linhas = itens.length > 0
      ? itens.map(([nome, valor]) => `<div class="linha-info"><span>${esc(nome)}</span><span>${m(valor)}</span></div>`).join('')
      : '<div class="item-sub">Nenhum lançamento neste grupo no período.</div>';
    return `
      <div class="cartao-item">
        <div class="titulo-item"><span>${g.label} <span class="item-sub">(caixa)</span></span></div>
        ${linhas}
        ${itens.length > 0 ? `<div class="linha-info" style="font-weight:700; border-top:1px solid var(--bege); padding-top:6px; margin-top:2px;"><span>Total</span><span>${m(total)}</span></div>` : ''}
      </div>
    `;
  }).join('');
}

// --------------------------------------------------------
// Controles
// --------------------------------------------------------
function aplicarAtalhoCaixa(valor){
  const hoje = mesAtualISO();
  const ano = Number(hoje.slice(0, 4));
  let de, ate = limitesDoMes(hoje).ultimoDia;
  if (valor === '3m') de = `${somarMesesCaixa(hoje, -2)}-01`;
  else if (valor === '6m') de = `${somarMesesCaixa(hoje, -5)}-01`;
  else if (valor === 'ano'){ de = `${ano}-01-01`; ate = `${ano}-12-31`; }
  else if (valor === 'ano_passado'){ de = `${ano - 1}-01-01`; ate = `${ano - 1}-12-31`; }
  else return;
  document.getElementById('caixaModo').value = 'periodo';
  document.getElementById('caixaDe').value = de;
  document.getElementById('caixaAte').value = ate;
  atualizarControlesCaixa();
  carregarCaixa();
}

(function iniciarCaixa(){
  filtroPeriodoCaixa.value = mesAtualISO();
  document.getElementById('caixaDe').value = `${mesAtualISO()}-01`;
  document.getElementById('caixaAte').value = limitesDoMes(mesAtualISO()).ultimoDia;
  atualizarControlesCaixa();

  document.getElementById('caixaModo').addEventListener('change', () => { atualizarControlesCaixa(); carregarCaixa(); });
  filtroPeriodoCaixa.addEventListener('change', carregarCaixa);
  document.getElementById('caixaDe').addEventListener('change', carregarCaixa);
  document.getElementById('caixaAte').addEventListener('change', carregarCaixa);
  [['caixaMesAnterior', -1], ['caixaMesSeguinte', 1]].forEach(([id, passo]) => {
    document.getElementById(id).addEventListener('click', () => {
      filtroPeriodoCaixa.value = somarMesesCaixa(filtroPeriodoCaixa.value || mesAtualISO(), passo);
      carregarCaixa();
    });
  });
  document.getElementById('caixaAtalhos').addEventListener('change', evento => {
    aplicarAtalhoCaixa(evento.target.value);
    evento.target.value = '';
  });
  document.getElementById('caixaBaixarCsv').addEventListener('click', baixarCsvFluxoCaixa);
  document.getElementById('caixaBaixarLancamentosCsv').addEventListener('click', baixarCsvLancamentosCaixa);
  document.getElementById('filtroCategoriaCaixa').addEventListener('change', renderizarTabelaCaixa);
  document.getElementById('btnNovoLancamento').addEventListener('click', () => abrirModalNovoLancamento());
})();

// --------------------------------------------------------
// Lançamento manual (modal genérico, despachado pelo init.js) —
// a categoria agora é escolhida de uma lista (categorias_financeiras),
// filtrada pelo tipo (entrada/saída) selecionado
// --------------------------------------------------------
function opcoesCategoriaLancamentoHtml(tipo, selecionada){
  const opcoes = categoriasFinanceirasAtivas.filter(c => c.tipo === tipo);
  if (opcoes.length === 0) return '<option value="">Nenhuma categoria cadastrada — crie em Configurações</option>';
  return '<option value="">Selecione a categoria...</option>' +
    opcoes.map(c => `<option value="${c.id}"${String(c.id) === String(selecionada) ? ' selected' : ''}>${esc(c.nome)} (${rotuloGrupoDre(c.grupo_dre)})</option>`).join('');
}

function abrirModalNovoLancamento(categoriaPreenchidaId){
  modoModal = { modo: 'lancamento' };
  modalTitulo.textContent = 'Novo lançamento manual';
  modalCampos.innerHTML = `
    <div class="form-grupo">
      <label for="campoTipoLancamento">Tipo</label>
      <select id="campoTipoLancamento">
        <option value="saida" selected>Saída (conta a pagar)</option>
        <option value="entrada">Entrada</option>
      </select>
    </div>
    <div class="form-grupo">
      <label for="campoValorLancamento">Valor (R$)</label>
      <input type="number" step="0.01" min="0" id="campoValorLancamento" required>
    </div>
    <div class="form-grupo">
      <label for="campoDataLancamento">Data</label>
      <input type="date" id="campoDataLancamento" value="${hojeISO()}">
    </div>
    <div class="form-grupo">
      <label for="campoCategoriaLancamento">Categoria</label>
      <select id="campoCategoriaLancamento">${opcoesCategoriaLancamentoHtml('saida', categoriaPreenchidaId)}</select>
    </div>
    <div class="form-grupo">
      <label for="campoObservacaoLancamento">Observação (opcional)</label>
      <input type="text" id="campoObservacaoLancamento">
    </div>
  `;
  document.getElementById('campoTipoLancamento').addEventListener('change', (evento) => {
    document.getElementById('campoCategoriaLancamento').innerHTML = opcoesCategoriaLancamentoHtml(evento.target.value, null);
  });
  modalOverlay.classList.add('aberto');
}

async function salvarNovoLancamento(){
  const tipo = document.getElementById('campoTipoLancamento').value;
  const valor = Number(document.getElementById('campoValorLancamento').value);
  const data = document.getElementById('campoDataLancamento').value;
  const categoriaId = document.getElementById('campoCategoriaLancamento').value || null;
  const categoriaSelecionada = categoriasFinanceirasAtivas.find(c => String(c.id) === String(categoriaId));
  const observacao = document.getElementById('campoObservacaoLancamento').value.trim() || null;

  if (!valor || valor <= 0){
    mostrarToast('Informe um valor válido.', 'erro');
    return;
  }
  if (!categoriaId){
    mostrarToast('Escolha uma categoria — crie uma nova em Configurações se precisar.', 'erro');
    return;
  }

  const btnSalvar = document.getElementById('btnSalvarModal');
  btnSalvar.disabled = true;
  btnSalvar.textContent = 'Salvando...';

  const { error } = await supabaseClient.from('lancamentos_financeiros').insert({
    tipo, valor, data,
    categoria: categoriaSelecionada ? categoriaSelecionada.nome.toLowerCase() : 'outro',
    categoria_id: categoriaId,
    origem: 'manual', observacao,
  });

  btnSalvar.disabled = false;
  btnSalvar.textContent = 'Salvar';

  if (error){
    mostrarToast('Não foi possível salvar o lançamento.', 'erro');
    return;
  }

  mostrarToast('Lançamento registrado!');
  fecharModal();
  carregarCaixa();
}

// --------------------------------------------------------
// Alterar SÓ a categoria de um lançamento (qualquer um, manual ou
// automático). Valor, data, tipo e origem não são tocados. A lista
// mostra apenas categorias do mesmo tipo (entrada/saída) do lançamento.
// --------------------------------------------------------
const ROTULO_NATUREZA_CURTO = { fixo: 'Fixo', variavel: 'Variável' };
const ROTULO_APLICACAO_CURTO = { producao: 'Produção', vendas: 'Vendas', administracao: 'Administração' };

function custeioCurtoCategoria(c){
  if (c.tipo !== 'saida') return '';
  if (c.natureza === 'nenhum') return ' · fora do custeio';
  return (c.natureza && c.aplicacao)
    ? ` · ${ROTULO_NATUREZA_CURTO[c.natureza]} / ${ROTULO_APLICACAO_CURTO[c.aplicacao]}`
    : ' · ⚠ sem natureza/aplicação';
}

function abrirModalAlterarCategoriaLancamento(id){
  const l = (dadosCarregados.lancamentosCaixa || []).find(x => String(x.id) === String(id));
  if (!l) return;
  const atual = nomeCategoriaCaixa(l);
  const automatico = ehLancamentoAutomatico(l);
  const opcoes = categoriasFinanceirasAtivas.filter(c => c.tipo === l.tipo);

  modoModal = { modo: 'categoria_lancamento', id: l.id };
  modalTitulo.textContent = 'Alterar categoria do lançamento';
  modalCampos.innerHTML = `
    <div class="cartao-item" style="background:var(--bege-claro); box-shadow:none; margin-bottom:14px;">
      <div class="linha-info"><span>Data</span><span>${new Date(l.data + 'T00:00:00').toLocaleDateString('pt-BR')}</span></div>
      <div class="linha-info"><span>Valor</span><span>${l.tipo === 'entrada' ? '+ ' : '− '}${Number(l.valor).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}</span></div>
      <div class="linha-info"><span>Observação</span><span>${esc(l.observacao) || '—'}</span></div>
      <div class="linha-info"><span>Categoria atual</span><span>${esc(atual)}</span></div>
    </div>
    <div class="form-grupo">
      <label for="campoNovaCategoriaLancamento">Nova categoria</label>
      <select id="campoNovaCategoriaLancamento">
        <option value="">— Sem categoria —</option>
        ${opcoes.map(c => `<option value="${c.id}"${String(c.id) === String(l.categoria_id) ? ' selected' : ''}>${esc(c.nome)} (${rotuloGrupoDre(c.grupo_dre)})${custeioCurtoCategoria(c)}</option>`).join('')}
      </select>
      <div class="item-sub" id="avisoNovaCategoriaLancamento" style="margin-top:6px;"></div>
    </div>
    ${automatico ? '<div class="item-sub" style="white-space:normal;">Lançamento automático: a DRE e a Precificação já tratam vendas, compras e taxas pelos próprios pedidos e compras, então trocar a categoria aqui só muda o agrupamento no Fluxo de caixa.</div>' : ''}
  `;

  const select = document.getElementById('campoNovaCategoriaLancamento');
  const aviso = document.getElementById('avisoNovaCategoriaLancamento');
  const atualizarAviso = () => {
    const c = categoriasFinanceirasAtivas.find(x => String(x.id) === select.value);
    if (!select.value){
      aviso.textContent = 'Sem categoria: o lançamento fica fora da DRE e da Precificação.';
    } else if (c && c.tipo === 'saida' && c.natureza !== 'nenhum' && (!c.natureza || !c.aplicacao)){
      aviso.textContent = 'Esta categoria ainda não tem natureza/aplicação: a Precificação vai ignorar este lançamento. Ajuste em Configurações → Categorias financeiras.';
    } else {
      aviso.textContent = '';
    }
  };
  select.addEventListener('change', atualizarAviso);
  atualizarAviso();
  modalOverlay.classList.add('aberto');
}

async function salvarCategoriaLancamento(){
  const id = modoModal.id;
  const l = (dadosCarregados.lancamentosCaixa || []).find(x => String(x.id) === String(id));
  const novaId = document.getElementById('campoNovaCategoriaLancamento').value || null;
  const nova = categoriasFinanceirasAtivas.find(c => String(c.id) === String(novaId));

  // só o vínculo com a categoria muda. Nos lançamentos manuais o texto "categoria" acompanha
  // (é assim que o lançamento manual já é gravado); nos automáticos o texto original é mantido
  const alteracao = { categoria_id: novaId };
  if (l && !ehLancamentoAutomatico(l)) alteracao.categoria = nova ? nova.nome.toLowerCase() : 'outro';

  const btnSalvar = document.getElementById('btnSalvarModal');
  btnSalvar.disabled = true;
  btnSalvar.textContent = 'Salvando...';

  const { error } = await supabaseClient.from('lancamentos_financeiros').update(alteracao).eq('id', id);

  btnSalvar.disabled = false;
  btnSalvar.textContent = 'Salvar';

  if (error){
    mostrarToast(error.message || 'Não foi possível alterar a categoria.', 'erro');
    return;
  }

  mostrarToast('Categoria alterada!');
  fecharModal();
  carregarCaixa();
}
