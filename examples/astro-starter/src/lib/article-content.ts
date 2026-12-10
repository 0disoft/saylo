import { createHash } from 'node:crypto';
import type { CollectionEntry } from 'astro:content';

export const contentHash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function inspectArticleContent(entry: CollectionEntry<'articles'>) {
  const body = (entry.body ?? '').replace(/\r\n?/g, '\n').trim();
  return {
    entry,
    present: body.replace(/<!--[\s\S]*?-->/g, '').trim().length > 0,
    revision: contentHash([entry.data.title, entry.data.description, body]),
  };
}
