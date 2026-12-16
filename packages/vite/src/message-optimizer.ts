import { gzipSync,brotliCompressSync } from 'node:zlib';
import { addressOf, resolveMessageAssets, digest, type MessagePolicies, type Asset,type Bundle } from '@0disoft/saylo-core/v2';
import { deploymentPlan, repack, verifyBundle, type App } from './message-verification.js';

export function candidates(bundle: Bundle, apps: readonly App[], maxBytes = 65536, requestCost = 1024) {
  deploymentPlan(bundle,apps,null);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || !Number.isSafeInteger(requestCost) || requestCost < 0)
    throw new RangeError('Invalid packing budget.');
  const membership = new Map<string,number[]>();
  const routes = apps.flatMap(app => Object.values(app.client.routes));
  routes.forEach((slots,i) => {
    for (const slot of new Set(slots)) {
      const list = membership.get(slot) ?? [];
      list.push(i);
      membership.set(slot,list);
    }
  });
  const bins = new Map<string,{ group:Asset[]; bytes:number }>();
  const groups: Asset[][] = [];
  for (const row of bundle.release.assets) {
    const signature = JSON.stringify([row.locale,membership.get(row.slot) ?? []]);
    const key = addressOf(row.slot,row.locale);
    const size = Buffer.byteLength(JSON.stringify({[key]:bundle.segments[row.segment]!.records[key]})) - 1;
    let bin = bins.get(signature);
    if (!bin || bin.bytes + size > maxBytes) {
      bin = { group:[], bytes:Buffer.byteLength(JSON.stringify({format:'saylo-message-segment/v1',records:{}})) - 1 };
      bins.set(signature,bin);
      groups.push(bin.group);
    }
    bin.group.push(row);
    bin.bytes += size;
  }
  const candidate = repack(bundle,groups);
  function estimate(input: Bundle) {
    const touches = new Map<string,Set<number>>();
    for (const row of input.release.assets) {
      const used = touches.get(row.segment) ?? new Set<number>();
      for (const route of membership.get(row.slot) ?? []) used.add(route);
      touches.set(row.segment,used);
    }
    let bytes = 0, requests = 0;
    for (const [id,used] of touches) {
      bytes += Buffer.byteLength(JSON.stringify(input.segments[id])) * used.size;
      requests += used.size;
    }
    return { bytes,requests,cost:bytes + requestCost * requests };
  }
  const before = estimate(bundle), after = estimate(candidate);
  const selected = after.cost < before.cost;
  return { before,after,selected,candidate,bundle:selected ? candidate : bundle };
}


export function optimizeSegments(...args:Parameters<typeof candidates>){
  const {candidate,...report}=candidates(...args);
  return report;
}
export interface DeliveryBudget {
  policies?: MessagePolicies;
  compression?: 'gzip'|'brotli'|'raw';
  routes?: Record<string,number>;
  locales?: Record<string,number>;
  requestCost?:number;
  changeCost?:number;
  maxBytes?:number;
  maxRequests?:number;
  minSavings?:number;
  segmentBytes?:number;
}

export function optimizeDelivery(bundle:Bundle,apps:readonly App[],budget:DeliveryBudget={},previous?:Bundle) {
  const {compression='gzip',requestCost=1024,changeCost=0,minSavings=0}=budget;
  if(!['gzip','brotli','raw'].includes(compression))throw new Error('Invalid compression.');
  for(const n of [requestCost,changeCost,minSavings,budget.maxBytes??0,budget.maxRequests??0,
    ...Object.values(budget.routes??{}),...Object.values(budget.locales??{})])
    if(!Number.isFinite(n)||n<0)throw new Error('Invalid delivery budget.');
  const {candidate}=candidates(bundle,apps,budget.segmentBytes);
  const warm=new Set(previous?verifyBundle(previous).release.assets.map(a=>a.segment):[]);
  const sizes=new Map<string,number>();
  function measure(input:Bundle){
    const {release,index}=verifyBundle(input);
    const locales=Object.keys(budget.locales??{}).length?Object.keys(budget.locales!):[...new Set(release.assets.map(a=>a.locale))];
    const segments=new Set(release.assets.map(a=>a.segment));
    for(const id of segments) if(!sizes.has(id)){
      const bytes=Buffer.from(JSON.stringify(input.segments[id]));
      sizes.set(id,(compression==='raw'?bytes:compression==='gzip'?gzipSync(bytes):brotliCompressSync(bytes)).length);
    }
    const breakdown:{app:string;route:string;locale:string;requests:number;bytes:number;fallbacks:number;weight:number}[]=[];
    let bytes=0,requests=0,warmBytes=0,warmRequests=0,peakBytes=0,peakRequests=0;
    for(const app of apps)for(const [route,slots] of Object.entries(app.client.routes))for(const locale of locales){
      const routeWeight=budget.routes && Object.hasOwn(budget.routes,route)?budget.routes[route]!:1;
      const weight=routeWeight*(budget.locales?.[locale]??1);
      const ids=new Set<string>();
      let fallbacks=0;
      for(const slot of slots){
        const {base,selected}=resolveMessageAssets(index,slot,locale,release.baseLocale,budget.policies);
        if(selected.locale!==locale)fallbacks++;
        ids.add(base.segment);
        ids.add(selected.segment);
      }
      let size=0;
      for(const id of ids){
        const n=sizes.get(id)!;
        size+=n;
        if(!warm.has(id)){warmBytes+=weight*n;warmRequests+=weight;}
      }
      if(budget.policies)breakdown.push({app:app.id,route,locale,requests:ids.size,bytes:size,fallbacks,weight});
      bytes+=weight*size;requests+=weight*ids.size;
      peakBytes=Math.max(peakBytes,size);peakRequests=Math.max(peakRequests,ids.size);
    }
    const changed=[...segments].filter(id=>!warm.has(id)).length;
    const passed=peakBytes<=(budget.maxBytes??Infinity)&&peakRequests<=(budget.maxRequests??Infinity);
    const cost=bytes+requests*requestCost+changed*changeCost+(previous?warmBytes+warmRequests*requestCost:0);
    return {...(budget.policies?{breakdown}:{}),bytes,requests,warmBytes,warmRequests,peakBytes,peakRequests,changed,cost,passed};
  }
  const before=measure(bundle),after=measure(candidate);
  const selected=after.passed&&(!before.passed||before.cost-after.cost>minSavings);
  return {...(budget.policies?{policyDigest:digest(budget.policies)}:{}),compression,before,after,selected,passed:selected||before.passed,bundle:selected?candidate:bundle};
}
