'use strict';
const $=id=>document.getElementById(id);
const brl=c=>(Number(c||0)/100).toLocaleString('pt-BR',{style:'currency',currency:'BRL'});
const esc=s=>String(s??'').replace(/[&<>"']/g,m=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]));
async function api(path,opts={}){
  const ctl=new AbortController();const timer=setTimeout(()=>ctl.abort(),25000);
  try{
    const r=await fetch(path,{credentials:'same-origin',signal:ctl.signal,...opts,
      headers:{'Content-Type':'application/json',...(opts.headers||{})}});
    const d=await r.json().catch(()=>({}));
    if(!r.ok){const e=new Error(d.error||('Erro '+r.status));e.status=r.status;throw e}
    return d;
  }catch(e){
    if(e.name==='AbortError')throw new Error('Tempo esgotado ao falar com o servidor; tente de novo');
    throw e;
  }finally{clearTimeout(timer)}
}
const fmtBirth=v=>{const m=String(v||'').match(/^(\d{4})-(\d{2})-(\d{2})/);return m?`${m[3]}/${m[2]}/${m[1]}`:esc(v||'-')};
const receitaBadge=o=>!o.verified_at?'<span class="badge">sem verificação</span>':({'pendente':'<span class="badge">⏳ Receita: pendente</span>','conferido':'<span class="badge">✅ Receita: conferido</span>','divergente':'<span class="badge">⛔ Receita: divergente</span>'}[o.receita_check_status]||'<span class="badge">⏳ Receita: pendente</span>');
// Sem onclick inline: a CSP (script-src 'self') bloqueia handlers inline.
// Todos os botões usam data-action + delegação abaixo.
const receitaButtons=(id,o)=>o.verified_at?`<button type="button" class="secondary" data-action="receita" data-id="${id}" data-arg="conferido">Receita conferido</button><button type="button" class="danger" data-action="receita" data-id="${id}" data-arg="divergente">Divergente</button><button type="button" class="secondary" data-action="receita" data-id="${id}" data-arg="pendente">Pendente</button>`:'';
const identityCell=o=>`${esc(o.identity_full_name||'nome não registrado')}<br><small>nasc. ${fmtBirth(o.identity_birth_date)} • CPF final ${esc(o.cpf_last4||'-')}</small><br>${receitaBadge(o)}${o.receita_checked_at?`<br><small>conferido em ${esc(o.receita_checked_at)}</small>`:''}${o.receita_check_note?`<br><small>${esc(o.receita_check_note)}</small>`:''}`;
const SETTINGS=['reward_cents','campaign_budget_cents','min_withdraw_cents','max_withdraw_cents','max_credit_entry_cents','withdraw_fee_bps','retention_hours','channel_id','group_name','group_id','group_link','support_username'];
const NUM_SETTINGS=new Set(['reward_cents','campaign_budget_cents','min_withdraw_cents','max_withdraw_cents','max_credit_entry_cents','withdraw_fee_bps','retention_hours']);
let loggedIn=false,loading=false,queuedLoad=false,openProfileId=null,usersSeq=0,searchTimer=null;
const busy=new Set();
function setStatus(msg){const el=$('panelStatus');if(el)el.textContent=msg||''}
function showLogin(){$('login').classList.remove('hidden');$('app').classList.add('hidden');$('logout').classList.add('hidden');loggedIn=false}
function table(id,head,rows,empty){
  const el=$(id);const wrap=el.closest('.tablewrap');
  const sl=wrap?wrap.scrollLeft:0,st=wrap?wrap.scrollTop:0;
  const html=head+(rows.length?rows.join(''):`<tr><td colspan="9" class="note">${empty||'Nenhum registro.'}</td></tr>`);
  if(el._lastHtml===html)return; // refresh 5s sem churn de DOM quando nada mudou
  el._lastHtml=html;el.innerHTML=html;
  if(wrap){wrap.scrollLeft=sl;wrap.scrollTop=st}
}
async function load(force){
  if(!force&&document.hidden)return;
  if(loading){queuedLoad=true;return}
  loading=true;
  try{
    const d=await api('/api/admin/dashboard');
    loggedIn=true;
    $('login').classList.add('hidden');$('app').classList.remove('hidden');$('logout').classList.remove('hidden');
    const cards=[['Usuários',d.users],['Indicações válidas',d.valid_referrals],['Aguardando orçamento',d.pending_budget],['Orçamento disponível',brl(d.campaign_available_cents)],['Recompensas',brl(d.rewards_cents)],['Depósitos confirmados',brl(d.deposits_cents)],['Saques pendentes',d.withdrawals_pending],['Níveis pendentes',d.level_requests_pending],['Saques pagos',brl(d.withdrawals_paid_cents)],['Missões ativas',d.missions_active],['No grupo oficial',d.group?.members??0],['Fora do grupo',d.group?.non_members??0],['Alertas antifraude',d.fraud_open],['Receita pendente',d.receita_check_pending??0],['Receita divergente',d.receita_check_divergent??0]];
    const statsHtml=cards.map(([k,v])=>`<div class="stat"><span>${k}</span><b>${esc(v)}</b></div>`).join('');
    if($('stats')._lastHtml!==statsHtml){$('stats')._lastHtml=statsHtml;$('stats').innerHTML=statsHtml}
    for(const k of SETTINGS)if($(k)&&document.activeElement!==$(k)&&!$(k).dataset.dirty)$(k).value=d.settings[k]??'';
    // allSettled: uma seção com erro não congela as outras nem some com o painel.
    const jobs=[loadWithdrawals(),loadUsers(),loadReferrals(),loadLevels(),loadGroup(),loadMissions(),loadFraudAudit()];
    if(openProfileId)jobs.push(showProfile(openProfileId,false));
    const results=await Promise.allSettled(jobs);
    const failed=results.filter(r=>r.status==='rejected');
    if(failed.some(r=>r.reason&&r.reason.status===401)){showLogin();return}
    setStatus(failed.length?('Algumas seções não atualizaram: '+failed.map(r=>r.reason.message).join('; ')):'');
  }catch(e){
    if(e.status===401)showLogin();
    else if(loggedIn)setStatus('Falha ao atualizar: '+e.message);
    // Servidor fora (ex.: 502 em deploy) não é senha errada nem login feito:
    // avisa na tela de login em vez de deixar o formulário "aceitando tudo".
    else{showLogin();$('loginError').textContent='Servidor indisponível no momento ('+e.message+'). Aguarde alguns segundos e tente de novo.'}
  }finally{
    loading=false;
    if(queuedLoad){queuedLoad=false;load(true)}
  }
}
const LEVEL_STATUS={pending:'⏳ aguardando aprovação',review:'🔎 em revisão',approved:'✅ aprovada',rejected:'⛔ rejeitada'};
async function loadLevels(){const rows=await api('/api/admin/levels');
table('levelRequests','<tr><th>#</th><th>Usuário</th><th>Subir de nível</th><th>Válidas/risco</th><th>Status</th><th>Ações</th></tr>',
rows.map(r=>`<tr><td>${r.id}<br><small>${esc(r.created_at||'')}</small></td><td>${esc(r.first_name||'')} ${r.username?'@'+esc(r.username):''}<br><small>${esc(r.telegram_id)} • atual: ${esc(r.level||r.from_level)}</small></td><td>${esc(r.from_level)} → <b>${esc(r.to_level)}</b></td><td>${r.valid_referrals} válidas • risco ${r.risk_score} • ${r.open_alerts} alertas</td><td><span class="badge">${esc(LEVEL_STATUS[r.status]||r.status)}</span>${r.admin_note?`<br><small>${esc(r.admin_note)}</small>`:''}${r.decided_at?`<br><small>${esc(r.decided_at)}</small>`:''}</td><td>${['pending','review'].includes(r.status)?`<button type="button" data-action="level" data-id="${r.id}" data-arg="approve">⬆️ Aprovar subida</button><button type="button" class="secondary" data-action="level" data-id="${r.id}" data-arg="review">Revisão</button><button type="button" class="danger" data-action="level" data-id="${r.id}" data-arg="reject">Rejeitar</button>`:''}</td></tr>`),
'Nenhuma solicitação de subida de nível. Quando o usuário tocar em Subir de nível no bot e cumprir a meta, a solicitação aparece aqui.')}
async function completeMission(id){
  const raw=prompt('ID interno do usuário (veja em Usuários/perfil):','');
  if(raw===null)return;
  const user_id=Number(raw.trim());
  if(!Number.isInteger(user_id)||user_id<1){alert('ID de usuário inválido');return}
  const r=await api(`/api/admin/missions/${id}/complete`,{method:'POST',body:JSON.stringify({user_id})});
  if(r.status==='already_completed')alert('Missão já estava concluída para esse usuário.');
  load(true);
}
async function levelDecide(id,decision){
  if(decision==='approve'&&!confirm('Aprovar a subida de nível #'+id+'? O usuário sobe na hora e é avisado no Telegram.'))return;
  const note=prompt(decision==='reject'?'Justificativa (obrigatória, o usuário recebe no Telegram):':'Observação (opcional):','');
  if(note===null)return;
  if(decision==='reject'&&!note.trim()){alert('Justificativa obrigatória para rejeitar');return}
  const r=await api(`/api/admin/levels/${id}/decision`,{method:'POST',body:JSON.stringify({decision,note})});
  alert(decision==='approve'?`✅ Subida aprovada: usuário agora é ${r.to_level} e foi avisado no Telegram.`:decision==='reject'?'⛔ Subida rejeitada; usuário avisado no Telegram.':'🔎 Marcada em revisão; usuário avisado no Telegram.');
  load(true);
}
async function loadWithdrawals(){const rows=await api('/api/admin/withdrawals');
table('withdrawals','<tr><th>#</th><th>Usuário</th><th>Identidade / Receita</th><th>Valor</th><th>Pix</th><th>Status/risco</th><th>Ações</th></tr>',
rows.map(w=>{const canPay=w.receita_check_status==='conferido';const dis=canPay?'':' disabled title="Confira a identidade na Receita e marque como conferido antes de aprovar/pagar"';return `<tr><td>${w.id}</td><td>${esc(w.first_name||'')} ${w.username?'@'+esc(w.username):''}<br><small>${esc(w.telegram_id)} • ${w.valid_referrals} válidas</small></td><td>${identityCell(w)}<br>${receitaButtons(w.user_id,w)}</td><td>${brl(w.amount_cents)}<br><small>taxa ${brl(w.fee_cents||0)} • líquido ${brl(w.net_amount_cents??w.amount_cents)}</small></td><td class="break">${esc(w.pix_key)}<br><small>CPF final ${esc(w.cpf_last4||'')}</small></td><td><span class="badge">${esc(w.status)}</span><br>risco ${w.user_risk}</td><td>
${['pending_manual','in_analysis'].includes(w.status)?`<button type="button" data-action="approvePay" data-id="${w.id}"${dis}>Aprovar e Pagar</button><button type="button" class="secondary" data-action="decide" data-id="${w.id}" data-arg="approve"${dis}>Só aprovar</button><button type="button" class="danger" data-action="decide" data-id="${w.id}" data-arg="reject">Rejeitar</button>`:''}
${['approved_pending_payout','payment_processing','payment_failed'].includes(w.status)?`<button type="button" data-action="approvePay" data-id="${w.id}"${dis}>Tentar payout</button><button type="button" data-action="decide" data-id="${w.id}" data-arg="mark_paid"${dis}>Marcar pago manualmente</button>`:''}</td></tr>`}),
'Nenhum saque.')}
async function approvePay(id){
  if(!confirm('Aprovar o saque #'+id+' e iniciar o pagamento (se o payout estiver habilitado)?'))return;
  try{
    const r=await api(`/api/admin/withdrawals/${id}/approve-pay`,{method:'POST',body:JSON.stringify({note:''})});
    alert(r.payout?.limitation?`Aprovado, mas payout não iniciado: ${r.payout.limitation}`:r.withdrawal.status==='payment_processing'?'Aprovado e em processamento no banco (Efí). O bot avisa o usuário quando creditar.':r.withdrawal.status==='paid'?'Saque pago e creditado.':`Status: ${r.withdrawal.status}`);
  }finally{load(true)}
}
async function decide(id,decision){
  const note=prompt(decision==='mark_paid'?'Referência/comprovante do pagamento manual (obrigatório):':decision==='reject'?'Justificativa (obrigatória):':'Observação (opcional):','');
  if(note===null)return;
  if((decision==='reject'||decision==='mark_paid')&&!note.trim()){alert('Preenchimento obrigatório');return}
  try{await api(`/api/admin/withdrawals/${id}/decision`,{method:'POST',body:JSON.stringify({decision,note})})}
  finally{load(true)}
}
async function loadUsers(){
  const seq=++usersSeq;
  const rows=await api('/api/admin/users?q='+encodeURIComponent($('search').value||''));
  if(seq!==usersSeq)return; // resposta antiga da busca não sobrescreve a nova
  table('users','<tr><th>Usuário</th><th>Identidade / Receita</th><th>Carteira atual</th><th>Depositado</th><th>Recompensas/sacado</th><th>Status/risco</th><th>Ações</th></tr>',
  rows.map(u=>`<tr><td>${esc(u.first_name||'')} ${u.username?'@'+esc(u.username):''}<br><small>${esc(u.telegram_id)} • ${esc(u.referral_code)} • ${esc(u.level||'Bronze')}</small></td><td>${identityCell(u)}<br>${receitaButtons(u.id,u)}</td><td>${brl(u.available_cents)} disp.<br>${brl(u.pending_cents)} pend. • ${brl(u.blocked_cents)} reservado<br>${brl(u.promo_cents)} promo</td><td>${brl(u.total_deposits_cents)} total<br>${brl(u.deposit_cents)} em carteira</td><td>${brl(u.total_rewards_cents)} / ${brl(u.total_withdrawn_cents)}</td><td>${esc(u.status)} • risco ${u.risk_score}</td><td><button type="button" class="secondary" data-action="profile" data-id="${u.id}">Perfil completo</button>${u.status==='active'
    ?`<button type="button" class="secondary" data-action="userStatus" data-id="${u.id}" data-arg="suspended">Bloquear</button>`
    :`<button type="button" class="secondary" data-action="userStatus" data-id="${u.id}" data-arg="active">Permitir uso</button>`}<button type="button" class="secondary" data-action="balance" data-id="${u.id}" data-arg="1">+ Saldo</button><button type="button" class="secondary" data-action="balance" data-id="${u.id}" data-arg="-1">- Saldo</button><button type="button" class="secondary" data-action="referral" data-id="${u.id}">+ Indicação</button></td></tr>`),
  'Nenhum usuário encontrado.');
}
async function showProfile(id,scroll=true){
  const p=await api(`/api/admin/users/${id}/profile`);
  openProfileId=id;
  $('profileBox').innerHTML=`<h3>Perfil completo — ${esc(p.user.first_name||'')} ${p.user.username?'@'+esc(p.user.username):''} <button type="button" class="secondary" data-action="closeProfile">Fechar</button></h3>
<p>Telegram ${esc(p.user.telegram_id)} • nível <b>${esc(p.level.current)}</b> • ${p.level.valid_referrals} indicações válidas • risco ${p.user.risk_score} • cadastro ${esc(p.user.created_at)} • última atividade ${esc(p.user.last_activity_at||'-')}</p>
<p>Identidade (conferir na Receita antes de aprovar saque): <b>${esc(p.user.identity_full_name||'nome não registrado')}</b> • nascimento ${fmtBirth(p.user.identity_birth_date)} • CPF final ${esc(p.user.cpf_last4||'-')} • Pix ${esc(p.user.pix_key||'-')}<br>${receitaBadge(p.user)}${p.user.receita_checked_at?` • em ${esc(p.user.receita_checked_at)}`:''}${p.user.receita_check_note?` • ${esc(p.user.receita_check_note)}`:''}<br>${receitaButtons(p.user.id,p.user)}</p>
<p>Carteira: disponível ${brl(p.wallet.available_cents)} • pendente ${brl(p.wallet.pending_cents)} • promo ${brl(p.wallet.promo_cents)} • depósitos ${brl(p.wallet.deposit_cents)} • sacado ${brl(p.wallet.total_withdrawn_cents)}</p>
<p>Grupo: ${esc(p.user.group_member_status||'não verificado')} • última verificação ${esc(p.user.group_last_checked_at||'-')} • Saques: ${p.withdrawals.length} • Alertas: ${p.fraud_alerts.length} • Missões concluídas: ${p.missions.length}</p>
<p>Faixas de saque: ${p.withdrawal_allowance.bands} × ${brl(p.withdrawal_allowance.band_cents)} = ${brl(p.withdrawal_allowance.limit_cents)} • usado pago+pendente ${brl(p.withdrawal_allowance.used_cents)} • restante ${brl(p.withdrawal_allowance.remaining_cents)}</p>
<pre class="pre">${esc(JSON.stringify({transactions:p.transactions.slice(0,10),withdrawals:p.withdrawals.slice(0,5)},null,2))}</pre>`;
  if(scroll)$('profileBox').scrollIntoView({behavior:'smooth',block:'start'});
}
async function userStatus(id,status){
  if(status==='suspended'&&!confirm('Bloquear este usuário? Ele não conseguirá usar o bot até ser liberado.'))return;
  await api(`/api/admin/users/${id}/status`,{method:'POST',body:JSON.stringify({status})});load(true);
}
async function loadReferrals(){const rows=await api('/api/admin/referrals');
const who=(name,id)=>name?'@'+esc(name):'#'+esc(id);
table('referrals','<tr><th>#</th><th>Indicador → indicado</th><th>Status</th><th>Recompensa</th><th>Data</th></tr>',
rows.map(r=>`<tr><td>${r.id}</td><td>${who(r.referrer_username,r.referrer_id)} → ${who(r.referred_username,r.referred_id)}</td><td>${esc(r.status)}</td><td>${brl(r.reward_cents)}</td><td>${esc(r.created_at)}</td></tr>`),
'Nenhuma indicação.')}
async function loadGroup(){const g=await api('/api/admin/group');
$('groupStatus').innerHTML=`<p><b>${esc(g.group_name)}</b> • integração: ${esc(g.integration_status)} • ID configurado: ${g.group_id?'sim':'não'} • membros: ${g.members} • fora: ${g.non_members} • desconhecido: ${g.unknown}<br><small>Última verificação: ${esc(g.last_checked_at||'-')} ${g.last_error?'• erro: '+esc(g.last_error):''}</small></p>`;
table('groupChecks','<tr><th>Usuário</th><th>Status</th><th>Membro</th><th>Erro</th><th>Data</th></tr>',
(g.recent_checks||[]).map(c=>`<tr><td>${c.username?'@'+esc(c.username):esc(c.telegram_id||'')}</td><td>${esc(c.status||'')}</td><td>${c.is_member==null?'-':c.is_member?'sim':'não'}</td><td>${esc(c.error||'')}</td><td>${esc(c.checked_at)}</td></tr>`),
'Nenhuma verificação ainda.')}
async function loadMissions(){const [missions,campaigns]=await Promise.all([api('/api/admin/missions'),api('/api/admin/campaigns')]);
table('missions','<tr><th>#</th><th>Nível/missão</th><th>Meta</th><th>Recompensa promo</th><th>Ativa</th><th>Ação</th></tr>',
missions.map(m=>`<tr><td>${m.id}</td><td><b>${esc(m.level||'Bronze')}</b> • ${esc(m.title)}<br><small>${esc(m.description||'')}</small></td><td>${esc(m.goal_type)} ≥ ${m.goal_target}</td><td>${brl(m.reward_cents)}</td><td>${m.active?'sim':'não'}</td><td><button type="button" class="secondary" data-action="completeMission" data-id="${m.id}">Validar p/ usuário</button></td></tr>`),
'Nenhuma missão.');
table('campaigns','<tr><th>#</th><th>Campanha</th><th>Orçamento</th><th>Ativa</th></tr>',
campaigns.map(c=>`<tr><td>${c.id}</td><td>${esc(c.title)}</td><td>${brl(c.budget_cents)}</td><td>${c.active?'sim':'não'}</td></tr>`),
'Nenhuma campanha.')}
async function loadFraudAudit(){const [fraud,audit,notifs]=await Promise.all([api('/api/admin/fraud'),api('/api/admin/audit'),api('/api/admin/notifications')]);
table('fraud','<tr><th>#</th><th>Usuário</th><th>Tipo</th><th>Severidade/status</th><th>Detalhe</th></tr>',
fraud.map(f=>`<tr><td>${f.id}</td><td>${f.username?'@'+esc(f.username):esc(f.telegram_id||'')}</td><td>${esc(f.type)}</td><td>${esc(f.severity)} • ${esc(f.status)}</td><td>${esc(f.detail||'')}</td></tr>`),
'Nenhum alerta.');
table('audit','<tr><th>#</th><th>Ação</th><th>Entidade</th><th>Detalhe</th><th>Data</th></tr>',
audit.slice(0,50).map(a=>`<tr><td>${a.id}</td><td>${esc(a.action)}</td><td>${esc(a.entity_type||'')} ${esc(a.entity_id||'')}</td><td>${esc(a.detail||'')}</td><td>${esc(a.created_at)}</td></tr>`),
'Nenhum registro.');
table('notifications','<tr><th>#</th><th>Usuário</th><th>Tipo</th><th>Status</th><th>Texto</th></tr>',
notifs.slice(0,50).map(n=>`<tr><td>${n.id}</td><td>${n.username?'@'+esc(n.username):''}</td><td>${esc(n.type)}</td><td>${esc(n.status)}</td><td>${esc(n.text)}</td></tr>`),
'Nenhuma notificação.')}
async function adjustBalance(id,sign){
  const v=prompt(sign>0?'Valor para adicionar (R$)':'Valor para retirar (R$)');
  if(v===null)return;
  let t=v.trim().replace(/^R\$\s*/i,'');
  if(t.includes(','))t=t.replace(/\./g,'').replace(',','.');
  else if(/^\d{1,3}(\.\d{3})+$/.test(t))t=t.replace(/\./g,''); // 1.000 = mil, não 1,00
  const amount=Number(t);
  if(!Number.isFinite(amount)||amount<=0){alert('Valor inválido: informe um valor positivo, ex. 10,50');return}
  const cents=Math.round(amount*100)*sign;
  await api(`/api/admin/users/${id}/balance`,{method:'POST',headers:{'Idempotency-Key':crypto.randomUUID()},body:JSON.stringify({amount_cents:cents})});
  load(true);
}
async function addReferral(id){
  const r=await api(`/api/admin/users/${id}/referral`,{method:'POST',headers:{'Idempotency-Key':crypto.randomUUID()},body:'{}'});
  if(r.status!=='validated')alert('Indicação registrada: '+r.status+' (orçamento/limite do nível)');
  load(true);
}
async function receitaCheck(id,status){
  const note=prompt(status==='divergente'?'O que divergiu na Receita? (obrigatório, fica registrado)':status==='conferido'?'Observação da conferência na Receita (opcional):':'Observação (opcional):','');
  if(note===null)return;
  if(status==='divergente'&&!note.trim()){alert('Descreva a divergência');return}
  await api(`/api/admin/users/${id}/receita-check`,{method:'POST',body:JSON.stringify({status,note})});load(true);
}
// Delegação única: funciona com CSP, sobrevive ao refresh de 5s e trava clique duplo.
const ACTIONS={
  level:(id,arg)=>levelDecide(id,arg),
  approvePay:id=>approvePay(id),
  decide:(id,arg)=>decide(id,arg),
  profile:id=>showProfile(id),
  closeProfile:()=>{openProfileId=null;$('profileBox').innerHTML=''},
  userStatus:(id,arg)=>userStatus(id,arg),
  balance:(id,arg)=>adjustBalance(id,Number(arg)),
  referral:id=>addReferral(id),
  receita:(id,arg)=>receitaCheck(id,arg),
  completeMission:id=>completeMission(id),
};
document.addEventListener('click',async ev=>{
  const btn=ev.target.closest('[data-action]');
  if(!btn||btn.disabled)return;
  const fn=ACTIONS[btn.dataset.action];
  if(!fn)return;
  const key=btn.dataset.action+':'+(btn.dataset.id||'')+':'+(btn.dataset.arg||'');
  if(busy.has(key))return;
  busy.add(key);btn.disabled=true;
  try{await fn(Number(btn.dataset.id),btn.dataset.arg)}
  catch(e){alert(e.message)}
  finally{busy.delete(key);if(btn.isConnected)btn.disabled=false}
});
async function withBusy(btn,fn){
  if(btn.disabled)return;
  btn.disabled=true;
  try{await fn()}catch(e){alert(e.message)}finally{btn.disabled=false}
}
$('loginForm').addEventListener('submit',ev=>{
  ev.preventDefault();
  withBusy($('loginBtn'),async()=>{
    $('loginError').textContent='';
    try{
      await api('/api/admin/login',{method:'POST',body:JSON.stringify({password:$('password').value})});
      $('password').value='';
      await load(true);
    }catch(e){$('loginError').textContent=e.message;$('password').select()}
  });
});
$('logout').onclick=()=>withBusy($('logout'),async()=>{
  // Se o logout falhar (ex.: 502 em deploy), a sessão continua ativa no
  // servidor: NÃO recarrega fingindo que saiu (era isso que fazia parecer
  // que "qualquer senha entra" — o cookie válido reabria o painel sozinho).
  try{await api('/api/admin/logout',{method:'POST',body:'{}'})}
  catch(e){throw new Error('Não consegui encerrar a sessão ('+e.message+'). Você continua logado; tente sair de novo em instantes.')}
  location.reload();
});
for(const k of SETTINGS)if($(k))$(k).addEventListener('input',()=>$(k).dataset.dirty='1');
$('saveSettings').onclick=()=>withBusy($('saveSettings'),async()=>{
  const body={};
  for(const k of SETTINGS){
    const v=$(k).value.trim();
    if(NUM_SETTINGS.has(k)&&!/^\d+$/.test(v)){alert('Campo numérico inválido ou vazio: '+k);$(k).focus();return}
    body[k]=v;
  }
  const r=await api('/api/admin/settings',{method:'POST',body:JSON.stringify(body)});
  for(const k of SETTINGS)delete $(k).dataset.dirty;
  alert(`Salvo. Indicações liberadas com orçamento: ${r.released}`);load(true);
});
$('addMission').onclick=()=>withBusy($('addMission'),async()=>{
  const title=$('mission_title').value.trim();
  const reward=Number($('mission_reward').value),target=Number($('mission_target').value);
  if(!title){alert('Informe o título da missão');$('mission_title').focus();return}
  if(!Number.isInteger(reward)||reward<0){alert('Recompensa inválida (centavos, inteiro ≥ 0)');return}
  if(!Number.isInteger(target)||target<1){alert('Meta inválida (inteiro ≥ 1)');return}
  await api('/api/admin/missions',{method:'POST',body:JSON.stringify({title,description:$('mission_desc').value.trim(),level:$('mission_level').value,reward_cents:reward,goal_target:target,goal_type:$('mission_goal').value,period:$('mission_period').value})});
  $('mission_title').value='';$('mission_desc').value='';
  load(true);
});
$('addCampaign').onclick=()=>withBusy($('addCampaign'),async()=>{
  const title=$('campaign_title').value.trim();
  const budget=Number($('campaign_budget').value);
  if(!title){alert('Informe o título da campanha');$('campaign_title').focus();return}
  if(!Number.isInteger(budget)||budget<0){alert('Orçamento inválido (centavos, inteiro ≥ 0)');return}
  await api('/api/admin/campaigns',{method:'POST',body:JSON.stringify({title,budget_cents:budget,description:$('campaign_desc').value.trim()})});
  $('campaign_title').value='';$('campaign_desc').value='';
  load(true);
});
$('testGroup').onclick=()=>withBusy($('testGroup'),async()=>{
  const r=await api('/api/admin/group/test',{method:'POST',body:'{}'});
  alert(r.test?.ok?`Grupo OK: ${r.test.title||''} (${r.test.type||''})`:`Grupo não confirmado: ${r.test?.error||'erro'}`);
  load(true);
});
$('search').addEventListener('input',()=>{
  clearTimeout(searchTimer);
  searchTimer=setTimeout(()=>{loadUsers().catch(e=>{if(e.status===401)showLogin();else setStatus('Busca falhou: '+e.message)})},300);
});
load(true);
// Refresh de 5s só logado e com a aba visível (não martela 401 nem gasta bateria).
setInterval(()=>{if(loggedIn)load()},5000);
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&loggedIn)load(true)});
