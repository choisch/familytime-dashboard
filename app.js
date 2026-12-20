'use strict';
const REPO='choisch/familytime', REPO_ID=1504021075, ISSUE=1, API='https://api.github.com/repos/'+REPO, TITLE='FamilyTime device channel (do not close)';
const statePrefix='FTSTATE1\n', commandPrefix='FTCMD1\n';
const $=id=>document.getElementById(id);
let savedConnection=false, storedToken='', connecting=false, vaultQueue=Promise.resolve();
let token='', state=null, timer=null, commands=[], refreshing=false, submitting=false, commentsLoading=false, epoch=0, mutation=0, requestsKey='', latestControl=null;
const idOk=s=>typeof s==='string'&&/^[\w-]{16,90}$/.test(s);
const tokenOk=s=>typeof s==='string'&&s.startsWith('github_pat_')&&s.length<512&&!/\s/.test(s);
const duration=s=>!Number.isFinite(s)||s<0?'—':s<60?Math.ceil(s)+'초':s<3600?Math.floor(s/60)+'분':Math.floor(s/3600)+'시간 '+Math.floor(s%3600/60)+'분';
function paceFor(st){if(!st||!st.Enabled||!['weekly','both'].includes(st.Mode)||!Number.isFinite(st.TodayUsed)||st.TodayUsed<0||!Number.isFinite(st.WeeklyAllowed)||st.WeeklyAllowed<=0)return null;const average=st.WeeklyAllowed/7;return {used:st.TodayUsed,average,over:st.TodayUsed*7>st.WeeklyAllowed,ratio:Math.min(100,st.TodayUsed/average*100),excess:Math.max(0,st.TodayUsed-average)};}
function isLow(st){return Boolean(st?.Enabled&&!st.HoldActive&&Number.isFinite(st.Remaining)&&st.Remaining>=0&&st.Remaining<=900);}

function parseState(v){if(!v||v.state!=='open'||v.title!==TITLE||typeof v.body!=='string'||!v.body.startsWith(statePrefix))throw Error('기기 채널을 확인해 주세요.');const s=JSON.parse(v.body.slice(statePrefix.length));if(!s||typeof s!=='object')throw Error('알 수 없는 상태');return s;}
const controlActions=['pause_grace','pause_now','resume'];
function commandLabel(c){return c.Action==='pause_grace'?'1분 후 이용 종료':c.Action==='pause_now'?'즉시 이용 종료':c.Action==='resume'?'이용 재개':'+'+c.Minutes+'분';}
function parseCommand(v){if(v?.user?.login!=='choisch'||v.author_association!=='OWNER'||typeof v.body!=='string'||!v.body.startsWith(commandPrefix))return null;try{const c=JSON.parse(v.body.slice(commandPrefix.length));return idOk(c.Id)&&idOk(c.DeviceId)&&((!c.Action&&[15,30,60].includes(c.Minutes))||(controlActions.includes(c.Action)&&c.Minutes===0))?c:null;}catch{return null}}
function receiptFor(c,s){return (Array.isArray(s?.Receipts)?s.Receipts:[]).find(r=>r.DeviceId===c.DeviceId&&r.Id===c.Id)?.Result;}
function canRequest(s){return idOk(s?.DeviceId)&&s.Status?.Enabled===true&&['daily','weekly','both'].includes(s.Status.Mode)&&Number.isFinite(Date.parse(s.Updated))&&Date.now()-Date.parse(s.Updated)<86400000&&Date.parse(s.Updated)<Date.now()+300000;}
function makeCommand(s,minutes,uuid,now=Date.now()){if(!canRequest(s)||![15,30,60].includes(minutes)||!idOk(uuid))throw Error('기기 상태를 먼저 확인해 주세요.');return {DeviceId:s.DeviceId,Id:uuid,Minutes:minutes,Scope:s.Status.Mode,Day:s.Status.Day,WeekStart:s.Status.WeekStart,Expires:Math.floor(now/1000)+86400};}
function canControl(s,now=Date.now()){
 const age=now-Date.parse(s?.Updated);
 return idOk(s?.DeviceId)&&s.Status?.SupportsPause===true&&s.Status.Enabled===true&&['daily','weekly','both'].includes(s.Status.Mode)&&Number.isFinite(age)&&age>=-60000&&age<150000;
}
function makeControlCommand(s,action,uuid,now=Date.now()){
 if(!canControl(s,now)||!controlActions.includes(action)||!idOk(uuid))throw Error('온라인 상태와 Windows 앱 버전을 확인해 주세요.');
 const issued=Math.floor(now/1000);
 return {DeviceId:s.DeviceId,Id:uuid,Action:action,Minutes:0,Scope:s.Status.Mode,Day:s.Status.Day,WeekStart:s.Status.WeekStart,Issued:issued,Expires:issued+120};
}
async function api(path='',method='GET',body,auth=token){
 const controller=new AbortController(), timeout=setTimeout(()=>controller.abort(),12000);
 try{
  const r=await fetch(API+path,{method,headers:{Accept:'application/vnd.github+json',Authorization:'Bearer '+auth,'X-GitHub-Api-Version':'2022-11-28',...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined,cache:'no-store',redirect:'error',credentials:'omit',referrerPolicy:'no-referrer',signal:controller.signal});
  if(!r.ok){const error=Error(r.status===401?'토큰이 유효하지 않습니다.':r.status===403||r.status===404?'저장소 또는 Issues 권한을 확인해 주세요.':'GitHub 연결 오류 ('+r.status+')');error.status=r.status;throw error;}
  return await r.json();
 }catch(e){
  if(method==='POST'&&(e.name==='AbortError'||e.name==='TypeError'))throw Error('전송 결과를 확인하지 못했습니다. 최근 요청을 확인한 뒤 다시 시도해 주세요.');
  if(e.name==='AbortError')throw Error('GitHub 응답이 지연되고 있습니다. 다시 시도해 주세요.');
  throw e;
 }finally{clearTimeout(timeout);}
}
async function verify(auth){const r=await api('','GET',undefined,auth);if(r.private!==true||r.id!==REPO_ID||r.owner?.login!=='choisch')throw Error('지정 비공개 저장소가 아닙니다. 연결을 중단합니다.');}
async function readVerifiedState(auth){const [,issue]=await Promise.all([verify(auth),api('/issues/'+ISSUE,'GET',undefined,auth)]);return parseState(issue);}
async function getComments(auth){const since=encodeURIComponent(new Date(Date.now()-2*86400000).toISOString());let out=[];for(let i=1;i<=20;i++){const rows=await api('/issues/'+ISSUE+'/comments?per_page=100&since='+since+'&page='+i,'GET',undefined,auth);if(!Array.isArray(rows))throw Error('명령 목록 오류');out.push(...rows.map(parseCommand).filter(Boolean));if(rows.length<100)break;}return out;}
function render(){
 const s=state,st=s?.Status,linked=Boolean(idOk(s?.DeviceId)&&st),age=Date.now()-Date.parse(s?.Updated),online=linked&&age>=-300000&&age<150000,weekly=linked&&st.Mode!=='daily';
 const pace=linked?paceFor(st):null,low=linked&&isLow(st);
 $('weekly-card').dataset.low=String(low);
 $('low-time').hidden=!low;$('low-time').textContent=low?(online?'':'마지막 연결 기준 · ')+(st.Blocked?'현재 이용이 제한된 상태입니다.':'남은 이용 시간이 '+duration(st.Remaining)+'입니다.'):'';
 $('pace-card').hidden=!pace;
 if(pace){$('pace-card').dataset.over=String(pace.over);$('pace-badge').textContent=pace.over?'평균 초과':'평균 이내';$('daily-used').textContent=duration(pace.used);$('daily-average').textContent=duration(pace.average);$('pace-progress').value=pace.ratio;$('pace-note').textContent=pace.over?'오늘은 평균보다 '+duration(pace.excess)+' 더 이용했습니다. 주간 한도 내에서는 자유롭게 사용할 수 있어요.':'주간 한도 ÷ 7일 기준 · 일일 이용 제한은 아닙니다.';}

 $('connection').textContent=!linked?'연결 대기':online?'온라인':'오프라인';
 $('connection').dataset.state=!linked?'waiting':online?'online':'offline';
 $('quota-label').textContent=linked&&!weekly?'오늘 남은 시간':'이번 주 남은 시간';
 $('remaining').textContent=!linked?'—':!st.Enabled?'제한 꺼짐':duration(weekly?st.WeeklyRemaining:st.HoldActive?st.DailyRemaining:st.Remaining);
 $('week').textContent=linked&&weekly?String(st.WeekStart||'').slice(5).replace('-','.')+' ~':linked?String(st.Day||'').slice(5).replace('-','.'):'';
 $('quota-details').hidden=linked&&(!weekly||!st.Enabled);
 $('used').textContent=linked?'사용 '+duration(st.WeeklyUsed):'사용 —';
 $('allowed').textContent=weekly?'한도 '+duration(st.WeeklyAllowed):'한도 —';
 $('progress').value=weekly&&st.WeeklyAllowed>0?Math.min(100,Math.max(0,100*st.WeeklyUsed/st.WeeklyAllowed)):0;
 $('active').textContent=!linked?'—':!online?'연결 끊김':st.HoldActive?'이용 중지':st.HoldPending?'종료 예정':st.Blocked?'차단 상태':st.Active?'이용 중':'대기 중';
 $('today').textContent=linked&&st.Enabled?st.HoldActive?'이용 중지':duration(st.Remaining):'—';
 $('scope').textContent=!linked?'PC 연결 후 이용할 수 있습니다.':!st.Enabled?'PC에서 시간 제한이 꺼져 있습니다.':(st.Mode==='both'?'오늘과 이번 주 한도를 함께 추가합니다.':st.Mode==='weekly'?'이번 주 한도에 추가합니다.':'오늘 한도에 추가합니다.')+(!online?' · PC 연결 시 반영':'')+(st?.HoldActive?' · 이용 재개는 별도로 해야 합니다.':'');
 $('updated').textContent=linked?(online?'최근 동기화 ':'마지막 연결 ')+new Date(s.Updated).toLocaleString('ko-KR',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false}):'PC 연결을 기다리는 중';
 $('refresh').setAttribute('aria-busy',String(refreshing));$('refresh').disabled=refreshing;
 document.querySelectorAll('[data-minutes]').forEach(b=>b.disabled=submitting||!canRequest(s));
 const controllable=canControl(s),holdPending=Boolean(st?.HoldPending),holdActive=Boolean(st?.HoldActive);
 $('control-state').textContent=!linked?'PC 연결 대기':!st.SupportsPause?'Windows 앱 v1.7 업데이트 필요':!online?'PC가 온라인일 때 이용할 수 있습니다.':!st.Enabled?'PC에서 시간 제한을 켜 주세요.':holdActive?'이용 중지됨 · 부모가 재개할 때까지 제한':holdPending?'종료 예정 · '+Math.max(0,Math.ceil(st.HoldAtUnix-Date.now()/1000))+'초 후 로그아웃':st.Blocked?'기존 한도에 따라 이용 제한 중':'이용 중지 없음';
 $('control-state').dataset.hold=holdActive?'active':holdPending?'pending':'none';
 document.querySelectorAll('[data-action]').forEach(b=>{
  const a=b.dataset.action;
  const queuedPause=commands.some(c=>c.DeviceId===s?.DeviceId&&['pause_grace','pause_now'].includes(c.Action)&&!receiptFor(c,s)&&c.Expires*1000>Date.now());
  b.disabled=submitting||!controllable||(a==='pause_grace'&&(holdActive||holdPending))||(a==='pause_now'&&holdActive)||(a==='resume'&&!holdActive&&!holdPending&&!queuedPause);
 });
 if(latestControl&&latestControl.DeviceId===s?.DeviceId){
  const receipt=receiptFor(latestControl,s);
  if(receipt==='applied')$('control-message').textContent=commandLabel(latestControl)+' 적용 확인'+(latestControl.Action==='resume'?' · 기존 한도는 그대로 적용됩니다.':'');
  else if(receipt==='rejected')$('control-message').textContent='PC에서 요청을 거절했습니다. 설정과 연결을 확인해 주세요.';
  else if(latestControl.Expires*1000<Date.now())$('control-message').textContent='요청 시간이 만료되었습니다. 상태를 확인해 주세요.';
 }

 const el=$('requests'), rows=commands.filter(c=>c.DeviceId===s?.DeviceId).reverse().slice(0,6).map(c=>{
  const receipt=receiptFor(c,s),result=receipt==='applied'?'applied':receipt==='rejected'?'rejected':c.Expires*1000<Date.now()?'expired':'pending';
  return {id:c.Id,label:commandLabel(c),result};
 });
 const key=JSON.stringify(rows);
 if(key!==requestsKey){
  requestsKey=key;el.replaceChildren();
  if(!rows.length)el.textContent='아직 요청이 없습니다.';
  for(const c of rows){const a=document.createElement('div');a.className='request-row';const l=document.createElement('span'),r=document.createElement('span');l.textContent=c.label;a.dataset.result=c.result;r.textContent={applied:'적용 완료',rejected:'거절됨',expired:'만료',pending:'반영 대기'}[c.result];a.append(l,r);el.append(a);}
 }
}
// Comments never delay display of the verified device state, and never block sending a request.
async function refreshComments(auth,gen){
 if(commentsLoading||submitting||gen!==epoch||!token)return;
 commentsLoading=true;const version=mutation;
 try{
  const rows=await getComments(auth);
  if(gen!==epoch||version!==mutation)return;
  commands=rows;render();
 }catch(e){
  // Keep previously displayed requests; failures here must not erase the device state.
  if(gen===epoch&&version===mutation)$('request-message').textContent=$('request-message').textContent||'최근 요청 목록을 불러오지 못했습니다.';
 }finally{
  if(gen===epoch){
   commentsLoading=false;
   if(version!==mutation&&!submitting)refreshComments(auth,gen);
  }
 }
}
async function refresh(){
 if(!token||refreshing||submitting)return;
 const auth=token,gen=epoch,version=mutation;
 refreshing=true;render();
 try{
  const fresh=await readVerifiedState(auth);
  if(gen!==epoch||version!==mutation)return;
  state=fresh;$('error').textContent='';render();
  refreshComments(auth,gen);
 }catch(e){
  if(gen===epoch&&version===mutation){if(e.status===401){logout('연결 토큰이 만료되었거나 폐기되었습니다. 유효한 토큰을 입력해 주세요.');return;}state=null;$('error').textContent=e.message;render();}
 }finally{
  if(gen===epoch){refreshing=false;render();if(version!==mutation&&!submitting)refresh();}
 }
}
function add(minutes){return submitCommand(minutes,null);}
function control(action){return submitCommand(0,action);}
async function submitCommand(minutes,action){
 if(submitting||!token||(action?!canControl(state):!canRequest(state)))return;
 const auth=token,gen=epoch,device=state.DeviceId,msg=action?'control-message':'request-message';
 submitting=true;mutation++;if(action)latestControl=null;render();$(msg).textContent='요청 전송 중…';
 try{
  const fresh=await readVerifiedState(auth);
  if(gen!==epoch)return;
  if(fresh.DeviceId!==device)throw Error('기기가 변경되었습니다. 새로고침 후 다시 시도해 주세요.');
  const cmd=action?makeControlCommand(fresh,action,crypto.randomUUID()):makeCommand(fresh,minutes,crypto.randomUUID());
  await api('/issues/'+ISSUE+'/comments','POST',{body:commandPrefix+JSON.stringify(cmd)},auth);
  if(gen===epoch){
   state=fresh;commands.push(cmd);if(action)latestControl=cmd;
   $(msg).textContent='요청 전송 완료. PC의 적용 확인을 기다립니다.';render();
  }
 }catch(e){if(gen===epoch)$(msg).textContent=e.message;}
 finally{
  if(gen===epoch){
   submitting=false;render();
   // Never retry a POST automatically, even if its outcome is uncertain.
   refresh();
  }
 }
}
// Browser-local encrypted credential vault. The key is non-extractable but same-origin code
// can still use it: this is not OS-keychain security. Do not remember on shared devices.
const VAULT_DB='familytime-parent-v1', VAULT_STORE='credentials', VAULT_SLOT='github-pat';
const vaultAvailable=()=>typeof indexedDB!=='undefined'&&typeof crypto!=='undefined'&&!!crypto.subtle;
function openVault(){return new Promise((resolve,reject)=>{
 const request=indexedDB.open(VAULT_DB,1);
 let settled=false;const timeout=setTimeout(()=>{settled=true;reject(Error('저장소 응답 지연'));},4000);
 const fail=()=>{if(!settled){settled=true;clearTimeout(timeout);reject(request.error||Error('저장소를 열 수 없습니다.'));}};
 request.onupgradeneeded=()=>{if(!request.result.objectStoreNames.contains(VAULT_STORE))request.result.createObjectStore(VAULT_STORE);};
 request.onblocked=fail;request.onerror=fail;
 request.onsuccess=()=>{if(settled){request.result.close();return;}settled=true;clearTimeout(timeout);const db=request.result;db.onversionchange=()=>db.close();resolve(db);};
});}
async function vaultOp(mode,operation){
 const db=await openVault();try{return await new Promise((resolve,reject)=>{
  const tx=db.transaction(VAULT_STORE,mode),request=operation(tx.objectStore(VAULT_STORE));
  tx.oncomplete=()=>resolve(request.result);tx.onabort=()=>reject(tx.error||Error('저장소 작업 실패'));tx.onerror=()=>reject(tx.error||Error('저장소 작업 실패'));
 });}finally{db.close();}
}
function queueVault(operation){const next=vaultQueue.then(operation,operation);vaultQueue=next.catch(()=>{});return next;}
function rememberToken(value){return queueVault(async()=>{
 if(!vaultAvailable())return false;
 const key=await crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']);
 const iv=crypto.getRandomValues(new Uint8Array(12));
 const cipher=await crypto.subtle.encrypt({name:'AES-GCM',iv},key,new TextEncoder().encode(value));
 await vaultOp('readwrite',s=>s.put({version:1,key,iv,cipher},VAULT_SLOT));return true;
});}
function forgetToken(){return queueVault(async()=>{if(vaultAvailable())await vaultOp('readwrite',s=>s.delete(VAULT_SLOT));});}
function loadToken(){return queueVault(async()=>{
 if(!vaultAvailable())return '';
 const row=await vaultOp('readonly',s=>s.get(VAULT_SLOT));if(!row)return '';
 try{if(row.version!==1)throw Error('unknown format');const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:row.iv},row.key,row.cipher);const value=new TextDecoder().decode(plain);if(!tokenOk(value))throw Error('invalid token');return value;}
 catch{await vaultOp('readwrite',s=>s.delete(VAULT_SLOT));return '';}
});}
function resetTokenVisibility(){$('token').type='password';$('token-toggle').textContent='보기';$('token-toggle').setAttribute('aria-label','토큰 보기');$('token-toggle').setAttribute('aria-pressed','false');}
function showRestore(retrying=false){$('login-form').hidden=true;$('restore-panel').hidden=false;$('restore-label').textContent=retrying?'저장된 연결로 접속 중…':'이 기기에 토큰이 저장되어 있습니다.';$('retry-connect').hidden=retrying;$('forget-token').hidden=retrying;}
function showTokenForm(){$('restore-panel').hidden=true;$('login-form').hidden=false;$('login-btn').disabled=false;$('login-btn').textContent='연결하기';}
function setSessionLabel(label){$('session-status').textContent=label;}
function logout(message=''){
 resetTokenVisibility();const gen=++epoch;clearInterval(timer);token='';storedToken='';savedConnection=false;connecting=false;state=null;commands=[];refreshing=false;submitting=false;commentsLoading=false;requestsKey='';mutation=0;latestControl=null;$('token').value='';$('login').hidden=false;$('logout').hidden=true;$('dashboard').hidden=true;showTokenForm();setSessionLabel('부모 관리');$('error').textContent=typeof message==='string'?message:'';$('request-message').textContent='';$('control-message').textContent='';
 return forgetToken().catch(()=>{if(gen===epoch)$('error').textContent='저장된 연결을 삭제하지 못했습니다. 브라우저의 사이트 데이터를 삭제해 주세요.';});
}
async function connect(value,remember,restoring=false){
 if(connecting)return;
 if(!tokenOk(value)){$('error').textContent='Fine-grained 토큰을 입력해 주세요.';return;}
 connecting=true;const gen=++epoch;
 $('error').textContent='';
 if(restoring)showRestore(true);
 else{$('login-btn').disabled=true;$('login-btn').textContent='연결 중…';$('token').value='';resetTokenVisibility();}
 try{
  const fresh=await readVerifiedState(value);if(gen!==epoch)return;
  state=fresh;token=value;storedToken='';savedConnection=restoring;setSessionLabel(restoring?'이 기기에 연결 저장됨':remember?'연결 정보 저장 중…':'부모 관리 · 임시 연결');
  $('login').hidden=true;$('dashboard').hidden=false;$('logout').hidden=false;render();
  refreshComments(value,gen);timer=setInterval(()=>{if(!document.hidden)refresh();},15000);
  if(!restoring&&remember){
   try{const saved=await rememberToken(value);if(gen!==epoch)return;savedConnection=saved;setSessionLabel(saved?'이 기기에 연결 저장됨':'부모 관리 · 임시 연결');if(!saved)$('error').textContent='이 브라우저는 연결 정보 저장을 지원하지 않습니다.';}
   catch{if(gen===epoch){setSessionLabel('부모 관리 · 임시 연결');$('error').textContent='연결은 완료했지만 이 기기에 저장하지 못했습니다.';}}
  }else if(!restoring){await forgetToken();}
 }catch(e){if(gen!==epoch)return;
  if(restoring){if(e.status===401){logout('저장된 토큰이 만료되었거나 폐기되었습니다. 유효한 토큰을 입력해 주세요.');return;}storedToken=value;showRestore(false);}
  else showTokenForm();
  $('error').textContent=e.message;
 }finally{if(gen===epoch){connecting=false;$('login-btn').disabled=false;$('login-btn').textContent='연결하기';}}
}
async function restoreConnection(){
 if(!vaultAvailable()){showTokenForm();return;}
 const gen=++epoch;connecting=true;showRestore(true);
 try{const value=await loadToken();if(gen!==epoch)return;connecting=false;if(value){storedToken=value;await connect(value,true,true);}else showTokenForm();}
 catch{if(gen===epoch){connecting=false;showTokenForm();$('error').textContent='저장된 연결을 확인하지 못했습니다. 토큰을 입력해 주세요.';}}
}
if(typeof document!=='undefined'){
 $('token-toggle').addEventListener('click',()=>{const x=$('token'),show=x.type==='password';x.type=show?'text':'password';$('token-toggle').textContent=show?'숨기기':'보기';$('token-toggle').setAttribute('aria-label',show?'토큰 숨기기':'토큰 보기');$('token-toggle').setAttribute('aria-pressed',String(show));});
 $('login-form').addEventListener('submit',e=>{e.preventDefault();return connect($('token').value.trim(),$('remember').checked===true);});
 $('retry-connect').addEventListener('click',()=>{if(storedToken)return connect(storedToken,true,true);});
 $('forget-token').addEventListener('click',()=>logout());
 $('logout').addEventListener('click',()=>logout());
 if(vaultAvailable())restoreConnection();
 $('refresh').addEventListener('click',refresh);
 document.addEventListener('visibilitychange',()=>{if(!document.hidden)refresh();});
 document.querySelectorAll('[data-minutes]').forEach(b=>b.addEventListener('click',()=>add(Number(b.dataset.minutes))));
 document.querySelectorAll('[data-action]').forEach(b=>b.addEventListener('click',()=>{
  const action=b.dataset.action;
  if(action==='pause_now'&&!window.confirm('자녀 계정을 즉시 로그아웃합니다. 저장하지 않은 작업이 사라질 수 있습니다. 계속할까요?'))return;
  if(action==='pause_grace'&&!window.confirm('자녀에게 작업 저장 안내를 보내고 약 1분 후 로그아웃합니다. 계속할까요?'))return;
  control(action);
 }));
}
if(typeof module!=='undefined')module.exports={parseState,parseCommand,makeCommand,receiptFor,canRequest,tokenOk,paceFor,isLow,duration,canControl,makeControlCommand,commandLabel};
