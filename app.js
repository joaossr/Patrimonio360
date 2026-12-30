import { P360Mind, INTENT_LABELS } from "./assets/js/ai/engine.js";
import { icon, GOAL_ICONS } from "./assets/js/icons.js";
import { barChart, lineChart, donutChart, progressBars, sparkline, PALETTE } from "./assets/js/charts.js";
import { ASSET_TYPES, FIXED_TYPES, TYPE_COLORS, PROCEED_KINDS, migrateLegacy, deriveAsset, positionAt, assetSummary, portfolioOverview, groupsByType, monthlySeries } from "./assets/js/portfolio.js";
import { api, claimsActive, isLifetime, daysLeft, fmtDate, CHECKOUT_URL } from "./assets/js/license.js";
import { waitForUser, watchSession, loadCloudState, saveCloudState, onCloudSave, logoutUser, getBackendAuthToken, sendPasswordReset, updateDisplayName, resendVerification } from "./firebase-state.js";

const fmt = new Intl.NumberFormat('pt-BR', { style:'currency', currency:'BRL' });
const pct = new Intl.NumberFormat('pt-BR', { maximumFractionDigits:1 });
const $ = (s, root=document) => root.querySelector(s);
const $$ = (s, root=document) => [...root.querySelectorAll(s)];

const STORAGE_KEY = 'p360-state-v6';
// Backend usado apenas para o vínculo com o Telegram. A IA roda no navegador.
const BACKEND_URL = ((location.hostname === 'localhost' || location.hostname === '127.0.0.1') && location.port === '8787' ? location.origin : 'https://patrimonio360-hqka.onrender.com').replace(/\/$/, '');
let currentUser = null;

const emptyState = {
  dataVersion:'v6', theme:localStorage.getItem('pf-theme')||'dark', hideValues:false, page:'dashboard',
  selectedMonth:new Date().toLocaleDateString('en-CA').slice(0,7), transactions:[], accounts:[], cards:[], categories:[],
  subscriptions:[], transfers:[], monthly:[], distribution:[], investments:[], goals:[], budgets:[], profilePhoto:'', sidebarCollapsed:false,
  reserve:{current:0,target:0,essential:0,history:[]}, cardPayments:[], preferences:{currency:'BRL',weekStart:'monday',notifications:true,confirmDelete:true,primaryCardId:null,distribution:{fixed:60,investment:35,leisure:5}},
  aiHistory:[], aiModel:null
};
// O estado só é preenchido depois do login, a partir da nuvem do próprio usuário.
// Versões antigas guardavam tudo numa chave única do navegador, o que expunha os dados
// do último usuário a quem usasse o mesmo computador; essa chave é descartada.
try{['p360-state-v6','pf-ai-profile','pf-ai-history'].forEach(k=>localStorage.removeItem(k));}catch{}
let state=structuredClone(emptyState);
document.documentElement.dataset.theme = state.theme;
// cloudReady=false enquanto não foi possível ler os dados da nuvem: nesse modo nada é gravado,
// para nunca sobrescrever os dados reais com um estado vazio ou desatualizado.
let cloudReady=false, cloudSaveFailed=false, cloudLoading=false;
const localCacheKey=()=>currentUser?`${STORAGE_KEY}:${currentUser.uid}`:null;
const newId=(()=>{let last=0;return()=>{const now=Date.now();last=now>last?now:last+1;return last;};})();

const nav = [
  ['dashboard','dashboard','Dashboard'],['receitas','income','Receitas'],['despesas','expense','Despesas'],['movimentacoes','transfer','Movimentações'],
  ['contas','bank','Contas bancárias'],['cartoes','card','Cartões de crédito'],['orcamento','budget','Orçamento mensal'],['calendario','calendar','Calendário'],
  ['assinaturas','repeat','Assinaturas'],['metas','target','Metas'],['reserva','shield','Reserva de emergência'],['investimentos','invest','Investimentos'],
  ['assistente','sparkles','IA Financeira'],['configuracoes','settings','Configurações'],['mais','more','Mais'],['relatorios','report','Relatórios'],['simuladores','calculator','Simuladores'],['dados','database','Controle de dados']
];

function save(){
  state.aiHistory=(state.aiHistory||[]).slice(-80);
  if(!currentUser)return;
  if(!cloudReady){toast(cloudLoading?'Sincronizando seus dados… tente de novo em alguns segundos.':'Sem conexão com a nuvem: esta alteração não foi salva. Recarregue a página.');return;}
  try{localStorage.setItem(localCacheKey(),JSON.stringify(state));}catch{}
  return saveCloudState(currentUser.uid,state);
}
function txIsSettled(t){return ['Paga','Recebida','Concluído','Pago','Recebido'].includes(String(t?.status||''))}
function financialTransactions(){ return (state.transactions||[]).filter(t=>t.type!=='card_payment' && !t.legacyCardPayment); }
function monthTransactions(month=state.selectedMonth){ return financialTransactions().filter(t=>!month || String(t.date).slice(0,7)===month); }
function total(type,month=state.selectedMonth,{settledOnly=false}={}){ return monthTransactions(month).filter(t=>t.type===type&&(!settledOnly||txIsSettled(t))).reduce((a,b)=>a+Number(b.value||0),0); }
function invested(){ return (state.investments||[]).reduce((a,b)=>a+Number(b.current||0),0); }
function accountByName(name){ return (state.accounts||[]).find(a=>a.name===name); }
function accountLedgerEntries(accountName,month=null){
  // Fonte única das movimentações que realmente alteram uma conta bancária.
  // Tudo que entra no saldo também precisa aparecer em "movimentações vinculadas".
  const txEntries=(state.transactions||[])
    .filter(t=>t.account===accountName && txIsSettled(t) && t.payment!=='cartao' && t.type!=='card_payment' && !t.legacyCardPayment)
    .map(t=>({id:`tx:${t.id}`,source:'transaction',sourceId:t.id,name:t.name||'Movimentação',date:t.date||'',category:t.category||'Sem categoria',type:t.type==='income'?'income':'expense',value:Number(t.value||0),account:accountName}));
  const cardEntries=(state.cardPayments||[])
    .filter(p=>p.account===accountName && (state.accounts||[]).some(a=>a.name===p.account))
    .map(p=>{const card=(state.cards||[]).find(c=>String(c.id)===String(p.cardId));return {id:`card:${p.id}`,source:'cardPayment',sourceId:p.id,name:`Pagamento de fatura${card?.name?' - '+card.name:''}`,date:p.date||'',category:'Cartão de crédito',type:'expense',value:Number(p.value||0),account:accountName};});
  return [...txEntries,...cardEntries].filter(e=>!month || String(e.date||'').slice(0,7)===month);
}
function accountCurrentBalance(account){
  const opening=Number(account.openingBalance ?? 0);
  const delta=accountLedgerEntries(account.name).reduce((sum,e)=>sum+(e.type==='income'?e.value:-e.value),0);
  return opening+delta;
}
function accountBalance(){ return (state.accounts||[]).reduce((a,b)=>a+accountCurrentBalance(b),0); }
function cardInvoice(card,month=state.selectedMonth){return (state.transactions||[]).filter(t=>t.type==='expense'&&t.payment==='cartao'&&String(t.cardId)===String(card.id)&&String(t.date).slice(0,7)===month).reduce((a,t)=>a+Number(t.value||0),0);}
function cardPaid(card,month=state.selectedMonth){return (state.cardPayments||[]).filter(p=>String(p.cardId)===String(card.id)&&p.month===month).reduce((a,p)=>a+Number(p.value||0),0);}
function cardInvoiceOpen(card,month=state.selectedMonth){return Math.max(0,cardInvoice(card,month)-cardPaid(card,month));}
let invoiceFixed=false; // true quando uma fatura já paga marcou compras como pagas (precisa ser gravado na nuvem)
function syncDerived(){
  state.transactions=Array.isArray(state.transactions)?state.transactions:[];
  state.accounts=Array.isArray(state.accounts)?state.accounts:[];
  state.cards=Array.isArray(state.cards)?state.cards:[];
  state.investments=Array.isArray(state.investments)?state.investments:[];
  state.cardPayments=Array.isArray(state.cardPayments)?state.cardPayments:[];
  state.categories=Array.isArray(state.categories)?state.categories:[];
  state.reserve=state.reserve&&typeof state.reserve==='object'?state.reserve:{current:0,target:0,essential:0,history:[]};
  state.reserve.history=Array.isArray(state.reserve.history)?state.reserve.history:[];

  // Fatura quitada => as compras daquele cartão naquele mês passam a constar como pagas em Movimentações.
  // (Também corrige faturas que já tinham sido pagas antes desta regra existir.)
  (state.cards||[]).forEach(c=>{
    const months=new Set((state.cardPayments||[]).filter(p=>String(p.cardId)===String(c.id)).map(p=>p.month).filter(Boolean));
    months.forEach(m=>{
      if(cardInvoice(c,m)>0&&cardInvoiceOpen(c,m)<=0.005){
        state.transactions.forEach(t=>{if(t.type==='expense'&&t.payment==='cartao'&&String(t.cardId)===String(c.id)&&String(t.date).slice(0,7)===m&&!txIsSettled(t)){t.status='Paga';invoiceFixed=true;}});
      }
    });
  });

  // Migração definitiva da Reserva de Emergência para Investimentos.
  // Versões antigas criavam uma categoria própria; agora o lançamento continua existindo,
  // mas passa a consumir o mesmo limite de Investimentos sem duplicação.
  state.transactions.forEach(t=>{
    const c=String(t.category||'').trim().toLowerCase();
    if(c==='reserva de emergência'||c==='reserva emergencia'||t.allocationType==='reserve'){
      t.category='Investimentos';
      t.allocationType='reserve';
    }
  });
  state.categories=state.categories.filter(c=>!/^reserva\s*de\s*emerg[eê]ncia$/i.test(String(c.name||'')));
  state.budgets=Array.isArray(state.budgets)?state.budgets.filter(b=>!/^reserva\s*de\s*emerg[eê]ncia$/i.test(String(b.category||''))):[];

  // A reserva e os investimentos são derivados das movimentações de origem.
  // Isso elimina divergências quando um lançamento é editado ou removido.
  const reserveTx=state.transactions.filter(t=>t.allocationType==='reserve');
  const reserveHistory=reserveTx.map(t=>({
    id:Number(t.reserveEntryId||t.id), transactionId:t.id, date:t.date, value:Number(t.value||0),
    status:t.status||'Pendente', settled:txIsSettled(t), kind:t.reserveAction==='withdrawal'?'withdrawal':'deposit'
  }));
  // Mantém saques que não são despesas, caso já existam em versões anteriores.
  const legacyEntries=state.reserve.history.filter(h=>!reserveHistory.some(x=>String(x.id)===String(h.id)) && !reserveHistory.some(x=>String(x.transactionId)===String(h.transactionId))).map(h=>({...h,kind:h.kind||'deposit',settled:h.settled!==false}));
  state.reserve.history=[...reserveHistory,...legacyEntries];
  state.reserve.current=state.reserve.history.filter(h=>h.settled).reduce((sum,h)=>sum+(h.kind==='withdrawal'?-Math.abs(Number(h.value||0)):Math.max(0,Number(h.value||0))),0);

  // Migração segura de contas antigas: saldo inicial só existe se foi informado explicitamente.
  (state.accounts||[]).forEach(a=>{
    if(a.openingBalance==null){
      a.openingBalance=Number.isFinite(Number(a.initialBalance))?Number(a.initialBalance):0;
    }
    if(!Number.isFinite(Number(a.openingBalance)))a.openingBalance=0;
    const linked=accountLedgerEntries(a.name);
    if(!linked.length && !a.initialBalanceExplicit && Number(a.openingBalance)<0){
      a.openingBalance=0;
      a.initialBalanceExplicit=true;
    }
    a.balance=accountCurrentBalance(a);
  });

  if(!state.preferences)state.preferences={};
  if(state.preferences.primaryCardId==null && state.cards[0])state.preferences.primaryCardId=state.cards[0].id;
  (state.cards||[]).forEach(c=>{
    c.invoice=cardInvoiceOpen(c);
    const unpaidAll=state.transactions.filter(t=>t.type==='expense'&&t.payment==='cartao'&&String(t.cardId)===String(c.id)&&!['Paga','Recebida','Concluído','Pago','Recebido'].includes(String(t.status||''))).reduce((a,t)=>a+Number(t.value||0),0)
      +state.transactions.filter(t=>t.type==='expense'&&t.payment==='cartao'&&String(t.cardId)===String(c.id)&&txIsSettled(t)).reduce((a,t)=>a+Number(t.value||0),0)
      -state.cardPayments.filter(p=>String(p.cardId)===String(c.id)).reduce((a,p)=>a+Number(p.value||0),0);
    c.available=Math.max(0,Number(c.limit||0)-Math.max(0,unpaidAll));
  });

  // Carteira: converte o formato antigo, mantém lançamentos ligados ao orçamento em dia e recalcula os totais.
  const ictx=invCtx();
  state.investments=state.investments.map(i=>migrateLegacy(i,{today:ictx.today,makeId:newId}));
  state.transactions.forEach(t=>{if(t.investmentId==null||t.proceedId)return;const a=state.investments.find(i=>String(i.id)===String(t.investmentId));if(!a)return;if(t.entryId==null&&a.entries.length===1)t.entryId=a.entries[0].id;const e=t.entryId!=null&&a.entries.find(x=>String(x.id)===String(t.entryId));if(!e)return;const val=Number(t.value||0);if(FIXED_TYPES.includes(a.type)){if(val>0&&Math.abs(Number(e.price)-val)>0.005)e.price=val;}else if(e.kind==='buy'&&Number(e.qty)>0){const p=(val-Number(e.costs||0))/Number(e.qty);if(p>0&&Math.abs(p-Number(e.price))>0.0001)e.price=p;}});
  state.investments.forEach(i=>deriveAsset(i,ictx));
}
function liabilities(){ return 0; }
function netWorth(){ return accountBalance()+invested()-liabilities(); }
function money(v){ return `<span class="money">${fmt.format(v)}</span>`; }
function progress(v,max){ const n=Number(max||0); return n>0?Math.min(100,Math.max(0,(Number(v||0)/n)*100)):0; }
function pageTitle(){ return nav.find(n=>n[0]===state.page)?.[2] || 'Dashboard'; }
function userName(){ return state.preferences?.displayName || currentUser?.displayName || currentUser?.email?.split('@')[0] || 'Usuário'; }
function userInitials(){ return userName().split(/\s+/).slice(0,2).map(x=>x[0]?.toUpperCase()).join('') || 'U'; }
function greeting(){const h=new Date().getHours();return h<12?'Bom dia':h<18?'Boa tarde':'Boa noite';}
function categoryOptions(type='all'){
 const label=type==='expense'?'Despesa':type==='income'?'Receita':type==='investment'?'Investimento':'Ambos';
 const custom=(state.categories||[]).filter(c=>!/^reserva\s*de\s*emerg[eê]ncia$/i.test(String(c.name||'')) && (type==='all'||c.kind==='Ambos'||c.kind===label));
 const names=new Set(custom.map(c=>String(c.name)));
 if(type==='expense'||type==='all'){
   if(!names.has('Investimentos')) custom.push({name:'Investimentos',kind:'Despesa',virtual:true});
   if(!names.has('Lazer')) custom.push({name:'Lazer',kind:'Despesa',virtual:true});
 }
 return custom.map(c=>`<option value="${escapeHTML(c.name)}">${escapeHTML(c.name)}</option>`).join('');
}

// Áreas do menu: páginas relacionadas ficam juntas e viram abas dentro da área.
const NAV_HUBS=[
  ['dashboard','dashboard','Início',[['dashboard','Visão geral']]],
  ['movimentacoes','transfer','Movimentações',[['movimentacoes','Todas'],['receitas','Receitas'],['despesas','Despesas'],['calendario','Calendário']]],
  ['contas','wallet','Contas e cartões',[['contas','Contas bancárias'],['cartoes','Cartões de crédito']]],
  ['orcamento','budget','Orçamento',[['orcamento','Orçamento do mês'],['assinaturas','Assinaturas']]],
  ['metas','target','Metas e reserva',[['metas','Metas'],['reserva','Reserva de emergência']]],
  ['investimentos','invest','Investimentos',[['investimentos','Carteira']]],
  ['assistente','sparkles','IA Financeira',[['assistente','Conversa']]]
];
const hubOf=page=>NAV_HUBS.find(h=>h[3].some(([p])=>p===page));
function hubTabs(){
  const hub=hubOf(state.page);if(!hub||hub[3].length<2)return '';
  return `<nav class="page-tabs" aria-label="${escapeHTML(hub[2])}">${hub[3].map(([p,l])=>`<button class="page-tab ${p===state.page?'active':''}" data-page="${p}" ${p===state.page?'aria-current="page"':''}>${l}</button>`).join('')}</nav>`;
}
// Valor livre do mês: o que entrou menos o que já foi lançado como saída (mesma conta do "Resultado").
function freeInfo(month=state.selectedMonth){
  const now=new Date(),cur=now.toLocaleDateString('en-CA').slice(0,7),income=total('income',month),expenses=total('expense',month),free=income-expenses;
  const last=new Date(Number(month.slice(0,4)),Number(month.slice(5,7)),0).getDate(),days=month===cur?last-now.getDate()+1:0;
  return {income,expenses,free,last,days,perDay:days>0&&free>0?free/days:0,used:income>0?expenses/income*100:0,isCurrent:month===cur};
}
function shell(content){
  const hidden=state.hideValues,pend=pendingCount(),dark=state.theme==='dark',cur=new Date().toLocaleDateString('en-CA').slice(0,7),fr=freeInfo(cur);
  const avatar=safeImage(state.profilePhoto)?`<img src="${escapeHTML(state.profilePhoto)}" alt="">`:escapeHTML(userInitials());
  const curHub=hubOf(state.page);
  const item=([p,ic,label])=>{const on=curHub&&curHub[0]===p;return `<button class="vx-nl ${on?'on':''}" data-go="${p}" ${on?'aria-current="page"':''}>${icon(ic,{size:20})}<span>${label}</span></button>`;};
  const tabs=[['dashboard','dashboard','Início'],['movimentacoes','transfer','Movimentos'],['__new','plus','Novo'],['orcamento','budget','Orçamento'],['mais','more','Mais']];
  const tabOn=['dashboard','movimentacoes','orcamento'].includes((curHub||[])[0])?curHub[0]:'mais';
  return `<div class="vx ${hidden?'blur-values':''}">
    <div class="vx-opal ${state.page==='dashboard'?'is-home':''}" aria-hidden="true"></div>
    <aside class="vx-side vx-glass" aria-label="Menu">
      <button class="vx-brand" data-go="dashboard" aria-label="Patrimônio 360, ir para o Início"><img src="/assets/images/logo-mark.png" alt="" width="36" height="36"><span><strong>Patrimônio 360</strong><small>Gestão financeira</small></span></button>
      <button class="vx-bt is-primary vx-new" id="railNewTx">${icon('plus',{size:18})}Nova movimentação</button>
      <nav class="vx-nav" aria-label="Menu principal">${NAV_HUBS.map(item).join('')}</nav>
      <div class="vx-side-foot">
        <div class="vx-free"><small>${fr.free<0?'Passou do que entrou em ':'Livre até '+fr.last+' de '}${escapeHTML(monthLabelOf(cur,{month:'long'}))}</small><strong class="${fr.free<0?'is-neg':''}">${money(Math.abs(fr.free))}</strong>${fr.perDay>0?`<small>${money(fr.perDay)} por dia</small>`:''}</div>
        <div class="user-menu vx-user"><div class="user-dropdown" id="userDropdown" role="menu" hidden><div class="user-dropdown-head"><span class="avatar">${avatar}</span><div><strong>${escapeHTML(userName())}</strong><small>${escapeHTML(currentUser?.email||'')}</small></div></div><button role="menuitem" data-user-go="user">${icon('user',{size:18})} Meu perfil</button><button role="menuitem" data-user-go="palette">${icon('palette',{size:18})} Aparência</button><button role="menuitem" data-user-go="report">${icon('report',{size:18})} Relatórios</button><button role="menuitem" data-user-go="calculator">${icon('calculator',{size:18})} Simuladores</button><button role="menuitem" data-user-go="database">${icon('database',{size:18})} Backup e dados</button><button role="menuitem" data-user-go="${escapeHTML(settingsTab)}">${icon('settings',{size:18})} Todos os ajustes</button><hr><button role="menuitem" class="danger" id="userLogout">${icon('logout',{size:18})} Sair</button></div>
          <button class="vx-nl ${state.page==='configuracoes'?'on':''}" id="userMenuBtn" aria-haspopup="menu" aria-expanded="false" aria-label="Sua conta e ajustes"><span class="avatar">${avatar}</span><span>${escapeHTML(userName().split(' ').slice(0,2).join(' '))}</span>${icon('settings',{size:18})}</button></div>
      </div>
    </aside>
    <main class="main vx-main">
      <header class="vx-top"><div class="vx-title"></div><div class="vx-acts"><div class="vx-month"></div><button class="vx-ib" id="searchBtn" aria-label="Pesquisar movimentações" title="Pesquisar">${icon('search')}</button><button class="vx-ib" id="hideBtn" title="${hidden?'Mostrar valores':'Ocultar valores'}" aria-label="${hidden?'Mostrar valores':'Ocultar valores'}" aria-pressed="${hidden}">${icon(hidden?'eyeOff':'eye')}</button><button class="vx-ib" id="themeBtn" title="${dark?'Tema claro':'Tema escuro'}" aria-label="${dark?'Usar tema claro':'Usar tema escuro'}">${icon(dark?'sun':'moon')}</button><button class="vx-ib" id="quickBtn" title="Avisos" aria-label="Avisos${pend?`: ${pend} pendente(s)`:''}">${icon('bell')}${pend?`<b>${pend>9?'9+':pend}</b>`:''}</button></div></header>
      <div class="vx-sub"></div>
      <div class="sync-banner" id="syncBanner" role="status" hidden></div>
      ${content}
    </main>
    <nav class="vx-tab vx-glass" aria-label="Navegação principal">${tabs.map(([p,i,l])=>p==='__new'?`<button class="vx-tab-add" id="bottomNewTx" aria-label="Nova movimentação"><span>${icon('plus',{size:24})}</span></button>`:`<button class="${tabOn===p?'on':''}" data-go="${p}" ${tabOn===p?'aria-current="page"':''}>${icon(i,{size:22})}<span>${l}</span></button>`).join('')}</nav>
  </div>`;
}
// Leva o título, o mês, as abas e as ações da página para o cabeçalho novo (as páginas continuam escrevendo ".page-header").
function placeHeader(){
  const ph=$('.page > .page-header'),title=$('.vx-title'),sub=$('.vx-sub'),mn=monthNavigator(),tabs=hubTabs(),mobile=matchMedia('(max-width:960px)').matches;
  if(ph){const t=ph.firstElementChild;if(t){while(t.firstChild)title.append(t.firstChild);t.remove();}}
  if(!title.childElementCount)title.innerHTML=`<h2>${escapeHTML(pageTitle())}</h2>`;
  if(mobile&&['relatorios','simuladores','dados','configuracoes'].includes(state.page))title.insertAdjacentHTML('afterbegin',`<button class="x-back" data-go="mais">${icon('chevronLeft',{size:17})}Mais</button>`);
  $('.vx-month').innerHTML=mn;
  if(tabs)sub.insertAdjacentHTML('beforeend',tabs);
  // No celular o botão da página fica ao lado do mês (ou acima das abas, quando a tela não tem mês).
  if(ph){const rest=document.createElement('div');rest.className='vx-page-acts';while(ph.firstChild)rest.append(ph.firstChild);if(rest.childElementCount){if(mobile&&mn)$('.vx-month').append(rest);else if(mobile)sub.prepend(rest);else sub.append(rest);}ph.remove();}
  if(!sub.childElementCount)sub.remove();
}
// Menu do usuário no topo (perfil, aparência, relatórios, backup, segurança, sair).
function bindUserMenu(){
  const rn=$('#railNewTx');if(rn)rn.onclick=()=>{window.P360MobileNavigation?.close();openTransactionModal(state.page==='receitas'?{type:'income'}:state.page==='despesas'?{type:'expense'}:{});};
  $$('.page-tab').forEach(b=>b.onclick=()=>goTo(b.dataset.page));
  const sb=$('#searchBtn');if(sb)sb.onclick=()=>{goTo('movimentacoes');$('#txSearch')?.focus();};
  const btn=$('#userMenuBtn'),dd=$('#userDropdown');if(!btn||!dd)return;
  const close=()=>{dd.hidden=true;btn.setAttribute('aria-expanded','false');};
  btn.onclick=e=>{e.stopPropagation();const open=dd.hidden;dd.hidden=!open;btn.setAttribute('aria-expanded',String(open));};
  dd.onclick=e=>e.stopPropagation();
  $$('[data-user-go]',dd).forEach(b=>b.onclick=()=>{close();const p={report:'relatorios',calculator:'simuladores',database:'dados'}[b.dataset.userGo];if(p)return goTo(p);settingsTab=b.dataset.userGo;goTo('configuracoes');});
  const lo=$('#userLogout');if(lo)lo.onclick=()=>{close();confirmLogout();};
  if(!window.__p360UserMenuDoc){window.__p360UserMenuDoc=true;document.addEventListener('click',()=>{const d=$('#userDropdown');if(d&&!d.hidden){d.hidden=true;$('#userMenuBtn')?.setAttribute('aria-expanded','false');}});document.addEventListener('keydown',e=>{if(e.key==='Escape'){const d=$('#userDropdown');if(d)d.hidden=true;}});}
}
// Card da IA no degradê do sistema: nota de saúde + até 3 pontos de atenção, cada um abre a análise.
// Faixa de insights da IA no dashboard: nota de saúde + pontos de atenção em uma linha.
function shortInsight(i){
  // Versão de uma linha para o celular: tira os detalhes entre parênteses e corta no ponto.
  let t=String(i.text||'').replace(/\s*\([^)]*\)/g,'').replace(/\s+/g,' ').trim().replace(/[.!]+$/,'');
  if(t.length>78)t=t.slice(0,75).replace(/\s+\S*$/,'')+'…';
  return t||String(i.title||'');
}
function aiInsightStrip(){
  let list=[];try{list=getMind().insights(5);}catch{}
  if(!list.length)return '';
  const health=list.find(i=>/^Saúde/.test(i.title)),items=list.filter(i=>i!==health).slice(0,3);
  const score=health?Number((health.title.match(/(\d+)\/100/)||[])[1]||0):null;
  const tone={danger:'p',warning:'a',warn:'a',success:'k',good:'k',ok:'k'};
  return `<section class="vx-cd vx-ai" aria-label="O que a IA percebeu"><div class="vx-h"><div class="vx-r"><span class="vx-orb">${icon('sparkles',{size:22})}</span><div><h3>O que a IA percebeu</h3><span>${score!=null?`Saúde financeira ${score} de 100`:'Com base no seu histórico'}</span></div></div><button class="vx-bt" data-go="assistente">${icon('sparkles',{size:17})}Conversar</button></div><div class="vx-ai-items">${items.map(i=>`<button data-ask="${escapeHTML(i.ask)}"><span class="vx-tl ${tone[i.level]||'b'}">${icon(/Orçamento/.test(i.title)?'budget':/vencid/i.test(i.title)?'alert':/Previsão/.test(i.title)?'invest':/recorrente/i.test(i.title)?'repeat':'sparkles',{size:18})}</span><span><strong>${escapeHTML(i.title)}</strong><small class="money-text">${escapeHTML(i.text)}</small></span></button>`).join('')||'<p class="muted">Nenhum ponto de atenção no mês.</p>'}</div></section>`;
}
function safeImage(src){return typeof src==='string'&&/^data:image\/(png|jpe?g|webp);base64,[A-Za-z0-9+/=]+$/.test(src);}
// Contador do sino: vencidos + o que vence dentro da antecedência escolhida + faturas abertas do mês.
function pendingCount(){const c=commitmentsData();return c.overdue.length+c.soon.length+c.invoices.filter(x=>x.dueSoon).length;}
function capitalize(t){t=String(t||'');return t.charAt(0).toUpperCase()+t.slice(1);}
function monthLabelOf(m,opts={month:'long',year:'numeric'}){return new Date(m+'-01T12:00:00').toLocaleDateString('pt-BR',opts);}
function shiftMonth(m,delta){const d=new Date(m+'-01T12:00:00');d.setMonth(d.getMonth()+delta);return d.toLocaleDateString('en-CA').slice(0,7);}
// Seletor de mês: fica numa faixa logo abaixo do título das páginas mensais (não no topo da tela).
let calDay='';
const MONTHLY_PAGES=['dashboard','receitas','despesas','movimentacoes','orcamento','calendario','cartoes','contas','relatorios'];
function monthNavigator(){
  if(!MONTHLY_PAGES.includes(state.page))return '';
  const now=new Date().toLocaleDateString('en-CA').slice(0,7);
  return `<div class="period-bar"><div class="month-nav" role="group" aria-label="Mês selecionado"><button class="month-step" data-step="-1" aria-label="Mês anterior">${icon('chevronLeft',{size:18})}</button><label class="month-nav-label">${icon('calendar',{size:16})}<span>${escapeHTML(capitalize(monthLabelOf(state.selectedMonth)))}</span><input type="month" id="globalMonth" value="${state.selectedMonth}" aria-label="Escolher mês"></label><button class="month-step" data-step="1" aria-label="Próximo mês">${icon('chevronRight',{size:18})}</button></div>${state.selectedMonth!==now?`<button class="text-btn" id="goToday">Voltar para o mês atual</button>`:''}</div>`;
}
function availableMonths(){return [...new Set((state.transactions||[]).map(t=>String(t.date||'').slice(0,7)).filter(Boolean))].sort().reverse();}
function distributionPlan(){
 const pr=state.preferences=state.preferences||{};
 if(!Array.isArray(pr.distributionPlan)||!pr.distributionPlan.length){const d=pr.distribution||{fixed:60,investment:35,leisure:5};pr.distributionPlan=[{id:'fixed',name:'Despesas fixas',percent:Number(d.fixed||60),color:'#ff6670'},{id:'investment',name:'Investimentos',percent:Number(d.investment||35),color:'#4c96ff'},{id:'leisure',name:'Lazer',percent:Number(d.leisure||5),color:'#9a6cff'}];}
 return pr.distributionPlan;
}
function distributionActual(id){return monthTransactions().filter(t=>t.type==='expense'&&((t.distributionType||'fixed')===id||(id==='investment'&&String(t.category||'').toLowerCase()==='investimentos')||(id==='leisure'&&String(t.category||'').toLowerCase()==='lazer'))).reduce((a,t)=>a+Number(t.value||0),0);}
function accountMonthStats(a){const entries=accountLedgerEntries(a.name,state.selectedMonth);return {income:entries.filter(e=>e.type==='income').reduce((sum,e)=>sum+e.value,0),expense:entries.filter(e=>e.type==='expense').reduce((sum,e)=>sum+e.value,0)};}
const CAT_TILE=[[/moradia|aluguel|casa pr|condom/i,'home','b'],[/aliment|mercado|restaur|lanche|padaria/i,'food','a'],[/sa[uú]de|farm|academia/i,'heart','p'],[/transp|combust|carro|uber|gasolina/i,'car','v'],[/contas da casa|energia|luz|[aá]gua|internet/i,'bolt','a'],[/lazer|cinema|viagem|show/i,'ticket','p'],[/educa|curso|escola|livro/i,'school','v'],[/assinatura|streaming/i,'repeat','b'],[/invest|reserva|dividend|rendiment/i,'invest','k'],[/sal[aá]rio|renda|freela|recebi/i,'income','k'],[/cart[aã]o|fatura/i,'card','b'],[/compras|roupa|presente/i,'gift','v'],[/telefone|celular/i,'phone','b']];
function catTile(t){const c=String(t.category||''),hit=CAT_TILE.find(([re])=>re.test(c));const [i,k]=hit?[hit[1],hit[2]]:t.type==='income'?['income','k']:['tag','n'];return `<span class="vx-tl ${k}">${icon(i,{size:20})}</span>`;}
function ringSvg(p,s,th,center,color='var(--vac)'){const r=(s-th)/2,c=2*Math.PI*r,v=Math.min(1,Math.max(0,p/100));return `<span class="vx-ring" style="width:${s}px;height:${s}px"><svg width="${s}" height="${s}" viewBox="0 0 ${s} ${s}" aria-hidden="true"><circle cx="${s/2}" cy="${s/2}" r="${r}" fill="none" stroke="var(--vtrack)" stroke-width="${th}"/>${v>0?`<circle cx="${s/2}" cy="${s/2}" r="${r}" fill="none" stroke="${color}" stroke-width="${th}" stroke-linecap="round" stroke-dasharray="${c.toFixed(1)}" stroke-dashoffset="${(c*(1-v)).toFixed(1)}"/>`:''}</svg><span>${center}</span></span>`;}
const homeHead=(title,sub,go,label)=>`<div class="vx-h"><div><h3>${title}</h3>${sub?`<span>${sub}</span>`:''}</div>${go?`<button class="vx-lk" data-go="${go}">${label}</button>`:''}</div>`;
function dashboard(){
  const month=state.selectedMonth,ml=monthLabelOf(month),income=total('income'),expenses=total('expense'),result=income-expenses;
  const aportes=monthTransactions().filter(t=>t.type==='expense'&&['reserve','investment'].includes(t.allocationType)).reduce((a,t)=>a+Number(t.value||0),0);
  const recent=monthTransactions().slice().sort((a,b)=>String(b.date).localeCompare(String(a.date))).slice(0,6),cats=categoryTotalsForMonth();
  const count=type=>{const n=monthTransactions().filter(t=>t.type===type).length;return `${n} ${n===1?'registro':'registros'}`;};
  const names=(state.accounts||[]).map(a=>a.name),where=!names.length?'Nenhuma conta cadastrada':names.length<=2?names.join(' e '):`${names.length} contas`;
  const today=capitalize(new Date().toLocaleDateString('pt-BR',{weekday:'long',day:'numeric',month:'long'}));
  const stat=(l,v,foot,ic,k)=>`<div><span class="vx-tl ${k}">${icon(ic,{size:20})}</span><div><small>${l}</small><strong>${money(v)}</strong><em>${foot}</em></div></div>`;
  return `<section class="page vx-home">
    <div class="page-header"><div><h2>${greeting()}, ${escapeHTML(userName().split(' ')[0])}</h2><p>${today}</p></div></div>
    <section class="vx-hero vx-glass" aria-label="Resumo do mês"><div class="vx-hero-top"><div><span>Saldo em contas</span><strong class="vx-bal">${money(accountBalance())}</strong><small>${escapeHTML(where)}</small></div>${homeFree()}</div>
      <div class="vx-stats">${stat('Entradas',income,count('income'),'income','k')}${stat('Saídas',expenses,count('expense'),'expense','p')}${stat('Aportes',aportes,'Reserva e carteira','invest','b')}${stat('Resultado',result,result>=0?'Fluxo positivo':'Fluxo negativo','report','v')}</div></section>
    <nav class="vx-quick" aria-label="Ações rápidas"><button data-quick="income">${icon('income',{size:21})}Receita</button><button data-quick="expense">${icon('expense',{size:21})}Despesa</button><button data-go="investimentos">${icon('invest',{size:21})}Investir</button><button data-go="metas">${icon('target',{size:21})}Metas</button></nav>
    ${onboardingCard()}
    <div class="vx-row is-21"><section class="vx-cd vx-chart"><div class="vx-h"><div><h3>Receitas e despesas</h3><span>Últimos 6 meses</span></div><div class="vx-r"><span class="vx-leg"><i style="background:#3A5BEA"></i>Receitas</span><span class="vx-leg"><i style="background:#E8559F"></i>Despesas</span><button class="vx-lk" data-go="relatorios">Relatórios</button></div></div><div class="vx-canvas"><canvas id="lineChart" role="img" aria-label="Receitas e despesas dos últimos 6 meses"></canvas></div></section>${homeUpcoming()}</div>
    ${aiInsightStrip()}
    <div class="vx-row is-32"><section class="vx-cd">${homeHead('Gastos por categoria',capitalize(ml),'orcamento','Orçamento')}${cats.length?`<div class="vx-cats"><div class="category-pie vx-pie"><canvas id="donutChart" role="img" aria-label="Gastos por categoria"></canvas></div><div class="legend vx-legend">${cats.slice(0,6).map(([n,v],i)=>`<button class="legend-row dashboard-category-hover" data-category="${escapeHTML(n)}"><i class="dot" style="background:${PALETTE[i%PALETTE.length]}"></i><span>${escapeHTML(n)}</span><em>${pct.format(expenses?v/expenses*100:0)}%</em><strong>${money(v)}</strong></button>`).join('')}</div></div>`:'<p class="vx-empty">Nenhuma despesa neste mês.</p>'}</section>${homeDistribution(income)}</div>
    <div class="vx-row is-23">${dashboardCardDeck()}${homeGoals()}</div>
    <section class="vx-cd">${homeHead('Movimentações recentes','','movimentacoes','Ver todas')}${recent.length?homeTx(recent):'<p class="vx-empty">Nada lançado neste mês. Use “Nova movimentação” para começar.</p>'}</section>
  </section>`;
}
// "Ainda dá para gastar": entradas menos saídas lançadas. Em mês passado vira "sobrou"; sem receita, orienta.
function homeFree(){
  const f=freeInfo();
  if(!f.income&&!f.expenses)return '<div class="vx-spend"><div><small>Ainda dá para gastar</small><em>Lance sua receita do mês para calcular.</em></div></div>';
  const month=monthLabelOf(state.selectedMonth,{month:'long'}),label=f.free<0?'Passou do que entrou em':f.isCurrent?'Ainda dá para gastar':'Sobrou no mês';
  const foot=f.perDay>0?`${money(f.perDay)} por dia, por ${f.days} ${f.days===1?'dia':'dias'}`:f.free<0?`Entradas menos saídas de ${escapeHTML(month)}`:`Mês de ${escapeHTML(month)}`;
  return `<div class="vx-spend">${ringSvg(f.income>0?f.used:100,66,8,f.income>0?`${Math.round(f.used)}%`:'!',f.free<0?'var(--vpk)':'var(--vac)')}<div><small>${label}</small><strong>${money(Math.abs(f.free))}</strong><em>${foot}</em></div></div>`;
}
// Contas a pagar do mês: pendentes, faturas abertas e assinaturas. Compras no cartão entram só pela fatura.
function upcomingItems(month=state.selectedMonth){
  const days=new Date(Number(month.slice(0,4)),Number(month.slice(5,7)),0).getDate(),today=new Date().toLocaleDateString('en-CA'),cur=today.slice(0,7);
  const day=d=>`${month}-${String(Math.min(Math.max(1,Number(d)||1),days)).padStart(2,'0')}`;
  const tx=monthTransactions(month).filter(t=>t.type==='expense');
  const pend=tx.filter(t=>!txIsSettled(t)&&t.payment!=='cartao').map(t=>({id:t.id,name:t.name,value:Number(t.value||0),date:String(t.date).slice(0,10),sub:t.account||t.category||'Despesa'}));
  const bills=(state.cards||[]).map(c=>({go:'cartoes',name:`Fatura ${c.name||c.bank||'do cartão'}`,value:cardInvoiceOpen(c,month),date:day(c.due||days),sub:'Cartão de crédito'})).filter(x=>x.value>0.005);
  const names=new Set(tx.map(t=>String(t.name||'').trim().toLowerCase()));
  const subs=(state.subscriptions||[]).filter(s=>String(s.status||'Ativa').toLowerCase()==='ativa'&&s.dueDay&&!names.has(String(s.name||'').trim().toLowerCase())).map(s=>({go:'assinaturas',name:s.name,value:Number(s.monthly||0),date:day(s.dueDay),sub:'Assinatura'})).filter(x=>month>cur||(month===cur&&x.date>=today));
  return [...pend,...bills,...subs].map(x=>({...x,late:x.date<today})).sort((a,b)=>a.date.localeCompare(b.date));
}
function homeUpcoming(){
  const list=upcomingItems(),sum=list.reduce((a,x)=>a+x.value,0);
  const row=x=>{const d=new Date(x.date+'T12:00:00');return `<button class="vx-rw ${x.id?'open-tx-button':''}" ${x.id?`data-id="${x.id}"`:`data-go="${x.go}"`}><span class="vx-day ${x.late?'is-late':''}"><b>${d.getDate()}</b>${d.toLocaleDateString('pt-BR',{month:'short'}).replace('.','')}</span><span class="vx-nm"><strong>${escapeHTML(x.name)}</strong><small>${x.late?'Atrasada':escapeHTML(x.sub)}</small></span><b class="vx-v">${money(x.value)}</b></button>`;};
  return `<section class="vx-cd">${homeHead('Próximos vencimentos',list.length?`${money(sum)} a pagar`:'Nada pendente neste mês','calendario','Calendário')}${list.slice(0,4).map(row).join('')||'<p class="vx-empty">Tudo em dia.</p>'}${list.length>4?`<p class="vx-more">E mais ${list.length-4} no calendário</p>`:''}</section>`;
}
const DIST_COLOR={fixed:'#3A5BEA',investment:'#0FA3B8',leisure:'#E8559F'};
function homeDistribution(income,sub='Planejado e realizado'){
  return `<section class="vx-cd">${homeHead('Distribuição da renda',sub,'distribuicao','Ajustar')}${distributionPlan().map(d=>{const plan=income*d.percent/100,used=distributionActual(d.id),left=plan-used,over=left<0;return `<div class="vx-dist"><div><span>${escapeHTML(d.name)} <em>${pct.format(d.percent)}%</em></span><strong>${money(used)}</strong></div><i class="vx-br"><b style="width:${plan>0?Math.min(100,used/plan*100):used>0?100:0}%;background:${over?'var(--vpk)':DIST_COLOR[d.id]||safeCss(d.color)}"></b></i><small>Meta ${money(plan)}, ${over?'<b>passou':'sobram'} ${money(Math.abs(left))}${over?'</b>':''}</small></div>`;}).join('')}</section>`;
}
function homeGoals(){
  const cols=['#3A5BEA','#9A63EE','#E8559F','#F0A23A'],r=state.reserve||{},goals=state.goals||[];
  const rows=[...(Number(r.target)>0||Number(r.current)>0?[{go:'reserva',name:'Reserva de emergência',cur:Number(r.current||0),tgt:Number(r.target||0),ic:'shield',c:'#0FA3B8'}]:[]),...goals.slice(0,4).map((g,i)=>({go:'metas',name:g.name,cur:Number(g.current||0),tgt:Number(g.target||0),ic:goalIcon(g),c:cols[i%cols.length]}))].slice(0,5);
  return `<section class="vx-cd">${homeHead('Metas e reserva',`${goals.length} ${goals.length===1?'meta':'metas'}`,'metas','Ver metas')}${rows.map(g=>{const p=progress(g.cur,g.tgt);return `<button class="vx-rw" data-go="${g.go}">${ringSvg(p,48,5,icon(g.ic,{size:18}),g.c)}<span class="vx-nm"><strong>${escapeHTML(g.name)}</strong><small>${money(g.cur)}${g.tgt>0?` de ${money(g.tgt)}`:''}</small></span><b class="vx-v">${g.tgt>0?pct.format(p)+'%':''}</b></button>`;}).join('')||'<p class="vx-empty">Crie uma meta para acompanhar aqui.</p>'}</section>`;
}
function homeTx(items){
  return items.map(t=>{const inc=t.type==='income',d=new Date(t.date+'T12:00:00').toLocaleDateString('pt-BR',{day:'2-digit',month:'2-digit'}),card=t.payment==='cartao'?(state.cards||[]).find(c=>String(c.id)===String(t.cardId)):null,src=card?`Cartão ${card.name||card.bank||''}`:t.account||'';return `<button class="vx-rw open-tx-button" data-id="${t.id}">${catTile(t)}<span class="vx-nm"><strong>${escapeHTML(t.name)}</strong><small>${escapeHTML(t.category||'Sem categoria')}<span class="vx-src">${src?', '+escapeHTML(src):''}</span><span class="vx-dm">, ${d}</span>${txIsSettled(t)?'':', pendente'}</small></span><span class="vx-date">${d}</span><b class="vx-v ${inc?'is-in':''}">${inc?'+ ':'− '}${money(t.value)}</b></button>`;}).join('');
}
// Convite no Início: some quando a pessoa ainda não começou a usar e vira selo depois de desbloquear.
// Tela "Mais" (celular): tudo o que não cabe na barra de baixo.
function morePage(){
  const n=(v,s,p)=>`${v} ${v===1?s:p}`,open=(state.cards||[]).filter(c=>cardInvoiceOpen(c)>0.005).length,subs=(state.subscriptions||[]).filter(s=>String(s.status||'Ativa').toLowerCase()==='ativa').length;
  const g=its=>`<section class="vx-cd vx-list">${its.map(([p,i,l,d,k])=>`<button class="vx-rw" data-go="${p}"><span class="vx-tl ${k}">${icon(i,{size:20})}</span><span class="vx-nm"><strong>${l}</strong><small>${d}</small></span>${icon('chevronRight',{size:17})}</button>`).join('')}</section>`;
  const avatar=safeImage(state.profilePhoto)?`<img src="${escapeHTML(state.profilePhoto)}" alt="">`:escapeHTML(userInitials());
  return `<section class="page vx-home vx-morepage"><div class="page-header"><div><h2>Mais</h2></div></div>
  <button class="vx-glass vx-me" data-go="configuracoes"><span class="avatar">${avatar}</span><span class="vx-nm"><strong>${escapeHTML(userName())}</strong><small>${licenseInfo?.lifetime?'Acesso vitalício':escapeHTML(currentUser?.email||'')}</small></span>${icon('settings',{size:21})}</button>
  ${g([['contas','wallet','Contas bancárias',n((state.accounts||[]).length,'conta','contas'),'b'],['cartoes','card','Cartões de crédito',open?n(open,'fatura em aberto','faturas em aberto'):'Nenhuma fatura em aberto','p'],['metas','target','Metas',n((state.goals||[]).length,'meta','metas'),'v'],['reserva','shield','Reserva de emergência',`${money(state.reserve?.current||0)} guardados`,'k'],['investimentos','invest','Investimentos',n((state.investments||[]).length,'ativo','ativos'),'b']])}
  ${g([['assistente','sparkles','IA Financeira','Pergunte sobre seu dinheiro','v'],['assinaturas','repeat','Assinaturas',n(subs,'ativa','ativas'),'p'],['relatorios','report','Relatórios','Mês e últimos 12 meses','b'],['simuladores','calculator','Simuladores','Juros, metas e financiamento','k'],['dados','database','Seus dados','Backup e planilhas','n'],['configuracoes','settings','Ajustes','Tema, categorias e segurança','n']])}
  <section class="vx-cd vx-list"><button class="vx-rw" id="logoutBtn"><span class="vx-tl p">${icon('logout',{size:20})}</span><span class="vx-nm"><strong>Sair da conta</strong></span></button></section></section>`;
}
// Guia de primeiros passos: aparece enquanto o usuário ainda não configurou o básico.
function onboardingCard(){
  if(state.preferences?.hideOnboarding)return '';
  const P=[['Cadastre uma conta','contas',(state.accounts||[]).length>0],['Registre uma movimentação','__tx',(state.transactions||[]).length>0],['Adicione um cartão','cartoes',(state.cards||[]).length>0],['Crie uma meta','metas',(state.goals||[]).length>0],['Configure a reserva','reserva',Number(state.reserve?.target||0)>0]];
  const done=P.filter(s=>s[2]).length,next=P.findIndex(s=>!s[2]);if(next<0)return '';
  return `<section class="vx-glass x-start"><div class="x-r" style="gap:20px"><span class="x-ring" style="--p:${done/P.length*100}"><b>${done}/${P.length}</b></span><div class="x-c x-f"><h3>${done>1?'Falta pouco para ver tudo':'Vamos montar o seu painel'}</h3><span class="x-s">Cada passo libera um pedaço do painel.</span></div><button class="x-more" id="hideOnboarding" aria-label="Ocultar primeiros passos">${icon('close',{size:17})}</button></div><div class="x-steps">${P.map(([t,p,ok],i)=>`<button class="${ok?'is-ok':i===next?'is-next':''}" ${ok?'disabled':''} data-onboard="${p}"><i>${ok?icon('check',{size:15}):i+1}</i><span>${t}</span></button>`).join('')}</div></section>`;
}
// Visual do cartão na proporção real (ISO/IEC 7810 ID-1: 85,6 × 53,98 mm).
function creditCardHTML(c){
  const brand=String(c.brand||'');
  const mark=/master/i.test(brand)?'<span class="cc-mc" aria-label="Mastercard"><i></i><i></i></span>':`<span class="cc-brand">${escapeHTML(brand)}</span>`;
  return `<div class="cc ${c.style==='black'?'is-black':''}" style="--card-color:${safeColor(c.color)}"><div class="cc-face"><div class="cc-row"><strong class="cc-bank">${escapeHTML(c.bank||c.name||'Cartão')}</strong>${mark}</div><div class="cc-row cc-mid"><span class="cc-chip"></span><svg class="cc-wave" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M8 7.5a6 6 0 0 1 0 9M12 5a9.5 9.5 0 0 1 0 14M16 2.5a13 13 0 0 1 0 19"/></svg></div><div class="cc-number">•••• •••• •••• ${escapeHTML(c.last4||'••••')}</div><div class="cc-row cc-foot"><div><small>Titular</small><b>${escapeHTML(String(c.holder||userName()).toUpperCase())}</b></div><div><small>Vence</small><b>Dia ${escapeHTML(c.due||'—')}</b></div></div></div></div>`;
}
function cardSummary(c,month=state.selectedMonth){
  const inv=cardInvoiceOpen(c,month),limit=Number(c.limit||0),used=limit?Math.max(0,limit-Number(c.available||0)):0,usePct=limit?Math.min(100,used/limit*100):0;
  return {inv,limit,used,usePct,available:Number(c.available||0),paid:cardPaid(c,month)};
}
function dashboardCardDeck(){
  const all=(state.cards||[]).slice();
  if(!all.length)return `<div class="vx-cd dash-cards"><div class="vx-h"><div><h3>Cartões de crédito</h3><span>Faturas e limites em um só lugar</span></div></div><div class="empty-state"><p>Nenhum cartão cadastrado.</p><button class="secondary-btn compact" data-go="cartoes">Adicionar cartão</button></div></div>`;
  const primary=String(state.preferences?.primaryCardId??all[0].id);
  const cards=all.sort((a,b)=>(String(b.id)===primary)-(String(a.id)===primary)),front=cards[0],s=cardSummary(front),stack=cards.slice(0,4);
  return `<div class="vx-cd dash-cards"><div class="vx-h"><div><h3>Cartões de crédito</h3><span>${cards.length} ${cards.length>1?'cartões':'cartão'} · ${escapeHTML(front.name||front.bank||'')}</span></div><button class="vx-lk" data-go="cartoes">Ver cartões</button></div>
  <div class="cc-deck" style="--n:${stack.length}" role="list" aria-label="Seus cartões">${stack.map((c,i)=>`<button class="cc-deck-item" role="listitem" data-card-id="${escapeHTML(c.id)}" style="--i:${i}" aria-label="${i?`Trazer ${escapeHTML(c.name||'cartão')} para a frente`:escapeHTML(c.name||'Cartão')}">${creditCardHTML(c)}</button>`).join('')}</div>
  ${stack.length>1?'<p class="cc-deck-hint">Toque em um cartão de trás para trazê-lo à frente</p>':''}
  <div class="cc-stats"><div><span>Fatura de ${escapeHTML(monthLabelOf(state.selectedMonth,{month:'long'}))}</span><strong>${money(s.inv)}</strong></div><div><span>Disponível</span><strong>${money(s.available)}</strong></div></div>
  <div class="cc-usage"><div class="progress-track"><div class="progress-bar ${s.usePct>=90?'is-over':s.usePct>=60?'is-near':''}" style="width:${s.usePct}%"></div></div><small>${pct.format(s.usePct)}% do limite de ${money(s.limit)} em uso</small></div></div>`;
}
// Troca o cartão da frente com animação e só depois atualiza os números.
function bindCardDeck(){
  $$('.cc-deck-item').forEach(el=>el.onclick=()=>{
    const items=$$('.cc-deck-item'),idx=items.indexOf(el);
    if(idx<=0){goTo('cartoes');return;}
    const pos=Number(el.style.getPropertyValue('--i'));
    items.forEach(it=>{const cur=Number(it.style.getPropertyValue('--i'));it.style.setProperty('--i',it===el?0:cur<pos?cur+1:cur);});
    state.preferences.primaryCardId=el.dataset.cardId;save();
    setTimeout(()=>{const box=$('.dash-cards');if(box){box.outerHTML=dashboardCardDeck();bindCardDeck();$$('[data-go]').forEach(b=>b.onclick=()=>goTo(b.dataset.go));}},430);
  });
}
function categoryTotalsForMonth(){
 const map={}; monthTransactions().filter(t=>t.type==='expense').forEach(t=>map[t.category||'Outros']=(map[t.category||'Outros']||0)+Number(t.value||0));
 return Object.entries(map).sort((a,b)=>b[1]-a[1]);
}
function kpi(label,value,footer,trend,ic){const cls=trend==='negative'?'is-negative':trend==='positive'?'is-positive':'';return `<div class="card kpi-card ${cls}"><div class="kpi-label"><span class="kpi-icon">${icon(ic||(trend==='negative'?'expense':'income'),{size:18})}</span>${label}</div><div class="kpi-value">${typeof value==='number'?money(value):value}</div><div class="kpi-footer">${footer}</div></div>`}
function budgetRow(name,value,max){let p=progress(value,max);return `<div class="progress-item"><div class="progress-top"><strong>${escapeHTML(name)}</strong><span>${money(value)} de ${money(max)} · ${pct.format(p)}%</span></div><div class="progress-track"><div class="progress-bar" style="width:${p}%"></div></div></div>`}
const GOAL_FILE_ICON={'target.svg':'target','travel.svg':'plane','car.svg':'car','motorcycle.svg':'bike','house.svg':'home','phone.svg':'phone'};
function goalIcon(g){return g.icon||GOAL_FILE_ICON[String(g.image||'').split('/').pop()]||'target';}
function goalRow(g){const p=progress(g.current,g.target);return `<div class="goal-card-row"><div class="goal-thumb" aria-hidden="true">${icon(goalIcon(g),{size:26})}</div><div class="goal-card-content"><div class="progress-top goal-progress-head"><strong>${escapeHTML(g.name)}</strong><span>${pct.format(p)}%</span></div><div class="progress-track goal-progress-track"><div class="progress-bar" style="width:${p}%"></div></div><div class="progress-top goal-progress-foot"><span>${money(g.current)} de ${money(g.target)}</span><span>${g.date?'até '+new Date(g.date+'T12:00:00').toLocaleDateString('pt-BR',{month:'short',year:'numeric'}).replace('.',''):'sem prazo'}</span></div></div></div>`}
function transactionSource(t){
 if(t.payment==='cartao'){const card=(state.cards||[]).find(c=>String(c.id)===String(t.cardId));return `<span class="payment-source card-source"><svg class="source-svg" viewBox="0 0 24 24" aria-hidden="true"><rect x="2.5" y="5" width="19" height="14" rx="3" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M3 9h18" stroke="currentColor" stroke-width="1.8"/><path d="M6 15h4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>${escapeHTML(card?.name||'Cartão de crédito')}</span>`;}
 return `<span class="payment-source bank-source"><svg class="source-svg" viewBox="0 0 24 24" aria-hidden="true"><path d="M3 9h18M5 9v8m4-8v8m6-8v8m4-8v8M3 19h18M12 3l9 4H3l9-4Z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>${escapeHTML(t.account||'Sem conta')}</span>`;
}

// ---- Filtros de movimentações (Movimentações, Receitas e Despesas) -------------------
const TXF_BASE={q:'',type:'all',cat:'all',origin:'all',account:'all',card:'all',dist:'all',period:'month',from:'',to:'',status:'all',order:'desc'};
const txfMap={};
function txf(page=state.page){return txfMap[page]||(txfMap[page]={...TXF_BASE,order:'desc'});}
function txCategoryNames(type){
  const kinds=type==='income'?['Receita','Ambos']:type==='expense'?['Despesa','Ambos']:null,set=new Set();
  (state.categories||[]).filter(c=>!kinds||kinds.includes(c.kind)).forEach(c=>c.name&&set.add(c.name));
  (state.transactions||[]).filter(t=>!type||t.type===type).forEach(t=>t.category&&set.add(t.category));
  return [...set].sort((a,b)=>a.localeCompare(b,'pt-BR'));
}
function applyTxFilters(f){
  const now=new Date();now.setHours(0,0,0,0);
  const cardName=t=>(state.cards||[]).find(c=>String(c.id)===String(t.cardId))?.name||'';
  const q=String(f.q||'').trim().toLowerCase();
  const list=(state.transactions||[]).filter(t=>{
    if(f.type!=='all'&&t.type!==f.type)return false;
    if(f.cat!=='all'&&t.category!==f.cat)return false;
    const isCard=t.payment==='cartao';
    if(f.origin==='cartao'&&!isCard)return false;
    if(f.origin==='conta'&&isCard)return false;
    if(f.account!=='all'&&(isCard||t.account!==f.account))return false;
    if(f.card!=='all'&&(!isCard||String(t.cardId)!==String(f.card)))return false;
    if(f.dist!=='all'&&t.distributionType!==f.dist)return false;
    const settled=txIsSettled(t);
    if(f.status==='settled'&&!settled)return false;
    if(f.status==='pending'&&settled)return false;
    const d=new Date(t.date+'T12:00:00');
    if(f.period==='month'){if(String(t.date).slice(0,7)!==state.selectedMonth)return false;}
    else if(/^next\d+$/.test(f.period)){const end=new Date(now);end.setDate(end.getDate()+Number(f.period.slice(4)));end.setHours(23,59,59,999);if(!(d>=now&&d<=end))return false;}
    else if(f.period==='last30'){const start=new Date(now);start.setDate(start.getDate()-30);const end=new Date(now);end.setHours(23,59,59,999);if(!(d>=start&&d<=end))return false;}
    else if(f.period==='custom'){if((f.from&&t.date<f.from)||(f.to&&t.date>f.to))return false;}
    if(q&&!`${t.name} ${t.category} ${t.account||''} ${cardName(t)} ${t.status||''}`.toLowerCase().includes(q))return false;
    return true;
  });
  const dir=f.order==='asc'?1:-1;
  return list.sort((x,y)=>dir*String(x.date).localeCompare(String(y.date)));
}
function txFilterBar({type=null}={}){
  const f=txf();if(type)f.type=type;
  const o=(v,l,cur)=>`<option value="${escapeHTML(v)}" ${String(cur)===String(v)?'selected':''}>${escapeHTML(l)}</option>`;
  const cats=txCategoryNames(type),accs=(state.accounts||[]).map(a=>a.name),cards=state.cards||[];
  const typeCtl=type?`<input type="hidden" id="txType" value="${type}">`:`<label>Tipo<select class="select" id="txType">${o('all','Todos os tipos',f.type)}${o('income','Receitas',f.type)}${o('expense','Despesas',f.type)}${o('investment','Investimentos',f.type)}</select></label>`;
  return `<div id="txFilters">
  <div class="vx-cd x-find"><label class="tx-search">${icon('search',{size:19})}<input id="txSearch" type="search" placeholder="Buscar movimentação" aria-label="Buscar movimentação" value="${escapeHTML(f.q)}" enterkeyhint="search" autocomplete="off"></label>
    <select class="x-pick x-dk" data-quick="cat" aria-label="Categoria">${o('all','Categoria','')}${cats.map(c=>o(c,c,'')).join('')}</select>
    <select class="x-pick x-dk" data-quick="src" aria-label="Conta ou cartão">${o('all','Conta ou cartão','')}${accs.map(a=>o('a:'+a,a,'')).join('')}${cards.map(c=>o('c:'+c.id,'Cartão '+(c.name||c.bank||''),'')).join('')}</select>
    <select class="x-pick x-dk" data-quick="status" aria-label="Situação">${o('all','Situação','')}${o('settled',type==='income'?'Recebidas':'Confirmadas','')}${o('pending','Pendentes','')}</select>
    <button type="button" class="vx-bt is-icon filter-toggle" id="toggleFilters" aria-expanded="false" aria-controls="filterDrawer" aria-label="Filtros" title="Mais filtros">${icon('settings',{size:18})}<span id="filterCount"></span></button>
    <button type="button" class="vx-bt is-small x-dk" id="txExport">${icon('download',{size:16})}Exportar</button></div>
  <div id="activeFilterChips"></div><p class="x-foot" id="txSummary" aria-live="polite"></p>
  <div class="filter-backdrop" id="filterBackdrop"></div>
  <div class="filter-drawer" id="filterDrawer" role="dialog" aria-modal="true" aria-label="Filtros" aria-hidden="true">
    <div class="filter-sheet-head"><strong>Filtros</strong><button type="button" class="icon-btn" id="txFilterClose" aria-label="Fechar filtros">${icon('close',{size:18})}</button></div>
    <div class="filter-sheet-body">
      <div class="filter-block"><span class="filter-label">Origem</span><div class="origin-seg" role="group" aria-label="Origem do lançamento"><button type="button" data-origin="all">Todas</button><button type="button" data-origin="conta">Conta / saldo</button><button type="button" data-origin="cartao">Cartão</button></div></div>
      <div class="filter-grid">
      ${typeCtl}
      <label>Categoria<select class="select" id="txCategoryFilter">${o('all','Todas as categorias',f.cat)}${cats.map(c=>o(c,c,f.cat)).join('')}</select></label>
      <label>Conta<select class="select" id="txAccountFilter">${o('all','Todas as contas',f.account)}${accs.map(a=>o(a,a,f.account)).join('')}</select></label>
      <label>Cartão<select class="select" id="txCardFilter">${o('all','Todos os cartões',f.card)}${cards.map(c=>o(String(c.id),c.name,f.card)).join('')}</select></label>
      <label>Distribuição<select class="select" id="txDistFilter">${o('all','Todas',f.dist)}${o('fixed','Despesa fixa',f.dist)}${o('investment','Investimento',f.dist)}${o('leisure','Lazer',f.dist)}</select></label>
      <label>Situação<select class="select" id="txStatusFilter">${o('all','Todas',f.status)}${o('settled','Confirmadas',f.status)}${o('pending','Pendentes',f.status)}</select></label>
      <label>Período<select class="select" id="txPeriod">${o('month',`${monthLabelOf(state.selectedMonth)}`,f.period)}${o('last30','Últimos 30 dias',f.period)}${o('next7','Próximos 7 dias',f.period)}${o('next30','Próximos 30 dias',f.period)}${o('custom','Personalizado',f.period)}${o('all','Todo o período',f.period)}</select></label>
      <label>Ordem<select class="select" id="txOrder">${o('desc','Mais recentes primeiro',f.order)}${o('asc','Mais antigas primeiro',f.order)}</select></label>
      <label class="date-only">Data inicial<input class="input date-filter" id="txDateFrom" type="date" value="${escapeHTML(f.from)}"></label>
      <label class="date-only">Data final<input class="input date-filter" id="txDateTo" type="date" value="${escapeHTML(f.to)}"></label>
      </div>
    </div>
    <div class="filter-sheet-foot"><button type="button" class="secondary-btn" id="txClear">Limpar</button><button type="button" class="primary-btn" id="txApply">Ver resultados</button></div>
  </div>
  </div>`;
}
function bindTxFilters(){
  const root=$('#txFilters');if(!root)return;
  // A folha de filtros vai para o <body>: dentro de cards com transform/blur o position:fixed não cobre a tela.
  document.querySelectorAll('body > #filterDrawer, body > #filterBackdrop').forEach(e=>e.remove());
  document.body.classList.remove('filter-open');
  const sheet=root.querySelector('#filterDrawer'),backdrop=root.querySelector('#filterBackdrop');
  if(sheet)document.body.appendChild(sheet);if(backdrop)document.body.appendChild(backdrop);
  const q1=sel=>root.querySelector(sel)||sheet?.querySelector(sel)||null,qa=sel=>[...root.querySelectorAll(sel),...(sheet?sheet.querySelectorAll(sel):[])];
  const f=txf(),ctl={q:'#txSearch',type:'#txType',cat:'#txCategoryFilter',account:'#txAccountFilter',card:'#txCardFilter',dist:'#txDistFilter',status:'#txStatusFilter',period:'#txPeriod',order:'#txOrder',from:'#txDateFrom',to:'#txDateTo'};
  const hiddenType=q1('#txType')?.type==='hidden'?q1('#txType').value:null;
  const sync=()=>{Object.entries(ctl).forEach(([k,sel])=>{const e=q1(sel);if(e&&e.value!==String(f[k]))e.value=f[k];});qa('[data-origin]').forEach(b=>{const on=b.dataset.origin===f.origin;b.classList.toggle('active',on);b.setAttribute('aria-pressed',on);});qa('.date-only').forEach(l=>l.hidden=f.period!=='custom');qa('[data-quick]').forEach(s=>{const k=s.dataset.quick,v=k==='src'?(f.card!=='all'?'c:'+f.card:f.account!=='all'?'a:'+f.account:'all'):f[k];s.value=v;s.classList.toggle('is-on',v!=='all');});};
  const labels={cat:'Categoria',account:'Conta',card:'Cartão',dist:'Distribuição',status:'Status',period:'Período',type:'Tipo',from:'De',to:'Até',origin:'Origem'};
  const chipText=k=>{if(k==='origin')return f.origin==='cartao'?'Cartão de crédito':'Conta / saldo';if(k==='card')return(state.cards||[]).find(c=>String(c.id)===String(f.card))?.name||f.card;if(k==='status')return f.status==='settled'?'Confirmados':'Pendentes';if(k==='type')return f.type==='income'?'Receitas':f.type==='expense'?'Despesas':'Investimentos';if(k==='dist')return{fixed:'Despesa fixa',investment:'Investimento',leisure:'Lazer'}[f.dist];if(k==='period'){const e=q1(ctl.period);return e?.options[e.selectedIndex]?.text||f.period;}if(k==='from'||k==='to')return f[k].split('-').reverse().join('/');return f[k];};
  const run=()=>{
    Object.entries(ctl).forEach(([k,sel])=>{const e=q1(sel);if(e)f[k]=e.value;});
    if(hiddenType)f.type=hiddenType;
    const keys=['origin','type','cat','account','card','dist','status','period','from','to'].filter(k=>{if(k==='type'&&hiddenType)return false;if(k==='from'||k==='to')return f.period==='custom'&&f[k];return f[k]!==TXF_BASE[k];});
    const chips=q1('#activeFilterChips');if(chips)chips.innerHTML=keys.map(k=>`<button type="button" class="filter-chip" data-clear="${k}" aria-label="Remover filtro ${labels[k]}">${labels[k]}: <b>${escapeHTML(chipText(k))}</b> ×</button>`).join('');
    const fc=q1('#filterCount');if(fc){fc.textContent=keys.length?String(keys.length):'';const tb=q1('#toggleFilters');if(tb)tb.setAttribute('aria-label',keys.length?`Filtros (${keys.length} ativos)`:'Filtros');}
    const list=applyTxFilters(f);
    const ap=q1('#txApply');if(ap)ap.textContent=list.length===1?'Ver 1 resultado':`Ver ${list.length} resultados`;
    const table=$('#txTable');if(table)table.innerHTML=transactionsTable(list);
    const sum=$('#txSummary');if(sum&&!keys.length&&!f.q)sum.innerHTML='';else if(sum){const inc=list.filter(t=>t.type==='income').reduce((a,t)=>a+Number(t.value||0),0),out=list.filter(t=>t.type!=='income').reduce((a,t)=>a+Number(t.value||0),0);sum.innerHTML=`<div class="sum-count">${list.length} movimentaç${list.length===1?'ão':'ões'}</div><div class="sum-tiles"><div><small>Entradas</small><b class="positive">${money(inc)}</b></div><div><small>Saídas</small><b class="negative">${money(out)}</b></div><div><small>Saldo</small><b class="${inc-out>=0?'positive':'negative'}">${money(inc-out)}</b></div></div>`;}
    bindTransactionActions();sync();
  };
  Object.values(ctl).forEach(sel=>{const e=q1(sel);if(e){e.oninput=run;e.onchange=run;}});
  qa('[data-quick]').forEach(s=>s.onchange=()=>{const k=s.dataset.quick,v=s.value;if(k==='src'){f.account=v.startsWith('a:')?v.slice(2):'all';f.card=v.startsWith('c:')?v.slice(2):'all';f.origin=v==='all'?'all':v.startsWith('a:')?'conta':'cartao';}else f[k]=v;sync();run();});
  const ex=q1('#txExport');if(ex)ex.onclick=()=>{const ids=new Set(applyTxFilters(f).map(t=>String(t.id)));exportCsv(t=>ids.has(String(t.id)));};
  qa('[data-origin]').forEach(b=>b.onclick=()=>{f.origin=b.dataset.origin;if(f.origin==='cartao')f.account='all';if(f.origin==='conta')f.card='all';sync();run();});
  const acc=q1(ctl.account),card=q1(ctl.card);
  if(acc)acc.addEventListener('change',()=>{if(acc.value!=='all'){f.origin='conta';f.card='all';sync();run();}});
  if(card)card.addEventListener('change',()=>{if(card.value!=='all'){f.origin='cartao';f.account='all';sync();run();}});
  const tg=q1('#toggleFilters');
  const setOpen=open=>{if(!sheet)return;sheet.classList.toggle('open',open);backdrop?.classList.toggle('open',open);sheet.setAttribute('aria-hidden',String(!open));tg?.setAttribute('aria-expanded',String(open));document.body.classList.toggle('filter-open',open);if(open)requestAnimationFrame(()=>sheet.querySelector('select,input,button')?.focus({preventScroll:true}));else tg?.focus({preventScroll:true});};
  if(tg)tg.onclick=()=>setOpen(!sheet.classList.contains('open'));
  [q1('#txFilterClose'),q1('#txApply'),backdrop].forEach(e=>{if(e)e.onclick=()=>setOpen(false);});
  const onKey=e=>{if(e.key==='Escape'&&sheet?.classList.contains('open')){e.stopPropagation();setOpen(false);}};
  document.addEventListener('keydown',onKey,true);
  const closeOnLeave=()=>{setOpen(false);document.removeEventListener('keydown',onKey,true);};
  window.addEventListener('p360:navigate',closeOnLeave,{once:true});window.addEventListener('popstate',closeOnLeave,{once:true});
  root.addEventListener('click',e=>{const c=e.target.closest('[data-clear]');if(!c)return;const k=c.dataset.clear;f[k]=TXF_BASE[k];if(k==='period'){f.from='';f.to='';}sync();run();});
  const clr=q1('#txClear');if(clr)clr.onclick=()=>{Object.assign(f,{...TXF_BASE,order:f.order});if(hiddenType)f.type=hiddenType;sync();run();};
  sync();run();
}

function transactionsTable(items){
  if(!items.length)return xempty('search','Nada por aqui','Nenhuma movimentação com esses filtros. Troque o mês, limpe os filtros ou adicione um lançamento.');
  const sum=l=>l.reduce((a,t)=>a+(t.type==='income'?1:-1)*Number(t.value||0),0),pend=items.filter(t=>!txIsSettled(t)),days=new Map();
  items.filter(txIsSettled).forEach(t=>{const d=String(t.date).slice(0,10);days.has(d)?days.get(d).push(t):days.set(d,[t]);});
  const yr=new Date().getFullYear(),sec=(title,l)=>`<section class="vx-cd x-day"><div class="x-r x-sp"><h3>${title}</h3><span class="x-m x-s">${money(sum(l))}</span></div>${l.map(txRow).join('')}</section>`;
  return (pend.length?sec('Ainda por vir',pend):'')+[...days].map(([d,l])=>sec(longDay(d,Number(d.slice(0,4))===yr?undefined:{day:'numeric',month:'long',year:'numeric'}),l)).join('');
}

function filteredTransactionsPage(type){
  const ms=monthsBack(12),ml=monthLabelOf(state.selectedMonth),tx=monthTransactions().filter(t=>t.type===type),sum=l=>l.reduce((a,t)=>a+Number(t.value||0),0),cur=sum(tx);let head,k,extra='';
  if(type==='income'){
    const vals=ms.map(m=>total('income',m)).filter(v=>v>0),avg=vals.length?vals.reduce((a,v)=>a+v,0)/vals.length:0,days={};
    ms.forEach(m=>{const top=monthTransactions(m).filter(t=>t.type==='income').sort((a,b)=>Number(b.value)-Number(a.value))[0];if(top){const d=Number(String(top.date).slice(8,10));days[d]=(days[d]||0)+1;}});
    const best=Object.entries(days).sort((a,b)=>b[1]-a[1])[0],dev=avg?Math.sqrt(vals.reduce((a,v)=>a+(v-avg)**2,0)/vals.length)/avg:0;
    head=xhead('Receitas','O que entrou e quando costuma entrar',xnew('newTransaction2','Nova receita','Nova'));
    k=xk([['Recebido',cur,capitalize(ml),'income'],['Média mensal',avg,'Últimos 12 meses','report'],['Dia de pagamento',best?`Dia ${best[0]}`:'Sem dados',!best?'Registre uma receita':dev<.25?'Renda estável':'Renda que varia','calendar']],200);
    extra=`<section class="vx-cd">${xh('Receitas por mês','Últimos 12 meses')}<div class="x-canvas"><canvas id="incomeBars"></canvas></div></section>`;
  }else{
    const prev=total('expense',shiftMonth(state.selectedMonth,-1)),pm=monthLabelOf(shiftMonth(state.selectedMonth,-1),{month:'long'}),dv=prev?(cur-prev)/prev*100:null,card=sum(tx.filter(t=>t.payment==='cartao')),cats={};
    tx.forEach(t=>{const c=t.category||'Sem categoria';cats[c]=(cats[c]||0)+Number(t.value||0);});const top=Object.entries(cats).sort((a,b)=>b[1]-a[1])[0];
    head=xhead('Despesas','O que saiu, por dia e por categoria',xnew('newTransaction2','Nova despesa','Nova'));
    k=xk([['Gasto no mês',cur,dv===null?capitalize(ml):Math.abs(dv)<.05?`Igual a ${pm}`:`${pct.format(Math.abs(dv))}% ${dv>0?'acima':'abaixo'} de ${pm}`,'expense'],['No cartão',card,`${cur?Math.round(card/cur*100):0}% das despesas`,'card'],['Maior categoria',top?escapeHTML(top[0]):'Nenhuma',top?`${Math.round(top[1]/cur*100)}% do total`:'Sem gastos no mês','tag']],200);
  }
  return `<section class="page">${head}${k}${extra}${txFilterBar({type})}<div id="txTable"></div></section>`;
}
function cardsPage(){
  syncDerived();const cards=state.cards||[],mn=monthLabelOf(state.selectedMonth,{month:'long'}),inv=cards.reduce((a,c)=>a+cardInvoiceOpen(c),0),lim=cards.reduce((a,c)=>a+Number(c.limit||0),0),av=cards.reduce((a,c)=>a+Number(c.available||0),0),use=lim?Math.max(0,(lim-av)/lim*100):0;
  const one=c=>{const s=cardSummary(c),id=escapeHTML(c.id),n=escapeHTML(c.name||c.bank||'cartão'),buys=monthTransactions().filter(t=>t.type==='expense'&&t.payment==='cartao'&&String(t.cardId)===String(c.id)).sort((a,b)=>String(b.date).localeCompare(String(a.date))),chip=s.inv>0?xch('Em aberto','a','clock'):s.paid>0?xch('Paga','k','check'):xch('Sem fatura','n');
    return `<section class="vx-cd x-card">${creditCardHTML(c)}<div class="x-r x-sp" style="align-items:flex-start"><div class="x-c"><span class="x-m x-s">Fatura de ${mn}</span><b class="x-big">${money(s.inv>0?s.inv:s.paid)}</b><span class="x-m x-s">Vence dia ${escapeHTML(c.due||'—')}, fecha dia ${escapeHTML(c.closeDay||'—')}</span></div>${chip}</div><div class="x-c" style="gap:8px"><span class="vx-br"><b style="width:${s.usePct}%;background:${s.usePct>=90?'#D2337F':s.usePct>=60?'#E0912A':'#3A5BEA'}"></b></span><div class="x-r x-sp x-s"><span>${pct.format(s.usePct)}% do limite em uso</span><span class="x-m">${money(s.available)} livres</span></div></div><div>${buys.slice(0,3).map(t=>`<div class="x-tx open-tx-details" data-id="${escapeHTML(t.id)}" tabindex="0" role="button">${catTile(t)}<span class="vx-nm"><strong>${escapeHTML(t.name)}</strong><small>${longDay(t.date,{day:'numeric',month:'long'})}</small></span><b class="vx-v" style="min-width:0">${money(t.value)}</b></div>`).join('')||'<p class="vx-empty">Nenhuma compra neste mês.</p>'}${buys.length>3?`<p class="vx-more">E mais ${xplural(buys.length-3,'compra','compras')}</p>`:''}</div><div class="x-card-acts">${s.inv>0?`<button class="vx-bt is-primary x-f pay-card" data-id="${id}">Pagar fatura</button>`:'<span class="x-f"></span>'}<button class="vx-bt is-icon edit-card" data-id="${id}" aria-label="Editar ${n}">${icon('edit',{size:18})}</button><button class="vx-bt is-icon delete-card" data-id="${id}" aria-label="Remover ${n}">${icon('trash',{size:18})}</button></div></section>`;};
  return `<section class="page">${xhead('Cartões de crédito',`Faturas, limites e compras de ${mn}`,xnew('newCard','Novo cartão','Novo'),'Cartões')}${cards.length?xk([['Faturas em aberto',inv,xplural(cards.length,'cartão','cartões'),'card'],['Limite disponível',av,`De ${money(lim)}`,'wallet'],['Uso do limite',`${pct.format(use)}%`,'O ideal é ficar abaixo de 30%','budget']],200)+`<div class="x-gd" style="--w:360px">${cards.map(one).join('')}</div>`:xempty('card','Nenhum cartão ainda','Cadastre um cartão para acompanhar fatura, limite e compras. Nunca pedimos o número completo.')}</section>`;
}
function subscriptionsPage(){
  const on=s=>String(s.status||'Ativa').toLowerCase()==='ativa',all=state.subscriptions||[],act=all.filter(on).sort((a,b)=>Number(b.monthly||0)-Number(a.monthly||0)),off=all.filter(s=>!on(s)),sum=act.reduce((a,s)=>a+Number(s.monthly||0),0),tile=s=>catTile({category:`${s.name} ${s.category||''}`,type:'expense'});
  const row=(s,i)=>`<div class="x-tx x-sub ${i?'':'x-first'}">${tile(s)}<span class="vx-nm"><strong>${escapeHTML(s.name)}</strong><small>Dia ${escapeHTML(s.dueDay||'—')}${s.startDate?`<span class="x-dk">, desde ${new Date(s.startDate+'T12:00:00').toLocaleDateString('pt-BR',{month:'short',year:'numeric'}).replace('.','')}</span>`:''}</small></span><span class="x-c" style="text-align:right"><b class="x-n">${money(s.monthly)}</b><span class="x-m x-xs">${money(Number(s.monthly||0)*12)} por ano</span></span><button class="vx-bt is-small x-dk edit-subscription" data-id="${s.id}">Editar</button><button class="vx-bt is-small x-dk toggle-subscription" data-id="${s.id}">Cancelar</button><button class="x-more x-mb edit-subscription" data-id="${s.id}" aria-label="Editar ${escapeHTML(s.name)}">${icon('chevronRight',{size:18})}</button></div>`;
  const gone=s=>{const n=subMonths(s),v=Number(s.totalSpent||n*Number(s.monthly||0));return `<div class="x-tx x-sub is-off">${tile(s)}<span class="vx-nm"><strong>${escapeHTML(s.name)}</strong><small>Cancelada${n?`, ${xplural(n,'mês','meses')} de uso`:''}</small></span><b class="x-n x-m x-dk">${money(v)} gastos</b><button class="vx-bt is-small toggle-subscription" data-id="${s.id}"><span class="x-dk">Ativar de novo</span><span class="x-mb">Ativar</span></button></div>`;};
  return `<section class="page">${xhead('Assinaturas','O que se repete todo mês e quanto pesa no ano',xnew('newSubscription','Nova assinatura'))}${all.length?xk([['Custo mensal',sum,xplural(act.length,'ativa','ativas'),'repeat'],['Custo no ano',sum*12,'Se nada mudar','calendar'],['Média por assinatura',act.length?sum/act.length:0,'Por mês','report']],200)+`<div class="x-sq"><section class="vx-cd" style="flex:999 1 540px">${xh('Ativas')}${act.map(row).join('')||'<p class="vx-empty">Nenhuma assinatura ativa.</p>'}${off.map(gone).join('')}</section>${act.length?`<section class="vx-cd x-c" style="flex:1 1 290px;gap:18px"><h3>Peso de cada uma</h3><div class="x-donut"><canvas id="subscriptionChart"></canvas></div><div>${act.slice(0,8).map((s,i)=>`<div class="x-leg"><i style="background:${PALETTE[i%PALETTE.length]}"></i><span>${escapeHTML(s.name)}</span><em>${sum?pct.format(Number(s.monthly||0)/sum*100):0}%</em></div>`).join('')}</div></section>`:''}</div>`:xempty('repeat','Nenhuma assinatura ainda','Cadastre streaming, academia, nuvem e o que mais se repete. Elas entram sozinhas no calendário.')}</section>`;
}
const SETTINGS_SECTIONS=[['user','Perfil'],['shield','Acesso'],['palette','Aparência'],['wallet','Preferências'],['budget','Distribuição da renda'],['tag','Categorias'],['bell','Avisos'],['phone','Aplicativo'],['send','Telegram'],['lock','Segurança']];
let settingsTab='user';
// Coloca o conteúdo de uma página (sem o cabeçalho) como seção das Configurações.
function settingsPage(){
  const pr=state.preferences||{},d=pr.distribution||{fixed:60,investment:35,leisure:5},sum=['fixed','investment','leisure'].reduce((a,k)=>a+Number(d[k]||0),0),D=[['fixed','Despesas fixas','#3A5BEA'],['investment','Investimentos','#0FA3B8'],['leisure','Lazer','#E8559F']];
  const seg=(name,opts,cur,al)=>`<div class="x-sg" role="radiogroup" aria-label="${al}">${opts.map(([v,l])=>`<label><input type="radio" name="${name}" value="${v}" ${String(cur)===String(v)?'checked':''}>${l}</label>`).join('')}</div>`;
  const sw=(id,on,al)=>`<label class="x-sw"><input id="${id}" type="checkbox" role="switch" aria-label="${al}" ${on?'checked':''}><i></i></label>`;
  const li=(t,s,ctl)=>`<div class="x-li"><div class="x-c"><b>${t}</b>${s?`<span class="x-m x-s">${s}</span>`:''}</div>${ctl}</div>`;
  const bt=(id,t,c='')=>`<button class="vx-bt is-small ${c}" id="${id}">${t}</button>`,f=(l,c)=>`<label class="x-c"><span class="x-lb">${l}</span>${c}</label>`,op=(v,l,c)=>`<option value="${escapeHTML(v)}" ${String(c??'')===String(v)?'selected':''}>${escapeHTML(l)}</option>`;
  const cats=(state.categories||[]).slice().sort((a,b)=>String(a.kind).localeCompare(String(b.kind))||String(a.name).localeCompare(String(b.name),'pt-BR')),lic=licenseInfo,left=lic&&!lic.lifetime?daysLeft(lic.until):null,ico=window.p360PWA;
  const P={
    user:['Como você aparece no sistema',()=>`<div class="x-r" style="gap:18px;padding-bottom:18px"><span class="avatar x-ava">${safeImage(state.profilePhoto)?`<img src="${escapeHTML(state.profilePhoto)}" alt="Foto de perfil">`:escapeHTML(userInitials())}</span><div class="x-c" style="gap:4px"><b style="font-size:1.19rem;font-weight:610">${escapeHTML(userName())}</b><span class="x-m x-s">${escapeHTML(currentUser?.email||'')}</span><div class="x-r"><label class="vx-lk x-file">Trocar foto<input id="profilePhotoInput" type="file" accept="image/png,image/jpeg,image/webp"></label>${state.profilePhoto?'<button class="vx-lk x-neg" id="removeProfilePhoto">Remover</button>':''}</div></div></div>`+li('Nome de exibição','Aparece na saudação e nos cartões',`<form class="x-r" id="displayNameForm" style="gap:8px;flex:1 1 240px"><input class="x-in x-f" id="displayName" maxlength="60" value="${escapeHTML(userName())}" aria-label="Nome de exibição"><button class="vx-bt is-small">Salvar</button></form>`)],
    shield:['O que você comprou',()=>`<div class="x-access"><div class="vx-glass"><div class="x-c"><b>${!lic||lic.lifetime?'Acesso vitalício':'Acesso ativo'}</b><span class="x-s">${!lic||lic.lifetime?'Pagamento único, sem renovação':`Até ${fmtDate(lic.until)}, faltam ${xplural(left,'dia','dias')}`}</span></div>${left!==null&&left<=7?xch('Perto de vencer','a','clock'):xch('Ativo','k','check')}</div></div><div id="licAdminSlot"></div>`],
    palette:['Tema, tamanho do texto e privacidade',()=>li('Tema','Muda na hora',seg('prefTheme',[['light','Claro'],['dark','Escuro']],state.theme,'Tema'))+li('Tamanho do texto','Vale para o sistema todo',seg('prefTextScale',[['0.92','A−'],['1','Padrão'],['1.1','A+'],['1.2','A++']],pr.textScale||1,'Tamanho do texto'))+li('Ocultar valores agora','Útil em lugares públicos',sw('prefHide',state.hideValues,'Ocultar valores agora'))+li('Sempre abrir com valores ocultos','',sw('prefHideOnStart',pr.hideOnStart,'Sempre abrir com valores ocultos'))],
    wallet:['Padrões usados nos lançamentos',()=>`<div class="x-gd" style="--w:230px">${f('Conta padrão',`<select class="x-in" id="defaultAccount">${op('','Nenhuma',pr.defaultAccount)}${state.accounts.map(a=>op(a.name,a.name,pr.defaultAccount)).join('')}</select>`)}${f('Cartão principal',`<select class="x-in" id="primaryCard">${op('','Automático',pr.primaryCardId)}${state.cards.map(c=>op(c.id,c.name,pr.primaryCardId)).join('')}</select>`)}${f('Página inicial',`<select class="x-in" id="startPage">${nav.filter(n=>!['dados','configuracoes','mais','relatorios','simuladores'].includes(n[0])).map(n=>op(n[0],n[0]==='dashboard'?'Início':n[2],pr.startPage||'dashboard')).join('')}</select>`)}${f('Início da semana',`<select class="x-in" id="weekStart">${op('monday','Segunda-feira',pr.weekStart||'monday')}${op('sunday','Domingo',pr.weekStart)}</select>`)}${f('CDI ao ano (%)',`<input class="x-in" id="cdiAnnual" type="number" min="0" max="50" step="0.05" value="${Number(pr.cdiAnnual||14.15)}">`)}${f('IPCA ao ano (%)',`<input class="x-in" id="ipcaAnnual" type="number" min="0" max="50" step="0.05" value="${Number(pr.ipcaAnnual||4.5)}">`)}</div>`],
    budget:['Quanto da renda vai para cada parte',()=>`<div class="x-c" style="gap:18px"><div class="x-dbar">${D.map(([k,,c])=>`<i data-dist-bar="${k}" style="background:${c};width:${Number(d[k]||0)}%"></i>`).join('')}</div>${D.map(([k,l,c])=>`<div class="x-c"><div class="x-r x-sp"><span class="x-r"><i class="x-sqr" style="background:${c}"></i>${l}</span><span class="x-pc"><input class="settings-dist-percent" data-key="${k}" type="number" min="0" max="100" value="${Number(d[k]||0)}" aria-label="${l} em porcentagem">%</span></div><input type="range" min="0" max="100" step="1" class="x-range dist-range" data-key="${k}" value="${Number(d[k]||0)}" aria-label="${l}"></div>`).join('')}<div class="x-r x-sp x-wrap"><span id="settingsDistTotal">${distChip(sum)}</span><div class="x-r" style="gap:6px">${['80,15,5','60,35,5','50,20,30'].map(p=>`<button class="vx-bt is-small" data-preset="${p}">${p.replace(/,/g,'/')}</button>`).join('')}</div></div></div>`],
    tag:['Usadas em lançamentos e no orçamento',()=>`${cats.map((c,i)=>{const n=escapeHTML(c.name);return `<div class="x-tx x-sub ${i?'':'x-first'}" style="padding:8px 0">${catTile({category:c.name,type:c.kind==='Receita'?'income':'expense'})}<span class="vx-nm"><strong>${n}</strong><small>${xplural((state.transactions||[]).filter(t=>t.category===c.name).length,'lançamento','lançamentos')}</small></span><span class="x-dk">${xch(escapeHTML(c.kind||'Despesa'),c.kind==='Receita'?'k':'n')}</span><button class="x-more cat-rename" data-name="${n}" aria-label="Renomear ${n}">${icon('edit',{size:17})}</button><button class="x-more cat-delete" data-name="${n}" aria-label="Excluir ${n}">${icon('trash',{size:17})}</button></div>`;}).join('')||'<p class="vx-empty">Nenhuma categoria criada.</p>'}<button class="vx-bt" id="newCategory" style="margin-top:12px">${icon('plus',{size:17})}Nova categoria</button>`],
    bell:['O que avisar e quando',()=>li('Avisos de compromissos','Mostra o número no sino',sw('notificationsPref',pr.notifications!==false,'Avisos de compromissos'))+li('Avisar com antecedência','Contas que vencem nos próximos dias',seg('prefAlertDays',[['3','3 dias'],['7','7 dias'],['15','15 dias']],pr.alertDays||7,'Antecedência'))+li('Confirmar antes de excluir','Evita apagar sem querer',sw('confirmDelete',pr.confirmDelete!==false,'Confirmar antes de excluir'))+li('Guia de primeiros passos','Mostrar de novo no início',bt('showOnboarding','Mostrar'))],
    phone:['Use como aplicativo no celular',()=>li('Instalar no aparelho','<span id="installHint">Abre em tela cheia, com ícone na tela inicial</span>',bt('installApp','Instalar','is-primary'))+`<div class="x-li is-col"><div class="x-c"><b>Ícone do aplicativo</b><span class="x-m x-s">Escolha antes de instalar. Ele vale para este aparelho.</span></div><div class="x-icons" role="radiogroup" aria-label="Ícone do aplicativo">${(ico?.icons||[]).map(([s,l])=>`<label><input type="radio" name="appIcon" value="${s}" ${ico.icon()===s?'checked':''}><img src="/assets/icones/${s}-192.png" alt="" width="72" height="72" loading="lazy"><span>${l}</span></label>`).join('')}</div><p class="x-box" id="iconHelp" style="margin:0"></p></div>`+li('Versão','Atualiza sozinha quando você abre',xch('Em dia','k','check'))],
    send:['Lance gastos por mensagem',()=>li('Conectar o bot','Gere um código e envie para @Patrimonio360Bot',bt('connectTelegram','Gerar código','is-primary'))+`<div class="telegram-status wait" id="telegramStatus" role="status"><i></i><span>Verificando o bot…</span></div><div id="telegramLinkResult" class="telegram-result"></div><div class="x-tg" aria-hidden="true"><span>gastei 45 no mercado</span><div><b>Lançado</b><small>Alimentação, R$ 45,00</small></div></div>`],
    lock:['Acesso e proteção da conta',()=>li('E-mail de acesso',escapeHTML(currentUser?.email||''),currentUser?.emailVerified?xch('Confirmado','k','check'):xch('Não confirmado','a','alert'))+li('Senha','Você recebe um link por e-mail',bt('resetPassword','Redefinir'))+li('Sair desta conta','Remove a cópia deste aparelho',bt('settingsLogout','Sair','is-danger'))]
  };
  if(!P[settingsTab])settingsTab='user';
  const items=SETTINGS_SECTIONS.map(([k,l])=>`<button class="x-nav-i vx-nl ${k===settingsTab?'active on':''}" data-section="${k}" ${k===settingsTab?'aria-current="true"':''}>${icon(k,{size:19})}<span>${l}</span></button>`).join('');
  return `<section class="page x-set">${xhead('Ajustes','Sistema, preferências e segurança da conta')}<div class="x-sq x-setl"><nav class="vx-glass x-setn" aria-label="Seções dos ajustes">${items}<hr class="x-dk">${[['relatorios','report','Relatórios'],['simuladores','calculator','Simuladores'],['dados','database','Controle de dados']].map(([p,i,l])=>`<button class="vx-nl x-dk" data-go="${p}">${icon(i,{size:19})}<span>${l}</span>${icon('chevronRight',{size:15})}</button>`).join('')}</nav><div class="x-c x-f">${SETTINGS_SECTIONS.map(([k,l])=>`<section class="vx-cd x-panel" data-panel="${k}" ${k===settingsTab?'':'hidden'}><div class="x-r x-ph"><span class="vx-tl b">${icon(k,{size:22})}</span><div class="x-c x-f"><h3>${l}</h3><span class="x-m x-s">${P[k][0]}</span></div></div>${P[k][1]()}</section>`).join('')}</div></div></section>`;
}
function bindSettingsPage(){
  if(!$('.x-set'))return;
  $$('.x-nav-i').forEach(b=>b.onclick=()=>{settingsTab=b.dataset.section;$$('.x-nav-i').forEach(x=>{const on=x===b;x.classList.toggle('active',on);x.classList.toggle('on',on);on?x.setAttribute('aria-current','true'):x.removeAttribute('aria-current');});$$('.x-panel').forEach(p=>p.hidden=p.dataset.panel!==settingsTab);if(settingsTab==='send')checkTelegramStatus();requestAnimationFrame(drawPageCharts);if(innerWidth<=960)b.scrollIntoView({inline:'center',block:'nearest',behavior:'smooth'});});
  const pr=state.preferences;
  $$('[name=prefTheme]').forEach(r=>r.onchange=()=>{state.theme=r.value;document.documentElement.dataset.theme=state.theme;save();render();});
  $$('[name=prefTextScale]').forEach(r=>r.onchange=()=>{pr.textScale=Number(r.value);applyTextScale();save();render();});
  $$('[name=prefAlertDays]').forEach(r=>r.onchange=()=>{pr.alertDays=Number(r.value);save();render();});
  const on=(id,fn)=>{const el=$(id);if(el)el.onchange=()=>fn(el);};
  on('#prefHide',el=>{state.hideValues=el.checked;save();render();});
  on('#prefHideOnStart',el=>{pr.hideOnStart=el.checked;save();});
  on('#primaryCard',el=>{pr.primaryCardId=el.value||null;save();toast('Cartão principal atualizado.');});
  on('#startPage',el=>{pr.startPage=el.value;save();toast('Página inicial atualizada.');});
  on('#cdiAnnual',el=>{const v=Number(el.value);if(v>=0&&v<=50){pr.cdiAnnual=v;syncDerived();save();toast('Taxa CDI atualizada.');}});
  on('#ipcaAnnual',el=>{const v=Number(el.value);if(v>=0&&v<=50){pr.ipcaAnnual=v;syncDerived();save();toast('IPCA de referência atualizado.');}});
  const dn=$('#displayNameForm');if(dn)dn.onsubmit=async e=>{e.preventDefault();const name=$('#displayName').value.trim().slice(0,60);if(name.length<2)return toast('Informe um nome válido.');pr.displayName=name;save();try{await updateDisplayName(name);}catch{}render();toast('Nome atualizado.');};
  const setDist=(vals)=>{pr.distribution={fixed:vals[0],investment:vals[1],leisure:vals[2]};(pr.distributionPlan||[]).forEach(x=>{if(x.id in pr.distribution)x.percent=Number(pr.distribution[x.id]);});save();render();};
  const readDist=()=>['fixed','investment','leisure'].map(k=>Number($(`.settings-dist-percent[data-key="${k}"]`).value||0));
  $$('.dist-range').forEach(r=>{r.oninput=()=>{$(`.settings-dist-percent[data-key="${r.dataset.key}"]`).value=r.value;const v=readDist();['fixed','investment','leisure'].forEach((k,i)=>{$(`[data-dist-bar="${k}"]`).style.width=v[i]+'%';});$('#settingsDistTotal').innerHTML=distChip(v.reduce((a,b)=>a+b,0));};r.onchange=()=>setDist(readDist());});
  $$('.settings-dist-percent').forEach(inp=>inp.onchange=()=>{inp.value=Math.max(0,Math.min(100,Number(inp.value||0)));setDist(readDist());});
  $$('[data-preset]').forEach(b=>b.onclick=()=>setDist(b.dataset.preset.split(',').map(Number)));
  $$('.cat-rename').forEach(b=>b.onclick=()=>openCategoryEditModal(b.dataset.name));
  $$('.cat-delete').forEach(b=>b.onclick=async ()=>{if(await confirmDelete(`Excluir a categoria "${b.dataset.name}"? As movimentações ficam como "Sem categoria".`))deleteCategoryAndUnlink(b.dataset.name);});
  const so=$('#showOnboarding');if(so)so.onclick=()=>{pr.hideOnboarding=false;save();goTo('dashboard');};
  $$('[name=appIcon]').forEach(r=>r.onchange=()=>{window.p360PWA?.setIcon(r.value);paintIconHelp();toast('Ícone escolhido.');});paintIconHelp();
}
function bindToolPages(){
  $$('[data-sim-in]').forEach(i=>i.oninput=()=>runSim(i.dataset.simIn));if($('.sim-page'))['compound','goal','loan'].forEach(runSim);
  const ex=$('#exportCsvSettings');if(ex)ex.onclick=()=>{const p=$('#exportPeriod').value,y=state.selectedMonth.slice(0,4);exportCsv(p==='month'?t=>String(t.date).slice(0,7)===state.selectedMonth:p==='year'?t=>String(t.date).slice(0,4)===y:null);};
}
function applyTextScale(){const s=Number(state.preferences?.textScale||1);document.documentElement.style.setProperty('--text-scale',String(s>=0.85&&s<=1.3?s:1));}
function monthIncome(month=state.selectedMonth){ return total('income',month); }
function distributionVariableCategory(name){const n=String(name||'').trim().toLowerCase();return n==='investimentos'?'investment':n==='lazer'?'leisure':null;}
function autoVariableLimit(category,month=state.selectedMonth){const key=distributionVariableCategory(category);if(!key)return null;const plan=distributionPlan().find(x=>x.id===key);return plan?monthIncome(month)*Number(plan.percent||0)/100:0;}
function budgetModel(month=state.selectedMonth){
  const spentMap={};
  monthTransactions().filter(t=>t.type==='expense').forEach(t=>{
    const raw=String(t.category||'Outros').trim();
    const alloc=String(t.allocationType||'').toLowerCase();
    const isReserve=alloc==='reserve'||raw.toLowerCase()==='reserva de emergência'||raw.toLowerCase()==='reserva emergencia';
    const category=isReserve?'Investimentos':raw;
    spentMap[category]=(spentMap[category]||0)+Number(t.value||0);
  });
  const manual=(state.budgets||[]).filter(b=>String(b.month)===String(month));
  const names=new Set(manual.map(b=>String(b.category||'').trim()).filter(Boolean));
  Object.keys(spentMap).forEach(n=>names.add(n));
  ['Investimentos','Lazer'].forEach(n=>names.add(n));
  const rows=[...names].map(category=>{
    const autoLimit=autoVariableLimit(category,month);
    const manualBudget=manual.find(b=>String(b.category)===String(category));
    const limit=autoLimit!=null?autoLimit:(manualBudget?Number(manualBudget.limit||0):null);
    const used=Number(spentMap[category]||0);
    const variable=autoLimit!=null;
    return {category,used,limit,variable,percent:limit>0?used/limit*100:0,source:variable?'distribution':manualBudget?'manual':'none'};
  }).filter(r=>r.variable||r.limit!=null||r.used>0)
    .sort((a,b)=>b.used-a.used||a.category.localeCompare(b.category,'pt-BR'));
  const planned=rows.reduce((sum,r)=>sum+(r.limit==null?0:Number(r.limit||0)),0);
  const realized=rows.reduce((sum,r)=>sum+r.used,0);
  const income=monthIncome(month);
  const status=planned<=0?'empty':realized>planned?'above':realized/planned>=.8?'near':'ok';
  const previous=new Date(String(month)+'-01T12:00:00');
  previous.setMonth(previous.getMonth()-1);
  const prevMonth=previous.toLocaleDateString('en-CA').slice(0,7);
  const prevSpent=total('expense',prevMonth);
  const change=prevSpent>0?(realized-prevSpent)/prevSpent*100:null;
  return {month,rows,planned,realized,available:planned-realized,income,status,prevMonth,prevSpent,change};
}
function budgetStatusLabel(status){return status==='above'?'Acima do orçamento':status==='near'?'Próximo do limite':status==='ok'?'Dentro do orçamento':'Sem limites definidos';}
function budgetStatusClass(status){return status==='above'?'red':status==='near'?'yellow':'blue';}
function budgetChartData(model){
  return {
    plannedRealized:[['Planejado',model.planned],['Realizado',model.realized]],
    categories:model.rows.filter(r=>r.used>0).slice(0,8).map(r=>[r.category,r.used])
  };
}
function budgetInvestmentDetail(month=state.selectedMonth){
  const txs=monthTransactions().filter(t=>t.type==='expense');
  const reserve=txs.filter(t=>String(t.allocationType||'').toLowerCase()==='reserve'||String(t.category||'').trim().toLowerCase().includes('reserva')).reduce((a,t)=>a+Number(t.value||0),0);
  const other=txs.filter(t=>{
    const c=String(t.category||'').trim().toLowerCase();
    return (c==='investimentos'||String(t.allocationType||'').toLowerCase()==='investment') &&
      String(t.allocationType||'').toLowerCase()!=='reserve';
  }).reduce((a,t)=>a+Number(t.value||0),0);
  return {reserve,other,total:reserve+other};
}
// ---- Orçamento mensal ----------------------------------------------------------
// Uma linha por categoria de despesa (cadastradas + as que tiveram gasto). O limite é editado na própria
// linha; Investimentos e Lazer seguem a Distribuição da renda (Configurações). Tudo é ligado às movimentações.
function budgetPlan(month=state.selectedMonth){
  const tx=financialTransactions().filter(t=>t.type==='expense');
  const spentOf=(m,c)=>tx.filter(t=>String(t.date).slice(0,7)===m&&(t.allocationType==='reserve'?'Investimentos':(t.category||'Sem categoria'))===c).reduce((a,t)=>a+Number(t.value||0),0);
  const names=new Set((state.categories||[]).filter(c=>c.kind!=='Receita').map(c=>c.name));
  tx.filter(t=>String(t.date).slice(0,7)===month).forEach(t=>names.add(t.allocationType==='reserve'?'Investimentos':(t.category||'Sem categoria')));
  (state.budgets||[]).filter(b=>b.month===month).forEach(b=>names.add(b.category));
  ['Investimentos','Lazer'].forEach(n=>names.add(n));
  const prev=[1,2,3].map(k=>shiftMonth(month,-k)),income=total('income',month);
  const rows=[...names].filter(Boolean).map(category=>{
    const auto=autoVariableLimit(category,month),manual=(state.budgets||[]).find(b=>b.month===month&&b.category===category);
    const limit=auto!=null?auto:manual?Number(manual.limit||0):null,spent=spentOf(month,category);
    const avg=prev.reduce((a,m)=>a+spentOf(m,category),0)/3;
    return {category,spent,limit,avg,auto:auto!=null,percent:limit>0?spent/limit*100:null};
  }).filter(r=>r.spent>0||r.limit!=null||r.avg>0||(state.categories||[]).some(c=>c.name===r.category))
    .sort((a,b)=>(b.category==='Sem categoria')-(a.category==='Sem categoria')||b.spent-a.spent||a.category.localeCompare(b.category,'pt-BR'));
  const limited=rows.filter(r=>r.limit!=null&&r.category!=='Sem categoria'),planned=limited.reduce((a,r)=>a+r.limit,0),spentLimited=limited.reduce((a,r)=>a+r.spent,0);
  const spent=rows.reduce((a,r)=>a+r.spent,0);
  return {month,income,rows,planned,spent,spentLimited,remaining:planned-spentLimited,unplanned:income-planned,over:limited.filter(r=>r.spent>r.limit),near:limited.filter(r=>r.limit>0&&r.spent<=r.limit&&r.spent/r.limit>=.85)};
}
function budgetPage(){
  const m=budgetPlan(),prevLabel=monthLabelOf(shiftMonth(m.month,-1),{month:'long'}),used=m.planned>0?m.spentLimited/m.planned*100:0,col=p=>p>100?'#D2337F':p>=85?'#E0912A':'#3A5BEA',unc=m.rows.find(r=>r.category==='Sem categoria'&&r.spent>0),tip=budgetTip(m);
  const chips=[m.over.length?xch(`${m.over.length} acima do limite`,'p','alert'):'',m.near.length?xch(`${m.near.length} perto do limite`,'a'):'',!m.planned?xch('Sem limites definidos'):!m.over.length&&!m.near.length?xch('Dentro do planejado','k','check'):''].join('');
  const row=(r,i)=>{const p=r.percent,left=r.limit!=null?r.limit-r.spent:null,c=escapeHTML(r.category);
    return `<div class="x-bud ${i?'':'x-first'}" data-category="${c}">${catTile({category:r.category,type:'expense'})}<div class="x-c x-f" style="gap:7px"><div class="x-r x-sp"><button class="x-tbtn open-budget-category" data-category="${c}">${c}</button><span class="x-s ${left<0?'x-neg':'x-m'}">${left==null?'Sem limite':left<0?`${money(-left)} acima`:`${money(left)} livre`}</span></div><span class="vx-br"><b style="width:${p==null?0:Math.min(100,p)}%;background:${col(p||0)}"></b></span><div class="x-r x-sp x-s x-m"><span>${money(r.spent)}<span class="x-dk"> gastos</span>${r.auto?`<span class="x-mb"> de ${money(r.limit)}</span>`:`<button class="x-mb x-limbtn">${r.limit!=null?`de ${money(r.limit)}`:'definir limite'}</button>`}</span><span class="x-n">${p==null?'':pct.format(p)+'%'}</span></div></div>${r.auto?`<span class="x-lim is-auto" title="Definido pela distribuição da renda">${money(r.limit)}</span>`:`<label class="x-lim"><span>R$</span><input class="budget-limit-input" data-category="${c}" type="number" min="0" step="10" inputmode="decimal" placeholder="sem limite" aria-label="Limite de ${c}" value="${r.limit!=null?Number(r.limit):''}"></label>`}</div>`;};
  return `<section class="page">${xhead('Orçamento','Quanto pode gastar em cada categoria e quanto já foi',`<button class="vx-bt is-glass x-dk copy-budget">${icon('copy',{size:17})}Copiar de ${escapeHTML(prevLabel)}</button><button class="vx-bt is-primary" id="newCategory">${icon('plus',{size:18})}<span class="x-dk">Categoria</span><span class="x-mb">Nova</span></button>`)}
  <section class="vx-glass x-hero">${ringSvg(used,118,12,`<b>${Math.round(used)}%</b><small>usado</small>`)}<div class="x-c x-hero-m"><span class="x-s">Ainda disponível</span><b class="${m.remaining<0?'x-neg':''}">${money(m.remaining)}</b><span class="x-s">de ${money(m.planned)} orçados</span><div class="x-r x-wrap" style="gap:8px;margin-top:8px">${chips}</div></div><div class="x-hero-n x-dk"><div><small>Renda do mês</small><b>${money(m.income)}</b></div><div><small>Gasto</small><b>${money(m.spent)}</b></div><div><small>${m.unplanned<0?'Acima da renda':'Sem destino'}</small><b>${money(Math.abs(m.unplanned))}</b></div></div></section>
  ${unc?`<div class="vx-cd x-r x-sp x-wrap" style="padding:14px 18px">${xch('Sem categoria','a','alert')}<span class="x-f x-s">${money(unc.spent)} em despesas sem categoria.</span><button class="vx-bt is-small open-budget-category" data-category="Sem categoria">Organizar</button></div>`:''}
  <div class="x-sq"><section class="vx-cd" style="flex:999 1 560px">${xh('Categorias','<span class="x-dk">Edite o limite direto na linha</span><span class="x-mb">Toque no valor para mudar o limite</span>',`<button class="vx-lk x-mb copy-budget">Copiar de ${escapeHTML(prevLabel)}</button>`)}${m.rows.filter(r=>r.category!=='Sem categoria').map(row).join('')||'<p class="vx-empty">Crie uma categoria para começar.</p>'}</section>
  <div class="x-c" style="flex:1 1 310px;gap:16px">${homeDistribution(m.income,'Definida em Ajustes')}<section class="vx-cd x-c" style="gap:14px"><div class="x-r" style="gap:13px"><span class="vx-orb" style="width:44px;height:44px"></span><div><h3>Sugerir com a IA</h3><span class="x-m x-s">Limites pelo seu gasto típico</span></div></div><p class="x-s" style="margin:0">${tip[0]}</p><button class="vx-bt" id="suggestBudget" ${tip[1]?'':'disabled'}>Aplicar sugestão</button></section></div></div></section>`;
}
function bindBudgetPage(){
  $$('.budget-limit-input').forEach(inp=>inp.onchange=()=>{const cat=inp.dataset.category,month=state.selectedMonth,v=inp.value===''?null:Math.max(0,Number(inp.value));state.budgets=(state.budgets||[]).filter(b=>!(b.month===month&&b.category===cat));if(v!=null&&Number.isFinite(v))state.budgets.push({id:newId(),month,category:cat,limit:v});save();render();toast(v==null?`Limite de ${cat} removido.`:`Limite de ${cat}: ${money(v)}.`);});
  $$('.x-limbtn').forEach(b=>b.onclick=()=>{const l=b.closest('.x-bud');l.classList.toggle('is-edit');l.querySelector('input')?.focus();});
  $$('.copy-budget').forEach(cp=>cp.onclick=()=>{const month=state.selectedMonth,prev=shiftMonth(month,-1),src=(state.budgets||[]).filter(b=>b.month===prev);if(!src.length)return toast('O mês anterior não tem limites para copiar.');let n=0;src.forEach(b=>{if(!(state.budgets||[]).some(x=>x.month===month&&x.category===b.category)){state.budgets.push({id:newId(),month,category:b.category,limit:b.limit});n++;}});save();render();toast(n?`${n} limite(s) copiado(s).`:'Este mês já tem todos esses limites.');});
  const sg=$('#suggestBudget');if(sg)sg.onclick=async ()=>{const pm=getMind().pm,month=state.selectedMonth;const sug=Object.entries(pm.categories).filter(([c,s])=>s.activeMonths>=2&&s.typical>0&&!distributionVariableCategory(c)&&c!=='Sem categoria'&&!(state.budgets||[]).some(b=>b.month===month&&b.category===c)).map(([c,s])=>[c,Math.ceil(s.typical/10)*10]);if(!sug.length)return toast('A IA precisa de pelo menos 2 meses de histórico, ou todas as categorias já têm limite.');if(!await askConfirm({title:'Aplicar limites sugeridos?',text:`Com base no seu gasto típico: ${sug.map(([c,v])=>`${c} ${money(v)}`).join(' · ')}.`,ok:'Aplicar',iconName:'info'}))return;sug.forEach(([c,v])=>state.budgets.push({id:newId(),month,category:c,limit:v}));save();render();toast(`${sug.length} limite(s) definidos pela IA.`);};
}
function calendarPage(){
  const m=state.selectedMonth,y=Number(m.slice(0,4)),mo=Number(m.slice(5,7))-1,days=new Date(y,mo+1,0).getDate(),sun=state.preferences?.weekStart==='sunday',first=(new Date(y,mo,1).getDay()+(sun?0:6))%7,prevDays=new Date(y,mo,0).getDate(),today=new Date().toLocaleDateString('en-CA'),isCur=today.slice(0,7)===m;
  const ev={},put=(d,e)=>(ev[d]||(ev[d]=[])).push(e);
  monthTransactions(m).forEach(t=>put(Number(String(t.date).slice(8,10)),{n:t.name,v:Number(t.value||0),k:t.type==='income'?'k':txIsSettled(t)||t.payment==='cartao'?'n':'a',tx:t}));
  const up=upcomingItems(m);up.filter(x=>x.go).forEach(x=>put(Number(x.date.slice(8,10)),{n:x.name,v:x.value,k:'a',up:x}));
  if(!calDay||calDay.slice(0,7)!==m)calDay=isCur?today:`${m}-01`;
  const sel=Number(calDay.slice(8,10)),col={k:'#0FA3B8',a:'#F0A23A',n:'#E8559F'};let cells='';
  for(let i=0;i<Math.ceil((first+days)/7)*7;i++){const d=i-first+1;if(d<1||d>days){cells+=`<div class="x-cel is-out"><b>${d<1?prevDays+d:d-days}</b></div>`;continue;}
    const l=ev[d]||[],key=`${m}-${String(d).padStart(2,'0')}`;
    cells+=`<button class="x-cel ${key===today?'is-today':''} ${d===sel?'is-sel':''}" data-cal-day="${key}" aria-pressed="${d===sel}" aria-label="Dia ${d}, ${l.length?xplural(l.length,'item','itens'):'sem movimentações'}"><b>${d}</b>${l.slice(0,2).map(e=>`<span class="x-ev ${e.k}"><em>${escapeHTML(e.n)}</em>${money(e.v)}</span>`).join('')}${l.length>2?`<small>mais ${l.length-2}</small>`:''}<i>${l.slice(0,3).map(e=>`<u style="background:${col[e.k]}"></u>`).join('')}</i></button>`;}
  const names=['dom','seg','ter','qua','qui','sex','sáb'],week=sun?names:[...names.slice(1),names[0]],l=ev[sel]||[],out=l.filter(e=>e.k==='n').reduce((a,e)=>a+e.v,0),inn=l.filter(e=>e.k==='k').reduce((a,e)=>a+e.v,0),wait=l.filter(e=>e.k==='a').reduce((a,e)=>a+e.v,0);
  const upRow=x=>{const d=new Date(x.date+'T12:00:00');return `<button class="vx-rw ${x.id?'open-tx-button':''}" ${x.id?`data-id="${x.id}"`:`data-go="${x.go}"`}><span class="vx-day ${x.late?'is-late':''}"><b>${d.getDate()}</b>${d.toLocaleDateString('pt-BR',{month:'short'}).replace('.','')}</span><span class="vx-nm"><strong>${escapeHTML(x.name)}</strong><small>${x.late?'Atrasada':escapeHTML(x.sub)}</small></span><b class="vx-v">${money(x.value)}</b></button>`;};
  const dayRow=e=>e.tx?`<button class="vx-rw open-tx-button" data-id="${e.tx.id}">${catTile(e.tx)}<span class="vx-nm"><strong>${escapeHTML(e.n)}</strong><small>${escapeHTML(e.tx.category||'Sem categoria')}</small></span><b class="vx-v ${e.k==='k'?'is-in':''}">${e.k==='k'?'+ ':''}${money(e.v)}</b></button>`:upRow(e.up);
  const resume=[out?`Saiu ${money(out)}`:'',inn?`Entrou ${money(inn)}`:'',wait?`${money(wait)} a pagar`:''].filter(Boolean).join(', ')||'Sem movimentações';
  return `<section class="page">${xhead('Calendário financeiro','Receitas, despesas e vencimentos nas suas datas',xnew('newTransaction2','Nova movimentação','Nova').replace('class="vx-bt','class="x-mb vx-bt'),'Calendário')}<div class="x-sq"><section class="vx-cd x-cal" style="flex:999 1 600px"><div class="x-cal-g">${week.map(d=>`<span>${d}</span>`).join('')}${cells}</div><div class="x-cal-l"><span><i class="x-dot" style="background:#0FA3B8"></i>Receita</span><span><i class="x-dot" style="background:#E8559F"></i>Paga</span><span><i class="x-dot" style="background:#F0A23A"></i>A vencer</span></div></section>
  <div class="x-c" style="flex:1 1 320px;gap:16px"><section class="vx-cd">${xh(`${calDay===today?'Hoje, dia':'Dia'} ${sel}`,resume)}${l.map(dayRow).join('')||'<p class="vx-empty">Nada neste dia.</p>'}</section><section class="vx-cd">${xh('Até o fim do mês',up.length?`${money(up.reduce((a,x)=>a+x.value,0))} a pagar`:'Nada a pagar')}${up.slice(0,6).map(upRow).join('')||'<p class="vx-empty">Tudo em dia.</p>'}</section></div></div></section>`;
}
function chooseCalendarTooltipPosition({cellRect,tooltipWidth,tooltipHeight,viewportWidth,viewportHeight,cursorX,cursorY,gap=12,pad=10}){
  const raw=[
    {side:'right',x:cellRect.right+gap,y:cursorY-tooltipHeight*.18},
    {side:'left',x:cellRect.left-tooltipWidth-gap,y:cursorY-tooltipHeight*.18},
    {side:'bottom',x:cursorX-tooltipWidth*.35,y:cellRect.bottom+gap},
    {side:'top',x:cursorX-tooltipWidth*.35,y:cellRect.top-tooltipHeight-gap}
  ];
  const fits=c=>c.x>=pad&&c.y>=pad&&c.x+tooltipWidth<=viewportWidth-pad&&c.y+tooltipHeight<=viewportHeight-pad;
  const rightSpace=viewportWidth-cellRect.right, leftSpace=cellRect.left, bottomSpace=viewportHeight-cellRect.bottom, topSpace=cellRect.top;
  const preferred=rightSpace>=tooltipWidth+gap+pad?'right':leftSpace>=tooltipWidth+gap+pad?'left':bottomSpace>=tooltipHeight+gap+pad?'bottom':topSpace>=tooltipHeight+gap+pad?'top':null;
  const distance=c=>Math.hypot((c.x+tooltipWidth/2)-cursorX,(c.y+tooltipHeight/2)-cursorY);
  let chosen=preferred?raw.find(c=>c.side===preferred&&fits(c)):null;
  const valid=raw.filter(fits);
  if(!chosen)chosen=valid.sort((a,b)=>distance(a)-distance(b))[0]||raw.sort((a,b)=>distance(a)-distance(b))[0];
  return {...chosen,x:Math.max(pad,Math.min(viewportWidth-tooltipWidth-pad,chosen.x)),y:Math.max(pad,Math.min(viewportHeight-tooltipHeight-pad,chosen.y))};
}
function reportsPage(){
  const month=state.selectedMonth,inc=total('income',month),exp=total('expense',month),res=inc-exp,cat=categoryTotalsForMonth(),sav=inc>0?res/inc*100:0,rows=monthsBack(12,month).map(m=>{const i=total('income',m),e=total('expense',m);return {m,i,e,r:i-e};}),wd=rows.filter(r=>r.i||r.e),S=k=>rows.reduce((a,r)=>a+r[k],0),avg=k=>wd.length?S(k)/wd.length:0;
  const prev=shiftMonth(month,-1),pe=total('expense',prev),d=pe?(exp-pe)/pe*100:null,ct=cat.reduce((a,c)=>a+c[1],0),tx=monthTransactions(month),card=tx.filter(t=>t.type==='expense'&&t.payment==='cartao').reduce((a,t)=>a+Number(t.value||0),0),pend=tx.filter(t=>!txIsSettled(t)&&t.type==='expense').reduce((a,t)=>a+Number(t.value||0),0),mn=monthLabelOf(month,{month:'long'});
  const n0=v=>`<span class="money">${Math.round(v).toLocaleString('pt-BR')}</span>`,cell=(v,c='')=>`<td class="rt ${c}"><span class="x-dk">${money(v)}</span><span class="x-mb">${n0(v)}</span></td>`,sg=v=>v>=0?'x-pos':'x-neg';
  return `<section class="page reports-page">${xhead('Relatórios','O mês e os últimos 12 meses',`<button class="vx-bt is-glass" id="printReport">${icon('download',{size:17})}<span class="x-dk">Imprimir ou salvar PDF</span><span class="x-mb">PDF</span></button>`)}
  ${xk([['Receitas',inc,capitalize(mn),'income'],['Despesas',exp,d===null?capitalize(mn):Math.abs(d)<.05?`Igual a ${monthLabelOf(prev,{month:'long'})}`:`${pct.format(Math.abs(d))}% ${d>0?'acima':'abaixo'} de ${monthLabelOf(prev,{month:'long'})}`,'expense'],['Resultado',res,res>=0?'Fluxo positivo':'Fluxo negativo','report'],['Taxa de poupança',inc?`${pct.format(sav)}%`:'Sem renda',sav>=20?'Acima dos 20% sugeridos':'Meta sugerida: 20%','wallet']])}
  <section class="vx-cd">${xh('Receitas e despesas','Últimos 12 meses','<div class="x-cal-l" style="border:0;padding:0"><span><i class="x-dot" style="background:#3A5BEA"></i>Receitas</span><span><i class="x-dot" style="background:#E8559F"></i>Despesas</span></div>')}<div class="x-canvas" style="height:270px"><canvas id="reportLineChart"></canvas></div></section>
  <div class="x-sq" style="align-items:flex-start"><section class="vx-cd" style="flex:1 1 460px">${xh('Gastos por categoria','Parte de cada uma no total')}<div class="x-c" style="gap:13px">${cat.map(([n,v],i)=>`<div class="x-c" style="gap:6px"><div class="x-r x-sp" style="font-size:.875rem"><span>${escapeHTML(n)}</span><span><b class="x-n">${money(v)}</b> <span class="x-m x-s">${pct.format(ct?v/ct*100:0)}%</span></span></div><span class="vx-br"><b style="width:${v/cat[0][1]*100}%;background:${PALETTE[i%PALETTE.length]}"></b></span></div>`).join('')||'<p class="vx-empty">Nenhuma despesa neste mês.</p>'}</div></section>
  <section class="vx-cd" style="flex:1 1 400px">${xh('Destaques do mês')}${[['Gastos no cartão',money(card)],['Pendências a pagar',money(pend)],['Média de receitas em 12 meses',money(avg('i'))],['Média de despesas em 12 meses',money(avg('e'))],['Maior categoria',cat[0]?escapeHTML(cat[0][0]):'Nenhuma']].map(([l,v],i)=>`<div class="x-tx x-sub ${i?'':'x-first'}"><span class="x-f">${l}</span><b class="x-n">${v}</b></div>`).join('')}</section></div>
  <section class="vx-cd">${xh('Mês a mês','<span class="x-mb">Valores em reais</span>')}<table class="x-tab"><thead><tr><th>Mês</th><th class="rt">Receitas</th><th class="rt">Despesas</th><th class="rt"><span class="x-dk">Resultado</span><span class="x-mb">Sobra</span></th></tr></thead><tbody>${rows.slice().reverse().map((r,i)=>`<tr><th scope="row" ${i?'':'style="font-weight:620"'}><span class="x-dk">${capitalize(monthLabelOf(r.m,{month:'short',year:'numeric'}).replace('.','').replace(' de ',' '))}</span><span class="x-mb">${shortMonth(r.m)}</span></th>${cell(r.i)}${cell(r.e)}${cell(r.r,sg(r.r))}</tr>`).join('')}</tbody><tfoot><tr><td>Total</td>${cell(S('i'))}${cell(S('e'))}${cell(S('r'),sg(S('r')))}</tr></tfoot></table></section></section>`;
}
// ---- Controle de dados ---------------------------------------------------
function duplicateGroups(){
  const map=new Map();
  (state.transactions||[]).forEach(t=>{const k=[t.date,String(t.name||'').trim().toLowerCase(),Number(t.value||0).toFixed(2),t.type,t.account||'',t.cardId||''].join('|');map.set(k,[...(map.get(k)||[]),t]);});
  return [...map.values()].filter(g=>g.length>1);
}
function dataPage(){
  const counts=[['Movimentações',state.transactions.length],['Contas',state.accounts.length],['Cartões',state.cards.length],['Categorias',state.categories.length],['Assinaturas',(state.subscriptions||[]).length],['Metas',(state.goals||[]).length],['Investimentos',(state.investments||[]).length],['Orçamentos',(state.budgets||[]).length]],dups=duplicateGroups(),dn=dups.reduce((a,g)=>a+g.length-1,0),size=new Blob([JSON.stringify(state)]).size,kb=(size/1024).toLocaleString('pt-BR',{maximumFractionDigits:0});
  const a=(i,t,d,b,k='b')=>`<section class="vx-cd x-c" style="gap:14px"><div class="x-r" style="align-items:flex-start;gap:13px"><span class="vx-tl ${k}">${icon(i,{size:20})}</span><div class="x-c x-f" style="gap:3px"><h3>${t}</h3><p class="x-m x-s" style="margin:0">${d}</p></div></div><div class="x-r x-wrap" style="gap:8px;margin-top:auto">${b}</div></section>`;
  return `<section class="page data-page">${xhead('Controle de dados','Backup, planilhas e limpeza','','Seus dados')}<section class="x-kp vx-glass x-counts" style="--w:110px">${counts.map(([l,v])=>`<div><strong>${v}</strong><small>${l}</small></div>`).join('')}</section>
  <div class="x-gd" style="--w:320px">${a('download','Backup completo',`Todos os seus dados em um arquivo. Hoje ele tem ${kb} KB.${size>800*1024?' <b class="x-neg">Está perto do limite de 1 MB.</b>':''}`,'<button class="vx-bt is-primary" id="exportBackup">Baixar backup</button>')}${a('upload','Restaurar backup','Troca os dados atuais pelos do arquivo. Baixe um backup antes.','<label class="vx-bt">Escolher arquivo<input type="file" id="importBackup" accept="application/json,.json" hidden></label>')}${a('report','Importar planilha','Aceita CSV com data, descrição, categoria, tipo, conta, situação e valor.','<label class="vx-bt">Escolher CSV<input type="file" id="importCsv" accept=".csv,text/csv" hidden></label><button class="vx-bt" id="csvTemplate">Baixar modelo</button>','k')}${a('transfer','Exportar movimentações','Planilha que abre no Excel e no Google Planilhas.',`<button class="vx-bt" id="exportCsvSettings">Exportar CSV</button><select class="x-pick" id="exportPeriod" aria-label="Período da exportação"><option value="all">Todo o período</option><option value="month">${capitalize(monthLabelOf(state.selectedMonth))}</option><option value="year">Ano de ${state.selectedMonth.slice(0,4)}</option></select>`,'k')}${a('copy','Registros duplicados',dn?`${xplural(dn,'possível duplicado','possíveis duplicados')}: ${dups.slice(0,3).map(g=>`${escapeHTML(g[0].name)} (${g.length}x)`).join(', ')}${dups.length>3?' e outros':''}.`:'Mesma data, descrição, valor e origem. Nenhum encontrado agora.',dn?'<button class="vx-bt" id="removeDuplicates">Remover duplicados</button>':xch('Tudo certo','k','check'),'v')}${a('alert','Apagar tudo','Remove movimentações, contas, cartões e metas desta conta. Não dá para desfazer.','<button class="vx-bt is-danger" id="wipeData">Apagar meus dados</button>','p')}</div></section>`;
}
function downloadFile(name,content,type){const blob=new Blob([content],{type}),a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=name;document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(a.href),1000);}
function parseCsv(text){
  text=String(text).replace(/^﻿/,'');
  const first=text.split(/\r?\n/)[0]||'',delim=(first.match(/;/g)||[]).length>(first.match(/,/g)||[]).length?';':',';
  const rows=[];let row=[],cell='',q=false;
  for(let i=0;i<text.length;i++){const c=text[i];
    if(q){if(c==='"'){if(text[i+1]==='"'){cell+='"';i++;}else q=false;}else cell+=c;}
    else if(c==='"')q=true;else if(c===delim){row.push(cell);cell='';}else if(c==='\n'||c==='\r'){if(c==='\r'&&text[i+1]==='\n')i++;row.push(cell);rows.push(row);row=[];cell='';}else cell+=c;}
  if(cell||row.length){row.push(cell);rows.push(row);}
  return rows.filter(r=>r.some(c=>String(c).trim()));
}
function parseBRNumber(v){let s=String(v||'').replace(/[R$\s]/g,'').replace(/^'/,'');if(/,\d{1,2}$/.test(s))s=s.replace(/\./g,'').replace(',','.');else s=s.replace(/,/g,'');const n=Number(s);return Number.isFinite(n)?n:NaN;}
function parseAnyDate(v){const s=String(v||'').trim();let m=s.match(/^(\d{4})-(\d{2})-(\d{2})/);if(m)return `${m[1]}-${m[2]}-${m[3]}`;m=s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);if(m){const y=m[3].length===2?'20'+m[3]:m[3];return `${y}-${m[2].padStart(2,'0')}-${m[1].padStart(2,'0')}`;}return null;}
function importTransactionsCsv(text){
  const rows=parseCsv(text);if(rows.length<2)return {added:0,skipped:0,errors:['Arquivo vazio ou sem cabeçalho.']};
  const norm=s=>String(s||'').normalize('NFD').replace(/[̀-ͯ]/g,'').toLowerCase().trim();
  const head=rows[0].map(norm),col=(...names)=>head.findIndex(h=>names.includes(h));
  const iDate=col('data','date'),iName=col('descricao','nome','description','historico'),iCat=col('categoria','category'),iType=col('tipo','type'),iAcc=col('conta','account','banco'),iStatus=col('status','situacao'),iVal=col('valor','value','quantia');
  if(iDate<0||iVal<0||iName<0)return {added:0,skipped:0,errors:['O arquivo precisa ter as colunas Data, Descrição e Valor.']};
  const existing=new Set((state.transactions||[]).map(t=>[t.date,String(t.name).toLowerCase(),Number(t.value).toFixed(2),t.type].join('|')));
  let added=0,skipped=0;const errors=[];const accounts=new Set(state.accounts.map(a=>a.name));
  rows.slice(1).forEach((r,idx)=>{
    const date=parseAnyDate(r[iDate]),raw=parseBRNumber(r[iVal]),name=String(r[iName]||'').replace(/^'/,'').trim().slice(0,120);
    if(!date||!Number.isFinite(raw)||raw===0||!name){if(errors.length<5)errors.push(`Linha ${idx+2}: data, descrição ou valor inválido.`);skipped++;return;}
    const typeRaw=norm(r[iType]);const type=/receita|entrada|income|credito/.test(typeRaw)?'income':/despesa|saida|expense|debito/.test(typeRaw)?'expense':(raw<0?'expense':'income');
    const value=Math.abs(raw),key=[date,name.toLowerCase(),value.toFixed(2),type].join('|');
    if(existing.has(key)){skipped++;return;}existing.add(key);
    const statusRaw=norm(r[iStatus]),settled=!statusRaw||/pag|receb|conclu|ok|sim/.test(statusRaw);
    const account=iAcc>=0&&accounts.has(String(r[iAcc]).trim())?String(r[iAcc]).trim():'';
    const category=String(iCat>=0?r[iCat]:'').replace(/^'/,'').trim().slice(0,60)||getMind().suggestCategory(name,type)?.category||'Sem categoria';
    state.transactions.push({id:newId(),name,type,value,date,category,account,status:settled?(type==='income'?'Recebida':'Paga'):'Pendente',payment:'conta',distributionType:type==='expense'?'fixed':null,imported:true});
    ensureCategory(category,type);
    added++;
  });
  return {added,skipped,errors};
}
function sanitizeBackup(data){
  const src=data?.state&&typeof data.state==='object'?data.state:data;
  if(!src||typeof src!=='object'||Array.isArray(src))throw new Error('Arquivo de backup inválido.');
  const out={};
  Object.keys(emptyState).forEach(k=>{if(!(k in src))return;const base=emptyState[k],v=src[k];if(Array.isArray(base)){if(Array.isArray(v))out[k]=v.filter(x=>x&&typeof x==='object');}else if(base&&typeof base==='object'){if(v&&typeof v==='object'&&!Array.isArray(v))out[k]=v;}else if(typeof v===typeof base)out[k]=v;});
  if(!Array.isArray(out.transactions))throw new Error('O backup não contém movimentações.');
  if(out.profilePhoto&&!safeImage(out.profilePhoto))out.profilePhoto='';
  out.transactions=out.transactions.filter(t=>/^\d{4}-\d{2}-\d{2}/.test(String(t.date||''))&&Number.isFinite(Number(t.value)));
  return out;
}
function bindDataPage(){
  const eb=$('#exportBackup');if(eb)eb.onclick=()=>{downloadFile(`patrimonio360-backup-${new Date().toLocaleDateString('en-CA')}.json`,JSON.stringify({app:'Patrimônio 360',version:STORAGE_KEY,exportedAt:new Date().toISOString(),state},null,2),'application/json');toast('Backup baixado.');};
  const ib=$('#importBackup');if(ib)ib.onchange=async()=>{const file=ib.files?.[0];ib.value='';if(!file)return;if(file.size>5*1024*1024)return toast('Arquivo muito grande (máx. 5 MB).');try{const data=sanitizeBackup(JSON.parse(await file.text()));if(!await askConfirm({title:'Restaurar backup?',text:`O backup tem ${data.transactions.length} movimentações. Todos os dados atuais serão substituídos.`,ok:'Restaurar',danger:true,iconName:'alert'}))return;hydrate({...data,page:'dados'});syncDerived();save();render();toast('Backup restaurado.');}catch(e){toast(e instanceof SyntaxError?'O arquivo não é um JSON válido.':(e.message||'Não foi possível ler o backup.'));}};
  const ic=$('#importCsv');if(ic)ic.onchange=async()=>{const file=ic.files?.[0];ic.value='';if(!file)return;if(file.size>5*1024*1024)return toast('Arquivo muito grande (máx. 5 MB).');const result=importTransactionsCsv(await file.text());if(result.added){syncDerived();save();render();}toast(result.added?`${result.added} movimentações importadas${result.skipped?`, ${result.skipped} ignoradas (duplicadas ou inválidas)`:''}.`:(result.errors[0]||'Nenhuma movimentação nova encontrada.'));};
  const ct=$('#csvTemplate');if(ct)ct.onclick=()=>downloadFile('modelo-importacao-patrimonio360.csv','﻿Data;Descrição;Categoria;Tipo;Conta;Status;Valor\n05/01/2026;Salário;Salário;Receita;;Recebida;3500,00\n10/01/2026;Supermercado;Alimentação;Despesa;;Paga;-450,90\n','text/csv;charset=utf-8');
  const rd=$('#removeDuplicates');if(rd)rd.onclick=async ()=>{const remove=new Set();duplicateGroups().forEach(g=>g.slice(1).forEach(t=>remove.add(t)));if(!await askConfirm({title:'Remover duplicadas?',text:`${remove.size} movimentações duplicadas serão removidas.`,ok:'Remover',danger:true,iconName:'trash'}))return;state.transactions=state.transactions.filter(t=>!remove.has(t));syncDerived();save();render();toast(`${remove.size} duplicados removidos.`);};
  const wd=$('#wipeData');if(wd)wd.onclick=()=>{const typed=prompt('Esta ação apaga TODOS os seus dados financeiros e não pode ser desfeita.\nDigite APAGAR para confirmar:');if(typed!=='APAGAR'){if(typed!=null)toast('Texto incorreto. Nada foi apagado.');return;}state={...structuredClone(emptyState),theme:state.theme,page:'dados'};mind=null;syncDerived();save();render();toast('Todos os dados foram apagados.');};
}
function movements(){
  const tx=monthTransactions(),inc=tx.filter(t=>t.type==='income'),out=tx.filter(t=>t.type!=='income'),sum=l=>l.reduce((a,t)=>a+Number(t.value||0),0),pend=tx.filter(t=>!txIsSettled(t)&&t.type!=='investment'),res=sum(inc)-sum(out),toPay=pend.filter(t=>t.type!=='income').length;
  return `<section class="page">${xhead('Movimentações','Tudo o que entrou e saiu em um só lugar',xnew('newTransaction2','Nova movimentação','Nova').replace('class="vx-bt','class="x-mb vx-bt'))}${xk([['Entradas',sum(inc),xplural(inc.length,'registro','registros'),'income'],['Saídas',sum(out),xplural(out.length,'registro','registros'),'expense'],['Resultado',res,res>=0?'Fluxo positivo':'Fluxo negativo','report'],['Pendentes',sum(pend),pend.length?`${toPay} a pagar${pend.length>toPay?`, ${pend.length-toPay} a receber`:''}`:'Nada pendente','clock']])}${txFilterBar()}<div id="txTable"></div></section>`;
}

function accounts(){
  syncDerived();const list=state.accounts||[],st=list.map(accountMonthStats),inc=st.reduce((a,x)=>a+x.income,0),out=st.reduce((a,x)=>a+x.expense,0),src=list.filter((a,i)=>st[i].income>0);
  return `<section class="page">${xhead('Contas bancárias','O saldo se atualiza a cada lançamento',xnew('newAccount','Nova conta','Nova'),'Contas')}${list.length?xk([['Saldo somado',list.reduce((a,x)=>a+accountCurrentBalance(x),0),xplural(list.length,'conta','contas'),'wallet'],['Entrou no mês',inc,src.length===1?`Só em ${escapeHTML(src[0].name)}`:src.length?`Em ${src.length} contas`:'Nada ainda','income'],['Saiu das contas',out,'Sem contar o cartão','expense']],200)+`<div class="x-gd" style="--w:380px">${list.map((a,i)=>{const m=st[i],net=m.income-m.expense,n=escapeHTML(a.name);return `<section class="vx-cd x-c x-acc x-cd0"><div class="x-acc-top"><div class="vx-glass"><span class="x-f"><strong>${n}</strong><small>${escapeHTML(a.type||'Conta')}${a.bank&&a.bank!==a.name?', '+escapeHTML(a.bank):''}</small></span><button class="vx-bt is-icon edit-account" data-account="${n}" aria-label="Editar ${n}">${icon('edit',{size:18})}</button></div></div><div class="x-acc-b"><div class="x-c"><span class="x-m x-s">Saldo atual</span><b>${money(accountCurrentBalance(a))}</b></div><div class="x-3"><div><small>Entradas</small><b class="x-pos">${money(m.income)}</b></div><div><small>Saídas</small><b>${money(m.expense)}</b></div><div><small>Saldo do mês</small><b class="${net>=0?'x-pos':'x-neg'}">${money(net)}</b></div></div><button class="vx-bt account-movements" data-account="${n}">Ver movimentações</button></div></section>`;}).join('')}</div><section class="vx-cd">${xh('Saldo das contas','Fim de cada mês')}<div class="x-canvas"><canvas id="accountsLine"></canvas></div></section>`:xempty('bank','Nenhuma conta ainda','Cadastre a conta que você usa no dia a dia. O saldo passa a se atualizar sozinho a cada lançamento.')}</section>`;
}

function easterDate(y){const a=y%19,b=Math.floor(y/100),c=y%100,d=Math.floor(b/4),e=b%4,f=Math.floor((b+8)/25),g=Math.floor((b-f+1)/3),h=(19*a+b-d-g+15)%30,i=Math.floor(c/4),k=c%4,l=(32+2*e+2*i-h-k)%7,m=Math.floor((a+11*h+22*l)/451),mo=Math.floor((h+l-7*m+114)/31),day=(h+l-7*m+114)%31+1;return new Date(y,mo-1,day,12)}
function isBrazilHoliday(dt){const y=dt.getFullYear(),md=`${String(dt.getMonth()+1).padStart(2,'0')}-${String(dt.getDate()).padStart(2,'0')}`,fixed=['01-01','04-21','05-01','09-07','10-12','11-02','11-15','11-20','12-25'];if(fixed.includes(md))return true;const easter=easterDate(y),diff=Math.round((dt-easter)/86400000);return [-48,-47,-2,60].includes(diff)}
function businessDaysBetween(a,b){let d=new Date(a+'T12:00:00'),e=new Date(b+'T12:00:00'),n=0;if(isNaN(d)||isNaN(e)||d>e)return 0;while(d<=e){const w=d.getDay();if(w!==0&&w!==6&&!isBrazilHoliday(d))n++;d.setDate(d.getDate()+1)}return n}
function investmentCurrent(i){if((i.class||'').toLowerCase().includes('renda fixa')&&String(i.indexer||'').toUpperCase()==='CDI'){const days=businessDaysBetween(i.date||new Date().toLocaleDateString('en-CA'),new Date().toLocaleDateString('en-CA')),cdi=Number(state.preferences?.cdiAnnual||14.15)/100,rate=Number(i.rate||100)/100,daily=Math.pow(1+cdi,1/252)-1;return Number(i.invested||0)*Math.pow(1+daily*rate,days)}return Number(i.current||i.invested||0)}
// ===================== Investimentos: resumo da carteira =====================
const invOpen=new Set();let invPeriod=12,invTypeFilter='',invAllocBy='type';
const bdCache=new Map();
function invCtx(){return {today:new Date().toLocaleDateString('en-CA'),cdi:Number(state.preferences?.cdiAnnual||14.15)/100,ipca:Number(state.preferences?.ipcaAnnual||4.5)/100,businessDays:(a,b)=>{const k=a+'|'+b;if(!bdCache.has(k)){if(bdCache.size>5000)bdCache.clear();bdCache.set(k,businessDaysBetween(a,b));}return bdCache.get(k);}};}
function refreshInvestmentValues(){const c=invCtx();(state.investments||[]).forEach(i=>deriveAsset(i,c));}
const qtyFmt=new Intl.NumberFormat('pt-BR',{maximumFractionDigits:8});
const TYPE_ICONS={'Ações':'income','FIIs':'home','ETFs':'invest','BDRs':'wallet','Stocks':'plane','Criptomoedas':'sparkles','Renda Fixa':'shield','Tesouro Direto':'bank','Fundos':'budget','Outros':'tag'};
function trendPill(v){const c=v>0.00005?'up':v<-0.00005?'down':'flat';return `<span class="inv-pill ${c}">${c==='up'?'▲ ':c==='down'?'▼ ':''}${pct.format(Math.abs(v*100))}%</span>`;}
function invRateLabel(a){const idx=String(a.indexer||'').toUpperCase(),r=pct.format(Number(a.rate||0));return idx==='CDI'?`${r}% do CDI`:idx==='IPCA'?`IPCA + ${r}%`:idx==='PREFIXADO'?`${r}% a.a.`:'Sem correção';}
const invDate=d=>d?new Date(String(d).slice(0,10)+'T12:00:00').toLocaleDateString('pt-BR'):'—';
const invFind=id=>(state.investments||[]).find(x=>String(x.id)===String(id));

function investments(){
  const ctx=invCtx(),list=state.investments||[],ideal=state.preferences?.idealAllocation||{};
  const head=xhead('Investimentos','Quanto você tem, quanto rendeu e onde está',`<button class="vx-bt is-glass" id="invProceedsBtn"><span class="x-dk">${icon('download',{size:18})}</span>Proventos</button><button class="vx-bt is-glass" id="invIdealBtn"><span class="x-dk">${icon('target',{size:18})}</span>% ideal</button><button class="vx-bt is-primary inv-new">${icon('plus',{size:18})}<span class="x-dk">Adicionar lançamento</span><span class="x-mb">Lançamento</span></button>`);
  if(!list.length)return `<section class="page invest-page">${head}${xempty('invest','Comece sua carteira','Registre compras de ações, FIIs, ETFs, cripto, renda fixa ou Tesouro. O sistema calcula preço médio, lucro e proventos.',`<button class="vx-bt is-primary inv-new">${icon('plus',{size:18})}Adicionar primeiro lançamento</button>`)}</section>`;
  const o=portfolioOverview(list,ctx),col=invColors(),groups=groupsByType(list,ctx,ideal).filter(g=>g.items.length),items=groups.flatMap(g=>g.items.map(x=>({...x,type:g.type}))).sort((x,y)=>(y.s.open-x.s.open)||y.s.value-x.s.value),tot=o.value||0,types=groups.map(g=>g.type);
  const hl=(t,a,b,ic,k)=>`<section class="vx-cd x-hl"><span class="vx-tl ${k}">${icon(ic,{size:19})}</span><div class="x-c"><small>${t}</small><b>${a}</b><small>${b}</small></div></section>`,sg=v=>`${v>0?'+':v<0?'−':''}${pct.format(Math.abs(v*100))}%`;
  const rate=x=>FIXED_TYPES.includes(x.type)?invRateLabel(x.a):`${qtyFmt.format(x.s.qty)} a ${money(x.s.avg)}`;
  const menu=x=>{const id=x.a.id,n=escapeHTML(x.a.asset),fx=FIXED_TYPES.includes(x.type),lock=fx&&['CDI','IPCA','PREFIXADO'].includes(String(x.a.indexer||'').toUpperCase());return `<details class="x-menu"><summary aria-label="Opções de ${n}">${icon('more',{size:18})}</summary><div><button class="inv-entries" data-id="${id}">${icon('report',{size:17})}Ver lançamentos</button><button class="inv-add-entry" data-id="${id}">${icon('plus',{size:17})}Novo lançamento</button>${lock?'':`<button class="inv-price" data-id="${id}">${icon('edit',{size:17})}${fx?'Atualizar saldo':'Atualizar cotação'}</button>`}<button class="inv-proceed" data-id="${id}">${icon('download',{size:17})}Registrar provento</button>${fx?'':`<label><input type="checkbox" class="inv-buy" data-id="${id}" ${x.a.buyFlag?'checked':''}>Marcar para comprar</label>`}<button class="inv-del is-neg" data-id="${id}">${icon('trash',{size:17})}Excluir ativo</button></div></details>`;};
  const pill=x=>x.s.cost?trendPill(x.s.profitability):'';
  const table=`<table class="x-tab x-dk"><thead><tr><th>Ativo</th><th>Taxa ou preço médio</th><th class="rt">Aplicado</th><th class="rt">Valor hoje</th><th class="rt">Resultado</th><th class="rt">Na carteira</th><th><span class="sr-only">Opções</span></th></tr></thead><tbody>${items.map(x=>`<tr class="${x.s.open?'':'is-off'}"><th scope="row"><span class="x-r" style="gap:12px"><i class="x-bar" style="background:${col[x.type]}"></i><span class="x-c"><b>${escapeHTML(x.a.asset)}</b><small>${x.s.open?escapeHTML(x.type):'Posição encerrada'}</small></span></span></th><td>${rate(x)}</td><td class="rt">${money(x.s.cost)}</td><td class="rt"><b>${money(x.s.value)}</b></td><td class="rt">${pill(x)}</td><td class="rt">${pct.format(tot?x.s.value/tot*100:0)}%</td><td class="rt" style="width:44px">${menu(x)}</td></tr>`).join('')}</tbody><tfoot><tr><td>Total</td><td></td><td class="rt">${money(o.cost)}</td><td class="rt">${money(tot)}</td><td class="rt">${o.cost?trendPill(o.variation):''}</td><td class="rt">100%</td><td></td></tr></tfoot></table>`;
  const rows=`<div class="x-mb x-block">${items.map((x,i)=>`<div class="x-tx x-sub ${i?'':'x-first'} ${x.s.open?'':'is-off'}"><i class="x-bar" style="height:40px;background:${col[x.type]}"></i><span class="vx-nm"><strong>${escapeHTML(x.a.asset)}</strong><small>${x.s.open?rate(x):'Posição encerrada'}</small></span><span class="x-c" style="align-items:flex-end;gap:3px"><b class="x-n">${money(x.s.value)}</b>${pill(x)}</span>${menu(x)}</div>`).join('')}</div>`;
  const op=(v,l,c)=>`<option value="${escapeHTML(v)}" ${String(c)===String(v)?'selected':''}>${escapeHTML(l)}</option>`;
  return `<section class="page invest-page">${head}
  <section class="vx-glass x-hero is-inv"><div class="x-c x-hero-m"><span>Patrimônio investido</span><div class="x-r x-wrap" style="gap:6px 12px"><b class="x-huge">${money(tot)}</b>${o.cost?trendPill(o.variation):''}</div><span class="x-s">Você aplicou ${money(o.cost)}</span></div><div class="x-hero-n"><div><small>Lucro total</small><b class="${o.profit<0?'x-neg':''}">${money(o.profit)}</b><em class="x-dk">Valorização e proventos</em></div><div><small>Proventos<span class="x-dk"> em 12 meses</span><span class="x-mb">, 12 meses</span></small><b>${money(o.proceeds12)}</b><em class="x-dk">Média de ${money(o.proceedsAvg)} por mês</em></div></div></section>
  <div class="x-sq"><section class="vx-cd" style="flex:999 1 540px">${xh('Evolução do patrimônio','Fim de cada mês',`<div class="x-r"><select id="invPeriod" class="x-pick" aria-label="Período">${[[12,'12 meses'],[24,'2 anos'],[60,'5 anos'],[0,'Desde o início']].map(([v,l])=>op(v,l,invPeriod)).join('')}</select>${types.length>1?`<select id="invType" class="x-pick x-dk" aria-label="Tipo de ativo">${op('','Todos os tipos',invTypeFilter)}${types.map(t=>op(t,t,invTypeFilter)).join('')}</select>`:''}</div>`)}<div class="x-canvas" style="height:270px"><canvas id="invEvolution"></canvas></div><div class="x-cal-l" style="border:0;padding-top:10px"><span><i class="x-dot" style="background:#3A5BEA"></i>Aplicado</span><span><i class="x-dot" style="background:#0FA3B8"></i>Ganho</span><span><i class="x-dot" style="background:#E8559F"></i>Perda</span></div></section>
  <section class="vx-cd" style="flex:1 1 290px">${xh('Como está dividido','',`<select id="invAllocBy" class="x-pick" aria-label="Dividir por">${op('type','Por tipo',invAllocBy)}${op('asset','Por ativo',invAllocBy)}</select>`)}<div class="x-donut"><canvas id="invAlloc"></canvas></div><div id="invAllocLegend" style="margin-top:14px"></div></section></div>
  <div class="x-gd x-hls" style="--w:220px">${hl('Melhor posição',o.best?escapeHTML(o.best.a.asset):'Sem dados',o.best?sg(o.best.s.profitability):'','income','k')}${hl('Pior posição',o.worst?escapeHTML(o.worst.a.asset):'Sem dados',o.worst?sg(o.worst.s.profitability):'','expense','p')}${hl('No lucro',`${o.inProfit} de ${o.openCount}`,'ativos','check','b')}${hl('Para comprar',xplural(o.opportunities.length,'ativo','ativos'),'abaixo do preço médio','target','v')}</div>
  <section class="vx-cd">${xh('Meus ativos','','<span class="x-m x-s x-dk">Preço médio e lucro calculados sozinhos</span>')}${table}${rows}</section></section>`;
}
function invGroup(g){
  const fixed=FIXED_TYPES.includes(g.type),color=TYPE_COLORS[g.type]||'#94a3b8';
  const items=g.items.slice().sort((x,y)=>(y.s.open-x.s.open)||y.s.value-x.s.value);
  const acts=x=>`<div class="inv-row-actions"><button class="icon-btn inv-entries" data-id="${x.a.id}" title="Lançamentos" aria-label="Lançamentos de ${escapeHTML(x.a.asset)}">${icon('report',{size:16})}</button><button class="icon-btn inv-add-entry" data-id="${x.a.id}" title="Novo lançamento" aria-label="Novo lançamento de ${escapeHTML(x.a.asset)}">${icon('plus',{size:16})}</button>${!fixed||!['CDI','IPCA','PREFIXADO'].includes(String(x.a.indexer||'').toUpperCase())?`<button class="icon-btn inv-price" data-id="${x.a.id}" title="${fixed?'Atualizar saldo':'Atualizar cotação'}" aria-label="${fixed?'Atualizar saldo':'Atualizar cotação'} de ${escapeHTML(x.a.asset)}">${icon('edit',{size:16})}</button>`:''}<button class="icon-btn inv-proceed" data-id="${x.a.id}" title="Registrar provento" aria-label="Registrar provento de ${escapeHTML(x.a.asset)}">${icon('download',{size:16})}</button><button class="icon-btn inv-del" data-id="${x.a.id}" title="Excluir ativo" aria-label="Excluir ${escapeHTML(x.a.asset)}">${icon('trash',{size:16})}</button></div>`;
  const total=(state.investments||[]).reduce((t,a)=>t+Number(a.current||0),0);
  const share=x=>total?pct.format(x.s.value/total*100)+'%':'0%';
  const name=x=>`<td class="inv-asset"><strong>${escapeHTML(x.a.asset)}</strong><small class="table-subline">${x.s.open?escapeHTML(x.a.institution||''):'Posição encerrada'}</small></td>`;
  const table=!items.length?'<p class="inv-group-empty">Nenhum ativo deste tipo ainda.</p>':fixed
    ?`<div class="table-wrap"><table class="data-table inv-table"><thead><tr><th>Ativo</th><th>Taxa</th><th>Aplicado</th><th>Saldo</th><th>Rentab.</th><th>Vencimento</th><th>Liquidez</th><th>% carteira</th><th><span class="sr-only">Ações</span></th></tr></thead><tbody>${items.map(x=>`<tr class="${x.s.open?'':'is-closed'}">${name(x)}<td>${invRateLabel(x.a)}</td><td>${money(x.s.cost)}</td><td>${money(x.s.value)}</td><td>${x.s.cost?trendPill(x.s.profitability):'—'}</td><td>${invDate(x.a.dueDate)}</td><td>${x.a.dailyLiquidity?'Diária':'No vencimento'}</td><td>${share(x)}</td><td>${acts(x)}</td></tr>`).join('')}</tbody></table></div>`
    :`<div class="table-wrap"><table class="data-table inv-table"><thead><tr><th>Ativo</th><th>Quant.</th><th>Preço médio</th><th>Preço atual</th><th>Variação</th><th>Rentab.</th><th>Saldo</th><th>% carteira</th><th>Comprar</th><th><span class="sr-only">Ações</span></th></tr></thead><tbody>${items.map(x=>`<tr class="${x.s.open?'':'is-closed'}">${name(x)}<td>${qtyFmt.format(x.s.qty)}</td><td>${money(x.s.avg)}</td><td>${money(x.s.price)}</td><td>${x.s.cost?trendPill(x.s.variation):'—'}</td><td>${x.s.cost?trendPill(x.s.profitability):'—'}</td><td>${money(x.s.value)}</td><td>${share(x)}</td><td><label class="inv-switch" title="Marcar para comprar"><input type="checkbox" class="inv-buy" data-id="${x.a.id}" ${x.a.buyFlag?'checked':''} aria-label="Marcar ${escapeHTML(x.a.asset)} para comprar"><span></span></label></td><td>${acts(x)}</td></tr>`).join('')}</tbody></table></div>`;
  return `<details class="card inv-group" data-type="${escapeHTML(g.type)}" ${invOpen.has(g.type)?'open':''}><summary><span class="inv-type-badge" style="--c:${color}">${icon(TYPE_ICONS[g.type]||'tag',{size:18})}</span><span class="inv-group-name">${escapeHTML(g.type)}</span><dl class="inv-group-stats"><div><dt>Ativos</dt><dd>${g.count}</dd></div><div><dt>Valor total</dt><dd>${money(g.value)}</dd></div><div><dt>Variação</dt><dd>${g.cost?trendPill(g.variation):'—'}</dd></div><div><dt>Rentabilidade</dt><dd>${g.cost?trendPill(g.profitability):'—'}</dd></div><div><dt>% na carteira</dt><dd><button type="button" class="inv-ideal-chip" title="Definir % ideal">${pct.format(g.share*100)}%<em> / ${pct.format(g.ideal*100)}%</em></button></dd></div></dl><span class="inv-chev">${icon('chevronDown',{size:18})}</span></summary><div class="inv-group-body">${table}<div class="inv-group-actions"><button class="primary-btn compact inv-new" data-type="${escapeHTML(g.type)}">${icon('plus',{size:16})} Adicionar lançamento</button></div></div></details>`;
}
function drawInvestmentCharts(){
  const evo=$('#invEvolution'),list=state.investments||[];if(!evo&&!$('#invAlloc'))return;
  const ctx=invCtx();
  if(evo){
    const rows=monthlySeries(list,ctx,{months:invPeriod||null,type:invTypeFilter||null}),blue=[],green=[],red=[];
    rows.forEach(r=>{if(r.gain>=0){blue.push(r.cost);green.push(r.gain);red.push(0);}else{blue.push(Math.max(0,r.value));green.push(0);red.push(-r.gain);}});
    barChart(evo,{labels:rows.map(r=>shortMonth(r.month)+(rows.length>12?'/'+r.month.slice(2,4):'')),series:[{name:'Aplicado',color:'#3A5BEA',values:blue},{name:'Ganho',color:'#0FA3B8',values:green},{name:'Perda',color:'#E8559F',values:red}],stacked:true,empty:'Sem lançamentos no período',
      tipExtra:i=>{const r=rows[i];return `<span>Patrimônio: ${fmt.format(r.value)}</span><span><i style="background:#3A5BEA"></i>Aplicado: ${fmt.format(r.cost)}</span><span><i style="background:${r.gain>=0?'#0FA3B8':'#E8559F'}"></i>${r.gain>=0?'Ganho':'Perda'}: ${fmt.format(r.gain)}</span>${r.proceeds?`<span>Proventos no mês: ${fmt.format(r.proceeds)}</span>`:''}`;}});
  }
  const al=$('#invAlloc');
  if(al){
    let items;
    if(invAllocBy==='asset')items=list.map((a,i)=>({label:a.asset,value:Number(a.current||0),color:PALETTE[i%PALETTE.length]})).filter(x=>x.value>0).sort((x,y)=>y.value-x.value);
    else{const m={};list.forEach(a=>{m[a.type]=(m[a.type]||0)+Number(a.current||0);});items=Object.entries(m).filter(([,v])=>v>0).sort((x,y)=>y[1]-x[1]).map(([label,value])=>({label,value,color:invColors()[label]}));}
    if(invAllocBy==='asset'&&items.length>8){const rest=items.slice(7).reduce((t,x)=>t+x.value,0);items=items.slice(0,7).concat([{label:'Outros ativos',value:rest,color:'#94a3b8'}]);}
    const total=items.reduce((t,x)=>t+x.value,0);
    donutChart(al,{items,center:String(list.filter(a=>Number(a.current||0)>0).length),centerLabel:'Ativos',empty:'Sem ativos com saldo'});
    const lg=$('#invAllocLegend');if(lg)lg.innerHTML=items.map(x=>`<div class="x-leg"><i style="background:${safeCss(x.color)}"></i><span>${escapeHTML(x.label)}</span><em>${money(x.value)}</em><b class="x-n">${pct.format(total?x.value/total*100:0)}%</b></div>`).join('')||'<p class="muted">Sem ativos com saldo.</p>';
  }
  if($('#invSpark12')){const o=portfolioOverview(list,ctx);sparkline($('#invSpark12'),{values:o.spark12,color:o.ret12>=0?'#22c08a':'#ef5b6b'});sparkline($('#invSparkTotal'),{values:o.sparkTotal,color:o.retTotal>=0?'#22c08a':'#ef5b6b'});}
}

// ---------- Lançamento de compra / venda ----------
function openInvestmentModal({assetId=null,type=null,kind='buy'}={}){
  const a=assetId?invFind(assetId):null,today=new Date().toLocaleDateString('en-CA'),ctx=invCtx();
  const t0=a?.type||type||'Ações';
  const w=modal(`<div class="modal inv-modal" role="dialog" aria-modal="true" aria-labelledby="invFormTitle"><div class="modal-head"><div><h3 id="invFormTitle">Novo lançamento</h3><p class="muted">${a?escapeHTML(a.asset):'Compra, venda ou aplicação'}</p></div><button class="icon-btn modal-x" type="button" aria-label="Fechar">${icon('close',{size:18})}</button></div>
  <form id="invForm" novalidate><div class="modal-body">
    <div class="inv-op" role="radiogroup" aria-label="Operação"><label><input type="radio" name="kind" value="buy" ${kind!=='sell'?'checked':''}><span>Compra / aplicação</span></label><label><input type="radio" name="kind" value="sell" ${kind==='sell'?'checked':''}><span>Venda / resgate</span></label></div>
    <div class="form-grid">
      <div class="field"><label for="invType0">Tipo de ativo</label><select id="invType0" name="type" ${a?'disabled':''}>${ASSET_TYPES.map(t=>`<option ${t===t0?'selected':''}>${t}</option>`).join('')}</select></div>
      <div class="field"><label for="invAsset0">Ativo</label><input id="invAsset0" name="asset" list="invAssetList" required maxlength="60" autocomplete="off" value="${a?escapeHTML(a.asset):''}" ${a?'readonly':''} placeholder="Ex.: PETR4, MXRF11, CDB Banco X"><datalist id="invAssetList"></datalist></div>
      <div class="field"><label for="invDate0">Data</label><input id="invDate0" name="date" type="date" max="${today}" value="${today}" required></div>
      <div class="field"><label for="invInst0">Instituição / corretora</label><input id="invInst0" name="institution" maxlength="40" value="${escapeHTML(a?.institution||'')}" placeholder="Opcional"></div>
      <div class="field var-only"><label for="invQty0">Quantidade</label><input id="invQty0" name="qty" type="number" min="0" step="any" inputmode="decimal"></div>
      <div class="field var-only"><label for="invPrice0">Preço unitário</label><input id="invPrice0" name="price" type="number" min="0" step="any" inputmode="decimal"></div>
      <div class="field var-only"><label for="invCosts0">Outros custos</label><input id="invCosts0" name="costs" type="number" min="0" step="0.01" value="0" inputmode="decimal"></div>
      <div class="field fixed-only"><label for="invValue0">Valor</label><input id="invValue0" name="value" type="number" min="0" step="0.01" inputmode="decimal"></div>
      <div class="field fixed-only fixed-new"><label for="invIdx0">Indexador</label><select id="invIdx0" name="indexer"><option value="CDI">CDI</option><option value="IPCA">IPCA +</option><option value="PREFIXADO">Prefixado</option><option value="">Sem correção automática</option></select></div>
      <div class="field fixed-only fixed-new"><label for="invRate0" id="invRateLabel">Taxa (% do CDI)</label><input id="invRate0" name="rate" type="number" step="0.01" value="100" inputmode="decimal"></div>
      <div class="field fixed-only fixed-new"><label for="invDue0">Vencimento</label><input id="invDue0" name="dueDate" type="date"></div>
      <div class="field fixed-only fixed-new"><label for="invLiq0">Liquidez</label><select id="invLiq0" name="dailyLiquidity"><option value="true">Diária</option><option value="false">No vencimento</option></select></div>
      <div class="field full inv-total"><span>Total do lançamento</span><strong id="invTotal">${fmt.format(0)}</strong><small id="invHint"></small></div>
      <div class="field full"><label class="inv-check"><input type="checkbox" name="link" checked> <span id="invLinkLabel">Registrar também como despesa em “Investimentos” no orçamento</span></label></div>
      <div class="field inv-link-only"><label for="invAcc0">Conta</label><select id="invAcc0" name="account"><option value="">Sem conta</option>${state.accounts.map(x=>`<option value="${escapeHTML(x.name)}">${escapeHTML(x.name)}</option>`).join('')}</select></div>
      <div class="field inv-link-only"><label for="invSt0">Status</label><select id="invSt0" name="status"><option>Paga</option><option>Pendente</option></select></div>
    </div></div>
    <div class="modal-actions"><button type="button" class="secondary-btn modal-x">Cancelar</button><button class="primary-btn" type="submit">Salvar lançamento</button></div></form></div>`);
  const form=$('#invForm',w),el=n=>form.elements[n];
  const curType=()=>a?a.type:el('type').value,isFix=()=>FIXED_TYPES.includes(curType());
  const match=()=>a||(state.investments||[]).find(x=>x.type===curType()&&x.asset.toLowerCase()===String(el('asset').value).trim().toLowerCase());
  const update=()=>{
    const fixed=isFix(),m=match(),k=form.querySelector('[name=kind]:checked').value;
    $$('.var-only',form).forEach(x=>x.hidden=fixed);$$('.fixed-only',form).forEach(x=>x.hidden=!fixed);$$('.fixed-new',form).forEach(x=>x.hidden=!fixed||!!m);
    $('#invAssetList',w).innerHTML=(state.investments||[]).filter(x=>x.type===curType()).map(x=>`<option value="${escapeHTML(x.asset)}"></option>`).join('');
    const idx=el('indexer').value;$('#invRateLabel',w).textContent=idx==='CDI'?'Taxa (% do CDI)':idx==='IPCA'?'Taxa acima do IPCA (% a.a.)':idx==='PREFIXADO'?'Taxa (% a.a.)':'Taxa (opcional)';
    const q=Number(el('qty').value||0),p=Number(el('price').value||0),c=Number(el('costs').value||0);
    const total=fixed?Number(el('value').value||0):q*p+(k==='buy'?c:-c);
    $('#invTotal',w).textContent=fmt.format(Math.max(0,total));
    let hint='';if(m){const pos=positionAt(m,el('date').value||today,ctx);hint=fixed?`Saldo nesta data: ${fmt.format(pos.value)}`:`Você tem ${qtyFmt.format(pos.qty)} · preço médio ${fmt.format(pos.avg)}`;}else if(String(el('asset').value).trim())hint='Ativo novo: será criado na carteira.';
    $('#invHint',w).textContent=hint;
    $('#invLinkLabel',w).textContent=k==='buy'?'Registrar também como despesa em “Investimentos” no orçamento':'Registrar também a entrada do resgate nas movimentações';
    $$('.inv-link-only',form).forEach(x=>x.hidden=!el('link').checked);
  };
  form.addEventListener('input',update);form.addEventListener('change',e=>{if(e.target.name==='asset'||e.target.name==='type'){const m=match();if(m&&!isFix()&&!el('price').value)el('price').value=Number(m.price||0)||'';if(m&&!el('institution').value)el('institution').value=m.institution||'';}update();});
  if(a&&!isFix()&&a.price)el('price').value=Number(a.price);
  update();setTimeout(()=>(a?(isFix()?el('value'):el('qty')):el('asset')).focus(),50);
  form.onsubmit=e=>{
    e.preventDefault();const f=new FormData(form),type=curType(),name=String(f.get('asset')||'').trim().replace(/\s+/g,' '),date=String(f.get('date')||''),k=f.get('kind'),fixed=FIXED_TYPES.includes(type);
    if(!name)return toast('Informe o ativo.');if(/[<>]/.test(name))return toast('O nome do ativo não pode conter < ou >.');
    if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||date>today)return toast('Informe uma data válida (não pode ser no futuro).');
    let asset=match(),qty,price,costs=0;
    if(fixed){qty=1;price=Number(f.get('value')||0);if(!(price>0))return toast('Informe o valor.');}
    else{qty=Number(f.get('qty')||0);price=Number(f.get('price')||0);costs=Number(f.get('costs')||0);if(!(qty>0))return toast('Informe a quantidade.');if(!(price>0))return toast('Informe o preço unitário.');if(costs<0)return toast('Os custos não podem ser negativos.');}
    if(k==='sell'){if(!asset)return toast('Não há posição deste ativo para vender.');const pos=positionAt(asset,date,ctx);if(fixed?price>pos.value+0.01:qty>pos.qty+1e-9)return toast(fixed?`O resgate passa do saldo nesta data (${fmt.format(pos.value)}).`:`Você tem ${qtyFmt.format(pos.qty)} deste ativo nesta data.`);}
    if(!asset){asset={id:newId(),asset:name,type,class:type,institution:'',entries:[],priceHistory:[],proceedsList:[],buyFlag:false};if(fixed){asset.indexer=f.get('indexer')||'';asset.rate=Number(f.get('rate')||0);asset.dueDate=f.get('dueDate')||'';asset.dailyLiquidity=f.get('dailyLiquidity')==='true';}state.investments.unshift(asset);}
    const inst=String(f.get('institution')||'').trim().slice(0,40);if(inst)asset.institution=inst;
    const entry={id:newId(),date,kind:k,qty,price,costs};asset.entries.push(entry);
    if(!fixed&&(!asset.priceUpdatedAt||date>=asset.priceUpdatedAt)){asset.price=price;asset.priceUpdatedAt=date;}
    if(f.get('link')){const total=fixed?price:qty*price+(k==='buy'?costs:-costs);state.transactions.unshift({id:newId(),investmentId:asset.id,entryId:entry.id,name:`${k==='buy'?'Aporte':'Resgate'} - ${asset.asset}`,type:k==='buy'?'expense':'income',value:Math.round(total*100)/100,date,category:'Investimentos',account:f.get('account')||'',status:f.get('status')||'Paga',payment:'conta',...(k==='buy'?{allocationType:'investment',distributionType:'investment'}:{})});}
    invOpen.add(type);syncDerived();save();closeModal(w);render();toast(k==='buy'?'Compra registrada na carteira.':'Venda registrada na carteira.');
  };
}
// ---------- Cotação / saldo atual ----------
function openPriceModal(id){
  const a=invFind(id);if(!a)return;const fixed=FIXED_TYPES.includes(a.type),today=new Date().toLocaleDateString('en-CA'),s=assetSummary(a,invCtx());
  const w=modal(`<div class="modal inv-modal inv-small" role="dialog" aria-modal="true" aria-labelledby="invPriceTitle"><div class="modal-head"><div><span class="section-kicker">${escapeHTML(a.type)}</span><h3 id="invPriceTitle">${fixed?'Atualizar saldo':'Atualizar cotação'} · ${escapeHTML(a.asset)}</h3></div><button class="icon-btn modal-x" type="button" aria-label="Fechar">${icon('close',{size:18})}</button></div><form id="invPriceForm" novalidate><div class="modal-body"><div class="field"><label for="invPriceIn">${fixed?'Saldo atual (R$)':'Preço atual por unidade (R$)'}</label><input id="invPriceIn" name="v" type="number" min="0" step="any" required value="${fixed?s.value.toFixed(2):Number(s.price||0)}" inputmode="decimal"></div><p class="muted inv-note">${fixed?'Use o saldo que aparece no app do banco. Ele vira o valor atual deste título.':`Preço médio: ${fmt.format(s.avg)} · você tem ${qtyFmt.format(s.qty)}. A cotação fica salva no histórico para o gráfico de evolução.`}</p></div><div class="modal-actions"><button type="button" class="secondary-btn modal-x">Cancelar</button><button class="primary-btn" type="submit">Salvar</button></div></form></div>`);
  setTimeout(()=>$('#invPriceIn',w)?.select(),50);
  $('#invPriceForm',w).onsubmit=e=>{e.preventDefault();const v=Number($('#invPriceIn',w).value);if(!(v>=0)||!isFinite(v))return toast('Informe um valor válido.');
    if(fixed)a.manualCurrent=v;else{a.price=v;a.priceUpdatedAt=today;a.priceHistory=(a.priceHistory||[]).filter(h=>String(h.date)!==today).concat([{date:today,price:v}]).slice(-400);}
    syncDerived();save();closeModal(w);render();toast(fixed?'Saldo atualizado.':'Cotação atualizada.');};
}
// ---------- Proventos ----------
function openProceedModal(id=null){
  const today=new Date().toLocaleDateString('en-CA'),list=state.investments||[];if(!list.length)return toast('Cadastre um ativo primeiro.');
  const w=modal(`<div class="modal inv-modal inv-small" role="dialog" aria-modal="true" aria-labelledby="invProvTitle"><div class="modal-head"><div><span class="section-kicker">PROVENTOS</span><h3 id="invProvTitle">Registrar provento</h3></div><button class="icon-btn modal-x" type="button" aria-label="Fechar">${icon('close',{size:18})}</button></div><form id="invProvForm" novalidate><div class="modal-body"><div class="form-grid">
    <div class="field full"><label for="invProvAsset">Ativo</label><select id="invProvAsset" name="asset">${list.map(a=>`<option value="${escapeHTML(a.id)}" ${String(a.id)===String(id)?'selected':''}>${escapeHTML(a.asset)} · ${a.type}</option>`).join('')}</select></div>
    <div class="field"><label for="invProvKind">Tipo</label><select id="invProvKind" name="kind">${PROCEED_KINDS.map(k=>`<option>${k}</option>`).join('')}</select></div>
    <div class="field"><label for="invProvDate">Data de pagamento</label><input id="invProvDate" name="date" type="date" max="${today}" value="${today}" required></div>
    <div class="field full"><label for="invProvValue">Valor recebido (R$)</label><input id="invProvValue" name="value" type="number" min="0" step="0.01" required inputmode="decimal"></div>
    <div class="field full"><label class="inv-check"><input type="checkbox" name="link" checked> Registrar também como receita nas movimentações</label></div>
    <div class="field full inv-link-only"><label for="invProvAcc">Conta</label><select id="invProvAcc" name="account"><option value="">Sem conta</option>${state.accounts.map(x=>`<option value="${escapeHTML(x.name)}">${escapeHTML(x.name)}</option>`).join('')}</select></div>
  </div></div><div class="modal-actions"><button type="button" class="secondary-btn modal-x">Cancelar</button><button class="primary-btn" type="submit">Salvar provento</button></div></form></div>`);
  const form=$('#invProvForm',w);const sync=()=>$$('.inv-link-only',form).forEach(x=>x.hidden=!form.elements.link.checked);form.addEventListener('change',sync);sync();
  setTimeout(()=>$('#invProvValue',w)?.focus(),50);
  form.onsubmit=e=>{e.preventDefault();const f=new FormData(form),a=invFind(f.get('asset')),v=Number(f.get('value')||0),date=String(f.get('date')||''),kind=PROCEED_KINDS.includes(f.get('kind'))?f.get('kind'):'Outro';
    if(!a)return toast('Escolha o ativo.');if(!(v>0))return toast('Informe o valor recebido.');if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||date>today)return toast('Informe uma data válida.');
    const p={id:newId(),date,value:Math.round(v*100)/100,kind};a.proceedsList=(a.proceedsList||[]).concat([p]);
    if(f.get('link'))state.transactions.unshift({id:newId(),investmentId:a.id,proceedId:p.id,name:`${kind} - ${a.asset}`,type:'income',value:p.value,date,category:'Rendimentos',account:f.get('account')||'',status:'Recebida',payment:'conta'});
    syncDerived();save();closeModal(w);render();toast('Provento registrado.');};
}
function openProceedsHistory(){
  const rows=(state.investments||[]).flatMap(a=>(a.proceedsList||[]).map(p=>({a,p}))).sort((x,y)=>String(y.p.date).localeCompare(String(x.p.date)));
  const byMonth={};rows.forEach(r=>{const m=String(r.p.date).slice(0,7);(byMonth[m]=byMonth[m]||[]).push(r);});
  const total=rows.reduce((t,r)=>t+Number(r.p.value||0),0);
  const w=modal(`<div class="modal inv-modal" role="dialog" aria-modal="true" aria-labelledby="invHistTitle"><div class="modal-head"><div><span class="section-kicker">PROVENTOS</span><h3 id="invHistTitle">Histórico de proventos</h3><p class="muted">Total recebido: <strong>${money(total)}</strong></p></div><button class="icon-btn modal-x" type="button" aria-label="Fechar">${icon('close',{size:18})}</button></div><div class="modal-body inv-hist">${Object.entries(byMonth).map(([m,list])=>`<section><header><strong>${monthLabelOf(m)}</strong><span>${money(list.reduce((t,r)=>t+Number(r.p.value||0),0))}</span></header>${list.map(r=>`<div class="inv-hist-row"><div><strong>${escapeHTML(r.a.asset)}</strong><small>${escapeHTML(r.p.kind||'Provento')} · ${invDate(r.p.date)}</small></div><span>${money(r.p.value)}</span><button class="icon-btn inv-prov-del" data-asset="${r.a.id}" data-id="${r.p.id}" aria-label="Excluir provento">${icon('trash',{size:16})}</button></div>`).join('')}</section>`).join('')||'<div class="empty-state"><p>Nenhum provento registrado ainda.</p></div>'}</div><div class="modal-actions"><button type="button" class="secondary-btn modal-x">Fechar</button><button type="button" class="primary-btn" id="invHistNew">${icon('plus',{size:16})} Registrar provento</button></div></div>`);
  $('#invHistNew',w).onclick=()=>{closeModal(w);openProceedModal();};
  $$('.inv-prov-del',w).forEach(b=>b.onclick=async()=>{if(!await askConfirm({title:'Excluir provento?',text:'A receita ligada a ele nas movimentações também será removida.',ok:'Excluir',danger:true,iconName:'trash'}))return;const a=invFind(b.dataset.asset);if(!a)return;a.proceedsList=(a.proceedsList||[]).filter(p=>String(p.id)!==b.dataset.id);state.transactions=state.transactions.filter(t=>String(t.proceedId)!==b.dataset.id);syncDerived();save();closeModal(w);render();openProceedsHistory();});
}
// ---------- Lançamentos de um ativo ----------
function openEntriesModal(id){
  const a=invFind(id);if(!a)return;const fixed=FIXED_TYPES.includes(a.type);
  const entries=(a.entries||[]).slice().sort((x,y)=>String(y.date).localeCompare(String(x.date)));
  const w=modal(`<div class="modal inv-modal" role="dialog" aria-modal="true" aria-labelledby="invEntTitle"><div class="modal-head"><div><span class="section-kicker">${escapeHTML(a.type)}</span><h3 id="invEntTitle">Lançamentos · ${escapeHTML(a.asset)}</h3></div><button class="icon-btn modal-x" type="button" aria-label="Fechar">${icon('close',{size:18})}</button></div><div class="modal-body"><div class="table-wrap"><table class="data-table inv-entries-table"><thead><tr><th>Data</th><th>Operação</th>${fixed?'':'<th>Quant.</th><th>Preço</th>'}<th>Total</th><th><span class="sr-only">Ações</span></th></tr></thead><tbody>${entries.map(e=>`<tr><td>${invDate(e.date)}</td><td><span class="inv-op-tag ${e.kind}">${e.kind==='buy'?(fixed?'Aplicação':'Compra'):(fixed?'Resgate':'Venda')}</span></td>${fixed?'':`<td>${qtyFmt.format(Number(e.qty||0))}</td><td>${money(e.price)}</td>`}<td>${money(Number(e.qty||1)*Number(e.price||0)+(e.kind==='buy'?1:-1)*Number(e.costs||0))}</td><td><button class="icon-btn inv-entry-del" data-id="${e.id}" aria-label="Excluir lançamento">${icon('trash',{size:16})}</button></td></tr>`).join('')||`<tr><td colspan="6"><div class="empty-state"><p>Nenhum lançamento.</p></div></td></tr>`}</tbody></table></div>${(a.proceedsList||[]).length?`<h4 class="inv-sub-title">Proventos</h4><div class="inv-hist">${a.proceedsList.slice().sort((x,y)=>String(y.date).localeCompare(String(x.date))).map(p=>`<div class="inv-hist-row"><div><strong>${escapeHTML(p.kind||'Provento')}</strong><small>${invDate(p.date)}</small></div><span>${money(p.value)}</span><button class="icon-btn inv-prov-del" data-id="${p.id}" aria-label="Excluir provento">${icon('trash',{size:16})}</button></div>`).join('')}</div>`:''}</div><div class="modal-actions"><button type="button" class="secondary-btn modal-x">Fechar</button><button type="button" class="primary-btn" id="invEntNew">${icon('plus',{size:16})} Novo lançamento</button></div></div>`);
  invLabelTables(w);
  $('#invEntNew',w).onclick=()=>{closeModal(w);openInvestmentModal({assetId:a.id});};
  const after=()=>{syncDerived();save();closeModal(w);render();if(invFind(a.id))openEntriesModal(a.id);};
  $$('.inv-entry-del',w).forEach(b=>b.onclick=async()=>{if(!await askConfirm({title:'Excluir lançamento?',text:'A posição, o preço médio e o histórico serão recalculados. A movimentação ligada a ele no orçamento também será removida.',ok:'Excluir',danger:true,iconName:'trash'}))return;
    a.entries=a.entries.filter(e=>String(e.id)!==b.dataset.id);state.transactions=state.transactions.filter(t=>String(t.entryId)!==b.dataset.id||String(t.investmentId)!==String(a.id));
    if(!a.entries.length&&!(a.proceedsList||[]).length){state.investments=state.investments.filter(x=>x!==a);toast('Último lançamento removido: o ativo saiu da carteira.');}after();});
  $$('.inv-prov-del',w).forEach(b=>b.onclick=async()=>{if(!await askConfirm({title:'Excluir provento?',text:'A receita ligada a ele nas movimentações também será removida.',ok:'Excluir',danger:true,iconName:'trash'}))return;a.proceedsList=a.proceedsList.filter(p=>String(p.id)!==b.dataset.id);state.transactions=state.transactions.filter(t=>String(t.proceedId)!==b.dataset.id);after();});
}
// ---------- % ideal por tipo ----------
function openIdealModal(){
  const ideal={...(state.preferences?.idealAllocation||{})};
  const w=modal(`<div class="modal inv-modal" role="dialog" aria-modal="true" aria-labelledby="invIdealTitle"><div class="modal-head"><div><span class="section-kicker">REBALANCEAMENTO</span><h3 id="invIdealTitle">Porcentagem ideal por tipo</h3><p class="muted">Defina quanto da carteira você quer em cada tipo. A soma precisa dar 100% (ou zere tudo para desligar).</p></div><button class="icon-btn modal-x" type="button" aria-label="Fechar">${icon('close',{size:18})}</button></div><form id="invIdealForm" novalidate><div class="modal-body"><div class="inv-ideal-grid">${ASSET_TYPES.map(t=>`<label class="inv-ideal-row"><span class="inv-type-badge sm" style="--c:${TYPE_COLORS[t]}">${icon(TYPE_ICONS[t],{size:14})}</span><span>${t}</span><input type="number" name="${escapeHTML(t)}" min="0" max="100" step="1" value="${Number(ideal[t]||0)}" inputmode="numeric" aria-label="% ideal de ${t}"><em>%</em></label>`).join('')}</div><div class="inv-ideal-total">Total: <strong id="invIdealSum">0%</strong></div></div><div class="modal-actions"><button type="button" class="secondary-btn modal-x">Cancelar</button><button class="primary-btn" type="submit">Salvar</button></div></form></div>`);
  const form=$('#invIdealForm',w),sum=()=>[...form.querySelectorAll('input')].reduce((t,i)=>t+Math.max(0,Number(i.value||0)),0);
  const paint=()=>{const s=sum(),el=$('#invIdealSum',w);el.textContent=pct.format(s)+'%';el.className=s===100||s===0?'ok':'bad';};form.addEventListener('input',paint);paint();
  form.onsubmit=e=>{e.preventDefault();const s=sum();if(s!==100&&s!==0)return toast(`A soma está em ${pct.format(s)}%. Ajuste para 100%.`);const out={};form.querySelectorAll('input').forEach(i=>{const v=Math.max(0,Math.min(100,Number(i.value||0)));if(v)out[i.name]=v;});state.preferences=state.preferences||{};state.preferences.idealAllocation=out;save();closeModal(w);render();toast('Porcentagem ideal salva.');};
}
async function removeInvestment(id){
  const a=invFind(id);if(!a)return;
  if(!await askConfirm({title:`Excluir ${a.asset}?`,text:'Todos os lançamentos e proventos deste ativo serão apagados, junto com as movimentações do orçamento ligadas a ele.',ok:'Excluir ativo',danger:true,iconName:'trash'}))return;
  state.investments=state.investments.filter(i=>String(i.id)!==String(id));state.transactions=state.transactions.filter(t=>String(t.investmentId)!==String(id));syncDerived();save();render();toast('Ativo removido da carteira.');
}
function invLabelTables(root){$$('.inv-table, .inv-entries-table',root).forEach(t=>{const heads=[...t.querySelectorAll('thead th')].map(th=>th.textContent.trim());t.querySelectorAll('tbody tr').forEach(tr=>[...tr.children].forEach((td,i)=>{if(heads[i])td.dataset.label=heads[i];}));});}
function bindInvestments(){
  const page=$('.invest-page');if(!page)return;
  // Menu de opções do ativo: abre um por vez e fecha ao clicar fora.
  $$('.x-menu').forEach(d=>d.addEventListener('toggle',()=>{if(d.open){$$('.x-menu[open]').forEach(o=>{if(o!==d)o.open=false;});const c=e=>{if(!d.contains(e.target)||e.target.closest('div button')){d.open=false;document.removeEventListener('click',c,true);}};setTimeout(()=>document.addEventListener('click',c,true));}}));
  // Cada célula leva o nome da coluna: no celular a tabela vira cards com rótulos.
  invLabelTables(page);
  $$('.inv-new').forEach(b=>b.onclick=e=>{e.preventDefault();e.stopPropagation();openInvestmentModal({type:b.dataset.type||null});});
  ['#invProceedsBtn','#invProceedsBtn2'].forEach(s=>{const b=$(s);if(b)b.onclick=openProceedsHistory;});
  const ib=$('#invIdealBtn');if(ib)ib.onclick=openIdealModal;
  $$('.inv-ideal-chip').forEach(b=>b.onclick=e=>{e.preventDefault();e.stopPropagation();openIdealModal();});
  $$('.inv-group').forEach(d=>d.addEventListener('toggle',()=>{d.open?invOpen.add(d.dataset.type):invOpen.delete(d.dataset.type);}));
  $$('.inv-entries').forEach(b=>b.onclick=()=>openEntriesModal(b.dataset.id));
  $$('.inv-add-entry').forEach(b=>b.onclick=()=>openInvestmentModal({assetId:b.dataset.id}));
  $$('.inv-price').forEach(b=>b.onclick=()=>openPriceModal(b.dataset.id));
  $$('.inv-proceed').forEach(b=>b.onclick=()=>openProceedModal(b.dataset.id));
  $$('.inv-del').forEach(b=>b.onclick=()=>removeInvestment(b.dataset.id));
  $$('.inv-buy').forEach(c=>c.onchange=()=>{const a=invFind(c.dataset.id);if(!a)return;a.buyFlag=c.checked;save();render();});
  const per=$('#invPeriod');if(per)per.onchange=()=>{invPeriod=Number(per.value);drawInvestmentCharts();};
  const ty=$('#invType');if(ty)ty.onchange=()=>{invTypeFilter=ty.value;drawInvestmentCharts();};
  const by=$('#invAllocBy');if(by)by.onchange=()=>{invAllocBy=by.value;drawInvestmentCharts();};
  // Celular: os cards do topo deslizam; as bolinhas mostram qual está visível.
  const sc=$('#invCards'),dots=$$('.inv-dots i');if(sc&&dots.length)sc.addEventListener('scroll',()=>{const i=Math.round(sc.scrollLeft/Math.max(1,sc.scrollWidth-sc.clientWidth)*(dots.length-1));dots.forEach((d,k)=>d.classList.toggle('on',k===i));},{passive:true});
}
function goals(){
  const list=state.goals||[],pos=['22% 78%','66% 52%','96% 40%','10% 40%'],now=new Date(),calc=list.map(g=>{const t=Number(g.target||0),c=Number(g.current||0),left=Math.max(0,t-c),d=g.date?new Date(g.date+'T12:00:00'):null,mo=d?Math.max(0,(d.getFullYear()-now.getFullYear())*12+d.getMonth()-now.getMonth()):0;return {g,t,c,left,per:left>0&&mo>0?left/mo:0,p:t?Math.min(100,c/t*100):0};}),S=k=>calc.reduce((a,x)=>a+x[k],0);
  const one=({g,t,c,left,per,p},i)=>{const n=escapeHTML(g.name);return `<section class="vx-cd x-c x-cd0"><div class="x-goal-top" style="background-position:${pos[i%4]}"><div class="vx-glass">${ringSvg(p,62,7,icon(goalIcon(g),{size:23}),left?'var(--vac)':'var(--vok)')}<div class="x-c"><b>${pct.format(p)}%</b><span class="x-s">${left?g.priority?`Prioridade ${escapeHTML(String(g.priority).toLowerCase())}`:'Em andamento':'Meta alcançada'}</span></div></div></div><div class="x-c x-goal-b"><div><h3>${n}</h3><span class="x-m x-s">${g.date?`Até ${new Date(g.date+'T12:00:00').toLocaleDateString('pt-BR')}`:'Sem prazo'}</span></div><p><b class="x-n">${money(c)}</b> <span class="x-m">de ${money(t)}</span></p><p class="x-box">${!left?'Você chegou lá. Que tal criar a próxima?':per?`Guarde <b>${money(per)}</b> por mês para chegar no prazo.`:g.date?'O prazo já passou. Ajuste a data ou o valor.':'Defina um prazo para saber quanto guardar por mês.'}</p><div class="x-card-acts"><button class="vx-bt is-primary x-f contribute-goal" data-id="${g.id}" ${left?'':'disabled'}>${icon('plus',{size:17})}Aporte</button><button class="vx-bt is-icon edit-goal" data-id="${g.id}" aria-label="Editar ${n}">${icon('edit',{size:18})}</button><button class="vx-bt is-icon delete-goal" data-id="${g.id}" aria-label="Remover ${n}">${icon('trash',{size:18})}</button></div></div></section>`;};
  return `<section class="page">${xhead('Metas','Cada objetivo com prazo e quanto guardar por mês',xnew('newGoal','Nova meta'))}${list.length?xk([['Guardado',S('c'),`Em ${xplural(list.length,'meta','metas')}`,'target'],['Falta',S('left'),`De ${money(S('t'))}`,'invest'],['Por mês',S('per'),'Para cumprir os prazos','calendar']],200)+`<div class="x-gd is-fill" style="--w:300px">${calc.map(one).join('')}</div>`:xempty('target','Nenhuma meta ainda','Um objetivo com valor e prazo ajuda a guardar. O sistema calcula quanto separar por mês.')}</section>`;
}
function reserve(){
  syncDerived();const r=state.reserve||{},cur=Number(r.current||0),tgt=Number(r.target||0),ess=Number(r.essential||0),mo=ess?cur/ess:0,p=tgt?cur/tgt*100:0,hist=(r.history||[]).slice().sort((a,b)=>String(b.date).localeCompare(String(a.date)));
  const row=(h,i)=>{const w=h.kind==='withdrawal';return `<div class="x-tx x-sub ${i?'':'x-first'}"><span class="vx-tl ${w?'p':'k'}">${icon(w?'expense':'income',{size:20})}</span><span class="vx-nm"><strong>${w?'Saque':'Aporte'}</strong><small>${new Date(h.date+'T12:00:00').toLocaleDateString('pt-BR')}${h.settled?'':', planejado'}</small></span><b class="vx-v ${w?'':'is-in'}" style="min-width:0">${w?'':'+ '}${money((w?-1:1)*Math.abs(Number(h.value||0)))}</b><button class="x-more remove-reserve-entry" data-id="${h.id}" data-transaction-id="${h.transactionId??''}" aria-label="Remover ${w?'saque':'aporte'}">${icon('trash',{size:17})}</button></div>`;};
  return `<section class="page">${xhead('Reserva de emergência','Quantos meses você aguenta se a renda parar',`<button class="vx-bt is-glass" id="configureReserve"><span class="x-dk">Configurar meta</span><span class="x-mb">Meta</span></button><button class="vx-bt is-glass" id="withdrawReserve">Sacar</button><button class="vx-bt is-primary" id="addReserve">${icon('plus',{size:18})}<span class="x-dk">Registrar aporte</span><span class="x-mb">Aporte</span></button>`,'Reserva')}
  <section class="vx-glass x-hero is-res">${ringSvg(p,168,15,`<b>${mo.toLocaleString('pt-BR',{maximumFractionDigits:1})}</b><small>${mo>=2||mo===0?'meses':'mês'}</small>`)}<div class="x-c x-hero-m"><span>Guardado</span><b>${money(cur)}</b><span class="x-s">${tgt?`${pct.format(p)}% da meta de ${money(tgt)}`:'Defina a meta para acompanhar o progresso'}</span></div><div class="x-hero-n"><div><small>Falta guardar</small><b>${money(Math.max(0,tgt-cur))}</b></div><div><small>Gasto essencial</small><b>${ess?money(ess):'Não definido'}</b></div></div></section>
  <div class="x-sq"><section class="vx-cd" style="flex:999 1 500px">${xh('Evolução da reserva','Últimos 6 meses')}<div class="x-canvas" style="height:250px"><canvas id="reserveChart"></canvas></div></section><section class="vx-cd" style="flex:1 1 350px">${xh('Aportes e saques')}<div class="x-scroll">${hist.map(row).join('')||'<p class="vx-empty">Nenhum aporte ainda.</p>'}</div></section></div></section>`;
}

function simulators(){
  const sl=(id,l,mn,mx,st,v,k)=>`<div class="x-c" style="gap:4px"><div class="x-r x-sp"><label for="${id}">${l}</label><b class="x-n" data-sim-out="${id}"></b></div><input class="x-range" id="${id}" data-sim-in="${k}" type="range" min="${mn}" max="${mx}" step="${st}" value="${v}"></div>`;
  const pn=(k,f,hid)=>`<div class="x-sq sim-panel" data-sim="${k}" ${hid?'hidden':''}><section class="vx-cd x-c" style="flex:1 1 440px;gap:20px;justify-content:center">${f}</section><section class="vx-cd x-cd0 x-simr" style="flex:1 1 440px"><div class="vx-glass" id="sim-${k}" aria-live="polite"></div></section></div>`;
  return `<section class="page sim-page">${xhead('Simuladores','Arraste e veja o resultado na hora')}<div class="x-sg vx-glass x-seg" role="tablist" aria-label="Tipo de simulação">${[['compound','Juros compostos','Juros'],['goal','Quanto guardar para uma meta','Meta'],['loan','Financiamento','Financiar']].map(([k,l,s],i)=>`<button class="sim-tab ${i?'':'active'}" role="tab" aria-selected="${!i}" data-sim="${k}"><span class="x-dk">${l}</span><span class="x-mb">${s}</span></button>`).join('')}</div>
  ${pn('compound',sl('simInitial','Valor inicial',0,50000,500,2500,'compound')+sl('simMonthly','Aporte por mês',0,5000,50,500,'compound')+sl('simYears','Prazo',1,40,1,10,'compound')+sl('simRate','Rentabilidade ao ano',0,20,.5,10.5,'compound'))}
  ${pn('goal',sl('goalTarget','Valor da meta',1000,100000,500,20000,'goal')+sl('goalHave','Já tenho guardado',0,50000,500,0,'goal')+sl('goalMonths','Prazo',3,120,1,24,'goal')+sl('goalRate','Rentabilidade ao ano',0,20,.5,10,'goal'),1)}
  ${pn('loan',sl('loanValue','Valor financiado',1000,200000,1000,30000,'loan')+sl('loanMonths','Parcelas',6,120,1,48,'loan')+sl('loanRate','Juros ao mês',.5,6,.1,1.5,'loan'),1)}
  <p class="x-foot">Valores aproximados, antes de impostos.</p></section>`;
}
// ---- IA própria: P360 Mind --------------------------------------------------
// Roda inteiramente no navegador (sem API externa). Aprende com as movimentações do usuário
// e com o feedback das conversas; a memória dela fica em state.aiModel, sincronizada na nuvem.
let mind=null;
function getMind(){
  if(!mind)mind=new P360Mind({state,memory:state.aiModel,userName:userName()});
  else if(mind.state!==state)mind.setState(state);
  return mind;
}
function persistMind(){if(!mind)return;state.aiModel=mind.memory;save();}
window.P360AI={
  ask:text=>{const r=getMind().ask(text);if(r){pushAIHistory('user',r.question);pushAIHistory('assistant',r.text,r);persistMind();}return r;},
  insights:()=>getMind().insights(),
  suggestions:()=>getMind().starterSuggestions(),
  format:text=>formatAIText(text)
};
function pushAIHistory(role,text,meta={}){
  state.aiHistory=state.aiHistory||[];
  state.aiHistory.push({role,text,date:new Date().toISOString(),...(role==='assistant'?{id:meta.id,intent:meta.intent,question:meta.question,confidence:meta.confidence,suggestions:(meta.suggestions||[]).map(s=>s.text),needsTeach:!!meta.needsTeach,guesses:meta.guesses||[]}:{})});
  state.aiHistory=state.aiHistory.slice(-80);
}
function escapeHTML(value){return String(value??'').replace(/[&<>'"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c]));}
// Formatação leve e segura: o texto é escapado antes; só ### títulos, • listas, **negrito** e _itálico_.
function formatAIText(text){return escapeHTML(text).split('\n').map(line=>{const inline=s=>s.replace(/\*\*(.+?)\*\*/g,'<strong>$1</strong>').replace(/(^|\s)_(.+?)_(?=\s|$|[.,!?])/g,'$1<em>$2</em>');return line.startsWith('### ')?`<h4>${inline(line.slice(4))}</h4>`:line.startsWith('• ')?`<div class="ai-line">• ${inline(line.slice(2))}</div>`:line?`<p>${inline(line)}</p>`:'';}).join('');}

const AI_ICON={overview:'dashboard',health:'shield',balance:'wallet',spending_top:'budget',compare:'transfer',purchase:'card',can_spend:'target',forecast:'calendar',upcoming:'calendar',budget:'budget',cards:'card',subscriptions:'repeat',recurring:'repeat',reserve:'shield',investments:'invest',goals:'target',saving_plan:'target',save_tips:'sparkles',anomalies:'alert',income:'income',profile:'user',help:'sparkles'};
function aiMessageHTML(m){
  if(m.role==='user')return `<div class="ai-message user"><div class="ai-bubble"><p>${escapeHTML(m.text)}</p></div></div>`;
  const canRate=m.intent&&m.intent!=='unknown'&&m.intent!=='style',teach=m.needsTeach?aiTeachHTML(m):'';
  const fb=canRate?`<button class="vx-bt is-small ai-fb ${m.rated==='up'?'is-on':''}" data-fb="up" ${m.rated?'disabled':''}>${icon('check',{size:15})}Ajudou</button><button class="vx-bt is-small ai-fb ${m.rated==='down'?'is-on':''}" data-fb="down" ${m.rated?'disabled':''}>Não era isso</button>`:'';
  return `<div class="ai-message assistant" data-id="${escapeHTML(m.id||'')}"><span class="vx-orb x-dk" aria-hidden="true"></span><div class="x-ai-b"><div class="ai-bubble">${formatAIText(m.text)}${teach}</div><div class="x-r x-wrap" style="gap:6px">${fb}<button class="vx-bt is-small is-icon ai-copy" type="button" aria-label="Copiar resposta" title="Copiar">${icon('copy',{size:15})}</button></div>${(m.suggestions||[]).length?`<div class="x-r x-wrap" style="gap:6px">${m.suggestions.map(s=>`<button class="vx-bt is-small ai-chip" data-prompt="${escapeHTML(s)}">${escapeHTML(s)}</button>`).join('')}</div>`:''}</div></div>`;
}
function aiTeachHTML(m){
  const guesses=(m.guesses||[]).filter(i=>INTENT_LABELS[i]&&!['greeting','thanks','set_fact'].includes(i)).slice(0,3);
  const all=Object.entries(INTENT_LABELS).filter(([i])=>!['greeting','thanks'].includes(i));
  return `<div class="ai-teach"><small>Me ensine: sobre o que era a pergunta?</small><div class="ai-teach-options">${guesses.map(i=>`<button class="ai-chip ai-teach-opt" data-intent="${i}">${escapeHTML(INTENT_LABELS[i])}</button>`).join('')}<select class="select ai-teach-select" aria-label="Escolher outro assunto"><option value="">Outro assunto…</option>${all.map(([i,l])=>`<option value="${i}">${escapeHTML(l)}</option>`).join('')}</select></div></div>`;
}
function aiWelcome(){
  const s=getMind().starterSuggestions(),first=userName()?userName().split(' ')[0]:'';
  return `<div class="x-ai-hi"><span class="vx-orb"></span><h3>Olá${first?', '+escapeHTML(first):''}! Como posso ajudar?</h3><p>Analiso as suas movimentações aqui no aparelho e aprendo o seu jeito de gastar. Se eu entender errado, avalie a resposta e me ensine.</p><div class="x-gd" style="--w:210px;gap:10px;width:100%">${s.map(x=>`<button type="button" class="ai-chip x-ask" data-prompt="${escapeHTML(x.text)}"><span class="vx-tl b">${icon(AI_ICON[x.intent]||'sparkles',{size:18})}</span><span>${escapeHTML(x.text)}</span></button>`).join('')}</div></div>`;
}
function aiLearningPanel(){
  const st=getMind().stats(),p={alta:100,'média':66,inicial:33,'sem histórico':5}[st.maturity]||0,t={alta:'Já conhece você bem','média':'Está conhecendo você',inicial:'Começando a aprender'}[st.maturity]||'Ainda não conhece você',n=[[st.categorizerExamples,'lançamentos aprendidos'],[st.recurring,'gastos recorrentes']];
  if(st.examples)n.push([st.examples,'frases que você ensinou']);if(st.approval!=null)n.push([pct.format(st.approval*100)+'%','respostas aprovadas']);
  return `<div class="x-r" style="gap:14px">${ringSvg(p,58,6,`<b class="x-xs">${p}%</b>`,'#0FA3B8')}<div class="x-c"><h3>${t}</h3><span class="x-m x-s">${xplural(st.historyMonths,'mês','meses')} de histórico</span></div></div><div class="x-gd" style="--w:110px;gap:10px;margin-top:14px">${n.map(([a,b])=>`<div class="x-box x-c"><b style="font-size:1.31rem;font-weight:620">${a}</b><span class="x-m x-xs">${b}</span></div>`).join('')}</div>`;
}
function aiInsightsHTML(limit=4){
  const list=getMind().insights(limit),ic={danger:['alert','p'],warning:['alert','a'],success:['check','k'],info:['sparkles','b']};
  return list.length?list.map((i,n)=>{const [a,k]=ic[i.level]||ic.info;return `<button type="button" class="vx-rw ${n?'':'x-first'}" style="align-items:flex-start" data-ask="${escapeHTML(i.ask)}"><span class="vx-tl ${k}" style="width:36px;height:36px">${icon(a,{size:18})}</span><span class="x-c x-f"><strong style="font-weight:565">${escapeHTML(i.title)}</strong><span class="x-m x-s">${escapeHTML(i.text)}</span></span></button>`;}).join(''):'<p class="vx-empty">Nenhum alerta no momento.</p>';
}
function assistantPage(){
  const history=state.aiHistory||[],style=getMind().memory.style||'normal';
  return `<section class="page x-ai">${xhead('IA Financeira','Pergunte do seu jeito. A resposta usa os seus números')}<div class="x-sq"><section class="vx-cd x-c x-chat x-cd0" style="flex:999 1 560px"><div class="x-chat-h"><span class="vx-orb" aria-hidden="true"></span><div class="x-c x-f"><h3>Assistente</h3><span class="x-m x-s">Roda no seu aparelho</span></div><button type="button" class="vx-bt is-icon" id="aiReport" aria-label="Resumo do mês" title="Resumo do mês">${icon('report',{size:18})}</button><button type="button" class="vx-bt is-icon x-dk" id="downloadAI" aria-label="Baixar conversa" title="Baixar conversa">${icon('download',{size:18})}</button><button type="button" class="vx-bt is-icon" id="clearAI" aria-label="Limpar conversa" title="Limpar conversa">${icon('trash',{size:18})}</button></div>
  <div class="x-msgs" id="aiMessages" aria-live="polite">${history.length?history.map(aiMessageHTML).join(''):aiWelcome()}</div>
  <div class="x-chat-f">${history.length?`<div class="x-asks">${['Como vou fechar o mês?','Onde posso economizar?','Posso fazer uma compra?'].map(t=>`<button type="button" class="vx-bt is-small" data-ask="${t}">${t}</button>`).join('')}</div>`:''}<form class="x-comp" id="aiForm"><label for="aiInput" class="sr-only">Pergunta para a IA</label><textarea id="aiInput" rows="1" maxlength="500" placeholder="Pergunte sobre seu dinheiro" enterkeyhint="send"></textarea><button class="vx-bt is-primary is-icon" aria-label="Enviar pergunta" title="Enviar">${icon('send',{size:19})}</button></form><p class="x-foot" style="text-align:center;font-size:.75rem">Análise educativa com os seus dados. Não é recomendação de investimento.</p></div></section>
  <aside class="x-c" style="flex:1 1 320px;gap:16px" aria-label="Painel da IA"><section class="vx-cd">${xh('Agora no seu mês')}<div class="ai-insights">${aiInsightsHTML(3)}</div></section><section class="vx-cd">${aiLearningPanel()}</section><section class="vx-cd x-c" style="gap:12px"><h3>Tamanho das respostas</h3><div class="x-sg" role="radiogroup" aria-label="Tamanho das respostas">${[['curto','Curtas'],['normal','Normais'],['detalhado','Detalhadas']].map(([v,l])=>`<label><input type="radio" name="aiStyle" value="${v}" ${style===v?'checked':''}>${l}</label>`).join('')}</div><button type="button" class="vx-lk x-neg" id="resetAIMemory" style="align-self:flex-start">Apagar o que a IA aprendeu</button></section></aside></div></section>`;
}
function scrollAIToEnd(){const box=$('#aiMessages');if(box)box.scrollTop=box.scrollHeight;}
async function processAIMessage(text){
  const clean=String(text||'').trim();if(!clean)return;
  const box=$('#aiMessages');if(!box){state.pendingAsk=clean;goTo('assistente');return;}
  if(!state.aiHistory?.length)box.innerHTML='';
  box.insertAdjacentHTML('beforeend',aiMessageHTML({role:'user',text:clean})+'<div class="ai-message assistant" data-typing="1"><div class="ai-avatar">✦</div><div class="ai-bubble"><span class="ai-typing"><i></i><i></i><i></i></span></div></div>');
  scrollAIToEnd();
  await new Promise(r=>setTimeout(r,280));
  const r=getMind().ask(clean);
  pushAIHistory('user',clean);pushAIHistory('assistant',r.text,r);persistMind();
  $('[data-typing="1"]',box)?.remove();
  box.insertAdjacentHTML('beforeend',aiMessageHTML(state.aiHistory[state.aiHistory.length-1]));
  scrollAIToEnd();
  const input=$('#aiInput');if(input&&!matchMedia('(pointer:coarse)').matches)input.focus();
}
function bindAI(){
  const box=$('#aiMessages');
  if(box)box.onclick=e=>{
    const cp=e.target.closest('.ai-copy');
    if(cp){const el=cp.closest('.ai-message.assistant'),en=(state.aiHistory||[]).find(m=>m.id&&m.id===el?.dataset.id);const txt=en?.text||el?.querySelector('.ai-bubble')?.innerText||'';navigator.clipboard?.writeText(txt).then(()=>toast('Resposta copiada.'),()=>toast('Não foi possível copiar.'));return;}
    const chip=e.target.closest('.ai-chip:not(.ai-teach-opt)');if(chip){processAIMessage(chip.dataset.prompt);return;}
    const msgEl=e.target.closest('.ai-message.assistant'),entry=(state.aiHistory||[]).find(m=>m.id&&m.id===msgEl?.dataset.id);
    const fb=e.target.closest('.ai-fb');
    if(fb&&entry){const up=fb.dataset.fb==='up';if(entry.rated)return;entry.rated=up?'up':'down';getMind().feedback(entry,up);if(!up){entry.needsTeach=true;entry.guesses=entry.guesses?.length?entry.guesses.filter(i=>i!==entry.intent):[];}persistMind();msgEl.outerHTML=aiMessageHTML(entry);toast(up?'Obrigado! Isso me ajuda a aprender.':'Me diga sobre o que era a pergunta.');return;}
    const opt=e.target.closest('.ai-teach-opt');if(opt&&entry)teachAI(entry,opt.dataset.intent);
  };
  if(box)box.onchange=e=>{const sel=e.target.closest('.ai-teach-select');if(!sel||!sel.value)return;const entry=(state.aiHistory||[]).find(m=>m.id===sel.closest('.ai-message')?.dataset.id);if(entry)teachAI(entry,sel.value);};
  const aiForm=$('#aiForm');if(aiForm){const input=$('#aiInput');aiForm.onsubmit=e=>{e.preventDefault();const text=input.value.trim();if(!text)return;input.value='';input.style.height='';processAIMessage(text);};input.onkeydown=e=>{if(e.key==='Enter'&&!e.shiftKey&&!matchMedia('(pointer:coarse)').matches){e.preventDefault();aiForm.requestSubmit();}};input.oninput=()=>{input.style.height='auto';input.style.height=Math.min(120,input.scrollHeight)+'px';};}
  $$('[data-ask]').forEach(b=>b.onclick=()=>processAIMessage(b.dataset.ask));
  $$('[name=aiStyle]').forEach(r=>r.onchange=()=>{getMind().memory.style=r.value;persistMind();toast('Estilo das respostas atualizado.');});
  const clear=$('#clearAI');if(clear)clear.onclick=()=>{state.aiHistory=[];save();if(box)box.innerHTML=aiWelcome();toast('Conversa apagada.');};
  const report=$('#aiReport');if(report)report.onclick=()=>processAIMessage('Resumo do meu mês');
  const dl=$('#downloadAI');if(dl)dl.onclick=()=>{const content=(state.aiHistory||[]).map(m=>`${m.role==='user'?'VOCÊ':'IA'}: ${m.text}`).join('\n\n');if(!content)return toast('Ainda não há conversa para baixar.');downloadFile('conversa-ia-patrimonio-360.txt',content,'text/plain;charset=utf-8');};
  const reset=$('#resetAIMemory');if(reset)reset.onclick=async ()=>{if(!await askConfirm({title:'Apagar a memória da IA?',text:'Frases ensinadas, preferências e informações que você contou serão apagadas. O histórico de movimentações não é afetado.',ok:'Apagar',danger:true,iconName:'trash'}))return;getMind().resetMemory();state.aiHistory=[];persistMind();render();toast('Memória da IA apagada.');};
  if(state.pendingAsk&&box){const q=state.pendingAsk;state.pendingAsk=null;processAIMessage(q);}
  else if(box&&!(state.aiHistory||[]).length)box.scrollTop=0;
  else scrollAIToEnd();
}
function teachAI(entry,intent){
  const r=getMind().teach(entry.question,intent);if(!r)return;
  entry.needsTeach=false;entry.rated='down';
  pushAIHistory('assistant',r.text,r);persistMind();
  const box=$('#aiMessages');const el=box?.querySelector(`.ai-message[data-id="${CSS.escape(entry.id)}"]`);if(el)el.outerHTML=aiMessageHTML(entry);
  box?.insertAdjacentHTML('beforeend',aiMessageHTML(state.aiHistory[state.aiHistory.length-1]));scrollAIToEnd();
}
function aiDashboardCard(){
  return `<div class="card ai-dash-insights"><div class="card-head"><div><h3>✦ IA Financeira</h3><span>Pontos que ela percebeu no seu mês</span></div><button class="secondary-btn compact" data-go="assistente">Conversar</button></div><div class="ai-insights ai-insights-row">${aiInsightsHTML(4)}</div></div>`;
}

function xk(cells,w=170){return `<section class="x-kp vx-glass" style="--w:${w}px">${cells.map(([l,v,f,ic,cls=''])=>`<div><span>${icon(ic,{size:16})}${l}</span><strong class="${cls}">${typeof v==='number'?money(v):v}</strong><small>${f}</small></div>`).join('')}</section>`;}
function xh(title,sub='',action=''){return `<div class="vx-h"><div><h3>${title}</h3>${sub?`<span>${sub}</span>`:''}</div>${action}</div>`;}
function xch(text,tone='n',ic=''){return `<span class="x-ch ${tone}">${ic?icon(ic,{size:13}):''}<span>${text}</span></span>`;}
function xhead(title,sub,acts='',mb=''){return `<div class="page-header"><div><h2>${mb?`<span class="x-dk">${title}</span><span class="x-mb">${mb}</span>`:title}</h2><p>${sub}</p></div>${acts}</div>`;}
function xnew(id,label,mb=''){return `<button class="vx-bt is-primary" id="${id}">${icon('plus',{size:18})}${mb?`<span class="x-dk">${label}</span><span class="x-mb">${mb}</span>`:label}</button>`;}
function xempty(ic,title,text,action=''){return `<div class="vx-cd x-empty"><span class="vx-tl b">${icon(ic,{size:22})}</span><h3>${title}</h3><p>${text}</p>${action}</div>`;}
function xplural(n,one,many){return `${n} ${n===1?one:many}`;}
function longDay(d,opts={weekday:'long',day:'numeric',month:'long'}){return capitalize(new Date(String(d).slice(0,10)+'T12:00:00').toLocaleDateString('pt-BR',opts).replace('-feira',''));}
function txRow(t){
  const inc=t.type==='income',ok=txIsSettled(t),card=t.payment==='cartao'?(state.cards||[]).find(c=>String(c.id)===String(t.cardId)):null,src=card?card.name||card.bank||'Cartão':t.account||(t.payment==='cartao'?'Cartão':'Sem conta'),cat=t.category||'Sem categoria',tone=(CAT_TILE.find(([re])=>re.test(cat))||[])[2]||(inc?'k':'n');
  return `<div class="x-tx open-tx-details" data-id="${escapeHTML(t.id)}" tabindex="0" role="button">${catTile(t)}<span class="vx-nm"><strong>${escapeHTML(t.name||'Movimentação')}</strong><small><span class="x-dk">${escapeHTML(src)}</span><span class="x-mb">${ok?escapeHTML(cat):'Pendente'}</span></small></span><span class="x-cat">${xch(escapeHTML(cat),tone)}</span><span class="x-st">${ok?xch(inc?'Recebida':t.type==='investment'?'Aplicada':'Paga','n','check'):xch('Pendente','a','clock')}</span><b class="vx-v ${inc?'is-in':''}">${inc?'+ ':''}${money(t.value)}</b>${!ok&&t.type!=='investment'?`<button class="x-go is-pay settle-page-tx" data-id="${escapeHTML(t.id)}" aria-label="Marcar ${escapeHTML(t.name)} como ${inc?'recebida':'paga'}" title="${inc?'Recebi':'Paguei'}">${icon('check',{size:18})}</button>`:`<button class="x-go open-tx-button" data-id="${escapeHTML(t.id)}" aria-label="Ver detalhes de ${escapeHTML(t.name)}">${icon('more',{size:18})}</button>`}</div>`;
}
function accountsBalanceAt(month){return (state.accounts||[]).reduce((s,a)=>s+accountCurrentBalance(a)-accountLedgerEntries(a.name).filter(e=>String(e.date).slice(0,7)>month).reduce((x,e)=>x+(e.type==='income'?e.value:-e.value),0),0);}
function budgetTip(m){
  try{const pm=getMind().pm,c=Object.entries(pm.categories).filter(([c,s])=>s.activeMonths>=2&&s.typical>0&&!distributionVariableCategory(c)&&c!=='Sem categoria').map(([c,s])=>[c,s.typical,Math.ceil(s.typical/10)*10]),miss=c.filter(([n])=>!m.rows.some(r=>r.category===n&&r.limit!=null)).sort((a,b)=>b[1]-a[1]);
    if(!c.length)return ['Com 2 meses de lançamentos a IA já consegue sugerir limites do seu jeito.',false];
    if(!miss.length)return ['Todas as categorias com histórico já têm limite neste mês.',false];
    return [`Com base nos últimos meses, ${escapeHTML(miss[0][0])} costuma ficar em ${money(miss[0][1])}. Um limite de ${money(miss[0][2])} evita susto no fim do mês.${miss.length>1?` Há sugestão para mais ${xplural(miss.length-1,'categoria','categorias')}.`:''}`,true];
  }catch{return ['Limites calculados com o seu próprio histórico.',true];}
}
function subMonths(s){if(!s.startDate)return 0;const a=new Date(s.startDate+'T12:00:00'),b=new Date((s.cancelledAt||new Date().toLocaleDateString('en-CA'))+'T12:00:00');return Math.max(1,(b.getFullYear()-a.getFullYear())*12+b.getMonth()-a.getMonth()+1);}
function invColors(){const m={};(state.investments||[]).forEach(a=>{m[a.type]=(m[a.type]||0)+Number(a.current||0);});return Object.fromEntries(Object.entries(m).sort((a,b)=>b[1]-a[1]).map(([t],i)=>[t,PALETTE[i%PALETTE.length]]));}
function runSim(k){
  const v=id=>Number($('#'+id)?.value||0),box=$('#sim-'+k);if(!box)return;
  const u={simYears:x=>xplural(x,'ano','anos'),goalMonths:x=>`${x} meses`,loanMonths:x=>`${x} vezes`,simRate:x=>pct.format(x)+'%',goalRate:x=>pct.format(x)+'%',loanRate:x=>pct.format(x)+'%'};
  $$(`[data-sim-in="${k}"]`).forEach(i=>{$(`[data-sim-out="${i.id}"]`).textContent=(u[i.id]||(x=>fmt.format(x)))(Number(i.value));});
  const out=(t,big,a,b,extra='')=>{box.innerHTML=`<div class="x-c"><span>${t}</span><b class="x-huge">${money(big)}</b></div>${extra}<div class="x-r" style="gap:24px">${[a,b].map(([l,x])=>`<div class="x-c x-f"><span class="x-s">${l}</span><b class="x-n" style="font-size:1.06rem">${money(x)}</b></div>`).join('')}</div>`;};
  if(k==='compound'){const r=(1+v('simRate')/100)**(1/12)-1,n=v('simYears')*12,f=(1+r)**n,fv=v('simInitial')*f+v('simMonthly')*(r?(f-1)/r:n),put=v('simInitial')+v('simMonthly')*n;out('Patrimônio no fim',fv,['Você colocou',put],['Rendeu em juros',fv-put],`<span class="vx-br" style="height:10px;background:#0FA3B8"><b style="width:${fv?put/fv*100:0}%;background:var(--vac)"></b></span>`);}
  if(k==='goal'){const r=(1+v('goalRate')/100)**(1/12)-1,n=v('goalMonths'),g=(1+r)**n,left=Math.max(0,v('goalTarget')-v('goalHave')*g),p=left*(r?r/(g-1):1/n);out('Guarde por mês',p,['Soma dos aportes',p*n],['Vem de juros',Math.max(0,v('goalTarget')-v('goalHave')-p*n)]);}
  if(k==='loan'){const q=v('loanRate')/100,n=v('loanMonths'),pv=v('loanValue'),p=q?pv*q/(1-(1+q)**-n):pv/n,income=total('income');out('Parcela mensal',p,['Total pago',p*n],['Só de juros',p*n-pv]);if(income)box.insertAdjacentHTML('beforeend',`<span class="x-s ${p/income>.3?'x-neg':''}">A parcela é ${pct.format(p/income*100)}% da sua renda do mês${p/income>.3?', acima dos 30% recomendados':''}.</span>`);}
}
function distChip(t){return t===100?xch('Fechou em 100%','k','check'):xch(`Soma ${t}%. Ajuste para 100%`,'a','alert');}
function paintIconHelp(){const p=window.p360PWA,h=$('#iconHelp');if(!p||!h)return;h.innerHTML=p.isIOS()?(p.isStandalone()?'No iPhone o ícone só muda reinstalando: apague o aplicativo da tela inicial, abra o site no Safari e adicione de novo. Seus dados continuam na sua conta.':'Escolha o ícone e depois use Compartilhar, Adicionar à Tela de Início.'):p.isStandalone()?'O aplicativo já está instalado. Para ver o ícone novo na hora, desinstale e instale de novo. Seus dados continuam na sua conta.':'Escolha o ícone e toque em Instalar. Se já tiver instalado, remova e instale de novo.';}
function render(){
 // Os dados podem ter mudado: a IA retreina o modelo pessoal na próxima vez que for usada.
 if(mind)mind.setState(state);
 let content;
 if(state.page==='dashboard') content=dashboard();
 else if(state.page==='receitas') content=filteredTransactionsPage('income');
 else if(state.page==='despesas') content=filteredTransactionsPage('expense');
 else if(state.page==='movimentacoes') content=movements();
 else if(state.page==='contas') content=accounts();
 else if(state.page==='cartoes') content=cardsPage();
 else if(state.page==='assinaturas') content=subscriptionsPage();
 else if(state.page==='orcamento') content=budgetPage();
 else if(state.page==='calendario') content=calendarPage();
 else if(state.page==='configuracoes') content=settingsPage();
 else if(state.page==='relatorios') content=reportsPage();
 else if(state.page==='metas') content=goals();
 else if(state.page==='investimentos') content=investments();

 else if(state.page==='reserva') content=reserve();
 else if(state.page==='assistente') content=assistantPage();
 else if(state.page==='simuladores') content=simulators();
 else if(state.page==='dados') content=dataPage();
 else if(state.page==='mais') content=morePage();
 else { state.page='dashboard'; content=dashboard(); }
 $('.cal-tooltip-floating')?.remove();$('#dashboardCategoryPopup')?.classList.remove('is-visible');
 $('#app').innerHTML=shell(content); placeHeader(); bind(); syncBanner(); document.title=`${pageTitle()} · Patrimônio 360`; requestAnimationFrame(drawPageCharts);
}

function openGoalModal(existingId=null){
  const existing=existingId?(state.goals||[]).find(g=>String(g.id)===String(existingId)):null,today=new Date().toLocaleDateString('en-CA');
  const curIcon=existing?goalIcon(existing):'target';
  const w=document.createElement('div');w.className='modal-backdrop';
  w.innerHTML=`<div class="modal goal-form-modal"><div class="modal-head"><div><h3>${existing?'Editar meta':'Nova meta'}</h3><p class="muted">Um objetivo, um valor e um prazo</p></div><button class="icon-btn goal-close">${icon('close',{size:18})}</button></div><form id="goalForm"><div class="modal-body"><div class="form-grid">
  <div class="field full"><label>Nome da meta</label><input name="name" value="${existing?escapeHTML(existing.name):''}" required placeholder="Ex.: Viagem, carro, celular"></div>
  <div class="field"><label>Valor atual</label><input name="current" type="number" min="0" step="0.01" value="${existing?Number(existing.current||0):0}" required></div>
  <div class="field"><label>Valor da meta</label><input name="target" type="number" min="0.01" step="0.01" value="${existing?Number(existing.target||0):''}" required></div>
  <div class="field"><label>Prazo</label><input name="date" type="date" value="${escapeHTML(existing?.date||today)}"></div>
  <div class="field"><label>Prioridade</label><select name="priority"><option ${existing?.priority==='Alta'?'selected':''}>Alta</option><option ${existing?.priority==='Média'?'selected':''}>Média</option><option ${existing?.priority==='Baixa'?'selected':''}>Baixa</option></select></div>
  <div class="field full"><label>Ícone da meta</label><div class="icon-picker" role="radiogroup">${GOAL_ICONS.map(([k,l])=>`<label title="${l}"><input type="radio" name="icon" value="${k}" ${k===curIcon?'checked':''} aria-label="${l}"><span>${icon(k,{size:22})}</span></label>`).join('')}</div></div>
  <p class="x-box field full" id="goalTip"></p>
  </div></div><div class="modal-actions"><button type="button" class="secondary-btn goal-cancel">Cancelar</button><button class="primary-btn">${existing?'Salvar alterações':'Criar meta'}</button></div></form></div>`;
  document.body.appendChild(w);const close=()=>w.remove();$('.goal-close',w).onclick=close;$('.goal-cancel',w).onclick=close;w.onclick=e=>{if(e.target===w)close()};
  const tip=()=>{const f=new FormData($('#goalForm',w)),left=Number(f.get('target')||0)-Number(f.get('current')||0),dt=String(f.get('date')||''),[y,m]=dt.split('-').map(Number),n=new Date(),k=dt?Math.max(1,(y-n.getFullYear())*12+m-1-n.getMonth()):0;$('#goalTip',w).innerHTML=left>0&&k&&dt>today?`Para chegar no prazo, guarde <b>${fmt.format(left/k)}</b> por mês.`:left<=0&&Number(f.get('target'))>0?'Meta já alcançada.':'Preencha o valor e o prazo para ver quanto guardar por mês.';};$('#goalForm',w).oninput=tip;tip();
  $('#goalForm',w).onsubmit=e=>{e.preventDefault();const f=new FormData(e.target),name=String(f.get('name')||'').trim(),target=Number(f.get('target')||0),current=Number(f.get('current')||0);if(!name||target<=0)return toast('Informe nome e valor da meta.');if(current>target)return toast('O valor atual não pode ser maior que a meta.');if(existing){Object.assign(existing,{name,current,target,date:f.get('date')||'',priority:f.get('priority'),icon:f.get('icon')||'target'});}else state.goals.unshift({id:newId(),name,current,target,date:f.get('date')||'',priority:f.get('priority'),icon:f.get('icon')||'target'});save();close();render();toast(existing?'Meta atualizada.':'Nova meta criada.');};
}

function openGoalContributionModal(id){
  const g=(state.goals||[]).find(x=>String(x.id)===String(id));if(!g)return;
  const left=Math.max(0,Number(g.target||0)-Number(g.current||0));
  const w=modal(`<div class="modal small-modal"><div class="modal-head"><div><span class="section-kicker">METAS</span><h3>Aporte em ${escapeHTML(g.name)}</h3><p class="muted">Faltam ${money(left)} para concluir.</p></div><button class="icon-btn modal-x" aria-label="Fechar">${icon('close',{size:18})}</button></div><form id="goalContribForm"><div class="modal-body"><div class="form-grid"><div class="field"><label for="gcValue">Valor</label><input id="gcValue" name="value" type="number" min="0.01" step="0.01" inputmode="decimal" required></div><div class="field"><label for="gcDate">Data</label><input id="gcDate" name="date" type="date" value="${new Date().toLocaleDateString('en-CA')}" required></div><div class="field full"><label for="gcAccount">Registrar saída da conta <span class="optional-label">(opcional)</span></label><select id="gcAccount" name="account"><option value="">Não registrar movimentação</option>${state.accounts.map(a=>`<option value="${escapeHTML(a.name)}">${escapeHTML(a.name)}</option>`).join('')}</select><small class="field-help">Se escolher uma conta, o aporte também entra como despesa de Investimentos no orçamento.</small></div></div></div><div class="modal-actions"><button type="button" class="secondary-btn modal-x">Cancelar</button><button class="primary-btn">Registrar aporte</button></div></form></div>`);
  $('#goalContribForm',w).onsubmit=e=>{e.preventDefault();const f=new FormData(e.target),value=Number(f.get('value'));if(!(value>0))return toast('Informe um valor válido.');g.current=Number(g.current||0)+value;const account=f.get('account');if(account)state.transactions.unshift({id:newId(),name:`Aporte - ${g.name}`,type:'expense',value,date:f.get('date'),category:'Investimentos',account,status:'Paga',payment:'conta',allocationType:'investment',distributionType:'investment',goalId:g.id});syncDerived();save();closeModal(w);render();toast(g.current>=g.target?'Parabéns! Meta atingida.':'Aporte registrado na meta.');};
}
function bind(){bindToolPages();
 $$('[data-cal-day]').forEach(b=>b.onclick=()=>{calDay=b.dataset.calDay;const y=scrollY;render();scrollTo(0,y);$(`[data-cal-day="${calDay}"]`)?.focus({preventScroll:true});});
 $$('[data-go]').forEach(b=>b.onclick=()=>goTo(b.dataset.go));
 $$('[data-quick]').forEach(b=>b.onclick=()=>openTransactionModal({type:b.dataset.quick}));
 const bn=$('#bottomNewTx');if(bn)bn.onclick=()=>openTransactionModal();
 $$('.month-step').forEach(b=>b.onclick=()=>{state.selectedMonth=shiftMonth(state.selectedMonth,Number(b.dataset.step));save();render();});
 const gm=$('#globalMonth');if(gm)gm.onchange=()=>{if(/^\d{4}-\d{2}$/.test(gm.value)){state.selectedMonth=gm.value;save();render();}};
 const ho=$('#hideOnboarding');if(ho)ho.onclick=()=>{state.preferences.hideOnboarding=true;save();render();};
 $$('[data-onboard]').forEach(b=>b.onclick=()=>{const p=b.dataset.onboard;if(p==='__tx')openTransactionModal();else goTo(p);});
 $('#themeBtn').onclick=()=>{state.theme=state.theme==='dark'?'light':'dark';document.documentElement.dataset.theme=state.theme;try{localStorage.setItem('pf-theme',state.theme);}catch{}save();render()};
 $('#hideBtn').onclick=()=>{state.hideValues=!state.hideValues;save();render()};

 const lo=$('#logoutBtn'); if(lo) lo.onclick=()=>confirmLogout();
 ['#newTransaction','#newTransaction2'].forEach(id=>{const el=$(id);if(el)el.onclick=()=>openTransactionModal(state.page==='receitas'?{type:'income'}:state.page==='despesas'?{type:'expense'}:{})});
 const nc=$('#newCard'); if(nc) nc.onclick=()=>openCardModal();
 const na=$('#newAccount'); if(na) na.onclick=()=>openAccountModal();
 $$('.edit-account').forEach(b=>b.onclick=()=>openAccountModal(b.dataset.account));
 bindInvestments();
 const ng=$('#newGoal');if(ng)ng.onclick=()=>openGoalModal();
 $$('.edit-goal').forEach(b=>b.onclick=()=>openGoalModal(b.dataset.id));
 $$('.contribute-goal').forEach(b=>b.onclick=()=>openGoalContributionModal(b.dataset.id));
 bindDataPage();
 const rp=$('#resetPassword');if(rp)rp.onclick=async()=>{rp.disabled=true;try{const email=await sendPasswordReset();toast(`Enviamos um link de redefinição para ${email}.`);}catch{toast('Não foi possível enviar o e-mail agora. Tente novamente.');}finally{rp.disabled=false;}};
 $$('.sim-tab').forEach(b=>b.onclick=()=>{$$('.sim-tab').forEach(x=>{x.classList.toggle('active',x===b);x.setAttribute('aria-selected',x===b)});$$('.sim-panel').forEach(p=>p.hidden=p.dataset.sim!==b.dataset.sim);});
 bindTransactionActions();
  
 $$('.delete-goal').forEach(b=>b.onclick=async ()=>{if(await confirmDelete('Remover esta meta?')){state.goals=state.goals.filter(g=>String(g.id)!==b.dataset.id);save();render();}});
 $$('.delete-card').forEach(b=>b.onclick=async ()=>{const linked=state.transactions.filter(t=>String(t.cardId)===b.dataset.id).length;if(await confirmDelete(`Remover este cartão?${linked?` As ${linked} compras registradas nele serão mantidas no histórico.`:''}`)){state.cards=state.cards.filter(c=>String(c.id)!==b.dataset.id);if(String(state.preferences?.primaryCardId)===b.dataset.id)state.preferences.primaryCardId=state.cards[0]?.id??null;syncDerived();save();render();toast('Cartão removido.');}});$$('.edit-card').forEach(b=>b.onclick=()=>openCardModal(b.dataset.id));
 $$('.pay-card').forEach(b=>b.onclick=()=>payCardInvoice(b.dataset.id));bindCardDeck();const gt=$('#goToday');if(gt)gt.onclick=()=>{state.selectedMonth=new Date().toLocaleDateString('en-CA').slice(0,7);save();render();};const qb=$('#quickBtn');if(qb)qb.onclick=()=>openCommitmentsModal();
 const ncat=$('#newCategory');if(ncat)ncat.onclick=openCategoryModal;$$('.dist-percent').forEach(inp=>inp.onchange=()=>{state.preferences=state.preferences||{};state.preferences.distribution=state.preferences.distribution||{fixed:60,investment:35,leisure:5};state.preferences.distribution[inp.dataset.key]=Math.max(0,Math.min(100,Number(inp.value||0)));const d=state.preferences.distribution,total=Number(d.fixed||0)+Number(d.investment||0)+Number(d.leisure||0);save();if(total!==100)toast('A distribuição está em '+total+'%. Ajuste para totalizar 100%.');render();});$$('.edit-tx-account').forEach(b=>b.onclick=()=>openTxAccountModal(Number(b.dataset.id)));$$('.open-tx-details').forEach(r=>r.onclick=e=>{if(e.target.closest('button'))return;openTransactionEditor(Number(r.dataset.id));});$$('.edit-full-tx,.open-tx-button').forEach(b=>b.onclick=e=>{e.stopPropagation();openTransactionEditor(Number(b.dataset.id));});const pfi=$('#profilePhotoInput');if(pfi)pfi.onchange=e=>{const file=e.target.files?.[0];if(!file)return;if(file.size>6*1024*1024)return toast('Escolha uma imagem de até 6 MB.');if(!/^image\/(png|jpeg|webp)$/.test(file.type))return toast('Use uma imagem PNG, JPG ou WEBP.');const img=new Image(),r=new FileReader();r.onload=()=>{img.onload=()=>{const max=256,scale=Math.min(1,max/Math.max(img.width,img.height)),c=document.createElement('canvas');c.width=Math.round(img.width*scale);c.height=Math.round(img.height*scale);c.getContext('2d').drawImage(img,0,0,c.width,c.height);state.profilePhoto=c.toDataURL('image/jpeg',.8);save();render();toast('Foto atualizada.');};img.src=r.result};r.readAsDataURL(file)};const rpf=$('#removeProfilePhoto');if(rpf)rpf.onclick=()=>{state.profilePhoto='';save();render();toast('Foto removida.');};$$('.settings-dist-percent').forEach(inp=>inp.onchange=()=>{state.preferences.distribution=state.preferences.distribution||{fixed:60,investment:35,leisure:5};state.preferences.distribution[inp.dataset.key]=Math.max(0,Math.min(100,Number(inp.value||0)));const d=state.preferences.distribution;(state.preferences.distributionPlan||[]).forEach(x=>{if(x.id in d)x.percent=Number(d[x.id]||0);});const total=Number(d.fixed||0)+Number(d.investment||0)+Number(d.leisure||0);save();render();if(total!==100)toast(`A distribuição soma ${total}%. O ideal é totalizar 100%.`);});bindInstallCard();bindLicenseSettings();if(settingsTab==='send')checkTelegramStatus();const tgBtn=$('#connectTelegram');if(tgBtn)tgBtn.onclick=async()=>{try{tgBtn.disabled=true;tgBtn.textContent='Acordando o servidor...';const health=await fetch(`${BACKEND_URL}/api/status`,{cache:'no-store'});if(!health.ok)throw new Error(`Backend respondeu HTTP ${health.status}.`);const token=await getBackendAuthToken();const r=await fetch(`${BACKEND_URL}/api/telegram/link-code`,{method:'POST',headers:{Authorization:`Bearer ${token}`}});let data={};try{data=await r.json()}catch{}if(!r.ok)throw new Error(data.error||`Backend respondeu HTTP ${r.status}.`);const out=$('#telegramLinkResult');if(out)out.innerHTML=`<div><b>Código:</b> <span class=\"telegram-code\">${escapeHTML(data.code)}</span> <button type=\"button\" class=\"secondary-btn compact\" id=\"copyTgCode\">Copiar</button></div><div style=\"margin-top:6px\">Abra o Telegram e envie <b>/vincular ${escapeHTML(data.code)}</b> para <a href=\"https://t.me/${encodeURIComponent(data.botUsername||'Patrimonio360Bot')}\" target=\"_blank\" rel=\"noopener noreferrer\">@${escapeHTML(data.botUsername||'Patrimonio360Bot')}</a>.</div><div style=\"margin-top:4px\">O código expira em 10 minutos.</div>`;tgBtn.textContent='Gerar novo código';const cp=$('#copyTgCode');if(cp)cp.onclick=()=>navigator.clipboard?.writeText(`/vincular ${data.code}`).then(()=>toast('Comando copiado.'),()=>toast('Não foi possível copiar.'));}catch(e){const out=$('#telegramLinkResult');if(out){const msg=String(e?.message||'Não foi possível conectar.');out.innerHTML=`<b>Não foi possível conectar ao Telegram.</b><br><small>${escapeHTML(msg)}<br>Verifique se o backend do Patrimônio 360 está rodando em <code>${escapeHTML(BACKEND_URL)}</code>.</small>`;}tgBtn.textContent='Tentar novamente';}finally{tgBtn.disabled=false;}};const sl=$('#settingsLogout');if(sl)sl.onclick=()=>confirmLogout();const st=$('#settingsTheme');if(st)st.onclick=()=>$('#themeBtn').click();const sp=$('#settingsPrivacy');if(sp)sp.onclick=()=>$('#hideBtn').click();const cd=$('#confirmDelete');if(cd)cd.onchange=()=>{state.preferences.confirmDelete=cd.checked;save()};const np=$('#notificationsPref');if(np)np.onchange=()=>{state.preferences.notifications=np.checked;save()};const da=$('#defaultAccount');if(da)da.onchange=()=>{state.preferences.defaultAccount=da.value;save()};const ws=$('#weekStart');if(ws)ws.onchange=()=>{state.preferences.weekStart=ws.value;save()}; $$('.delete-category').forEach(b=>b.onclick=async ()=>{if(await askConfirm({title:'Remover categoria?',text:'Esta categoria será removida.',ok:'Remover',danger:true,iconName:'trash'})){state.categories=state.categories.filter(c=>String(c.id)!==b.dataset.id);save();render();}}); const ns=$('#newSubscription');if(ns)ns.onclick=openSubscriptionModal; $$('.edit-subscription').forEach(b=>b.onclick=()=>openSubscriptionModal(b.dataset.id)); $$('.toggle-subscription').forEach(b=>b.onclick=()=>toggleSubscription(b.dataset.id)); $$('.open-budget-category').forEach(b=>b.onclick=()=>openBudgetCategoryDetails(b.dataset.category)); const cr=$('#configureReserve');if(cr)cr.onclick=()=>openReserveModal(false); const ar=$('#addReserve');if(ar)ar.onclick=()=>openReserveModal(true); const wr=$('#withdrawReserve');if(wr)wr.onclick=openReserveWithdrawalModal; const rr=$('#removeReserveLast');if(rr)rr.onclick=removeLastReserve; $$('.remove-reserve-entry').forEach(b=>b.onclick=e=>{e.preventDefault();e.stopPropagation();removeReserveEntry(b.dataset.id,b.dataset.transactionId||null);});
 $$('.account-movements').forEach(b=>b.onclick=()=>openAccountMovements(b.dataset.account));
 bindTxFilters();
 const ex=$('#exportCsv');if(ex)ex.onclick=exportCsv;
 const ms=$('#monthSelect'); if(ms) ms.onchange=()=>{state.selectedMonth=ms.value;save();render();};
 const exd=$('#exportCsvDash'); if(exd) exd.onclick=exportCsv;const pr=$('#printReport');if(pr)pr.onclick=()=>window.print();
 const gs=$('#globalSearch');if(gs)gs.onkeydown=e=>{if(e.key==='Enter'){const q=e.target.value;goTo('movimentacoes');setTimeout(()=>{const s=$('#txSearch'),per=$('#txPeriod');if(per)per.value='all';if(s){s.value=q;s.dispatchEvent(new Event('input'))}},0)}};
 bindAI();
 bindUserMenu();
 bindBudgetPage();
 bindSettingsPage();
}

function bindTransactionActions(){
 $$('.open-tx-details').forEach(r=>{r.onclick=e=>{if(e.target.closest('button'))return;openTransactionEditor(Number(r.dataset.id));};r.onkeydown=e=>{if(e.key==='Enter'&&e.target===r)openTransactionEditor(Number(r.dataset.id));};});
 $$('.open-tx-button').forEach(b=>b.onclick=e=>{e.stopPropagation();openTransactionEditor(Number(b.dataset.id));});
 $$('.delete-tx').forEach(b=>b.onclick=()=>removeTransaction(Number(b.dataset.id)));
 $$('.edit-tx-category').forEach(b=>b.onclick=()=>editTransactionCategory(Number(b.dataset.id)));
 $$('.settle-page-tx').forEach(b=>b.onclick=()=>{const t=state.transactions.find(x=>String(x.id)===String(b.dataset.id));if(!t)return;t.status=t.type==='income'?'Recebida':'Paga';syncDerived();save();render();toast(t.type==='income'?'Recebimento confirmado.':'Pagamento confirmado.');});
}
function editTransactionCategory(id){const t=state.transactions.find(x=>Number(x.id)===id);if(!t)return;const kind=t.type==='income'?'income':'expense';const w=document.createElement('div');w.className='modal-backdrop';w.innerHTML=`<div class="modal mini-modal"><div class="modal-head"><h3>Alterar categoria</h3><button class="icon-btn" id="xEditCat">${icon('close',{size:18})}</button></div><form id="editCatForm"><div class="modal-body"><div class="field"><label>Categoria</label><select name="category" required>${categoryOptions(kind)}</select></div></div><div class="modal-actions"><button class="primary-btn">Salvar categoria</button></div></form></div>`;document.body.appendChild(w);const sel=w.querySelector('select');if(sel)sel.value=t.category;$('#xEditCat',w).onclick=()=>w.remove();$('#editCatForm',w).onsubmit=e=>{e.preventDefault();t.category=new FormData(e.target).get('category');save();w.remove();render();toast('Categoria atualizada.');};}
async function removeReserveEntry(id, transactionId=null){
 const history=state.reserve?.history||[];
 const h=history.find(x=>String(x.id)===String(id) || (transactionId!=null && String(x.transactionId)===String(transactionId)));
 if(!h)return toast('Não foi possível localizar este aporte.');
 if(!await askConfirm({title:'Remover da reserva?',text:'Este aporte será removido da reserva.',ok:'Remover',danger:true,iconName:'trash'}))return;
 const linkedId=transactionId!=null?transactionId:h.transactionId;
 if(linkedId!=null){
   state.transactions=state.transactions.filter(t=>String(t.id)!==String(linkedId) && String(t.reserveEntryId)!==String(h.id));
 }
 state.reserve.history=history.filter(x=>String(x.id)!==String(h.id) && String(x.transactionId)!==String(linkedId||'__none__'));
 syncDerived();save();render();toast('Movimentação da reserva removida e valores recalculados.');
}
function removeLastReserve(){const h=(state.reserve?.history||[]).slice().sort((a,b)=>String(b.date).localeCompare(String(a.date)))[0];if(h)removeReserveEntry(h.id);}
async function removeTransaction(id){if(!await askConfirm({title:'Remover movimentação?',text:'O lançamento sai do histórico e os módulos vinculados são recalculados.',ok:'Remover',danger:true,iconName:'trash'}))return;const t=state.transactions.find(x=>Number(x.id)===Number(id));state.transactions=state.transactions.filter(x=>Number(x.id)!==Number(id));if(t?.investmentId){const i=state.investments.find(x=>String(x.id)===String(t.investmentId));if(i)i.invested=0;}syncDerived();save();render();toast('Movimentação removida e módulos vinculados recalculados.');}
function editCardColor(id){const c=state.cards.find(x=>Number(x.id)===id);if(!c)return;const colors=['#6c4cf5','#168fd2','#13a67a','#d64a62','#d98b18','#202733'];const w=document.createElement('div');w.className='modal-backdrop';w.innerHTML=`<div class="modal color-modal"><div class="modal-head"><h3>Escolha a cor do cartão</h3><button class="icon-btn" id="xColor">${icon('close',{size:18})}</button></div><div class="modal-body"><p class="muted">Selecione uma das seis cores disponíveis.</p><div class="color-options">${colors.map(v=>`<button class="color-choice ${c.color===v?'selected':''}" data-color="${v}" style="--choice:${v}" title="Selecionar cor"></button>`).join('')}</div></div></div>`;document.body.appendChild(w);$('#xColor',w).onclick=()=>w.remove();$$('.color-choice',w).forEach(b=>b.onclick=()=>{c.color=b.dataset.color;save();w.remove();render();toast('Cor do cartão atualizada.');});w.onclick=e=>{if(e.target===w)w.remove()};}
function payCardInvoice(id){const c=state.cards.find(x=>String(x.id)===String(id));if(!c)return;const value=cardInvoiceOpen(c);if(value<=0)return toast('Esta fatura não possui saldo em aberto.');const w=document.createElement('div');w.className='modal-backdrop';w.innerHTML=`<div class="modal"><div class="modal-head"><h3>Pagar fatura</h3><button class="icon-btn" id="xPay">${icon('close',{size:18})}</button></div><form id="payForm"><div class="modal-body"><div class="result-box"><p>Fatura em aberto</p><strong>${money(value)}</strong><p class="muted">Isso não cria uma nova despesa. O pagamento apenas movimenta a conta bancária e reduz a fatura.</p></div><div class="form-grid" style="margin-top:16px"><div class="field full"><label>Conta usada no pagamento</label><select name="account" required><option value="">Selecione</option>${state.accounts.map(a=>`<option>${escapeHTML(a.name)}</option>`).join('')}</select></div><div class="field"><label>Data do pagamento</label><input name="date" type="date" value="${new Date().toLocaleDateString('en-CA')}" required></div></div></div><div class="modal-actions"><button class="primary-btn">Confirmar pagamento</button></div></form></div>`;document.body.appendChild(w);$('#xPay',w).onclick=()=>w.remove();$('#payForm',w).onsubmit=e=>{e.preventDefault();const f=new FormData(e.target);state.cardPayments=state.cardPayments||[];state.cardPayments.push({id:newId(),cardId:c.id,month:state.selectedMonth,value,date:f.get('date'),account:f.get('account')});syncDerived();save();w.remove();render();toast('Fatura paga. Nenhuma nova despesa foi criada.');};}

// ---- Central de compromissos ------------------------------------------------------
function commitmentsData(){
  const today=new Date();today.setHours(0,0,0,0);const days=Number(state.preferences?.alertDays||7),limit=new Date(today);limit.setDate(limit.getDate()+days);
  const month=today.toLocaleDateString('en-CA').slice(0,7),endMonth=new Date(today.getFullYear(),today.getMonth()+1,0);
  const pending=(state.transactions||[]).filter(t=>!txIsSettled(t)&&t.type!=='card_payment'&&!(t.payment==='cartao'&&t.type==='expense')&&/^\d{4}-\d{2}-\d{2}/.test(String(t.date||''))).map(t=>({...t,_d:new Date(t.date+'T12:00:00')})).sort((a,b)=>a._d-b._d);
  const overdue=pending.filter(t=>t._d<today),soon=pending.filter(t=>t._d>=today&&t._d<=limit),later=pending.filter(t=>t._d>limit&&t._d<=endMonth);
  const invoices=(state.cards||[]).map(c=>{const value=cardInvoiceOpen(c,month),day=Number(c.due||0),due=day?new Date(today.getFullYear(),today.getMonth(),Math.min(day,endMonth.getDate())):null;return {c,value,due,dueSoon:value>0&&due&&due<=limit};}).filter(x=>x.value>0);
  const sum=(list,type)=>list.filter(t=>t.type===type).reduce((a,t)=>a+Number(t.value||0),0);
  const all=[...overdue,...soon,...later];
  return {today,days,overdue,soon,later,invoices,pay:sum(all,'expense')+invoices.reduce((a,x)=>a+x.value,0),receive:sum(all,'income')};
}
function openCommitmentsModal(initialTab){
  const d=commitmentsData(),balance=accountBalance(),after=balance+d.receive-d.pay,n=d.overdue.length+d.soon.length+d.later.length+d.invoices.length;
  const tab=['soon','invoices','overdue'].includes(initialTab)?initialTab:d.overdue.length?'overdue':(d.soon.length||d.later.length||!d.invoices.length)?'soon':'invoices';
  const when=dt=>{if(!dt)return 'Sem vencimento';const x=Math.floor((dt-d.today)/864e5);return x<0?`${xplural(-x,'dia','dias')} de atraso`:x===0?'Vence hoje':x===1?'Vence amanhã':x<7?`Vence ${dt.toLocaleDateString('pt-BR',{weekday:'long'}).replace('-feira','')}, dia ${dt.getDate()}`:`Vence dia ${dt.getDate()} de ${dt.toLocaleDateString('pt-BR',{month:'long'})}`;};
  const row=(tile,name,dt,v,btn,open)=>`<div class="x-av">${tile}<${open?`button type="button" class="vx-nm edit-commit" data-id="${open}"`:'span class="vx-nm"'}><strong>${name}</strong><small class="${dt&&dt<d.today?'x-neg':''}">${when(dt)}</small></${open?'button':'span'}><b class="x-n">${v}</b>${btn}</div>`;
  const pay=(cls,id,l,nm)=>`<button type="button" class="vx-bt is-small ${cls}" data-id="${escapeHTML(id)}" aria-label="${l}: ${nm}">${icon('check',{size:15})}<span>${l}</span></button>`;
  const tx=t=>row(catTile(t),escapeHTML(t.name),t._d,(t.type==='income'?'+ ':'')+money(t.value),pay('settle-tx',t.id,t.type==='income'?'Recebi':'Paguei',escapeHTML(t.name)),t.id);
  const inv=x=>row(`<span class="vx-tl v">${icon('card',{size:20})}</span>`,`Fatura ${escapeHTML(x.c.name)}`,x.due,money(x.value),pay('pay-invoice',x.c.id,'Pagar',escapeHTML(x.c.name)));
  const vazio=(t,s)=>`<div class="x-empty"><span class="vx-tl k" style="width:56px;height:56px">${icon('check',{size:26})}</span><h3>${t}</h3><p>${s}</p></div>`;
  const P={soon:(d.soon.map(tx).join('')||(d.later.length?'':vazio('Semana tranquila',`Nada vence nos próximos ${d.days} dias.`)))+(d.later.length?`<p class="x-lb x-avh">Até o fim do mês</p>${d.later.map(tx).join('')}`:''),invoices:d.invoices.map(inv).join('')||vazio('Sem faturas abertas','Nenhum cartão com fatura para pagar.'),overdue:d.overdue.map(tx).join('')||vazio('Nada atrasado','Todas as contas vencidas foram pagas.')};
  const sub=d.overdue.length?`${xplural(d.overdue.length,'conta atrasada','contas atrasadas')}. ${after<0?'O saldo não cobre tudo':'O saldo cobre tudo'}`:`Você está em dia${n?`. ${xplural(n,'conta','contas')} até o fim do mês`:''}`;
  const w=modal(`<div class="modal x-avm" role="dialog" aria-modal="true" aria-labelledby="npTitle"><div class="modal-head"><div><h3 id="npTitle">Avisos</h3><p class="muted">${sub}</p></div><button type="button" class="icon-btn modal-x" aria-label="Fechar">${icon('close',{size:18})}</button></div><div class="modal-body">
    <div class="x-avk">${[['Saldo hoje',balance],['A pagar',d.pay],[d.receive?'Depois de pagar e receber':'Depois de pagar',after]].map(([l,v])=>`<div><span>${l}</span><b class="${v<0?'x-neg':''}">${money(v)}</b></div>`).join('')}</div>
    <div class="x-sg" role="tablist" aria-label="Tipo de aviso">${[['soon',`Próximos <span class="x-dk">${d.days} dias</span>`,0],['invoices','Faturas',0],['overdue','Atrasados',d.overdue.length]].map(([k,l,c])=>`<button type="button" role="tab" class="${k===tab?'on':''}" data-tab="${k}" aria-selected="${k===tab}"><span>${l}${c?` <b class="x-neg">${c}</b>`:''}</span></button>`).join('')}</div>
    ${Object.entries(P).map(([k,h])=>`<div role="tabpanel" data-panel="${k}" ${k===tab?'':'hidden'}>${h}</div>`).join('')}</div></div>`);
  const onKey=e=>{if(e.key==='Escape')closeModal(w);};document.addEventListener('keydown',onKey);
  new MutationObserver((_,o)=>{if(!document.contains(w)){document.removeEventListener('keydown',onKey);o.disconnect();}}).observe(document.body,{childList:true});
  $$('[data-tab]',w).forEach(b=>b.onclick=()=>{$$('[data-tab]',w).forEach(x=>{x.classList.toggle('on',x===b);x.setAttribute('aria-selected',String(x===b));});$$('[data-panel]',w).forEach(p=>p.hidden=p.dataset.panel!==b.dataset.tab);});
  $$('.settle-tx',w).forEach(b=>b.onclick=()=>{const t=state.transactions.find(x=>String(x.id)===b.dataset.id);if(!t)return;t.status=t.type==='income'?'Recebida':'Paga';syncDerived();save();const cur=$('[data-tab].on',w)?.dataset.tab;closeModal(w);render();openCommitmentsModal(cur);toast(t.type==='income'?'Recebimento confirmado.':'Pagamento confirmado.');});
  $$('.edit-commit',w).forEach(b=>b.onclick=()=>{closeModal(w);openTransactionEditor(Number(b.dataset.id));});
  $$('.pay-invoice',w).forEach(b=>b.onclick=()=>{closeModal(w);payCardInvoice(b.dataset.id);});
  setTimeout(()=>$('[data-tab].on',w)?.focus({preventScroll:true}),60);
}
function openAccountMovements(account){
 const items=accountLedgerEntries(account).sort((a,b)=>String(b.date).localeCompare(String(a.date)));
 const w=document.createElement('div');w.className='modal-backdrop';
 w.innerHTML=`<div class="modal account-movements-modal"><div class="modal-head"><div><h3>${escapeHTML(account)}</h3><p class="muted">Movimentações que alteram o saldo desta conta.</p></div><button class="icon-btn" id="xAccMov">${icon('close',{size:18})}</button></div><div class="modal-body"><div class="linked-movements">${items.length?items.map(e=>`<div class="linked-row"><div><strong>${escapeHTML(e.name)}</strong><small>${e.date?new Date(e.date+'T12:00:00').toLocaleDateString('pt-BR'):'Sem data'} · ${escapeHTML(e.category)}</small></div><strong class="${e.type==='income'?'positive':'negative'}">${e.type==='income'?'+':'-'} ${money(e.value)}</strong>${e.source==='transaction'?`<button class="secondary-btn compact unlink-account" data-id="${escapeHTML(e.sourceId)}">Desvincular</button>`:`<button class="secondary-btn compact unlink-card-payment" data-id="${escapeHTML(e.sourceId)}" title="Remove apenas o vínculo com esta conta">Desvincular</button>`}</div>`).join(''):'<div class="empty-state"><p>Nenhuma movimentação vinculada.</p></div>'}</div></div></div>`;
 document.body.appendChild(w);$('#xAccMov',w).onclick=()=>w.remove();
 $$('.unlink-account',w).forEach(b=>b.onclick=()=>{const t=state.transactions.find(x=>String(x.id)===String(b.dataset.id));if(t){t.account='';syncDerived();save();w.remove();render();toast('Movimentação desvinculada da conta.')}});
 $$('.unlink-card-payment',w).forEach(b=>b.onclick=()=>{const p=(state.cardPayments||[]).find(x=>String(x.id)===String(b.dataset.id));if(p){p.account='';syncDerived();save();w.remove();render();toast('Pagamento de fatura desvinculado da conta.')}});
}
function openBudgetCategoryDetails(category){
  const month=state.selectedMonth,model=budgetModel(month),row=model.rows.find(r=>String(r.category)===String(category));
  const isVariable=!!row?.variable;
  const items=(state.transactions||[]).filter(t=>t.type==='expense'&&String(t.category||'Sem categoria')===String(category)&&String(t.date||'').slice(0,7)===month)
    .sort((a,b)=>String(b.date).localeCompare(String(a.date)));
  const w=document.createElement('div');w.className='modal-backdrop';
  const limit=row?.limit!=null?Number(row.limit):null,used=items.reduce((a,t)=>a+Number(t.value||0),0),available=limit==null?null:limit-used;
  const usage=limit>0?used/limit*100:0;
  const situation=limit==null?'Limite não definido':usage>100?'Acima do limite':usage>=80?'Próximo do limite':'Dentro do planejamento';
  const situationClass=limit==null?'neutral':usage>100?'danger':usage>=80?'warning':'success';
  w.innerHTML=`<div class="modal budget-category-modal budget-category-modal-v2">
    <div class="modal-head">
      <div><span class="section-kicker">GERENCIAMENTO</span><h3>${escapeHTML(category)}</h3><p class="muted">${new Date(month+'-01T12:00:00').toLocaleDateString('pt-BR',{month:'long',year:'numeric'})}${isVariable?' · limite pela Distribuição Financeira':''}</p></div>
      <button class="icon-btn bc-close" aria-label="Fechar">${icon('close',{size:18})}</button>
    </div>
    <div class="modal-body">
      <div class="budget-modal-summary">
        <div><small>Limite</small><strong>${limit==null?'Não definido':money(limit)}</strong></div>
        <div><small>Realizado</small><strong>${money(used)}</strong></div>
        <div><small>Disponível</small><strong class="${available!=null&&available<0?'negative':''}">${available==null?'—':money(Math.max(0,available))}</strong></div>
        <div><small>Utilização</small><strong>${limit>0?pct.format(usage)+'%':'—'}</strong></div>
      </div>
      <div class="budget-modal-situation ${situationClass}"><span>${situation}</span>${limit>0?`<strong>${pct.format(usage)}% do limite</strong>`:'<strong>Configure um limite para acompanhar</strong>'}</div>
      <div class="category-detail-actions">
        ${isVariable?'<span class="field-help">O limite desta categoria é definido automaticamente pela Distribuição Financeira.</span>':`<button class="secondary-btn edit-category-limit" data-category="${escapeHTML(category)}">${limit==null?'Definir limite':'Alterar limite'}</button>`}
        <button class="secondary-btn edit-category-name" data-category="${escapeHTML(category)}">Editar categoria</button>
        <button class="danger-btn delete-category-from-budget" data-category="${escapeHTML(category)}">Excluir categoria</button>
      </div>
      <div class="linked-movements budget-linked-list">
        <div class="budget-linked-title">DESPESAS VINCULADAS <span>${items.length} ${items.length===1?'lançamento':'lançamentos'}</span></div>
        ${items.map(t=>`<div class="linked-row budget-linked-item" data-id="${t.id}">
          <div class="budget-linked-name"><strong>${escapeHTML(t.name)}</strong><small>${new Date(t.date+'T12:00:00').toLocaleDateString('pt-BR')}</small></div>
          <strong class="budget-linked-value">${money(t.value)}</strong>
          <div class="budget-linked-actions">
            <button class="secondary-btn compact change-tx-category" data-id="${t.id}">Alterar categoria</button>
            <button class="secondary-btn compact remove-tx-category" data-id="${t.id}">Remover da categoria</button>
            <button class="danger-btn compact delete-tx-from-category" data-id="${t.id}">Excluir despesa</button>
          </div>
        </div>`).join('')||'<div class="empty-state compact"><p>Nenhuma despesa vinculada neste mês.</p></div>'}
      </div>
    </div>
  </div>`;
  document.body.appendChild(w);
  const close=()=>w.remove();$('.bc-close',w).onclick=close;w.onclick=e=>{if(e.target===w)close()};
  const editName=$('.edit-category-name',w);if(editName)editName.onclick=()=>{close();openCategoryEditModal(category)};
  const editLimit=$('.edit-category-limit',w);if(editLimit)editLimit.onclick=()=>{close();openBudgetModal(category)};
  const delCat=$('.delete-category-from-budget',w);if(delCat)delCat.onclick=async ()=>{if(await askConfirm({title:'Excluir categoria?',text:`As despesas de "${category}" não serão apagadas; elas ficarão como "Sem categoria".`,ok:'Excluir',danger:true,iconName:'trash'})){deleteCategoryAndUnlink(category);close();}};
  $$('.change-tx-category',w).forEach(b=>b.onclick=()=>{close();openTransactionCategoryModal(Number(b.dataset.id))});
  $$('.remove-tx-category',w).forEach(b=>b.onclick=e=>{e.preventDefault();e.stopPropagation();const t=state.transactions.find(x=>Number(x.id)===Number(b.dataset.id));if(!t)return;t.category='Sem categoria';syncDerived();save();close();render();toast('Despesa removida da categoria e mantida no sistema.')});
  $$('.delete-tx-from-category',w).forEach(b=>b.onclick=async e=>{e.preventDefault();e.stopPropagation();if(await askConfirm({title:'Excluir despesa?',text:'Ela será removida do histórico e dos totais.',ok:'Excluir',danger:true,iconName:'trash'})){state.transactions=state.transactions.filter(x=>Number(x.id)!==Number(b.dataset.id));syncDerived();save();close();render();toast('Despesa excluída.')}});
}
function deleteCategoryAndUnlink(category){
  const name=String(category);state.transactions.forEach(t=>{if(String(t.category||'')===name)t.category='Sem categoria';});state.budgets=(state.budgets||[]).filter(b=>String(b.category)!==name);state.categories=(state.categories||[]).filter(c=>String(c.name)!==name);syncDerived();save();render();toast(`Categoria "${name}" excluída. As despesas foram preservadas sem categoria.`);
}
function openCategoryEditModal(category){
  const existing=(state.categories||[]).find(c=>String(c.name)===String(category));if(!existing){toast('Esta categoria é gerenciada automaticamente pelo sistema.');return;}
  const w=document.createElement('div');w.className='modal-backdrop';w.innerHTML=`<div class="modal small-modal"><div class="modal-head"><h3>Editar categoria</h3><button class="icon-btn cat-edit-close">${icon('close',{size:18})}</button></div><form id="categoryEditForm"><div class="modal-body"><div class="field"><label>Nome da categoria</label><input name="name" value="${escapeHTML(existing.name)}" required></div></div><div class="modal-actions"><button type="button" class="secondary-btn cat-edit-cancel">Cancelar</button><button class="primary-btn">Salvar</button></div></form></div>`;document.body.appendChild(w);
  const close=()=>w.remove();$('.cat-edit-close',w).onclick=close;$('.cat-edit-cancel',w).onclick=close;
  $('#categoryEditForm',w).onsubmit=e=>{e.preventDefault();const name=String(new FormData(e.target).get('name')||'').trim();if(!name)return;if((state.categories||[]).some(c=>c!==existing&&String(c.name).toLowerCase()===name.toLowerCase()))return toast('Já existe uma categoria com esse nome.');const old=existing.name;existing.name=name;state.transactions.forEach(t=>{if(String(t.category)===String(old))t.category=name});state.budgets.forEach(b=>{if(String(b.category)===String(old))b.category=name});save();close();render();toast('Categoria atualizada.');};
}
function openTransactionCategoryModal(id){
  const t=state.transactions.find(x=>Number(x.id)===Number(id));if(!t)return;const cats=(()=>{const base=(state.categories||[]).filter(c=>!/^reserva\s*de\s*emerg[eê]ncia$/i.test(String(c.name||''))&&(c.kind==='Despesa'||c.kind==='Ambos'));const names=new Set(base.map(c=>c.name));if(!names.has('Investimentos'))base.push({name:'Investimentos',kind:'Despesa'});if(!names.has('Lazer'))base.push({name:'Lazer',kind:'Despesa'});return base;})();
  const w=document.createElement('div');w.className='modal-backdrop';w.innerHTML=`<div class="modal small-modal"><div class="modal-head"><h3>Alterar categoria</h3><button class="icon-btn tx-cat-close">${icon('close',{size:18})}</button></div><form id="txCatForm"><div class="modal-body"><div class="field"><label>Nova categoria</label><select name="category"><option value="Sem categoria" ${t.category==='Sem categoria'?'selected':''}>Sem categoria</option>${cats.map(c=>`<option value="${escapeHTML(c.name)}" ${String(c.name)===String(t.category)?'selected':''}>${escapeHTML(c.name)}</option>`).join('')}</select></div></div><div class="modal-actions"><button type="button" class="secondary-btn tx-cat-cancel">Cancelar</button><button class="primary-btn">Mover despesa</button></div></form></div>`;document.body.appendChild(w);
  const close=()=>w.remove();$('.tx-cat-close',w).onclick=close;$('.tx-cat-cancel',w).onclick=close;$('#txCatForm',w).onsubmit=e=>{e.preventDefault();t.category=new FormData(e.target).get('category')||'Sem categoria';syncDerived();save();close();render();toast('Categoria da despesa atualizada.');};
}
function openSubscriptionModal(id=null){
  const existing=id?((state.subscriptions||[]).find(s=>String(s.id)===String(id))||null):null;
  const cats=(state.categories||[]).filter(c=>c.kind==='Despesa'||c.kind==='Ambos');
  const w=document.createElement('div');w.className='modal-backdrop';
  w.innerHTML=`<div class="modal small-modal subscription-modal">
    <div class="modal-head"><div><h3>${existing?'Editar assinatura':'Nova assinatura'}</h3><p class="muted">Entra sozinha no calendário e no orçamento</p></div><button class="icon-btn sub-close">${icon('close',{size:18})}</button></div>
    <form id="subscriptionForm"><div class="modal-body">
      <div class="form-grid">
        <div class="field full"><label>Nome</label><input name="name" required value="${escapeHTML(existing?.name||'')}" placeholder="Ex.: Netflix"></div>
        <div class="field"><label>Valor por mês</label><input name="monthly" type="number" min="0" step="0.01" required value="${existing?Number(existing.monthly||0):''}"></div>
        <div class="field"><label>Dia da cobrança</label><input name="dueDay" type="number" min="1" max="31" required value="${Number(existing?.dueDay)||1}"></div>
        <div class="field"><label>Categoria</label><select name="category"><option value="Assinaturas">Assinaturas</option>${cats.map(c=>`<option value="${escapeHTML(c.name)}" ${String(c.name)===String(existing?.category||'')?'selected':''}>${escapeHTML(c.name)}</option>`).join('')}</select></div>
        <div class="field"><label>Começou em</label><input name="startDate" type="date" required value="${escapeHTML(existing?.startDate||new Date().toLocaleDateString('en-CA'))}"></div>
        <div class="field full"><label>Status</label><select name="status"><option value="Ativa" ${String(existing?.status||'Ativa')==='Ativa'?'selected':''}>Ativa</option><option value="Cancelada" ${String(existing?.status||'')==='Cancelada'?'selected':''}>Cancelada</option></select></div>
      </div>
    </div><div class="modal-actions"><button type="button" class="secondary-btn sub-cancel">Cancelar</button><button class="primary-btn">${existing?'Salvar alterações':'Adicionar assinatura'}</button></div></form>
  </div>`;
  document.body.appendChild(w);
  const close=()=>w.remove();$('.sub-close',w).onclick=close;$('.sub-cancel',w).onclick=close;
  $('#subscriptionForm',w).onsubmit=e=>{
    e.preventDefault();const f=new FormData(e.target),name=String(f.get('name')||'').trim(),monthly=Number(f.get('monthly')||0),dueDay=Math.max(1,Math.min(31,Number(f.get('dueDay')||1)));
    if(!name||monthly<0)return;
    if(existing){Object.assign(existing,{name,monthly,dueDay,category:f.get('category')||'Assinaturas',startDate:f.get('startDate'),status:f.get('status')||'Ativa'});}
    else state.subscriptions.push({id:newId(),name,monthly,dueDay,category:f.get('category')||'Assinaturas',startDate:f.get('startDate'),status:f.get('status')||'Ativa',totalSpent:0});
    syncDerived();save();close();render();toast(existing?'Assinatura atualizada.':'Assinatura adicionada.');
  };
}
function toggleSubscription(id){
  const s=(state.subscriptions||[]).find(x=>String(x.id)===String(id));if(!s)return;
  const active=String(s.status||'Ativa').toLowerCase()==='ativa';s.status=active?'Cancelada':'Ativa';if(!active)s.cancelledAt=null;else s.cancelledAt=new Date().toLocaleDateString('en-CA');
  save();render();toast(active?'Assinatura cancelada.':'Assinatura reativada.');
}
function openCategoryModal(){
  const w=document.createElement('div');w.className='modal-backdrop';w.innerHTML=`<div class="modal small-modal"><div class="modal-head"><h3>Nova categoria</h3><button class="icon-btn new-cat-close">${icon('close',{size:18})}</button></div><form id="newCategoryForm"><div class="modal-body"><div class="field"><label>Nome</label><input name="name" required placeholder="Ex.: Transporte"></div><div class="field"><label>Tipo</label><select name="kind"><option value="Despesa">Despesa</option><option value="Ambos">Ambos</option><option value="Receita">Receita</option></select></div></div><div class="modal-actions"><button type="button" class="secondary-btn new-cat-cancel">Cancelar</button><button class="primary-btn">Adicionar categoria</button></div></form></div>`;document.body.appendChild(w);
  const close=()=>w.remove();$('.new-cat-close',w).onclick=close;$('.new-cat-cancel',w).onclick=close;
  $('#newCategoryForm',w).onsubmit=e=>{e.preventDefault();const f=new FormData(e.target),name=String(f.get('name')||'').trim(),kind=f.get('kind')||'Despesa';if(!name)return;if((state.categories||[]).some(c=>String(c.name).toLowerCase()===name.toLowerCase()))return toast('Essa categoria já existe.');state.categories.push({id:newId(),name,kind});save();close();render();toast('Categoria criada.');};
}
function openBudgetModal(categoryPreset=null){
  const current=categoryPreset?(state.budgets||[]).find(b=>String(b.month)===String(state.selectedMonth)&&String(b.category)===String(categoryPreset)):null,cats=(state.categories||[]).filter(c=>distributionVariableCategory(c.name)==null);
  const w=document.createElement('div');w.className='modal-backdrop';w.innerHTML=`<div class="modal"><div class="modal-head"><h3>${current?'Alterar orçamento':'Definir orçamento'}</h3><button class="icon-btn" id="xBud">${icon('close',{size:18})}</button></div><form id="budForm"><div class="modal-body"><div class="form-grid"><div class="field"><label>Mês</label><input name="month" type="month" value="${state.selectedMonth}" required></div><div class="field full"><label>Categoria</label><select name="category" required>${cats.map(c=>`<option value="${escapeHTML(c.name)}" ${String(c.name)===String(categoryPreset||'')?'selected':''}>${escapeHTML(c.name)}</option>`).join('')}</select><small class="field-help">Investimentos e Lazer usam automaticamente a Distribuição Financeira e não precisam de limite manual.</small></div><div class="field full"><label>Limite mensal</label><input name="limit" type="number" min="0" step="0.01" value="${current?Number(current.limit||0):''}" required></div></div></div><div class="modal-actions"><button class="primary-btn">Salvar orçamento</button></div></form></div>`;
  document.body.appendChild(w);$('#xBud',w).onclick=()=>w.remove();$('#budForm',w).onsubmit=e=>{e.preventDefault();const f=new FormData(e.target),month=f.get('month'),category=f.get('category'),limit=Number(f.get('limit')||0),old=(state.budgets||[]).find(b=>String(b.month)===String(month)&&String(b.category)===String(category));if(old)old.limit=limit;else state.budgets.push({id:newId(),month,category,limit});state.selectedMonth=month;save();w.remove();render();toast('Limite do orçamento atualizado.');};
}
function openReserveModal(aporte){
 const r=state.reserve||{current:0,target:0,essential:0,history:[]},today=new Date().toLocaleDateString('en-CA'),w=document.createElement('div');w.className='modal-backdrop';
 w.innerHTML=`<div class="modal"><div class="modal-head"><h3>${aporte?'Registrar aporte':'Configurar reserva'}</h3><button class="icon-btn" id="xRes">${icon('close',{size:18})}</button></div><form id="resForm"><div class="modal-body">${aporte?`<div class="form-grid"><div class="field"><label>Valor do aporte</label><input name="amount" type="number" min="0.01" step="0.01" required></div><div class="field"><label>Data</label><input name="date" type="date" value="${today}" required></div><div class="field"><label>Conta de origem</label><select name="account"><option value="">Sem conta por enquanto</option>${state.accounts.map(a=>`<option>${escapeHTML(a.name)}</option>`).join('')}</select></div><div class="field"><label>Status do aporte</label><select name="status"><option value="Pendente" selected>Planejado / ainda não paguei</option><option value="Paga">Já paguei</option></select><small class="field-help">O aporte fica planejado no mês escolhido. A conta bancária só muda quando você confirmar como pago.</small></div></div>`:`<div class="form-grid"><div class="field"><label>Meta total</label><input name="target" type="number" step="0.01" value="${Number(r.target)||''}" required></div><div class="field"><label>Despesa essencial mensal</label><input name="essential" type="number" step="0.01" value="${Number(r.essential)||''}" required></div></div>`}</div><div class="modal-actions"><button class="primary-btn">Salvar</button></div></form></div>`;
 document.body.appendChild(w);$('#xRes',w).onclick=()=>w.remove();$('#resForm',w).onsubmit=e=>{e.preventDefault();const f=new FormData(e.target);if(aporte){const amount=Number(f.get('amount')),date=f.get('date'),txId=newId(),entryId=txId;if(!(amount>0))return toast('Informe um valor válido.');state.transactions.unshift({id:txId,reserveEntryId:entryId,name:'Aporte - Reserva de emergência',type:'expense',value:amount,date,category:'Investimentos',account:f.get('account')||'',status:f.get('status')||'Pendente',payment:'conta',allocationType:'reserve',distributionType:'investment'});state.selectedMonth=String(date).slice(0,7);}else{r.target=Number(f.get('target'));r.essential=Number(f.get('essential'));state.reserve=r;}syncDerived();save();w.remove();render();toast(aporte?(f.get('status')==='Paga'?'Aporte registrado e conta debitada.':'Aporte planejado no mês. A conta só muda quando for pago.'):'Reserva configurada.');};
}
function openReserveWithdrawalModal(){
 const w=document.createElement('div');w.className='modal-backdrop';w.innerHTML=`<div class="modal"><div class="modal-head"><div><h3>Sacar da reserva</h3><p class="muted">O saque reduz a reserva e entra como receita na conta escolhida.</p></div><button class="icon-btn" id="xWithdraw">${icon('close',{size:18})}</button></div><form id="withdrawForm"><div class="modal-body"><div class="result-box"><p>Reserva disponível</p><strong>${money(state.reserve?.current||0)}</strong></div><div class="form-grid" style="margin-top:16px"><div class="field"><label>Valor do saque</label><input name="amount" type="number" min="0.01" max="${Number(state.reserve?.current||0)}" step="0.01" required></div><div class="field"><label>Data</label><input name="date" type="date" value="${new Date().toLocaleDateString('en-CA')}" required></div><div class="field full"><label>Conta que receberá</label><select name="account" required><option value="">Selecione</option>${state.accounts.map(a=>`<option>${escapeHTML(a.name)}</option>`).join('')}</select></div></div></div><div class="modal-actions"><button class="primary-btn">Confirmar saque</button></div></form></div>`;document.body.appendChild(w);$('#xWithdraw',w).onclick=()=>w.remove();$('#withdrawForm',w).onsubmit=e=>{e.preventDefault();const f=new FormData(e.target),amount=Number(f.get('amount'));if(!(amount>0)||amount>Number(state.reserve?.current||0))return toast('Valor de saque inválido.');const id=newId();state.transactions.unshift({id,reserveEntryId:id,reserveAction:'withdrawal',name:'Saque da reserva',type:'income',value:amount,date:f.get('date'),category:'Investimentos',account:f.get('account'),status:'Recebida',payment:'conta',allocationType:'reserve',distributionType:'investment'});state.selectedMonth=String(f.get('date')).slice(0,7);syncDerived();save();w.remove();render();toast('Saque registrado e conta atualizada.');};
}

const CARD_COLORS=['#6c4cf5','#168fd2','#13a67a','#d64a62','#d98b18','#202733'];
function safeColor(c,fallback='#6c4cf5'){return /^#[0-9a-f]{6}$/i.test(String(c||''))?c:fallback;}
// Cor para usar dentro de style="...": só aceita hex, rgb/hsl numéricos ou var(--nome). Qualquer outra coisa vira o padrão.
function safeCss(c,fallback='#6c4cf5'){const v=String(c||'').trim();return /^(#[0-9a-f]{3,8}|(rgb|hsl)a?\([0-9\s.,%/]+\)|var\(--[a-z0-9-]+\))$/i.test(v)?v:fallback;}
function openCardModal(existingId=null){
  const ex=existingId!=null&&typeof existingId!=='object'?(state.cards||[]).find(c=>String(c.id)===String(existingId)):null;
  const cur=ex?.style==='black'?'black':safeColor(ex?.color,CARD_COLORS[0]),NM=['Violeta','Azul','Verde','Vermelho','Âmbar','Grafite'];
  const f=(l,n,a='',v='',full='')=>`<div class="field ${full}"><label for="cd-${n}">${l}</label><input id="cd-${n}" name="${n}" ${a} value="${escapeHTML(v??'')}"></div>`;
  const wrap=modal(`<div class="modal x-cdm" role="dialog" aria-modal="true" aria-labelledby="cdTitle"><div class="modal-head"><div><h3 id="cdTitle">${ex?'Editar cartão':'Novo cartão'}</h3><p class="muted">Nunca pedimos o número completo</p></div><button type="button" class="icon-btn modal-x" aria-label="Fechar">${icon('close',{size:18})}</button></div><form id="cardForm"><div class="modal-body">
    <div class="x-cdp" id="cardPreview" aria-hidden="true"></div>
    <div class="x-c" style="gap:10px" role="radiogroup" aria-label="Estilo do cartão"><span class="x-lb" style="margin:0">Estilo do cartão</span><div class="x-sty">${CARD_COLORS.map((v,i)=>`<label style="--c:${v}"><input type="radio" name="color" value="${v}" ${v===cur?'checked':''} aria-label="${NM[i]}"><i></i></label>`).join('')}<label class="is-bk"><input type="radio" name="color" value="black" ${cur==='black'?'checked':''} aria-label="Black"><i>BLACK</i></label></div></div>
    <div class="form-grid">${f('Nome do cartão','name','required maxlength="60" placeholder="Ex.: Nubank"',ex?.name,'full')}<div class="field"><label for="cd-brand">Bandeira</label><select id="cd-brand" name="brand">${['Mastercard','Visa','Elo','Amex','Hipercard'].map(b=>`<option ${ex?.brand===b?'selected':''}>${b}</option>`).join('')}</select></div>${f('4 últimos números','last4','type="text" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" autocomplete="off" required placeholder="0000"',ex?.last4)}${f('Limite','limit','type="number" min="0.01" step="0.01" inputmode="decimal" required placeholder="0,00"',ex?Number(ex.limit||0):'')}${f('Nome no cartão','holder','maxlength="60" required',ex?.holder||userName())}${f('Fecha no dia','closeDay','type="number" min="1" max="31" inputmode="numeric"',ex?.closeDay)}${f('Vence no dia','due','type="number" min="1" max="31" inputmode="numeric"',ex?.due)}</div></div><div class="modal-actions"><button type="button" class="secondary-btn modal-x">Cancelar</button><button class="primary-btn">${ex?'Salvar alterações':'Salvar cartão'}</button></div></form></div>`);
  const form=$('#cardForm',wrap),read=()=>{const d=new FormData(form),st=String(d.get('color')),name=String(d.get('name')||'').trim();return {name,bank:ex&&ex.name===name?ex.bank||'':'',brand:d.get('brand'),limit:Number(d.get('limit')||0),closeDay:d.get('closeDay'),due:d.get('due'),holder:String(d.get('holder')||'').trim(),color:st==='black'?'#202733':safeColor(st),style:st==='black'?'black':'',last4:String(d.get('last4')||'').replace(/\D/g,'').slice(0,4)};};
  const show=()=>{const c=read();$('#cardPreview',wrap).innerHTML=creditCardHTML({...ex,...c,name:c.name||'Seu cartão'});};
  form.oninput=e=>{if(e.target.name==='last4')e.target.value=e.target.value.replace(/\D/g,'').slice(0,4);show();};form.onchange=show;show();
  form.onsubmit=e=>{
    e.preventDefault();const c=read(),day=v=>v===''||(Number(v)>=1&&Number(v)<=31);
    if(!c.name)return toast('Informe o nome do cartão.');if(c.last4.length!==4)return toast('Informe os 4 últimos números do cartão.');if(!Number.isFinite(c.limit)||c.limit<=0)return toast('Informe um limite válido para o cartão.');if(!day(c.closeDay)||!day(c.due))return toast('Os dias de fechamento e vencimento devem estar entre 1 e 31.');
    if(ex)Object.assign(ex,c);else{const id=newId();state.cards.unshift({id,...c,invoice:0,available:c.limit,status:'Ativa'});state.preferences=state.preferences||{};if(!state.preferences.primaryCardId)state.preferences.primaryCardId=id;}
    syncDerived();save();closeModal(wrap);render();toast(ex?'Cartão atualizado.':'Cartão salvo.');
  };
}

function openAccountModal(existingName=null){
  const existing=typeof existingName==='string'?(state.accounts||[]).find(a=>a.name===existingName):null;
  const types=['Conta corrente','Conta poupança','Conta digital','Conta salário','Carteira / dinheiro','Corretora'];
  const linked=existing?accountLedgerEntries(existing.name).length:0;
  const w=modal(`<div class="modal small-modal"><div class="modal-head"><div><h3>${existing?'Editar conta':'Nova conta'}</h3><p class="muted">${existing?`${linked} movimentaç${linked===1?'ão vinculada':'ões vinculadas'}.`:'O saldo atual é calculado a partir do saldo inicial'}</p></div><button class="icon-btn modal-x" aria-label="Fechar">${icon('close',{size:18})}</button></div><form id="accountForm"><div class="modal-body"><div class="form-grid">
    <div class="field full"><label for="accName">Nome da conta</label><input id="accName" name="name" required maxlength="60" value="${escapeHTML(existing?.name||'')}" placeholder="Ex.: Nubank, Itaú, Carteira"></div>
    <div class="field"><label for="accType">Tipo</label><select id="accType" name="type">${types.map(t=>`<option ${existing?.type===t?'selected':''}>${t}</option>`).join('')}</select></div>
    <div class="field"><label for="accBank">Instituição <span class="optional-label">(opcional)</span></label><input id="accBank" name="bank" maxlength="60" value="${escapeHTML(existing?.bank||'')}"></div>
    <div class="field full"><label for="accOpening">Saldo inicial</label><input id="accOpening" name="openingBalance" type="number" step="0.01" inputmode="decimal" value="${existing?Number(existing.openingBalance||0):0}" required><small class="field-help">Quanto havia na conta antes dos lançamentos no sistema.</small></div>
  </div></div><div class="modal-actions">${existing?'<button type="button" class="danger-btn acc-delete">Excluir conta</button>':''}<button type="button" class="secondary-btn modal-x">Cancelar</button><button class="primary-btn">${existing?'Salvar alterações':'Criar conta'}</button></div></form></div>`);
  const del=$('.acc-delete',w);
  if(del)del.onclick=async ()=>{
    if(!await confirmDelete(`Excluir a conta "${existing.name}"? ${linked?`As ${linked} movimentações vinculadas serão mantidas, mas ficarão sem conta.`:''}`))return;
    state.transactions.forEach(t=>{if(t.account===existing.name)t.account='';});
    (state.cardPayments||[]).forEach(p=>{if(p.account===existing.name)p.account='';});
    if(state.preferences?.defaultAccount===existing.name)state.preferences.defaultAccount='';
    state.accounts=state.accounts.filter(a=>a!==existing);
    syncDerived();save();closeModal(w);render();toast('Conta excluída. Movimentações preservadas.');
  };
  $('#accountForm',w).onsubmit=e=>{
    e.preventDefault();const f=new FormData(e.target),name=String(f.get('name')||'').trim(),opening=Number(f.get('openingBalance'));
    if(!name)return toast('Informe o nome da conta.');
    if(!Number.isFinite(opening))return toast('Informe um saldo inicial válido.');
    if((state.accounts||[]).some(a=>a!==existing&&a.name.toLowerCase()===name.toLowerCase()))return toast('Já existe uma conta com esse nome.');
    const data={name,type:f.get('type'),bank:String(f.get('bank')||'').trim(),openingBalance:opening,initialBalanceExplicit:true};
    if(existing){
      const old=existing.name;Object.assign(existing,data);
      // As movimentações referenciam a conta pelo nome: renomear precisa atualizar os vínculos.
      if(old!==name){state.transactions.forEach(t=>{if(t.account===old)t.account=name;});(state.cardPayments||[]).forEach(p=>{if(p.account===old)p.account=name;});if(state.preferences?.defaultAccount===old)state.preferences.defaultAccount=name;}
    }else state.accounts.push({id:newId(),...data});
    syncDerived();save();closeModal(w);render();toast(existing?'Conta atualizada.':'Conta criada.');
  };
}
function openTxAccountModal(id){const t=(state.transactions||[]).find(x=>Number(x.id)===Number(id));if(!t)return;const w=document.createElement('div');w.className='modal-backdrop';w.innerHTML=`<div class="modal small-modal"><div class="modal-head"><h3>Vincular conta</h3><button class="icon-btn" id="xLinkAcc">${icon('close',{size:18})}</button></div><form id="linkAccForm"><div class="modal-body"><div class="field"><label>Conta vinculada</label><select name="account"><option value="">Sem conta</option>${state.accounts.map(a=>`<option value="${escapeHTML(a.name)}" ${a.name===t.account?'selected':''}>${escapeHTML(a.name)}</option>`).join('')}</select><small class="field-help">Selecione “Sem conta” para desvincular.</small></div></div><div class="modal-actions"><button class="primary-btn">Salvar vínculo</button></div></form></div>`;document.body.appendChild(w);$('#xLinkAcc',w).onclick=()=>w.remove();$('#linkAccForm',w).onsubmit=e=>{e.preventDefault();t.account=new FormData(e.target).get('account')||'';syncDerived();save();w.remove();render();toast(t.account?'Movimentação vinculada à conta.':'Movimentação desvinculada.');};}
const DEFAULT_CATEGORIES={expense:['Alimentação','Moradia','Transporte','Saúde','Educação','Compras','Contas da casa'],income:['Salário','Renda extra','Rendimentos','Outras receitas']};
function ensureCategory(name,type){
  const n=String(name||'').trim();if(!n||n==='Sem categoria'||distributionVariableCategory(n))return;
  if(!(state.categories||[]).some(c=>String(c.name).toLowerCase()===n.toLowerCase()))state.categories.push({id:newId(),name:n,kind:type==='income'?'Receita':'Despesa'});
}
function txCategoryOptions(type){
  const own=categoryOptions(type),names=new Set((state.categories||[]).map(c=>String(c.name).toLowerCase()));
  const extra=(DEFAULT_CATEGORIES[type]||[]).filter(n=>!names.has(n.toLowerCase())).map(n=>`<option value="${n}">${n}</option>`).join('');
  return `<option value="">Selecione uma categoria</option>${own}${extra}<option value="__new">＋ Criar nova categoria…</option>`;
}
function addMonthsToDate(iso,n){const [y,m,d]=iso.split('-').map(Number),target=new Date(y,m-1+n,1,12),last=new Date(target.getFullYear(),target.getMonth()+1,0).getDate();target.setDate(Math.min(d,last));return target.toLocaleDateString('en-CA');}
// Fatura em que uma compra feita hoje cai: fechamento (closeDay) e vencimento (due) do cartão.
// Compra no dia do fechamento ou depois entra na fatura seguinte. Sem dia de vencimento cadastrado, devolve null.
function cardDueFor(card,from=new Date()){
  const due=Math.round(Number(card?.due||0)),close=Math.round(Number(card?.closeDay||0));
  if(!(due>=1&&due<=31))return null;
  const d=from.getDate();let closeOffset=0,dueOffset=0;
  if(close>=1&&close<=31){if(d>=close)closeOffset=1;dueOffset=closeOffset+(due<=close?1:0);}
  else dueOffset=d>due?1:0;
  const at=(off,day)=>{const base=new Date(from.getFullYear(),from.getMonth()+off,1,12),last=new Date(base.getFullYear(),base.getMonth()+1,0).getDate();return new Date(base.getFullYear(),base.getMonth(),Math.min(day,last),12);};
  const dueDate=at(dueOffset,due),closeDate=close>=1&&close<=31?at(closeOffset,close):null;
  const iso=x=>`${x.getFullYear()}-${String(x.getMonth()+1).padStart(2,'0')}-${String(x.getDate()).padStart(2,'0')}`;
  const br=x=>`${String(x.getDate()).padStart(2,'0')}/${String(x.getMonth()+1).padStart(2,'0')}`;
  return {due:iso(dueDate),dueLabel:br(dueDate),closeLabel:closeDate?br(closeDate):'',monthName:dueDate.toLocaleDateString('pt-BR',{month:'long'})};
}
// O que o histórico da pessoa diz sobre uma descrição parecida (categoria, tipo, conta, valor típico, cartão).
function txHistoryHint(name,type){
  const norm=s=>String(s||'').normalize('NFD').replace(/[̀-ͯ]/g,'').toLowerCase().replace(/\(\d+\/\d+\)/g,'').replace(/[^a-z0-9 ]/g,' ').replace(/\s+/g,' ').trim();
  const q=norm(name);if(q.length<3)return null;
  const toks=q.split(' ').filter(w=>w.length>2);
  const list=(state.transactions||[]).filter(t=>t.type===type&&t.name&&!t.legacyCardPayment).map(t=>({t,n:norm(t.name)}))
    .filter(({n})=>n===q||n.startsWith(q)||(n.length>=4&&q.startsWith(n))||(toks.length&&toks.every(w=>n.includes(w))));
  if(!list.length)return null;
  list.sort((a,b)=>String(b.t.date).localeCompare(String(a.t.date)));
  const recent=list.slice(0,8).map(x=>x.t);
  const top=arr=>{const m=new Map();arr.filter(Boolean).forEach(v=>m.set(v,(m.get(v)||0)+1));return [...m.entries()].sort((a,b)=>b[1]-a[1])[0]?.[0]||'';};
  const vals=recent.map(t=>Number(t.value)).filter(v=>v>0).sort((a,b)=>a-b);
  const cardTx=recent.filter(t=>t.payment==='cartao');
  return {count:list.length,category:top(recent.map(t=>t.category)),dist:top(recent.map(t=>t.distributionType)),
    account:top(recent.filter(t=>t.payment!=='cartao').map(t=>t.account)),payment:cardTx.length>recent.length/2?'cartao':'conta',
    cardId:top(cardTx.map(t=>String(t.cardId))),value:vals.length?vals[Math.floor(vals.length/2)]:0};
}

// ---- Nova movimentação: começa só com descrição, valor e forma de pagamento; o resto aparece conforme a escolha ------
function openTransactionModal(preset={}){
  const iso=x=>x.toLocaleDateString('en-CA'),today=iso(new Date()),yest=iso(new Date(Date.now()-864e5));
  const cards=state.cards||[],accounts=state.accounts||[];
  const pickCard=cards.find(c=>String(c.id)===String(state.preferences?.primaryCardId))||cards[0]||null;
  const defAcc=state.preferences?.defaultAccount||(accounts.length===1?accounts[0].name:'');
  const d={type:preset.type==='income'?'income':'expense',pay:'conta',name:'',value:'',date:today,dateManual:false,category:'',catAuto:false,dist:'fixed',distManual:false,
    account:defAcc,accountManual:false,status:'',statusManual:false,repeat:'1',goalId:'',card:pickCard?String(pickCard.id):'',inst:1,instCustom:false,touchedValue:false,suggested:null};
  const wrap=modal(`<div class="modal tx-modal tx-flow" role="dialog" aria-modal="true" aria-labelledby="txTitle">
    <div class="modal-head"><div><h3 id="txTitle">Nova movimentação</h3><p class="muted" id="txSub"></p></div><button class="icon-btn modal-x" aria-label="Fechar">${icon('close',{size:18})}</button></div>
    <form id="txForm" novalidate><div class="modal-body">
      <div class="tx-modes" role="tablist" aria-label="Tipo de movimentação"><button type="button" role="tab" data-type="expense">Despesa</button><button type="button" role="tab" data-type="income">Receita</button></div>
      <div class="tx-fields" id="txFields"></div>
      <p class="form-error" id="txError" role="alert" hidden></p>
    </div><div class="modal-actions"><button type="button" class="secondary-btn modal-x">Cancelar</button><button class="primary-btn" id="txSave">Salvar movimentação</button></div></form></div>`);
  const q=s=>wrap.querySelector(s),qa=s=>[...wrap.querySelectorAll(s)];
  const fields=q('#txFields'),err=q('#txError');
  const mType=()=>d.type,isCard=()=>d.type==='expense'&&d.pay==='cartao';
  const layoutKey=()=>d.type==='income'?'income':(d.pay||'start');
  const money=v=>fmt.format(Number(v)||0);
  const selCard=()=>cards.find(c=>String(c.id)===String(d.card))||null;

  // ---------- peças do formulário ----------
  const B={
    name:()=>`<div class="tx-f full"><label for="txName">Descrição</label><input id="txName" maxlength="120" autocomplete="off" placeholder="${mType()==='income'?'Ex.: Salário':'Ex.: Supermercado'}" value="${escapeHTML(d.name)}"><div class="tx-ai" id="txAi" aria-live="polite" hidden></div></div>`,
    value:()=>`<div class="tx-f full x-val"><label for="txValue">${isCard()?'Valor total da compra':'Valor'}</label><div class="tx-money"><span>R$</span><input id="txValue" type="number" min="0.01" step="0.01" inputmode="decimal" placeholder="0,00" value="${escapeHTML(d.value)}"></div></div>`,
    pay:()=>`<div class="tx-f full"><label id="txPayLabel">Forma de pagamento</label><div class="seg pay-seg" id="txPaySeg" role="group" aria-labelledby="txPayLabel"><button type="button" data-pay="conta">Conta</button><button type="button" data-pay="cartao" ${cards.length?'':'disabled title="Cadastre um cartão primeiro"'}>Cartão de crédito</button></div></div>`,
    date:()=>`<div class="tx-f"><label for="txDate">Data</label><div class="date-quick"><button type="button" data-d="${today}">Hoje</button><button type="button" data-d="${yest}">Ontem</button><input id="txDate" type="date" value="${d.date}" aria-label="Outra data"></div></div>`,
    due:()=>`<div class="tx-f full"><label>Vencimento da fatura</label><div class="invoice-due"><span class="invoice-ico">${icon('calendar',{size:20})}</span><div><b id="txDueText"></b><small id="txDueSub"></small></div><button type="button" id="txDueEdit">Alterar</button></div><input id="txDate" type="date" value="${d.date}" aria-label="Data do vencimento da fatura" hidden></div>`,
    category:()=>`<div class="tx-f"><label for="txCategorySelect">Categoria</label><select id="txCategorySelect">${txCategoryOptions(mType())}</select><input id="txNewCat" maxlength="60" placeholder="Nome da nova categoria (Enter para criar)" hidden></div>`,
    dist:()=>`<div class="tx-f"><label for="txDist">Tipo de despesa</label><select id="txDist"><option value="fixed">Despesa fixa</option><option value="investment">Investimento</option><option value="leisure">Lazer</option></select></div>`,
    account:()=>`<div class="tx-f"><label for="txAccount">${mType()==='income'?'Conta que recebeu':'Conta'}</label><select id="txAccount"><option value="">Sem conta</option>${accounts.map(a=>`<option value="${escapeHTML(a.name)}">${escapeHTML(a.name)}</option>`).join('')}</select></div>`,
    status:()=>{const inc=mType()==='income';return `<div class="tx-f"><label>Situação</label><div class="seg" id="txStatusSeg" role="group" aria-label="Situação"><button type="button" data-v="${inc?'Recebida':'Paga'}">${inc?'Recebida':'Paga'}</button><button type="button" data-v="Pendente">Pendente</button></div></div>`;},
    repeat:()=>`<div class="tx-f"><label for="txRepeat">Repetir</label><select id="txRepeat"><option value="1">Não repetir</option>${[2,3,6,12,24].map(n=>`<option value="${n}">Mensalmente por ${n} meses</option>`).join('')}</select></div>`,
    goal:()=>`<div class="tx-f full"><label for="txGoal">Meta vinculada <span class="optional-label">(opcional)</span></label><select id="txGoal"><option value="">Nenhuma meta</option>${(state.goals||[]).map(g=>`<option value="${escapeHTML(g.id)}">${escapeHTML(g.name)}</option>`).join('')}</select></div>`,
    cardPick:()=>`<div class="tx-f full"><label id="txCardLabel">Qual cartão?</label><div class="card-picker" role="radiogroup" aria-labelledby="txCardLabel">${cards.map(c=>`<label class="mini-card" title="${escapeHTML(c.name||c.bank||'Cartão')}"><input type="radio" name="card" value="${escapeHTML(c.id)}" ${String(c.id)===String(d.card)?'checked':''} aria-label="${escapeHTML(c.name||c.bank||'Cartão')}"><span class="mini-card-body">${creditCardHTML(c)}</span></label>`).join('')}</div></div>`,
    inst:()=>`<div class="tx-f full"><label>Parcelas</label><div class="chips" id="txInstChips" role="group" aria-label="Parcelas">${[1,2,3,4,5,6,8,10,12].map(n=>`<button type="button" data-n="${n}">${n===1?'À vista':n+'x'}</button>`).join('')}<button type="button" data-n="0">Outro</button></div><div class="inst-custom" id="txInstCustomBox" hidden><input id="txInstCustom" type="number" min="2" max="48" inputmode="numeric" placeholder="Nº de parcelas (2 a 48)"></div><small class="tx-help" id="txInstHelp"></small></div>`,
  };
  // Cada layout fecha as linhas (campos largos ou pares), sem células vazias.
  const LAYOUT={
    start:['value','pay','name'],
    conta:['value','pay','name','category','date','account','status','repeat','dist','goal'],
    cartao:['value','pay','name','cardPick','inst','category','dist','due'],
    income:['value','name','category','date','account','status','repeat'],
  };
  const SUB={start:'Comece por descrição, valor e forma de pagamento',conta:'Despesa na conta',cartao:'Despesa no cartão de crédito',income:'Registrar uma receita'};

  // ---------- estado ↔ tela ----------
  const syncStatus=()=>{
    if(isCard())return;
    if(!d.statusManual)d.status=d.date>today?'Pendente':(mType()==='income'?'Recebida':'Paga');
    qa('#txStatusSeg button').forEach(b=>b.classList.toggle('active',b.dataset.v===d.status));
  };
  const syncDate=()=>{
    const el=q('#txDate');if(el)el.value=d.date;
    qa('.date-quick button').forEach(b=>b.classList.toggle('active',b.dataset.d===d.date));
    if(isCard()){
      const c=selCard(),r=c&&cardDueFor(c),[y,m,dd]=d.date.split('-');
      const t=q('#txDueText'),s=q('#txDueSub');
      if(t)t.textContent=`${dd}/${m}/${y}`;
      if(s){
        const monthName=new Date(Number(y),Number(m)-1,1,12).toLocaleDateString('pt-BR',{month:'long'}),n=d.inst;
        s.textContent=(r||d.dateManual)?`Fatura de ${monthName}${r&&!d.dateManual&&r.closeLabel?` · fecha em ${r.closeLabel}`:''}${n>1?` · última parcela em ${addMonthsToDate(d.date,n-1).split('-').reverse().slice(0,2).join('/')}`:''}`:'Defina o dia de vencimento no cartão para preencher sozinho';
      }
    }
    syncStatus();
  };
  const applyDue=()=>{if(!isCard())return;const c=selCard(),r=c&&cardDueFor(c);if(r&&!d.dateManual)d.date=r.due;else if(!r&&!d.dateManual)d.date=today;syncDate();};
  const syncInst=()=>{
    qa('#txInstChips button').forEach(b=>{const n=Number(b.dataset.n);b.classList.toggle('active',n?n===d.inst&&!d.instCustom:!!d.instCustom);});
    const box=q('#txInstCustomBox');if(box)box.hidden=!d.instCustom;
    const v=Number(d.value)||0,help=q('#txInstHelp');
    if(help)help.textContent=d.inst>1&&v>0?`${d.inst}x de ${money(v/d.inst)} — uma parcela em cada fatura`:(d.inst===1?'Compra à vista: entra inteira na fatura.':'');
    syncDate();
  };
  const refreshCategory=()=>{
    const sel=q('#txCategorySelect');if(!sel)return;
    if(d.category&&![...sel.options].some(o=>o.value===d.category)){const o=document.createElement('option');o.value=d.category;o.textContent=d.category;sel.insertBefore(o,sel.lastElementChild);}
    sel.value=d.category||'';
  };
  const pushDraftToDom=()=>{
    refreshCategory();
    const set=(id,v)=>{const e=q(id);if(e)e.value=v;};
    set('#txDist',d.dist);set('#txRepeat',d.repeat);set('#txGoal',d.goalId);
    const acc=q('#txAccount');if(acc)acc.value=accounts.some(a=>a.name===d.account)?d.account:'';
    qa('#txPaySeg button').forEach(b=>{const on=b.dataset.pay===d.pay;b.classList.toggle('active',on);b.setAttribute('aria-pressed',on);});
    syncInst();syncStatus();
  };
  const draw=(reveal=false)=>{
    const key=layoutKey();
    qa('.tx-modes button').forEach(b=>{const on=b.dataset.type===d.type;b.classList.toggle('active',on);b.setAttribute('aria-selected',on);});
    q('#txSub').textContent=SUB[key];
    fields.innerHTML=LAYOUT[key].map(k=>B[k]()).join('');
    fields.dataset.layout=key;
    if(reveal)[...fields.children].slice(d.type==='income'?2:3).forEach(c=>c.classList.add('tx-reveal'));
    pushDraftToDom();
    if(isCard())applyDue();
    err.hidden=true;
    if(d.name)applyAI();
  };
  const setPay=v=>{
    if(v==='cartao'&&!cards.length)return;
    d.pay=v;
    if(v==='cartao')d.dateManual=false;else if(!d.dateManual)d.date=today;
    draw(true);
  };
  const setType=t=>{
    if(t===d.type)return;
    d.type=t;d.category='';d.catAuto=false;d.statusManual=false;d.suggested=null;
    if(!d.dateManual)d.date=today;
    draw(false);
  };

  // ---------- IA: completa com base no histórico ----------
  let aiTimer=null;
  const applyAI=()=>{
    const ai=q('#txAi');if(!ai)return;
    const name=d.name.trim();
    if(name.length<3){ai.hidden=true;ai.innerHTML='';return;}
    const h=txHistoryHint(name,mType()),filled=[];
    const learned=!h?.category?getMind().suggestCategory(name,mType()):null;
    const cat=h?.category||learned?.category||'';
    if(cat&&(!d.category||d.catAuto)){d.category=cat;d.catAuto=true;d.suggested=cat;refreshCategory();filled.push(cat);}
    if(h&&mType()==='expense'){
      if(h.dist&&!d.distManual){d.dist=h.dist;const e=q('#txDist');if(e)e.value=h.dist;}
      if(d.pay!=='cartao'&&h.account&&!d.accountManual&&accounts.some(a=>a.name===h.account)){d.account=h.account;const e=q('#txAccount');if(e)e.value=h.account;filled.push(h.account);}
    }
    if(h&&mType()==='income'&&h.account&&!d.accountManual&&accounts.some(a=>a.name===h.account)){d.account=h.account;const e=q('#txAccount');if(e)e.value=h.account;filled.push(h.account);}
    if(h?.value&&!d.touchedValue){d.value=h.value.toFixed(2);const e=q('#txValue');if(e)e.value=d.value;filled.push(money(h.value));syncInst();}
    let pill='';
    if(h&&mType()==='expense'){
      const hc=cards.find(c=>String(c.id)===h.cardId);
      if(h.payment==='cartao'&&hc&&!(d.pay==='cartao'&&String(d.card)===String(hc.id)))pill=`<button type="button" class="tx-ai-pill" data-ai-card="${escapeHTML(hc.id)}">Costuma ser no cartão ${escapeHTML(hc.name)} — usar</button>`;
      else if(h.payment==='conta'&&!d.pay)pill=`<button type="button" class="tx-ai-pill" data-ai-pay="conta">Costuma ser na conta — usar</button>`;
    }
    if(!filled.length&&!pill){ai.hidden=true;ai.innerHTML='';return;}
    ai.hidden=false;
    ai.innerHTML=`<span>✦ ${filled.length?`Completei pelo seu histórico: <b>${filled.map(escapeHTML).join(' · ')}</b>`:'Sugestão do seu histórico'}</span>${pill}`;
  };

  // ---------- eventos ----------
  q('.tx-modes').addEventListener('click',e=>{const b=e.target.closest('[data-type]');if(b)setType(b.dataset.type);});
  fields.addEventListener('click',e=>{
    const t=e.target;
    const pb=t.closest('#txPaySeg button');if(pb){if(!pb.disabled&&pb.dataset.pay!==d.pay)setPay(pb.dataset.pay);return;}
    const dq=t.closest('.date-quick button[data-d]');if(dq){d.date=dq.dataset.d;d.dateManual=true;syncDate();return;}
    const sg=t.closest('#txStatusSeg button');if(sg){d.status=sg.dataset.v;d.statusManual=true;syncStatus();return;}
    const ic=t.closest('#txInstChips button');if(ic){const n=Number(ic.dataset.n);if(n){d.inst=n;d.instCustom=false;}else{d.instCustom=true;if(d.inst<2)d.inst=2;const i=q('#txInstCustom');if(i){i.value=d.inst;i.focus();}}syncInst();return;}
    if(t.closest('#txDueEdit')){const i=q('#txDate');if(i){i.hidden=!i.hidden;if(!i.hidden){i.focus();try{i.showPicker?.();}catch{}}}return;}
    const pc=t.closest('[data-ai-card]');if(pc){d.card=pc.dataset.aiCard;if(d.pay==='cartao'){d.dateManual=false;draw(false);}else setPay('cartao');return;}
    const pp=t.closest('[data-ai-pay]');if(pp){setPay(pp.dataset.aiPay);return;}
  });
  fields.addEventListener('input',e=>{
    const t=e.target;
    if(t.id==='txName'){d.name=t.value;clearTimeout(aiTimer);aiTimer=setTimeout(applyAI,250);}
    else if(t.id==='txValue'){d.value=t.value;d.touchedValue=true;syncInst();}
    else if(t.id==='txDate'){if(/^\d{4}-\d{2}-\d{2}$/.test(t.value)){d.date=t.value;d.dateManual=true;syncDate();}}
    else if(t.id==='txInstCustom'){const n=Math.max(2,Math.min(48,Math.round(Number(t.value)||2)));d.inst=n;syncInst();}
  });
  fields.addEventListener('change',e=>{
    const t=e.target;
    if(t.id==='txCategorySelect'){
      const nc=q('#txNewCat');
      if(t.value==='__new'){nc.hidden=false;nc.focus();d.category='';d.catAuto=false;return;}
      nc.hidden=true;d.category=t.value;d.catAuto=false;
      if(d.suggested)getMind().recordCategoryOutcome(d.suggested,t.value);
    }
    else if(t.id==='txDist'){d.dist=t.value;d.distManual=true;}
    else if(t.id==='txAccount'){d.account=t.value;d.accountManual=true;}
    else if(t.id==='txRepeat')d.repeat=t.value;
    else if(t.id==='txGoal')d.goalId=t.value;
    else if(t.name==='card'){d.card=t.value;d.dateManual=false;applyDue();}
  });
  fields.addEventListener('keydown',e=>{
    if(e.target.id==='txNewCat'&&e.key==='Enter'){
      e.preventDefault();const n=e.target.value.trim().slice(0,60);if(!n)return;
      d.category=n;d.catAuto=false;e.target.hidden=true;e.target.value='';
      const sel=q('#txCategorySelect');const o=document.createElement('option');o.value=n;o.textContent=n;sel.insertBefore(o,sel.lastElementChild);sel.value=n;
    }
  });
  fields.addEventListener('focusout',e=>{if(e.target.id==='txNewCat'&&!e.target.hidden&&!e.target.value.trim()){e.target.hidden=true;const sel=q('#txCategorySelect');sel.value=d.category||'';}});

  // ---------- salvar ----------
  q('#txForm').onsubmit=e=>{
    e.preventDefault();
    const type=mType(),isExpense=type==='expense',card=isCard(),total=Number(d.value),name=d.name.trim(),date=d.date,category=d.category;
    const fail=m=>{err.textContent=m;err.hidden=false;err.scrollIntoView({block:'nearest'});return false;};
    if(!name)return fail('Informe a descrição.');
    if(!(total>0))return fail('Informe um valor maior que zero.');
    if(isExpense&&!d.pay)return fail('Escolha a forma de pagamento: conta ou cartão de crédito.');
    if(card&&!d.card)return fail('Escolha o cartão utilizado.');
    if(!/^\d{4}-\d{2}-\d{2}$/.test(date))return fail('Informe uma data válida.');
    if(!category||category==='__new')return fail('Escolha uma categoria.');
    ensureCategory(category,type);
    if(d.suggested){getMind().recordCategoryOutcome(d.suggested,category);state.aiModel=getMind().memory;}
    const status=card?'Pendente':d.status||(type==='income'?'Recebida':'Paga');
    const base={name,type,category,status,payment:card?'cartao':'conta',account:card?'':String(d.account||''),cardId:card?d.card:null,distributionType:isExpense?(d.dist||'fixed'):null,goalId:isExpense&&!card?(d.goalId||null):null};
    const n=card?Math.max(1,Math.min(48,Math.round(Number(d.inst)||1))):Math.max(1,Number(d.repeat||1)),groupId=n>1?newId():null;
    // Parcelas: divide em centavos e joga a diferença de arredondamento na primeira parcela.
    const cents=Math.round(total*100),each=card?Math.floor(cents/n):cents;
    for(let i=0;i<n;i++){const v=card?(i===0?cents-each*(n-1):each)/100:total;state.transactions.unshift({id:newId(),...base,name:n>1&&card?`${name} (${i+1}/${n})`:name,value:v,date:addMonthsToDate(date,i),status:i===0?base.status:(card?base.status:'Pendente'),installments:card?n:1,installmentIndex:n>1?i+1:null,groupId});}
    state.selectedMonth=date.slice(0,7);syncDerived();save();closeModal(wrap);render();toast(n>1?(card?`Compra parcelada em ${n}x lançada nas próximas faturas.`:`Movimentação lançada para ${n} meses.`):'Movimentação salva.');
  };

  draw(false);
  if(matchMedia('(hover:hover)').matches)q('#txName')?.focus({preventScroll:true});
}
function toast(msg){const root=$('#toast-root');if(!root)return;root.setAttribute('role','status');root.setAttribute('aria-live','polite');const t=document.createElement('div');t.className='toast';t.textContent=msg;root.appendChild(t);while(root.children.length>3)root.firstElementChild.remove();setTimeout(()=>t.remove(),3200)}
// ---- Acesso vitalício por compra ------------------------------------------------------
let licenseInfo=null; // { until, lifetime } da pessoa logada
function setLicense(c){licenseInfo={until:Number(c.until),lifetime:isLifetime(c.until)};}
// Garante acesso antes de carregar qualquer dado: contas antigas entram sozinhas; as demais precisam da compra.
// Contas novas (criadas a partir desta data) com e-mail e senha só entram depois de confirmar o e-mail.
// Quem entra com Google já vem confirmado. Contas antigas não são barradas.
const VERIFY_FROM=Date.UTC(2026,10,19);
function needsEmailVerification(user){
  if(!user||user.emailVerified!==false)return false;
  if(!(user.providerData||[]).some(p=>p.providerId==='password'))return false;
  const created=Date.parse(user.metadata?.creationTime||'');
  return Number.isFinite(created)&&created>=VERIFY_FROM;
}
async function ensureLicense(user){
  if(typeof user.getIdTokenResult!=='function')return;
  if(needsEmailVerification(user))return adminVerifyGate(user);
  let claims=(await user.getIdTokenResult()).claims;
  if(claimsActive(claims)){setLicense(claims);return licenseReminder();}
  let st={};
  try{
    st=await api('/api/license/status',{token:await user.getIdToken()});
    if(st.active){claims=(await user.getIdTokenResult(true)).claims;if(claimsActive(claims)){setLicense(claims);return licenseReminder();}}
  }catch(error){st={error:error.message};}
  return licenseGate(user,st,claims);
}
function licenseReminder(){
  if(licenseInfo&&!licenseInfo.lifetime){const d=daysLeft(licenseInfo.until);if(d<=5)setTimeout(()=>toast(d<=0?'Sua assinatura vence hoje.':`Sua assinatura vence em ${d} dia${d>1?'s':''}. Fale com o suporte para renovar.`),3500);}
}
function licenseGate(user,st,claims){
  if(st&&st.adminPending)return adminVerifyGate(user);
  return new Promise(()=>{ // só termina recarregando a página depois que o acesso for liberado
    const expired=Number(claims?.until)>0&&Number(claims.until)<=Date.now();
    const root=$('#app');
    document.querySelector('.boot-hint')?.remove();
    root.innerHTML=`<main class="x-gate"><div class="x-brand"><img src="/assets/images/logo-mark.png" alt="" width="40" height="40">Patrimônio 360</div><section aria-labelledby="gateTitle"><span class="vx-tl b">${icon('lock',{size:28})}</span><h1 id="gateTitle">${expired?'Seu acesso terminou':'Libere o seu acesso'}</h1>
      <p>Pagamento único, acesso vitalício. Depois da compra ele é liberado sozinho para <b>${escapeHTML(user.email||'')}</b>, então compre com este mesmo e-mail.</p>
      ${st.error?`<p class="license-warn">${escapeHTML(st.error)}</p>`:''}
      ${CHECKOUT_URL?`<a class="vx-bt is-primary" id="gateBuy" href="${escapeHTML(CHECKOUT_URL)}" target="_blank" rel="noopener">Comprar acesso vitalício</a>`:''}
      <button class="vx-bt" id="gateCheck" type="button">Já comprei, verificar agora</button>
      <p class="form-error" id="gateErr" role="status" hidden></p>
      <button type="button" class="vx-lk" id="gateLogout">Sair desta conta</button></section></main>`;
    const err=$('#gateErr'),btn=$('#gateCheck');
    $('#gateLogout').onclick=()=>logoutUser();
    const check=async manual=>{
      if(manual){err.hidden=true;btn.disabled=true;btn.textContent='Verificando… (pode levar até 1 minuto)';}
      try{
        await user.reload?.();
        const r=await api('/api/license/status',{token:await user.getIdToken(true),timeoutMs:manual?75000:20000});
        if(r.active){await user.getIdToken(true);location.reload();return;}
        if(manual){err.textContent=r.verifyPending?'Encontramos a sua compra, mas falta confirmar o e-mail desta conta. Abra o link que enviamos para o seu e-mail.':'Ainda não encontramos uma compra para este e-mail. Pagamentos por Pix podem levar alguns minutos. Se comprou com outro e-mail, fale com o suporte.';err.hidden=false;}
      }catch(error){if(manual){err.textContent=error.message;err.hidden=false;}}
      if(manual){btn.disabled=false;btn.textContent='Já comprei, verificar agora';}
    };
    btn.onclick=()=>check(true);
    setInterval(()=>check(false),20000); // quem acabou de pagar entra sozinho, sem precisar clicar
  });
}
// E-mail ainda não confirmado: precisa clicar no link que o Firebase enviou (vale para clientes e para o administrador).
function adminVerifyGate(user){
  return new Promise(()=>{
    document.querySelector('.boot-hint')?.remove();
    $('#app').innerHTML=`<main class="x-gate"><div class="x-brand"><img src="/assets/images/logo-mark.png" alt="" width="40" height="40">Patrimônio 360</div><section><span class="vx-tl v">${icon('mail',{size:28})}</span><h1>Confirme o seu e-mail</h1>
      <p>Abra a mensagem que enviamos para <b>${escapeHTML(user.email||'')}</b> e toque no link. Olhe também o spam. Esta tela atualiza sozinha.</p>
      <button class="vx-bt is-primary" id="verDone" type="button">Já confirmei</button><button class="vx-bt" id="verResend" type="button">Reenviar e-mail</button>
      <p class="form-error" id="verMsg" role="status" hidden></p>
      <button type="button" class="vx-lk" id="verLogout">Sair desta conta</button></section></main>`;
    const msg=text=>{const m=$('#verMsg');m.textContent=text;m.hidden=false;};
    $('#verLogout').onclick=()=>logoutUser();
    // confere a cada 5 s se o e-mail já foi confirmado (a pessoa costuma abrir o link em outra aba)
    const poll=setInterval(async()=>{try{await user.reload();if(user.emailVerified){clearInterval(poll);await user.getIdToken(true);location.reload();}}catch{}},5000);
    $('#verDone').onclick=async()=>{try{await user.reload();await user.getIdToken(true);location.reload();}catch(e){msg('Não foi possível conferir agora. Tente de novo.');}};
    $('#verResend').onclick=async()=>{try{await resendVerification();msg('E-mail reenviado. Confira também a caixa de spam.');}catch(e){msg(e.message||'Não foi possível reenviar agora.');}};
  });
}
function bindLicenseSettings(){
  const slot=$('#licAdminSlot');
  if(slot&&settingsTab==='shield'&&typeof currentUser?.getIdToken==='function'){
    (async()=>{try{await currentUser.reload?.();}catch{}return currentUser.getIdToken(true);})().then(t=>api('/api/license/status',{token:t,timeoutMs:20000})).then(st=>{const el=$('#licAdminSlot');if(st.admin&&el)el.innerHTML='<a class="secondary-btn license-admin-link" href="/admin.html">Abrir painel de administração</a>';}).catch(()=>{});
  }
}
// Situação do bot do Telegram no servidor (o plano grátis do Render dorme: a 1ª chamada pode levar ~1 min).
async function checkTelegramStatus(){
  const set=(cls,text)=>{const e=$('#telegramStatus');if(e){e.className='telegram-status '+cls;const sp=e.querySelector('span');if(sp)sp.textContent=text;}};
  if(!$('#telegramStatus'))return;
  set('wait','Acordando o servidor… pode levar até 1 minuto.');
  const ctrl=new AbortController(),timer=setTimeout(()=>ctrl.abort(),70000);
  try{
    const r=await fetch(`${BACKEND_URL}/api/status`,{cache:'no-store',signal:ctrl.signal});
    const d=await r.json().catch(()=>({})),tg=d.telegram||{};
    const mode=tg.mode||(tg.polling?'polling':'off');
    if(!tg.configured)set('off','Bot ainda não configurado no servidor.');
    else if(mode==='off')set('off','Bot desligado no servidor. Você pode gerar o código, mas ele só responde depois de ligado.');
    else set('on','Bot ativo e pronto para receber mensagens.');
  }catch{set('off','Servidor indisponível no momento. Tente de novo em instantes.');}
  finally{clearTimeout(timer);}
}
// Cartão "Instalar app" em Configurações.
function bindInstallCard(){
  const btn=$('#installApp');if(!btn)return;
  const pwa=window.p360PWA;
  const paint=()=>{
    const b=$('#installApp'),h=$('#installHint');if(!b||!pwa)return;
    if(pwa.isStandalone()){b.hidden=true;if(h)h.textContent='O app já está instalado e aberto como aplicativo.';return;}
    if(pwa.canInstall()){b.hidden=false;b.disabled=false;b.textContent='Instalar';if(h)h.textContent='Abre em tela cheia, com ícone na tela inicial.';}
    else if(pwa.isIOS()){b.hidden=true;if(h)h.textContent='No iPhone/iPad: toque em Compartilhar e depois em “Adicionar à Tela de Início”.';}
    else{b.hidden=true;if(h)h.textContent='No Chrome ou Edge, abra o menu (⋮) e escolha “Instalar app” ou “Adicionar à tela inicial”.';}
  };
  btn.onclick=async()=>{const r=await pwa?.install();if(r==='accepted')toast('App instalado. Procure o ícone na tela inicial.');paint();};
  if(pwa){const off=pwa.onChange(()=>{if(!$('#installApp'))return off();paint();});}
  paint();
}
async function confirmDelete(message,title='Confirmar exclusão'){return state.preferences?.confirmDelete===false||askConfirm({title,text:message,ok:'Excluir',danger:true,iconName:'trash'});}

// ---- Modais -------------------------------------------------------------
// Cria um modal padrão. Todos os modais (inclusive os criados manualmente com
// .modal-backdrop) ganham: fechar com Esc, foco no primeiro campo, scroll do fundo travado.
function modal(html){
  const w=document.createElement('div');w.className='modal-backdrop';w.innerHTML=html;document.body.appendChild(w);
  $$('.modal-x',w).forEach(b=>b.onclick=()=>closeModal(w));
  w.addEventListener('click',e=>{if(e.target===w)closeModal(w)});
  return w;
}
function closeModal(w){w?.remove();}
// Confirmação dentro do sistema (o confirm() do navegador pode ser bloqueado e devolver "não" sem mostrar nada).
function askConfirm({title,text='',ok='Confirmar',cancel='Cancelar',danger=false,iconName='info'}){
  return new Promise(resolve=>{
    const w=modal(`<div class="modal confirm-modal" role="alertdialog" aria-modal="true" aria-labelledby="cfTitle" aria-describedby="cfText"><span class="confirm-ico ${danger?'is-danger':''}">${icon(iconName,{size:24})}</span><h3 id="cfTitle">${escapeHTML(title)}</h3>${text?`<p id="cfText">${escapeHTML(text)}</p>`:''}<div class="confirm-actions"><button class="secondary-btn" data-cf="0">${escapeHTML(cancel)}</button><button class="${danger?'danger-btn':'primary-btn'}" data-cf="1">${escapeHTML(ok)}</button></div></div>`);
    let done=false;const finish=v=>{if(done)return;done=true;document.removeEventListener('keydown',onKey,true);closeModal(w);resolve(v);};
    const onKey=e=>{if(e.key==='Escape'){e.stopPropagation();finish(false);}};
    document.addEventListener('keydown',onKey,true);
    $$('[data-cf]',w).forEach(b=>b.onclick=()=>finish(b.dataset.cf==='1'));
    w.addEventListener('click',e=>{if(e.target===w)finish(false);});
    $('[data-cf="1"]',w)?.focus();
  });
}
async function confirmLogout(){
  if(!await askConfirm({title:'Sair da conta?',text:'Seus dados ficam salvos na nuvem. Neste aparelho, a cópia local será apagada.',ok:'Sair',danger:true,iconName:'logout'}))return;
  document.body.classList.add('is-leaving');
  try{await logoutUser();}catch{location.replace('login.html');}
}
function closeAllModals(){$$('.modal-backdrop').forEach(m=>m.remove());}
let lastFocus=null;
new MutationObserver(()=>{
  const open=$$('.modal-backdrop');
  document.body.classList.toggle('modal-open',open.length>0);
  const top=open[open.length-1];
  if(top&&!top.dataset.enhanced){
    top.dataset.enhanced='1';lastFocus=document.activeElement;
    const box=$('.modal',top);if(box){box.setAttribute('role','dialog');box.setAttribute('aria-modal','true');const h=$('h3',box);if(h){h.id=h.id||`modal-title-${newId()}`;box.setAttribute('aria-labelledby',h.id);}}
    $$('.icon-btn',top).forEach(b=>{if(b.textContent.trim()==='×'&&!b.getAttribute('aria-label'))b.setAttribute('aria-label','Fechar');});
    // Em telas de toque não foca automaticamente para não abrir o teclado sem o usuário pedir.
    if(!matchMedia('(pointer:coarse)').matches)setTimeout(()=>$('input:not([type=hidden]):not([disabled]),select,textarea',top)?.focus(),30);
  }
  if(!open.length&&lastFocus&&document.contains(lastFocus)){lastFocus.focus?.();lastFocus=null;}
}).observe(document.body,{childList:true});
document.addEventListener('keydown',e=>{
  if(e.key!=='Escape')return;
  const open=$$('.modal-backdrop');if(open.length){e.preventDefault();open[open.length-1].remove();return;}
  $('.cal-tooltip-floating')?.remove();$('#dashboardCategoryPopup')?.classList.remove('is-visible');
});
// Exporta no padrão do Excel brasileiro (ponto e vírgula, vírgula decimal, BOM UTF-8).
// Células que começam com = + - @ são prefixadas para não virarem fórmulas (CSV injection).
function csvCell(v){let s=String(v??'');if(/^[=+\-@\t\r]/.test(s))s="'"+s;return `"${s.replaceAll('"','""')}"`;}
function exportCsv(filter){const source=typeof filter==='function'?state.transactions.filter(filter):state.transactions;if(!source.length)return toast('Não há movimentações nesse período para exportar.');const head='Data;Descrição;Categoria;Tipo;Conta;Cartão;Status;Valor\n';const rows=source.slice().sort((a,b)=>String(a.date).localeCompare(String(b.date))).map(t=>[t.date?String(t.date).split('-').reverse().join('/'):'',t.name,t.category,t.type==='income'?'Receita':t.type==='investment'?'Investimento':'Despesa',t.account,t.payment==='cartao'?((state.cards||[]).find(c=>String(c.id)===String(t.cardId))?.name||'Cartão'):'',t.status,(t.type==='income'?1:-1)*Number(t.value||0)].map((v,i)=>i===7?`"${Number(v).toFixed(2).replace('.',',')}"`:csvCell(v)).join(';')).join('\n');downloadFile(`movimentacoes-${new Date().toLocaleDateString('en-CA')}.csv`,'﻿'+head+rows,'text/csv;charset=utf-8');toast('Arquivo CSV gerado.');}

function openTransactionEditor(id){
 const t=state.transactions.find(x=>Number(x.id)===Number(id));if(!t)return;
 const w=document.createElement('div');w.className='modal-backdrop';
 const cats=(()=>{const base=state.categories.filter(c=>t.type==='income'?(c.kind==='Receita'||c.kind==='Ambos'):(c.kind==='Despesa'||c.kind==='Ambos')).filter(c=>!/^reserva\s*de\s*emerg[eê]ncia$/i.test(String(c.name||'')));if(t.type==='expense'){const names=new Set(base.map(c=>c.name));if(!names.has('Investimentos'))base.push({name:'Investimentos',kind:'Despesa'});if(!names.has('Lazer'))base.push({name:'Lazer',kind:'Despesa'});}return base;})();
 const cards=state.cards||[];
 w.innerHTML=`<div class="modal transaction-editor-modal"><div class="modal-head"><div><h3>Editar movimentação</h3><p class="muted">Altere qualquer informação deste lançamento.</p></div><button class="icon-btn tx-editor-close">${icon('close',{size:18})}</button></div><form id="txEditorForm"><div class="modal-body"><div class="form-grid">
 <div class="field full"><label>Descrição</label><input name="name" value="${escapeHTML(t.name)}" required></div>
 <div class="field"><label>Tipo</label><select name="type" id="txEditType"><option value="expense" ${t.type==='expense'?'selected':''}>Despesa</option><option value="income" ${t.type==='income'?'selected':''}>Receita</option></select></div>
 <div class="field"><label>Valor</label><input name="value" type="number" step="0.01" min="0.01" value="${Number(t.value||0)}" required></div>
 <div class="field"><label>Data</label><input name="date" type="date" value="${escapeHTML(t.date)}" required></div>
 <div class="field"><label>Categoria</label><select name="category">${cats.map(c=>`<option ${c.name===t.category?'selected':''}>${escapeHTML(c.name)}</option>`).join('')}</select></div>
 <div class="field"><label>Conta vinculada</label><select name="account"><option value="">Sem conta</option>${state.accounts.map(a=>`<option ${a.name===t.account?'selected':''}>${escapeHTML(a.name)}</option>`).join('')}</select></div>
 <div class="field"><label>Status</label><select name="status" id="txEditStatus">${(t.type==='income'?['Recebida','Pendente']:['Paga','Pendente']).map(v=>`<option ${v===t.status?'selected':''}>${v}</option>`).join('')}</select></div>
 <div class="field" id="txEditDistributionField"><label>Distribuição</label><select name="distributionType"><option value="fixed" ${t.distributionType==='fixed'?'selected':''}>Despesa fixa</option><option value="investment" ${t.distributionType==='investment'?'selected':''}>Investimento</option><option value="leisure" ${t.distributionType==='leisure'?'selected':''}>Lazer</option></select></div>
 <div class="field" id="txEditGoalField"><label>Meta vinculada <span class="optional-label">(opcional)</span></label><select name="goalId"><option value="">Nenhuma meta</option>${(state.goals||[]).map(g=>`<option value="${escapeHTML(g.id)}" ${String(g.id)===String(t.goalId)?'selected':''}>${escapeHTML(g.name)}</option>`).join('')}</select></div>
 <div class="field" id="txEditPaymentField"><label>Pagamento</label><select name="payment" id="txEditPayment"><option value="conta" ${t.payment!=='cartao'?'selected':''}>Conta / saldo</option><option value="cartao" ${t.payment==='cartao'?'selected':''}>Cartão de crédito</option></select></div>
 <div class="field" id="txEditCardField"><label>Cartão utilizado</label><select name="card"><option value="">Selecione o cartão</option>${cards.map(c=>`<option value="${escapeHTML(c.id)}" ${String(c.id)===String(t.cardId)?'selected':''}>${escapeHTML(c.name)}</option>`).join('')}</select>${cards.length?'':'<small class="muted">Nenhum cartão cadastrado. Cadastre um cartão primeiro.</small>'}</div>
 <div class="field" id="txEditInstallmentsField"><label>Parcelas</label><input name="installments" type="number" min="1" value="${Number(t.installments||1)}"></div>
 </div></div><div class="modal-actions"><button type="button" class="danger-btn tx-editor-delete">Excluir</button><button type="button" class="secondary-btn tx-editor-close">Cancelar</button><button class="primary-btn">Salvar alterações</button></div></form></div>`;
 document.body.appendChild(w);
 const close=()=>w.remove(),type=$('#txEditType',w),payment=$('#txEditPayment',w),cardField=$('#txEditCardField',w),installmentsField=$('#txEditInstallmentsField',w),distributionField=$('#txEditDistributionField',w),goalField=$('#txEditGoalField',w),paymentField=$('#txEditPaymentField',w);
 const updateFields=()=>{const expense=type.value==='expense',isCard=expense&&payment.value==='cartao';paymentField.style.display=expense?'grid':'none';distributionField.style.display=expense?'grid':'none';goalField.style.display=expense?'grid':'none';cardField.style.display=isCard?'grid':'none';installmentsField.style.display=isCard?'grid':'none';};
 type.onchange=()=>{const st=$('#txEditStatus',w),cur=st.value;st.innerHTML=(type.value==='income'?['Recebida','Pendente']:['Paga','Pendente']).map(v=>`<option>${v}</option>`).join('');st.value=cur==='Pendente'?'Pendente':st.options[0].value;updateFields();};payment.onchange=updateFields;updateFields();
 $$('.tx-editor-close',w).forEach(b=>b.onclick=close);
 $('.tx-editor-delete',w).onclick=async ()=>{if(!state.preferences.confirmDelete||await askConfirm({title:'Excluir movimentação?',text:'Esta ação não pode ser desfeita.',ok:'Excluir',danger:true,iconName:'trash'})){state.transactions=state.transactions.filter(x=>Number(x.id)!==Number(id));syncDerived();save();close();render();toast('Movimentação removida.')}};
 $('#txEditorForm',w).onsubmit=e=>{e.preventDefault();const f=new FormData(e.target),isExpense=f.get('type')==='expense',isCard=isExpense&&f.get('payment')==='cartao';if(isCard&&!f.get('card'))return toast('Selecione o cartão utilizado.');Object.assign(t,{name:f.get('name'),type:f.get('type'),value:Number(f.get('value')),date:f.get('date'),category:f.get('category'),account:f.get('account'),status:f.get('status'),distributionType:isExpense?f.get('distributionType'):null,goalId:isExpense?(f.get('goalId')||null):null,payment:isExpense?f.get('payment'):'conta',cardId:isCard?(f.get('card')||null):null,installments:isCard?Number(f.get('installments')||1):1});if(t.reserveEntryId==null&&t.allocationType==='reserve')t.reserveEntryId=t.id;if(t.investmentId){const i=state.investments.find(x=>String(x.id)===String(t.investmentId));if(i)i.invested=Number(t.value||0);}syncDerived();save();close();render();toast('Movimentação atualizada e vínculos recalculados.');};
 w.onclick=e=>{if(e.target===w)close()};
}
// ---- Gráficos ------------------------------------------------------------------------
function monthsBack(n,end=state.selectedMonth){return Array.from({length:n},(_,i)=>shiftMonth(end,i-n+1));}
const shortMonth=m=>monthLabelOf(m,{month:'short'}).replace('.','');
function drawPageCharts(){observeCharts();
  const ib=$('#incomeBars');if(ib){const ms=monthsBack(12);barChart(ib,{labels:ms.map(shortMonth),series:[{name:'Receitas',color:'#3A5BEA',values:ms.map(m=>total('income',m))}],empty:'Nenhuma receita nos últimos 12 meses'});}
  const al=$('#accountsLine');if(al){const ms=monthsBack(6);lineChart(al,{labels:ms.map(shortMonth),series:[{name:'Saldo',color:'#3A5BEA',values:ms.map(accountsBalanceAt)}],area:true,empty:'Sem movimentações nas contas'});}
  const lc=$('#lineChart');if(lc){const ms=monthsBack(6);lineChart(lc,{labels:ms.map(shortMonth),series:[{name:'Receitas',color:'#3A5BEA',values:ms.map(m=>total('income',m))},{name:'Despesas',color:'#E8559F',values:ms.map(m=>total('expense',m))}],area:true,empty:'Sem movimentações nos últimos meses'});}
  const rl=$('#reportLineChart');if(rl){const ms=monthsBack(12);lineChart(rl,{labels:ms.map(shortMonth),series:[{name:'Receitas',color:'#3A5BEA',values:ms.map(m=>total('income',m))},{name:'Despesas',color:'#E8559F',values:ms.map(m=>total('expense',m))}]});}
  const dc=$('#donutChart');if(dc){const items=categoryTotalsForMonth().slice(0,6).map(([label,value],i)=>({label,value,color:PALETTE[i%PALETTE.length]}));const segs=donutChart(dc,{items,centerLabel:'Gastos',tooltip:false});dc._dashboardSegments=segs.map(s=>({...s,category:s.label}));attachDashboardCategoryHover();}
  const rc=$('#reserveChart');if(rc){const ms=monthsBack(6,new Date().toLocaleDateString('en-CA').slice(0,7)),hist=(state.reserve?.history||[]).filter(h=>h.settled);let acc=hist.filter(h=>String(h.date).slice(0,7)<ms[0]).reduce((a,h)=>a+(h.kind==='withdrawal'?-1:1)*Math.abs(Number(h.value||0)),0);const values=ms.map(m=>{acc+=hist.filter(h=>String(h.date).slice(0,7)===m).reduce((a,h)=>a+(h.kind==='withdrawal'?-1:1)*Math.abs(Number(h.value||0)),0);return acc;});lineChart(rc,{labels:ms.map(shortMonth),series:[{name:'Reserva',color:'#0FA3B8',values}],area:true,empty:'Nenhum aporte confirmado ainda'});}
  const sc=$('#subscriptionChart');if(sc){const subs=(state.subscriptions||[]).filter(s=>String(s.status||'Ativa').toLowerCase()==='ativa').sort((a,b)=>Number(b.monthly||0)-Number(a.monthly||0)).slice(0,8);donutChart(sc,{items:subs.map((s,i)=>({label:s.name,value:Number(s.monthly||0),color:PALETTE[i%PALETTE.length]})),center:fmt.format(subs.reduce((a,s)=>a+Number(s.monthly||0),0)),centerLabel:'Por mês',empty:'Nenhuma assinatura ativa'});}
  drawInvestmentCharts();
  const bb=$('#budgetBarsChart');if(bb){const rows=budgetPlan().rows.filter(r=>r.spent>0||r.limit).sort((a,b)=>b.spent-a.spent).slice(0,7);bb.style.height=`${Math.max(120,rows.length*38)}px`;progressBars(bb,{items:rows.map(r=>({label:r.category,value:r.spent,limit:r.limit})),empty:'Sem gastos neste mês'});}
}
function dashboardCategoryData(category){
 const normalized=String(category||'').trim().toLowerCase();
 const isInvest=normalized==='investimentos'||normalized==='reserva de emergência'||normalized==='reserva emergencia';
 const txs=monthTransactions().filter(t=>t.type==='expense');
 let list;
 if(isInvest){
   list=txs.filter(t=>{
     const cat=String(t.category||'').trim().toLowerCase();
     return cat==='investimentos'||cat==='reserva de emergência'||cat==='reserva emergencia'||['reserve','investment'].includes(String(t.allocationType||'').toLowerCase());
   });
   category='Investimentos';
 }else{
   list=txs.filter(t=>String(t.category||'Outros')===String(category));
 }
 const realized=list.reduce((a,t)=>a+Number(t.value||0),0);
 const budgets=(state.budgets||[]).filter(b=>String(b.month)===String(state.selectedMonth));
 const manual=budgets.find(b=>String(b.category)===String(category));
 const auto=autoVariableLimit(category,state.selectedMonth);
 const limit=auto!=null?Number(auto):(manual?Number(manual.limit||0):null);
 const percent=limit>0?realized/limit*100:null;
 let situation='Limite não definido';
 if(limit!=null) situation=percent>100?'Acima do limite':percent>=80?'Próximo do limite':'Dentro do planejamento';
 const reserve=list.filter(t=>String(t.allocationType||'').toLowerCase()==='reserve'||String(t.category||'').trim().toLowerCase().includes('reserva')).reduce((a,t)=>a+Number(t.value||0),0);
 const otherInvest=isInvest?Math.max(0,realized-reserve):0;
 return {category,realized,limit,percent,situation,available:limit==null?null:limit-realized,expenses:list.slice().sort((a,b)=>String(b.date||'').localeCompare(String(a.date||''))),reserve,otherInvest,isInvest};
}
function dashboardCategoryPopup(){
 let el=document.getElementById('dashboardCategoryPopup');
 if(el)return el;
 el=document.createElement('div');el.id='dashboardCategoryPopup';el.className='dashboard-category-popup';el.setAttribute('role','tooltip');
 el.addEventListener('mouseenter',()=>{el.dataset.inside='1';});
 el.addEventListener('mouseleave',()=>{el.dataset.inside='0';scheduleDashboardCategoryHide();});
 document.body.appendChild(el);return el;
}
let dashboardCategoryHideTimer=null;
function scheduleDashboardCategoryHide(){
 clearTimeout(dashboardCategoryHideTimer);
 dashboardCategoryHideTimer=setTimeout(()=>{const el=$('#dashboardCategoryPopup');if(el&&!el.matches(':hover')&&el.dataset.inside!=='1')el.classList.remove('is-visible');},120);
}
function positionDashboardCategoryPopup(el,clientX,clientY){
 const gap=14, margin=10, rect=el.getBoundingClientRect(), vw=window.innerWidth,vh=window.innerHeight;
 let left=clientX+gap, top=clientY+gap;
 if(left+rect.width>vw-margin) left=clientX-rect.width-gap;
 if(left<margin) left=margin;
 if(top+rect.height>vh-margin) top=clientY-rect.height-gap;
 if(top<margin) top=margin;
 el.style.left=`${Math.round(left)}px`;el.style.top=`${Math.round(top)}px`;
}
function renderDashboardCategoryPopup(category,clientX,clientY){
 const d=dashboardCategoryData(category),el=dashboardCategoryPopup();
 const color=(categoryTotalsForMonth().findIndex(x=>x[0]===category));
 const dot=['#348cff','#5578ff','#765eff','#9747e8','#b73cc8','#d338a7','#ed4b8a'][Math.max(0,color)%7];
 const use=d.limit==null?'—':money(d.realized);
 const available=d.limit==null?'—':money(Math.max(0,d.available));
 const percent=d.percent==null?'—':`${pct.format(d.percent)}%`;
 const expenses=d.expenses;
 const rows=expenses.slice(0,8).map(t=>`<div class="dashboard-category-expense"><div><strong>${escapeHTML(t.name||t.category||'Despesa')}</strong><small>${escapeHTML(t.date?new Date(String(t.date).slice(0,10)+'T12:00:00').toLocaleDateString('pt-BR'):'Sem data')}</small></div><strong>${money(t.value)}</strong></div>`).join('');
 el.innerHTML=`<div class="dashboard-category-popup-head"><span class="dashboard-category-dot" style="background:${dot}"></span><div><strong>${escapeHTML(d.category)}</strong><small>${money(d.realized)} realizado</small></div></div>
 <div class="dashboard-category-popup-grid"><div><span>Limite</span><strong>${d.limit==null?'Não definido':money(d.limit)}</strong></div><div><span>Situação</span><strong>${escapeHTML(d.situation)}</strong></div><div><span>Uso</span><strong>${use}${d.percent!=null?` · ${percent}`:''}</strong></div><div><span>Disponível</span><strong>${available}</strong></div></div>
 ${d.isInvest?`<div class="dashboard-category-investment-detail"><span>Detalhamento de Investimentos</span><div><b>Reserva de emergência</b><strong>${money(d.reserve)}</strong></div><div><b>Outros investimentos</b><strong>${money(d.otherInvest)}</strong></div></div>`:''}
 ${expenses.length?`<div class="dashboard-category-expenses"><div class="dashboard-category-expenses-title">Despesas vinculadas <small>${expenses.length}</small></div><div class="dashboard-category-expenses-list">${rows}${expenses.length>8?`<div class="dashboard-category-more">+ ${expenses.length-8} movimentações</div>`:''}</div></div>`:'<div class="dashboard-category-empty">Nenhuma despesa vinculada neste mês.</div>'}`;
 el.classList.add('is-visible');el.dataset.category=category;clearTimeout(dashboardCategoryHideTimer);
 requestAnimationFrame(()=>positionDashboardCategoryPopup(el,clientX,clientY));
}
document.addEventListener('click',e=>{if(!e.target.closest('#dashboardCategoryPopup,.dashboard-category-hover,#donutChart'))$('#dashboardCategoryPopup')?.classList.remove('is-visible');});
function attachDashboardCategoryHover(){
 const canvas=$('#donutChart');if(!canvas)return;
 if(!canvas._dashboardHoverAttached){
   canvas.addEventListener('mousemove',e=>{
     const seg=canvas._dashboardSegments?.find(s=>{const dx=e.offsetX-s.cx,dy=e.offsetY-s.cy;const dist=Math.sqrt(dx*dx+dy*dy);if(dist<s.inner||dist>s.outer)return false;let a=Math.atan2(dy,dx);if(a<0)a+=Math.PI*2;let sa=s.start<0?s.start+Math.PI*2:s.start,ea=s.end<0?s.end+Math.PI*2:s.end;if(ea<sa)ea+=Math.PI*2;if(a<sa)a+=Math.PI*2;return a>=sa&&a<=ea;});
     if(seg){const popup=$('#dashboardCategoryPopup');if(!popup?.classList.contains('is-visible')||popup.dataset.category!==seg.category)renderDashboardCategoryPopup(seg.category,e.clientX,e.clientY);}else scheduleDashboardCategoryHide();
   });
   canvas.addEventListener('mouseleave',scheduleDashboardCategoryHide);canvas._dashboardHoverAttached=true;
 }
 document.querySelectorAll('.dashboard-category-hover').forEach(row=>{
   if(row.dataset.hoverBound)return;
   row.addEventListener('pointerenter',e=>{if(e.pointerType!=='mouse')return;const r=e.currentTarget.getBoundingClientRect();renderDashboardCategoryPopup(e.currentTarget.dataset.category,r.left,r.top+r.height/2);});
   row.addEventListener('pointerleave',e=>{if(e.pointerType==='mouse')scheduleDashboardCategoryHide();});row.dataset.hoverBound='1';
   row.tabIndex=0;row.setAttribute('role','button');
   row.addEventListener('click',e=>{const el=$('#dashboardCategoryPopup');if(el?.classList.contains('is-visible')&&el.dataset.category===row.dataset.category){el.classList.remove('is-visible');return;}const r=row.getBoundingClientRect();renderDashboardCategoryPopup(row.dataset.category,Math.min(r.left,window.innerWidth-20),r.bottom);});
 });
}
window.addEventListener('resize',()=>drawPageCharts());
// Redesenha quando o tamanho de um gráfico muda sem a janela mudar (layout, fonte, menu): evita o desenho esticado.
const chartSizes=new WeakMap();let chartRedraw=0;
const chartObserver=typeof ResizeObserver==='function'?new ResizeObserver(entries=>{
  const changed=entries.some(e=>{const {width,height}=e.contentRect,old=chartSizes.get(e.target);chartSizes.set(e.target,[width,height]);return old&&(Math.abs(old[0]-width)>1||Math.abs(old[1]-height)>1);});
  if(changed){cancelAnimationFrame(chartRedraw);chartRedraw=requestAnimationFrame(()=>drawPageCharts());}
}):null;
function observeCharts(){if(chartObserver)$$('#app canvas').forEach(c=>{if(!chartSizes.has(c)){chartSizes.set(c,null);chartObserver.observe(c);}});}
// Defesa em camada: números, datas, ids e opções nunca precisam de < > " ' `, então esses sinais saem ao carregar ou restaurar.
// Os textos livres ficam como a pessoa escreveu e são protegidos na hora de mostrar.
const FREE_TEXT=/^(name|nome|description|descricao|category|account|holder|bank|institution|asset|text|note|notes|title|displayName|defaultAccount|label|profilePhoto|suggestions)$/;
function cleanData(v,k=''){
  if(Array.isArray(v))return v.map(x=>cleanData(x,k));
  if(v&&typeof v==='object')return Object.fromEntries(Object.entries(v).map(([a,x])=>[a,a==='aiModel'?x:cleanData(x,a)]));
  return typeof v==='string'&&!FREE_TEXT.test(k)?v.replace(/[<>"'`]/g,''):v;
}
function hydrate(data){
  data=cleanData(data);
  state={...structuredClone(emptyState),...data,preferences:{...emptyState.preferences,...(data?.preferences||{})}};
  const old=state.aiProfile||{};
  if(!state.aiModel&&(old.monthlyIncome||old.essentialExpenses||old.priority))state.aiModel={facts:{income:old.monthlyIncome||undefined,essential:old.essentialExpenses||undefined,priority:old.priority||undefined}};
  ['aiProfile','aiMemory','aiBehavior','aiAlerts','aiAlertSignature','aiPendingQuestion','aiServerMemory'].forEach(k=>delete state[k]);
  mind=null;
  state.sidebarCollapsed=false;
  if(state.preferences.hideOnStart)state.hideValues=true;
  applyTextScale();
  document.documentElement.dataset.theme=state.theme||'dark';
}
function syncBanner(){
  const el=$('#syncBanner');if(!el)return;
  if(!cloudReady){el.hidden=false;el.innerHTML='<span>⚠</span><div><strong>Modo somente leitura</strong><small>Não foi possível carregar seus dados da nuvem. Nenhuma alteração será salva até reconectar.</small></div><button class="secondary-btn compact" id="retrySync">Tentar novamente</button>';$('#retrySync').onclick=()=>location.reload();}
  else if(cloudSaveFailed){el.hidden=false;el.innerHTML='<span>⚠</span><div><strong>Alterações não sincronizadas</strong><small>A última gravação na nuvem falhou. Verifique sua conexão; tentaremos de novo na próxima alteração.</small></div><button class="secondary-btn compact" id="retrySync">Salvar agora</button>';$('#retrySync').onclick=()=>save();}
  else el.hidden=true;
}
// Navegação por hash: permite usar o botão "voltar" do navegador/celular e abrir links diretos.
const validPages=()=>new Set(nav.map(n=>n[0]));
// Atalho que abre direto uma seção dos Ajustes.
const SETTINGS_PAGES={distribuicao:'budget'};
// Endereço limpo: /movimentacoes (links antigos com #/movimentacoes continuam funcionando).
function routeOf(){let p='';try{p=decodeURIComponent(location.pathname).replace(/^\/+|\/+$/g,'');}catch{}if(/\.html?$/i.test(p))p='';if(!p){try{p=decodeURIComponent(location.hash.replace(/^#\/?/,''));}catch{}}return p;}
function pageFromHash(){let p=routeOf();if(SETTINGS_PAGES[p]){settingsTab=SETTINGS_PAGES[p];p='configuracoes';}return validPages().has(p)?p:null;}
function goTo(page,{replace=false}={}){
  if(SETTINGS_PAGES[page]){settingsTab=SETTINGS_PAGES[page];page='configuracoes';}
  if(!validPages().has(page))page='dashboard';
  const changed=state.page!==page;state.page=page;
  const url=`/${page}`;if(location.pathname!==url||location.hash){replace?history.replaceState(null,'',url):history.pushState(null,'',url);}
  window.dispatchEvent(new Event('p360:navigate'));
  render();if(changed)window.scrollTo({top:0});
}
window.addEventListener('popstate',()=>{const p=pageFromHash();if(p&&p!==state.page){closeAllModals();state.page=p;render();window.scrollTo({top:0});}});

// Se o carregamento demorar, mostra o que está acontecendo e dá uma saída (antes ficava só o esqueleto).
function bootHint(){
  const t=setTimeout(()=>{
    if(!document.querySelector('.boot-skeleton')||document.querySelector('.boot-hint'))return;
    const el=document.createElement('div');el.className='boot-hint';el.setAttribute('role','status');
    el.innerHTML='<b>Está demorando mais que o normal…</b><small>Estamos buscando seus dados na nuvem. Verifique sua conexão.</small><div><button type="button" class="primary-btn" data-act="retry">Tentar de novo</button><a class="secondary-btn" href="login.html">Entrar de novo</a></div>';
    el.querySelector('[data-act="retry"]').addEventListener('click',()=>location.reload());
    document.body.appendChild(el);
  },6000);
  return ()=>{clearTimeout(t);document.querySelector('.boot-hint')?.remove();};
}
async function bootstrap(){
  const stopHint=bootHint();
  currentUser=await waitForUser();
  await ensureLicense(currentUser);
  // A conta administradora só tem o painel de administração (assinantes e acessos), nunca o app financeiro.
  try{if(typeof currentUser.getIdTokenResult==='function'&&(await currentUser.getIdTokenResult()).claims.admin===true){location.replace('/admin.html');return;}}catch{}
  watchSession(()=>location.replace('login.html'));
  onCloudSave({onError:()=>{cloudSaveFailed=true;syncBanner();toast('Não foi possível salvar na nuvem. Verifique sua conexão.');},onSaved:()=>{if(cloudSaveFailed){cloudSaveFailed=false;syncBanner();}}});
  // Abre na hora com a última cópia deste usuário no aparelho; a nuvem atualiza logo em seguida.
  // Gravações seguem bloqueadas até a nuvem responder (cloudReady), então a cópia nunca sobrescreve dados novos.
  let shownFromCache=false;
  try{const cached=JSON.parse(localStorage.getItem(localCacheKey())||'null');if(cached){hydrate(cached);shownFromCache=true;}}catch{}
  const show=()=>{state.page=pageFromHash()||state.page||state.preferences?.startPage||'dashboard';history.replaceState(null,'',`/${state.page}`);syncDerived();render();};
  if(shownFromCache){cloudLoading=true;stopHint();show();}
  try{
    const cloud=await loadCloudState(currentUser.uid);
    cloudReady=true;
    // Mantém o que a pessoa já fez na tela enquanto a nuvem respondia.
    const keep=shownFromCache?{page:state.page,selectedMonth:state.selectedMonth,hideValues:state.hideValues}:null;
    if(cloud){hydrate(cloud);try{localStorage.setItem(localCacheKey(),JSON.stringify(cloud));}catch{}}
    else { state=structuredClone(emptyState); save(); }
    if(keep)Object.assign(state,keep);
  }catch(error){
    console.error('Erro ao carregar Firebase:',error);
  }
  cloudLoading=false;stopHint();
  // Se um formulário estiver aberto, não redesenha por baixo dele; atualiza ao fechar.
  if(shownFromCache&&$('.modal-backdrop')){
    syncDerived();
    const mo=new MutationObserver(()=>{if(!$('.modal-backdrop')){mo.disconnect();render();}});
    mo.observe(document.body,{childList:true,subtree:true});
    if(cloudReady&&invoiceFixed){invoiceFixed=false;save();}
    return;
  }
  show();
  if(cloudReady&&invoiceFixed){invoiceFixed=false;save();}
}
bootstrap();
