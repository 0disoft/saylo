import {parseCatalog} from '@0disoft/saylo-core';
import {bundleSource,compileMessages,createLiveMessages,digest} from '@0disoft/saylo-core/v2';

export async function messageFixture(t){
  const registry={format:'saylo-message-registry/v2',projectId:digest('project'),
    entries:[{messageId:digest('title'),key:'demo:title'}]};
  const compile=(en,fr)=>compileMessages(registry,'en',[['en',en],['fr',fr]].map(([locale,title])=>
    parseCatalog(JSON.stringify({title}),{namespace:'demo',locale})));
  const a=compile('Hello','Bonjour');
  const live=createLiveMessages({source:bundleSource(a.bundle),locale:'en',contract:a.contract});
  const title=a.refs['demo:title'];
  await live.prepare([title]);
  t.after(()=>live.dispose());
  return {live,title,unrelated:()=>live.update(compile('Hello','Salut').bundle),
    related:()=>live.update(compile('Changed','Salut').bundle)};
}
