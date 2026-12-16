import assert from 'node:assert/strict';
import { createRouteProjector, scopedBindings, routeEvidence } from '@0disoft/saylo-vite/v2';
import {parseCatalog,createServerI18n,serializeBootSnapshot,createBaseSchema} from '@0disoft/saylo-core';
import {digest,compileMessages,renderMessageRequest,bundleSource} from '@0disoft/saylo-core/v2';
import {gzipSync} from 'node:zlib';
const count=10000;
const names=Array.from({length:count},(_,i)=>'item'+i);
const entries=names.map(key=>({key:'news:'+key,messageId:digest(key)}));
const catalogs=['en','fr','ko'].map(locale=>parseCatalog(JSON.stringify(Object.fromEntries(names.map(id=>[id,locale+' headline '+id+' {name}']))),{locale,namespace:'news'}));
const namespaceSchemaFingerprint=createBaseSchema(catalogs[0]).fingerprint;
const rows=catalogs.map(c=>({key:{locale:c.locale,namespace:'news'},status:'present',catalogVersion:1,namespaceSchemaFingerprint}));
const legacy=await createServerI18n({locale:'fr',initialNamespaces:['news'],catalogSource:{
readManifest:()=>({sessionId:'bench',registryRevision:0,baseLocale:'en',availableLocales:['en','fr','ko'],availableNamespaces:['news'],catalogs:rows}),
loadCatalog:async locale=>({...rows.find(r=>r.key.locale===locale),catalog:catalogs.find(c=>c.locale===locale),sessionId:'bench'})}});
const before=serializeBootSnapshot(legacy.getBootSnapshot(),{compact:true});
const app=compileMessages({format:'saylo-message-registry/v2',projectId:digest('bench'),entries},'en',catalogs);
const refs=Object.values(app.refs);
const {boot}=await renderMessageRequest({contract:app.contract,locale:'fr',source:bundleSource(app.bundle)},refs.slice(0,100),s=>refs.slice(0,100).map(ref=>s.t(ref,{name:'A'})));

const client = routeEvidence(app.contract, { '/':refs.slice(0,100) });
const projector=createRouteProjector(app.bundle,{id:'news',contract:app.contract,client,server:client});
const view=projector.project('/','fr');
const full=scopedBindings(app,Object.keys(app.refs));
const scoped=scopedBindings(app,Object.keys(app.refs).slice(0,100));
assert.deepEqual(scoped.contract,view.contract);
const payload=(bindings,bundle)=>[bindings.code,JSON.stringify(bundle.release),...Object.values(bundle.segments).map(segment=>JSON.stringify(segment))];
const bytes=parts=>parts.reduce((total,part)=>total+gzipSync(part).length,0);
const all=bytes(payload(full,app.bundle));
const selected=bytes(payload(scoped,view.bundle));
console.log('generated JS + release + segments, gzip bytes',{all,selected});
assert.ok(selected<all);
const projected = await renderMessageRequest({
  contract:view.contract, locale:view.locale, source:bundleSource(view.bundle), policies:view.policies,
}, view.refs, s => refs.slice(0,100).map(ref => s.t(ref,{name:'A'})));
assert.deepEqual(projected.value,names.slice(0,100).map(id=>legacy.t('news:'+id,{name:'A'})));
const wire = JSON.stringify({boot:projected.boot,release:view.bundle.release,contract:view.contract,refs:view.refs});
for (const [label,data] of Object.entries({before,boot:JSON.stringify(boot),
  fullDirectory:JSON.stringify(app.bundle.release),fullContract:JSON.stringify(app.contract),projected:wire})) {
  console.log(label, Buffer.byteLength(data), gzipSync(data).length);
}
assert.ok(gzipSync(wire).length < gzipSync(before).length * 0.4);
legacy.dispose();
