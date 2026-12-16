import type {MessageReader,MessageRef} from '@0disoft/saylo-core/v2';

/** Serialized only by the dev plugin. No input values, DOM content or arguments leave the app. */
export function bindMessage(element:HTMLElement,runtime:MessageReader,ref:MessageRef,
  options:{key:string;reviewOrigin:string;source?:string;preview?:(draft:string)=>()=>void}){
  const origin=new URL(options.reviewOrigin);
  if(origin.origin!==options.reviewOrigin||origin.protocol!=='http:'||origin.hostname!=='127.0.0.1'||window.parent===window)
    throw new Error('Expected an embedded page and an explicit local review origin.');
  let restore:(()=>void)|undefined;
  function reset(){restore?.();restore=undefined;}
  function inspect(event:MouseEvent){
    if(!event.altKey)return;
    const snapshot=runtime.getSnapshot();
    if(!snapshot.has(ref))return;
    event.preventDefault();event.stopPropagation();
    window.parent.postMessage({type:'saylo:context',key:options.key,messageId:ref.messageId,
      locale:snapshot.locale,resolved:snapshot.resolution(ref).locale,source:options.source},origin.origin);
  }
  function receive(event:MessageEvent){
    if(event.source!==window.parent||event.origin!==origin.origin)return;
    const message=event.data;
    if(message?.type==='saylo:reset'){reset();return;}
    if(message?.key!==options.key||message.locale!==runtime.getSnapshot().locale)return;
    if(message.type==='saylo:focus'){
      element.scrollIntoView({block:'center'});
      element.animate?.([{outline:'3px solid #536bff'},{outline:'3px solid transparent'}],1500);
    }
    if(message.type!=='saylo:preview'||typeof message.draft!=='string')return;
    reset();
    if(options.preview)restore=options.preview(message.draft);
    else if(!element.childElementCount&&!element.isContentEditable&&!element.matches('input,textarea,select,script,style')){
      const prior=Array.from(element.childNodes);
      const preview=element.ownerDocument.createTextNode(message.draft);
      element.replaceChildren(preview);
      restore=()=>{
        if(element.firstChild===preview && element.lastChild===preview && preview.data===message.draft)
          element.replaceChildren(...prior);
      };
    }
  }
  const stop=runtime.subscribe(reset);
  element.addEventListener('click',inspect);
  window.addEventListener('message',receive);
  return ()=>{reset();stop();element.removeEventListener('click',inspect);window.removeEventListener('message',receive);};
}
