export interface SourceNode {
  readonly type: string;
  readonly [key: string]: unknown;
}

export function node(value: unknown): SourceNode | undefined {
  return value !== null && typeof value === 'object' && 'type' in value && typeof value.type === 'string'
    ? value as SourceNode : undefined;
}

export function visit(value: unknown, callback: (value: SourceNode, parent?: SourceNode) => void, parent?: SourceNode) {
  const current = node(value);
  if (!current) return;
  callback(current, parent);
  for (const child of Object.values(current)) {
    if (Array.isArray(child)) child.forEach(value => visit(value, callback, current));
    else if (node(child)) visit(child, callback, current);
  }
}

export type SourceOrigin = number | ((offset: number) => number);
export interface SourceTree { readonly root: SourceNode; readonly opaqueScripts?: readonly number[]; offsetAt(index: number): number }
