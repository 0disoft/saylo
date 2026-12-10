import { createRouteIndex } from './route-index';
import { createPublicationReport } from './lib/publication';
import { readArticles } from './lib/articles';

export async function GET() {
  const publication = await createPublicationReport(await readArticles());
  if (publication.blocked) throw new Error('Saylo publication check failed. Run npm run publication:report.');
  const routeIndex = await createRouteIndex();
  return Response.json({ format: 'saylo-deployment-build/v1', publication, routeIndex });
}
