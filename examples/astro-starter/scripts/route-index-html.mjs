import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { readRouteIndex } from './route-plan.mjs';

export async function recordBuiltHtml(directory, filename, origin, selectIndex = value => value) {
  const document = JSON.parse(await readFile(filename, 'utf8'));
  const index = selectIndex(document);
  readRouteIndex(index, origin);
  for (let start = 0; start < index.pages.length; start += 16) {
    await Promise.all(index.pages.slice(start, start + 16).map(async page => {
      const filename = new URL(`.${new URL(page.url).pathname}index.html`, directory);
      const bytes = await readFile(filename);
      page.htmlSha256 = createHash('sha256').update(bytes).digest('hex');
    }));
  }
  await writeFile(filename, JSON.stringify(document));
}
