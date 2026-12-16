import type {Bundle,applyMessageDelta,applyMessagePatch} from '@0disoft/saylo-core/v2';

type Update = {bundle:Bundle}|{delta:Parameters<typeof applyMessageDelta>[1]}|
  {patch:Parameters<typeof applyMessagePatch>[1]}|{error:string};
type Listener=(message:Update)=>void;
interface Channel {
  on(event:string,listener:Listener):void;
  off(event:string,listener:Listener):void;
  send(event:string,data:object):void;
}

// Serialized into the virtual module. All runtime dependencies are explicit.
export function messageConnector(hot:Channel|undefined,event:string,initial:Bundle,
  delta:typeof applyMessageDelta,patch:typeof applyMessagePatch){
  return function connectMessages(runtime:{update(bundle:Bundle):Promise<unknown>},onError:(error:unknown)=>void=console.error){
    let current=initial,work=Promise.resolve(),connected=true;
    const listener:Listener=msg=>{
      work=work.then(async()=>{
        if(!connected)return;
        if('error' in msg)return onError(msg.error);
        const next='bundle' in msg?msg.bundle:'patch' in msg?patch(current,msg.patch):delta(current,msg.delta);
        await runtime.update(next);
        current=next;
      }).catch(error=>{
        if(!connected)return;
        if('delta' in msg||'patch' in msg)hot?.send(event+':sync',{});
        onError(error);
      });
    };
    hot?.on(event,listener);
    return ()=>{
      if(!connected)return;
      connected=false;
      hot?.off(event,listener);
    };
  };
}
