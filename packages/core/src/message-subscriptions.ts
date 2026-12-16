interface SubscriptionIndex {
  slots:Map<string,Set<()=>void>>;
  stop:()=>void;
}

export const subscriptions=new WeakMap<object,SubscriptionIndex>();

export function releaseSubscriptions(reader:object){
  const index=subscriptions.get(reader);
  if(!index)return;
  subscriptions.delete(reader);
  index.slots.clear();
  index.stop();
}
