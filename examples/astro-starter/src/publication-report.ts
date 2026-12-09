import { readArticles } from './lib/articles';
import { createPublicationReport } from './lib/publication';

// Injected only by the report command, with a disposable output directory.
export async function GET() {
  return Response.json(await createPublicationReport(await readArticles()));
}
