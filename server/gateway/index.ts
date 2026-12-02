import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { GraphQLError } from 'graphql';
import { createSchema, createYoga } from 'graphql-yoga';

const projectsUrl = process.env.PROJECTS_SERVICE_URL ?? 'http://127.0.0.1:4001';
const port = Number(process.env.PORT ?? 4000);

const schema = createSchema({
  typeDefs: readFileSync(new URL('./schema.graphql', import.meta.url), 'utf8'),
  resolvers: {
    Query: {
      async projects() {
        try {
          const response = await fetch(new URL('/projects', projectsUrl), {
            signal: AbortSignal.timeout(3000),
          });
          if (!response.ok) {
            throw new Error(`Projects service returned ${response.status}`);
          }
          return await response.json();
        } catch (error) {
          console.error('Unable to load projects:', error);
          throw new GraphQLError('Сервис проектов временно недоступен.', {
            extensions: { code: 'PROJECTS_UNAVAILABLE' },
          });
        }
      },
    },
  },
});

createServer(createYoga({ schema })).listen(port, () => {
  console.log(`GraphQL gateway is listening on port ${port}`);
});
