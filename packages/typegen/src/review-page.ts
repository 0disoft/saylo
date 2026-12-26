export function reviewPage(nonce: string,preview?:URL): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Saylo translation review</title><style nonce="${nonce}">
body{font:16px system-ui;margin:2rem;max-width:1100px;color:#18212f;background:#fafafa}button,input,textarea{font:inherit;padding:.55rem}button{cursor:pointer}button:disabled{cursor:default}header,nav{display:flex;gap:.5rem;flex-wrap:wrap;align-items:center}main{display:grid;grid-template-columns:minmax(220px,1fr) 2fr;gap:1.5rem;margin-top:1rem}#list{max-height:70vh;overflow:auto}#list button{display:block;width:100%;text-align:left;margin-bottom:.3rem}textarea{box-sizing:border-box;width:100%;min-height:8rem}pre{white-space:pre-wrap;overflow-wrap:anywhere}#status{white-space:pre-wrap}label{display:block;margin:.8rem 0}button:focus-visible,input:focus-visible,textarea:focus-visible{outline:3px solid #4464db}@media(max-width:650px){main{grid-template-columns:1fr}#list{max-height:30vh}}</style></head>
<body><header><h1>Translation review</h1><button id="reload" disabled>Refresh catalogs</button></header>
<p id="impact-status" role="status" hidden></p>
<p>Changes stay local. Saving a translation and approving it are separate actions.</p>
${preview?'<section><h2>Page preview</h2><p>Alt-click a bound message to inspect it. Validate a draft to preview it.</p><nav><input aria-label="Page path" id="page-path"><button id="open-page">Open page</button><button id="locate">Locate message</button><button id="restore-page">Reset preview</button></nav><p id="page-context" role="status"></p><iframe title="Development page" id="preview-page" width="100%" height="360" sandbox="allow-scripts allow-same-origin" referrerpolicy="no-referrer"></iframe></section>':''}
<section id="batch" aria-labelledby="batch-heading" hidden><h2 id="batch-heading">Import translation workfiles</h2>
<nav><button id="batch-preview" disabled>Preview batch</button><button id="batch-apply" disabled>Apply preview</button></nav>
<pre id="batch-status" role="status" aria-live="polite"></pre><pre id="batch-diff" hidden></pre>
<p id="batch-checkpoint-status" role="status" hidden></p>
<pre id="batch-applied" hidden></pre>
<div id="batch-approval" hidden><label>Batch reviewer <input id="batch-reviewer" value="Local operator" maxlength="200"></label>
<button id="batch-approve" disabled>Approve applied translations</button></div></section>
<header><label>Search <input id="search" type="search" placeholder="Key, source or translation"></label>
<label><span id="queue-label">Queue</span> <select id="filter" aria-labelledby="queue-label"><option value="all">All messages</option><option value="changed">Source changes</option>
<option value="approval">Needs approval</option><option value="conflict">Work-file conflicts</option></select></label>
<label>Language <select id="locale-filter"><option value="">All languages</option></select></label>
<label>Namespace <select id="namespace-filter"><option value="">All namespaces</option></select></label>
<label hidden>Route <select id="route-filter"><option value="">All routes</option></select></label>
<label hidden>Reason <select id="reason-filter"><option value="">All reasons</option></select></label></header>
<p id="status" role="status" aria-live="polite"></p><main><section aria-label="Translation queue">
<nav aria-label="Pages"><button id="previous" disabled>Previous</button><span id="page"></span><button id="next" disabled>Next</button></nav>
<nav id="list" aria-label="Translation tasks"></nav></section>
<section aria-label="Selected translation"><h2 id="identity">Select a message</h2><pre id="context"></pre>
<h3>Current source</h3><pre id="source"></pre><h3>Current translation</h3><pre id="original"></pre>
<div id="comparison" hidden><p id="conflict"></p><section id="checkpoint" aria-label="Work-file checkpoint" hidden>
<h3>Work-file source</h3><pre id="previous-source"></pre><h3>Work-file saved translation</h3><pre id="previous-translation"></pre></section>
<section aria-label="Work-file draft"><h3>Work-file draft</h3><pre id="work-draft"></pre>
<nav><button id="use-draft" disabled>Use work-file draft</button><button id="keep-current" disabled>Keep current translation</button></nav></section></div>
<pre id="usages" hidden></pre>
<label>Draft translation<textarea id="draft" disabled></textarea></label><p id="draft-status" role="status" aria-live="polite"></p>
<label>Reviewer <input id="reviewer" value="Local operator" maxlength="200"></label>
<nav><button id="validate" disabled>Validate draft</button><button id="save" disabled>Save translation</button><button id="approve" disabled>Approve saved translation</button></nav>
<pre id="result" role="status" aria-live="polite"></pre></section></main>
<script nonce="${nonce}">
const token=location.hash.slice(1);
const element=id=>document.getElementById(id);
let state,selected,selectedRevision,activeRead,searchTimer,dirty=false,busy=false,editGeneration=0,page=1;
let batchPreview;
const previewUrl=${preview?JSON.stringify(preview.href).replaceAll('<','\\u003c'):'null'};
function sendPreview(type,draft){
 if(!previewUrl)return;
 const row=selected;
 element('preview-page').contentWindow.postMessage({type,draft,key:row&&row.namespace+':'+row.id,locale:row?.locale},new URL(previewUrl).origin);
}
if(previewUrl){
 const frame=element('preview-page'),origin=new URL(previewUrl).origin;
 element('page-path').value=new URL(previewUrl).pathname;
 element('open-page').onclick=()=>{
   const url=new URL(element('page-path').value,origin);
   if(url.origin===origin&&!url.username&&!url.password&&!url.search&&!url.hash)frame.src=url.href;
 };
 element('locate').onclick=()=>sendPreview('saylo:focus');
 element('restore-page').onclick=()=>sendPreview('saylo:reset');
 addEventListener('message',async event=>{
   const data=event.data;
   if(event.origin!==origin||event.source!==frame.contentWindow||data?.type!=='saylo:context'||
      typeof data.key!=='string'||typeof data.locale!=='string'||busy||dirty||!state)return;
   const key=data.key,locale=data.locale;
   element('page-context').textContent=key+' · '+locale+' → '+data.resolved+' · '+data.messageId+' · '+(data.source||'');
   element('filter').value='all';element('route-filter').value='';element('reason-filter').value='';
   element('locale-filter').value=locale;
   element('namespace-filter').value=key.split(':')[0];
   element('search').value=key.slice(key.indexOf(':')+1);
   page=1;
   await load({reuseSnapshot:true,locate:{key,locale}});
 });
 frame.src=previewUrl;
}
const identity=row=>JSON.stringify([row.locale,row.namespace,row.id]);
async function request(path,body,signal,send=fetch){
 const response=await send('/api/'+path,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+token,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{}),...(signal?{signal}:{})});
 const result=await response.json();
 if(!response.ok){const written=result.writtenFiles?.length?' Already written: '+result.writtenFiles.join(', ')+'.':'';
 throw Error((result.error||'Request failed')+written);}
 return result;
}
const editable=()=>!!selected&&selected.editable!==false;
const importedDraft=()=>selected?.workDraft;
let uneditedDraft;
function setDraft(text){
 // A textarea normalizes CR and CRLF to LF even before the first edit.
 uneditedDraft=text;
 element('draft').value=text;
}
const canResumeBatch=()=>['partially-applied','not-applied'].includes(state?.batchCheckpointStatus);
function controls(){for(const id of ['validate','save','draft'])element(id).disabled=busy||!editable();
 element('approve').disabled=busy||!editable()||dirty||selected.originalTranslation===null||!!selected.conflict;
 element('use-draft').disabled=busy||!editable()||typeof importedDraft()!=='string';
 element('keep-current').disabled=busy||!selected?.conflict;element('keep-current').hidden=!selected?.conflict;
 element('save').textContent=selected?.conflict?'Save and resolve conflict':'Save translation';
 element('previous').disabled=busy||page<=1;element('next').disabled=busy||page>=(state?.pages??1);
 element('draft-status').textContent=dirty?'Unsaved draft':'';
 element('batch').hidden=state?.batchAvailable!==true;
 element('batch-preview').disabled=busy||state?.batchAvailable!==true;
 element('batch-apply').disabled=busy||dirty||!batchPreview||batchPreview.revision!==state?.revision;
 element('batch-preview').textContent=canResumeBatch()?'Preview remaining changes':'Preview batch';
 element('batch-apply').textContent=batchPreview?.resume?'Apply remaining changes':'Apply preview';
 const checkpointStatus={
  'ready':'The applied batch is ready for approval.',
  'approved':'These translations are already approved.',
  'inputs-changed':'Batch inputs changed. Preview the current batch before applying.',
  'not-applied':'The reviewed batch is ready to resume. Preview its remaining changes.',
  'partially-applied':'Part of the batch was saved. Preview its remaining changes.',
  'catalogs-changed':'Catalogs differ from the checkpoint. Refresh the work before approval.'
 }[state?.batchCheckpointStatus];
 element('batch-checkpoint-status').textContent=checkpointStatus??'';
 element('batch-checkpoint-status').hidden=!checkpointStatus;
 element('batch-approval').hidden=!state?.batchApprovalCount;
 element('batch-approve').disabled=busy||dirty||!state?.batchApprovalCount;
 for(const button of element('list').children)button.setAttribute('aria-current',String(!!selected&&button.dataset.identity===identity(selected)));}
const displayTranslation=text=>text===null?'Not translated':text;
function showSelection(){sendPreview('saylo:reset');const row=selected,previous=row?.conflict?.previous;
 const moved=row?.movedFrom?' (moved from '+row.movedFrom+')':'';
 element('identity').textContent=row?row.locale+' '+row.namespace+':'+row.id+' — '+row.status+moved:'Select a message';
 element('context').textContent=JSON.stringify(row?.context,null,2)??'';
 element('source').textContent=row?.sourceChange==='removed'?'Source removed':row?.source??'';
 element('original').textContent=row?displayTranslation(row.originalTranslation):'';
 element('comparison').hidden=!previous&&typeof importedDraft()!=='string';element('checkpoint').hidden=!previous;
 element('conflict').textContent=row?.conflict?.code.replaceAll('_',' ').toLowerCase()??'';
 element('previous-source').textContent=previous?.source??'';
 element('previous-translation').textContent=previous?displayTranslation(previous.originalTranslation):'';
 element('work-draft').textContent=importedDraft()??'No draft translation';
 const usages=row?.usages??[];element('usages').hidden=!usages.length;
 element('usages').textContent=usages.map(({location})=>location.file+(location.line?':'+location.line:'')+(location.column?':'+location.column:'')).join('\\n');
 setDraft(row?.originalTranslation??'');controls();}
function select(row){if(busy||dirty&&!confirm('Discard this unsaved draft?'))return;
 selected=row;selectedRevision=state.revision;dirty=false;editGeneration++;
 element('result').textContent='';showSelection();}
function cancelRead(){const previous=activeRead;activeRead=undefined;previous?.controller.abort();}
function setFacet(id,values){
 const select=element(id),selectedValue=select.value;
 select.length=1;
 for(const value of new Set(selectedValue?[...values,selectedValue]:values))select.add(new Option(value,value));
 select.value=selectedValue;
}
async function load({preserveSelection=false,reuseSnapshot=false,locate}={}){
 clearTimeout(searchTimer);
 const refresh=!reuseSnapshot||!state||activeRead?.refresh;
 cancelRead();
 const read={controller:new AbortController(),refresh},editAtRequest=editGeneration;
 activeRead=read;
 const query=new URLSearchParams();if(page!==1)query.set('page',page);const filter=element('filter').value;
 if(filter!=='all')query.set('filter',filter);if(!refresh)query.set('snapshot',state.snapshot??state.revision);
 if(refresh)query.set('facets','1');
 for(const name of ['locale','namespace','route','reason']){const value=element(name+'-filter').value;if(value)query.set(name,value);}
 query.set('q',element('search').value);
 if(locate)query.set('locate',locate.key);
 try{const result=await request('state?'+query,undefined,read.controller.signal);if(activeRead!==read)return;
 state=result;page=result.page??1;if(batchPreview&&batchPreview.revision!==state.revision)clearBatch('Catalogs or workfiles changed. Preview again.');
 const impact=element('impact-status');
 impact.hidden=!result.impactStatus;
 impact.textContent=({
   matched:'Impact matches local messages and approvals. Previous release and original route inputs are unverified.',
   static:'Static impact report. Freshness is unverified. Restart to load a replacement.',
   stale:'Stale impact. Showing the last valid report.',
   unavailable:'Impact unavailable.'
 })[result.impactStatus]??'';
 if(result.impactIssue==='read')impact.textContent+=' Cannot read the report as JSON. Check the file and refresh.';
 if(result.impactIssue==='validate')impact.textContent+=' Validation failed. Regenerate with the current registry, catalogs and approvals, then refresh.';
 if(result.facets){setFacet('locale-filter',result.facets.locales);setFacet('namespace-filter',result.facets.namespaces);
 for(const name of ['route','reason'])if(result.facets[name+'s']){
   setFacet(name+'-filter',result.facets[name+'s']);element(name+'-filter').parentElement.hidden=false;
 }}
 if(!preserveSelection&&editAtRequest===editGeneration){selected=undefined;selectedRevision=undefined;dirty=false;showSelection();}element('list').replaceChildren();
 element('page').textContent='Page '+page+' of '+(result.pages??1);
 element('status').textContent=result.total+' messages; showing '+result.rows.length+'. '+result.diagnostics.map(x=>x.code+': '+x.message).join('\\n');
 for(const row of result.rows){const button=document.createElement('button');button.dataset.identity=identity(row);button.textContent=row.locale+' '+row.namespace+':'+row.id+' — '+row.status;button.onclick=()=>select(row);element('list').append(button);}controls();
 if(locate&&editAtRequest===editGeneration&&!dirty&&!busy){
   const row=result.rows.find(r=>r.locale===locate.locale&&r.namespace+':'+r.id===locate.key);
   if(row)select(row);
 }
 }catch(error){if(activeRead===read){
   element('status').textContent=String(error);
   if(refresh&&state?.impactStatus)element('impact-status').textContent='Impact refresh failed. The displayed report may be stale.';
 }}
 finally{if(activeRead===read)activeRead=undefined;}}
function markDirty(){dirty=true;editGeneration++;controls();}
element('draft').oninput=()=>{uneditedDraft=undefined;markDirty();};
element('reload').onclick=()=>{if(!dirty||confirm('Discard this unsaved draft and refresh?'))void load();};
for(const id of ['filter','locale-filter','namespace-filter','route-filter','reason-filter'])element(id).onchange=()=>{page=1;void load({preserveSelection:true,reuseSnapshot:true});};
element('previous').onclick=()=>{page--;void load({preserveSelection:true,reuseSnapshot:true});};
element('next').onclick=()=>{page++;void load({preserveSelection:true,reuseSnapshot:true});};
element('use-draft').onclick=()=>{if(dirty&&!confirm('Replace this unsaved draft with the work-file draft?'))return;
 setDraft(importedDraft());markDirty();element('draft').focus();};
element('keep-current').onclick=()=>{if(!dirty||confirm('Discard this unsaved draft and keep the current translation?'))void action('resolve','keep');};
element('search').oninput=()=>{
 clearTimeout(searchTimer);
 const editAtInput=editGeneration;
 searchTimer=setTimeout(()=>{
   const preserveSelection=editAtInput!==editGeneration;
   if(!preserveSelection&&dirty&&!confirm('Discard this unsaved draft and search?'))return;
   page=1;void load({reuseSnapshot:true,preserveSelection});
 },200);
};
async function action(kind,choice){if(!selected||busy)return;busy=true;clearTimeout(searchTimer);cancelRead();controls();
 const translation=uneditedDraft??element('draft').value;
 try{const result=await request(kind,{revision:selectedRevision,entry:{locale:selected.locale,namespace:selected.namespace,id:selected.id,translation},reviewer:element('reviewer').value,...(choice?{choice}:{})});
 element('result').textContent=JSON.stringify(result,null,2);
 if(kind==='preview'&&!result.blocked)sendPreview('saylo:preview',translation);
 if(kind!=='preview'&&!result.blocked){dirty=false;await load();}
 }catch(error){element('result').textContent=String(error)+'; refresh before retrying a stale draft.';}
 finally{busy=false;controls();}}
element('validate').onclick=()=>void action('preview');
element('save').onclick=()=>selected?.conflict?void action('resolve','save'):void action('save');
element('approve').onclick=()=>void action('approve');
function clearBatch(message){
 batchPreview=undefined;element('batch-status').textContent=message;element('batch-diff').textContent='';element('batch-diff').hidden=true;
}
async function batchAction(apply){
 if(busy||!state?.batchAvailable||apply&&(dirty||!batchPreview||batchPreview.revision!==state.revision))return;
 const revision=state.revision,planId=batchPreview?.planId,resume=apply?batchPreview.resume:canResumeBatch();
 busy=true;clearTimeout(searchTimer);cancelRead();clearBatch(apply?'Applying batch…':'Preparing preview…');controls();
 try{
 const result=await request(apply?'batch-apply':'batch-preview',{revision,...(apply?{planId}:{}),...(resume?{resume:true}:{})});
 const moves=(result.relocations??[]).map(move=>move.locale+' '+move.from+' → '+move.to);
 if(apply){
 clearBatch('Applied '+result.changes.length+' translation(s) to '+result.writtenFiles.length+' file(s).');
 const applied=element('batch-applied');
 applied.textContent=[...result.changes.filter(change=>change.locale).map(change=>change.locale+' '+change.namespace+':'+change.id),
   ...moves,...result.writtenFiles].join('\\n');applied.hidden=!applied.textContent;
 await load();return;
 }
 if(state.revision!==result.revision){clearBatch('Catalogs or workfiles changed. Preview again.');return;}
 if(result.blocked){clearBatch([...moves,...result.diagnostics.map(issue=>issue.code+': '+issue.message)].join('\\n'));return;}
 if(result.planId&&result.changes.length)batchPreview={revision:result.revision,planId:result.planId,resume};
 element('batch-status').textContent=[result.changes.length+' translation change(s).',...moves].join('\\n');
 element('batch-diff').textContent=result.diff??'';element('batch-diff').hidden=!result.diff;
 }catch(error){clearBatch(String(error)+' Preview again before retrying.');if(apply)await load({preserveSelection:true});}
 finally{busy=false;controls();}
}
async function approveBatch(){
 if(busy||dirty||!state?.batchApprovalCount)return;
 busy=true;clearTimeout(searchTimer);cancelRead();controls();
 try{
 const result=await request('batch-approve',{revision:state.revision,reviewer:element('batch-reviewer').value});
 const message=result.blocked?result.diagnostics.map(issue=>issue.code+': '+issue.message).join('\\n')
   :'Approved '+result.changes.length+' translation(s).';
 clearBatch(message);
 if(!result.blocked)await load();
 }catch(error){clearBatch(String(error)+' Refresh catalogs before retrying.');}
 finally{busy=false;controls();}
}
element('batch-approve').onclick=()=>void approveBatch();
element('batch-preview').onclick=()=>void batchAction(false);
element('batch-apply').onclick=()=>void batchAction(true);
addEventListener('beforeunload',event=>{if(dirty){event.preventDefault();event.returnValue='';}});
if(/^[a-f0-9]{64}$/.test(token)){
 element('reload').disabled=false;
 void load();
}else element('status').textContent='Open the full review link printed in your terminal.';
</script></body></html>`;
}
