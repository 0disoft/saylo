export const reviewStyles = `
:root{font:15px/1.5 "Segoe UI",system-ui,"Malgun Gothic",sans-serif;color:#182e2b;background:white;
 --line:#dfe6e3;--muted:#586a67;--accent:#086756;--pad:clamp(18px,3vw,52px)}
*{box-sizing:border-box}
[hidden],pre:empty,#feedback:empty{display:none!important}
body,h1,h2,h3,p,pre{margin:0}
body{overflow-wrap:anywhere}
button,input,select,textarea{font:inherit;color:inherit;min-width:0;max-width:100%}
button{display:inline-flex;align-items:center;justify-content:center;gap:8px;border:0;border-radius:8px;
 padding:10px 16px;background:#edf2f0;font-size:14px;font-weight:600;cursor:pointer;line-height:20px}
button:hover:enabled{background:#dfeae6}
button:disabled{cursor:not-allowed;opacity:.52}
button:focus-visible,input:focus,select:focus,textarea:focus{outline:3px solid #27998555;outline-offset:1px;border-color:var(--accent)}
input,select,textarea{width:100%;background:white;border:1px solid #ccd7d3;border-radius:8px;padding:9px 12px;font-weight:400;color:#1c322f}
input,select{height:40px;font-size:14px}
input::placeholder{color:#697b78}
label,h3{display:block;color:var(--muted);font-size:13px;font-weight:600}
label input,label select{margin-top:5px}
pre{font:inherit;white-space:pre-wrap;overflow-wrap:anywhere}
nav,.bar,.brand,.line,.approval{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.bar,.line,.approval{justify-content:space-between}
.bar{padding:15px var(--pad);border-bottom:1px solid var(--line)}
.brand{font-size:24px;font-weight:740;letter-spacing:-1px;color:#123d35;gap:8px}
h1{letter-spacing:-.35px;font-size:17px;color:#344b46;font-weight:600;border-left:1px solid #cbd6d2;margin-left:10px;padding-left:18px}
#reload{background:transparent;color:var(--accent);padding-inline:10px}
#reload:hover{background:#eaf5f1}
.filters{display:flex;gap:14px;flex-wrap:wrap;padding:17px var(--pad) 20px;border-bottom:1px solid var(--line)}
.filters label{flex:1 1 135px;min-width:0}
.filters .search{flex:2 1 250px;position:relative}
.search svg{position:absolute;left:13px;bottom:11px;color:var(--muted)}
#search{padding-left:39px}
#impact-status,.notice,#feedback:not(:empty){padding:11px var(--pad);font-size:14px;background:#eef6f3;color:#21594e}
#impact-status[data-warning],.notice,#feedback[data-warning]:not(:empty){background:#fff3dd;color:#834909}
#batch,.preview{padding:20px var(--pad);border-bottom:1px solid var(--line)}
#batch>*+*,.preview>*+*,#comparison>*+*{margin-top:12px}
.preview input,#batch input{width:auto}
iframe{width:100%;border:1px solid var(--line)}
main{display:grid;grid-template-columns:clamp(320px,32%,510px) minmax(0,1fr);flex:1;min-height:0}
body{display:flex;flex-direction:column;min-height:100dvh}
.queue{background:#f6f8f7;border-right:1px solid var(--line);min-width:0;display:flex;flex-direction:column}
.queue-head{padding:20px 24px 15px;border-bottom:1px solid var(--line)}
.queue h2{font-size:16px;letter-spacing:-.3px}
#status{color:var(--muted);font-size:13px;white-space:pre-wrap}
#list{display:block;overflow:auto;flex:1 1 0;height:0;min-height:360px}
#list button{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;justify-items:start;gap:4px 12px;
 padding:15px 24px;width:100%;border-radius:0;border-bottom:1px solid var(--line);text-align:left;background:transparent;font-weight:500}
#list button:hover{background:#ebf1ee}
#list button[aria-current=true]{background:#ddf1e9;box-shadow:inset 4px 0 var(--accent);color:#084e41}
#list button:focus-visible{outline-offset:-3px;outline-color:var(--accent)}
.key{font-size:14px;font-weight:650;overflow-wrap:anywhere;min-width:0}
.sample{grid-column:1/-1;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;color:#50605e;font-weight:400}
.locale{font-size:12px;display:flex;align-items:center;gap:7px;color:#50605e}
.locale:before{content:"";height:7px;width:7px;border-radius:50%;background:#ca8222}
[data-state=approved] .locale:before{background:#168367}
[data-state=untranslated] .locale:before,[data-state=conflict] .locale:before{background:#c44c37}
#pages{justify-content:space-between;padding:10px 16px;font-size:13px}
#pages button{background:transparent;color:var(--accent);padding:6px}
.editor{min-width:0;padding:clamp(26px,3.1vw,52px) clamp(24px,4vw,80px);max-width:1160px;width:100%;margin:0 auto;align-self:start}
#identity{font-size:clamp(22px,2vw,32px);line-height:1.25;letter-spacing:-.65px;font-weight:650}
#identity .namespace{color:#69817a;font-weight:400}
#identity .lang{font-size:13px;letter-spacing:.04em;display:inline-block;color:var(--accent);background:#e2f2ec;
 padding:5px 8px;border-radius:6px;margin:0 10px 3px 0;font-weight:650;text-transform:uppercase;vertical-align:middle}
#identity .state{display:inline-block;vertical-align:middle;font:600 13px/1.5 "Segoe UI",system-ui,sans-serif;letter-spacing:0;color:#90530d;background:#fff1d5;border-radius:20px;padding:4px 11px;margin:0 0 3px 12px}
#identity[data-state=approved] .state{background:#ddf1e9;color:#125c48}
#context,#usages,#condition,.hint,#draft-status,#length{font-size:13px;color:var(--muted)}
#context,#usages{margin-top:14px;line-height:1.7}
.pair{display:grid;grid-template-columns:1fr 1fr;margin-block:28px;border-block:1px solid var(--line);padding-block:22px}
.pair section{min-width:0;padding-right:24px}
.pair section+section{border-left:1px solid var(--line);padding:0 0 0 24px}
.pair pre{font-size:17px;line-height:1.55;margin-top:8px}
pre:lang(ko),textarea:lang(ko){word-break:keep-all;overflow-wrap:anywhere}
.pair h3 span{color:var(--accent);margin-left:7px;font-weight:500}
#comparison{background:#fff7e9;padding:16px 20px;margin:18px 0;border-left:3px solid #da9838}
#conflict,#draft-status{color:#975508;font-weight:600}
#checkpoint{margin:0;border:0;padding-block:12px}
.draft-label{font-size:16px;color:#19352f}
textarea{margin:10px 0 12px;display:block;padding:16px;font-size:17px;line-height:1.55;min-height:124px;resize:vertical;unicode-bidi:plaintext}
.actions{justify-content:flex-end}
#length{margin-right:auto;font-variant-numeric:tabular-nums}
#save,#batch-apply{background:#086756;color:white}
#save:enabled:hover,#batch-apply:enabled:hover{background:#05493e}
.approval{margin-top:26px;padding-top:20px;border-top:1px solid var(--line);align-items:end;gap:12px 20px}
.approval label{flex:1 1 160px;max-width:300px}
#approve,#batch-approve{color:var(--accent);background:#dff1ea}
#approve:hover:enabled{background:#c9e8dd}
#condition{flex-basis:100%}
.hint{margin-top:14px}
#feedback:not(:empty){display:flex;align-items:center;justify-content:space-between;gap:12px;white-space:pre-wrap;padding:10px 14px;margin-bottom:14px}
.notice{white-space:pre-wrap}
#feedback button{flex:none;background:transparent;color:inherit;text-decoration:underline;padding:2px 0}
dialog{width:min(600px,92vw);max-height:80dvh;border:0;border-radius:14px;padding:24px;color:inherit}
dialog::backdrop{background:#0d302d66}
#result,#batch-diff{font:13px/1.6 Consolas,monospace;margin-top:15px}
#empty,.empty{padding:28px;color:var(--muted)}
@media(min-width:851px){
 .queue{position:sticky;top:0;max-height:100dvh}
}
@media(min-width:851px) and (max-height:850px){
 .bar{padding-block:9px}.filters{padding-block:9px 13px}.notice{padding-block:7px}
 .editor{padding-block:22px}.pair{margin-block:18px;padding-block:15px}
 textarea{min-height:94px;padding:12px;margin-block:7px 10px}
 .approval{margin-top:18px;padding-top:14px;row-gap:7px}
 .hint{margin-top:6px}#list{min-height:280px}
}
@media(max-width:850px){
 main{display:block}.queue{border-right:0;border-bottom:1px solid var(--line)}
 #list{min-height:0;height:auto;flex:auto;max-height:28dvh}
 .queue-head,#list button{padding:11px var(--pad)}
 .filters{gap:10px}.editor{padding:22px var(--pad)}
 .filters label{flex-basis:42%}
}
@media(max-width:560px){
 .brand{font-size:21px}.bar{padding-block:10px}.brand svg{width:26px}
 h1{font-size:14px;margin-left:2px;padding-left:10px}
 #reload{font-size:13px;padding:7px 0}#reload svg{display:none}
 .filters{padding-block:10px 14px;display:grid;grid-template-columns:repeat(2,minmax(0,1fr))}
 .filters input,.filters select{font-size:16px}.filters select{padding-inline:6px}
 .pair{grid-template-columns:1fr;gap:16px;padding-block:16px;margin:18px 0}
 .pair section,.pair section+section{border:0;padding:0}
 .pair pre,textarea{font-size:16px}.pair pre{margin-top:3px}
 .actions button{padding-inline:10px}.approval label,.approval button{max-width:none;width:100%}
 #length{flex-basis:100%}#identity .state{margin:5px 0 0 8px}
}
@media(max-width:380px){
 .bar{gap:4px}.brand{font-size:18px;gap:5px}h1{font-size:13px;padding-left:6px}
 #reload{font-size:12px}.filters{grid-template-columns:1fr}
}
`;
