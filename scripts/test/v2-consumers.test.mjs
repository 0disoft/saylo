import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { get } from 'svelte/store';
import { effectScope } from 'vue';
import { useMessageSnapshot as useReactSnapshot } from '@0disoft/saylo-react';
import { useMessageSnapshot as useVueSnapshot } from '@0disoft/saylo-vue';
import { messageStore } from '@0disoft/saylo-svelte';
import { parseCatalog } from '@0disoft/saylo-core';
import { digest, compileMessages, createMessageRuntime, bundleSource } from '@0disoft/saylo-core/v2';

test('prepared server state is visible to React and hydrated consumers keep the original boot snapshot',async t=>{
  const registry = { format:'saylo-message-registry/v2', projectId:digest('app'),
    entries:[{key:'home:title', messageId:digest('title')}] };
  const catalogs = ['en','fr'].map(locale=>parseCatalog(JSON.stringify({title:locale}),{locale,namespace:'home'}));
  const { bundle, contract, refs } = compileMessages(registry,'en',catalogs);
  const options = { contract, source:bundleSource(bundle), locale:'fr' };
  const request = createMessageRuntime(options);
  const title = refs['home:title'];
  const prepared = await request.prepare([title]);
  function App({ runtime }) { return createElement('p',null,useReactSnapshot(runtime).t(title)); }
  assert.equal(renderToString(createElement(App,{runtime:request})),'<p>fr</p>');
  const client = createMessageRuntime({...options,boot:prepared.boot()});
  const scope = effectScope();
  t.after(()=>{scope.stop();client.dispose();request.dispose()});
  const vue = scope.run(()=>useVueSnapshot(client));
  const svelte = messageStore(client);
  assert.equal(vue.value.t(title),'fr');
  assert.equal(get(svelte).t(title),'fr');
  await client.prepare([title],'en');
  assert.equal(client.getServerSnapshot().t(title),'fr');
  assert.equal(vue.value.t(title),'en');
  assert.equal(get(svelte).t(title),'en');
  scope.stop();
  await client.prepare([title],'fr');
  assert.equal(vue.value.t(title),'en');
});
