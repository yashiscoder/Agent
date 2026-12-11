// Skill suggestions from a project's tech stack (found by the setup scouts: [{ name, version, category }]).
// Each catalog entry matches technologies by name (or category); a suggestion says which technologies it is for.
// Suggestions are templates: the user reviews and saves them on the Skills page (for that project).

const CATALOG = [
  { key: 'angular', icon: '🅰️', name: 'Angular conventions', match: /^angular\b|angular material|ngrx|rxjs/i,
    description: 'Whenever an Angular component, service, module or route is created or changed.',
    instructions: '- Follow the structure the app already uses (standalone components vs NgModules, folder per feature).\n- Keep components thin: data access and business rules go in services; components handle view state only.\n- Use the async pipe or takeUntilDestroyed for subscriptions; never leave a subscription open.\n- Use OnPush change detection for new components unless the surrounding code does not.\n- Type everything: no `any`; use interfaces for API models.\n- Add or update the component/service spec next to the file.' },
  { key: 'react', icon: '⚛️', name: 'React conventions', match: /^react(?!\s*native)\b|next\.?js|redux|react router/i,
    description: 'Whenever a React component, hook or page is created or changed.',
    instructions: '- Function components and hooks only; follow the existing state approach (context, Redux, Zustand, React Query…).\n- Keep components small; move logic into custom hooks; no business logic in JSX.\n- Hooks rules: no conditional hooks; complete dependency arrays; clean up effects.\n- Lists need stable keys (ids, not indexes).\n- Add or update tests with the project\'s testing library (test behaviour, not implementation).' },
  { key: 'vue', icon: '🟩', name: 'Vue conventions', match: /\bvue\b|nuxt|pinia|vuex/i,
    description: 'Whenever a Vue component, composable or store is created or changed.',
    instructions: '- Use the API style the project uses (Composition API with <script setup> or Options API) consistently.\n- Props are typed and never mutated; emit events upward.\n- Shared state goes in the store (Pinia/Vuex), reusable logic in composables.\n- Add or update component tests.' },
  { key: 'node', icon: '🟢', name: 'Node.js service', match: /^node(\.js)?$|express|nestjs|fastify|koa|hapi/i,
    description: 'For server-side JavaScript/TypeScript changes (routes, middleware, services).',
    instructions: '- Validate every request input at the boundary; return 400 with a clear message for bad input.\n- Async errors must reach the error handler (await everything, no floating promises).\n- No blocking calls (sync fs, heavy loops) on the request path.\n- Configuration comes from environment/config files, never hard-coded; never log secrets.\n- Add or update tests for each changed route or service.' },
  { key: 'typescript', icon: '🔷', name: 'TypeScript strictness', match: /^typescript$/i,
    description: 'Whenever TypeScript code is written or changed.',
    instructions: '- No `any`, no non-null assertions (`!`) without a comment explaining why it is safe.\n- Prefer types/interfaces shared with the rest of the code over new duplicates.\n- Narrow unknown input (from APIs, JSON, forms) with type guards or the project\'s validation library.\n- The project must still compile with its tsconfig (run the type check if allowed).' },
  { key: 'python', icon: '🐍', name: 'Python conventions', match: /^python$|django|flask|fastapi|pydantic|celery/i,
    description: 'Whenever Python code is written or changed.',
    instructions: '- Follow PEP 8 and the project\'s formatter/linter (black, ruff, flake8) settings.\n- Type hints on new functions; validate external input (pydantic/serializers/forms).\n- No mutable default arguments; use context managers for files and connections.\n- Add or update pytest/unittest tests next to the existing ones.' },
  { key: 'java', icon: '☕', name: 'Java / Spring conventions', match: /^java$|spring|hibernate|jakarta|maven|gradle/i,
    description: 'Whenever Java code (controllers, services, repositories) is written or changed.',
    instructions: '- Keep layers: controller → service → repository; no repository calls from controllers.\n- Validate request bodies (Bean Validation) and map errors to clear HTTP responses.\n- Use constructor injection; no field injection.\n- Transactions on service methods that change data.\n- Add or update JUnit tests (and slice tests for controllers/repositories where the project has them).' },
  { key: 'dotnet', icon: '🟣', name: '.NET conventions', match: /\.net|c#|csharp|asp\.net|entity framework|blazor/i,
    description: 'Whenever C# / .NET code is written or changed.',
    instructions: '- async/await all the way (no .Result or .Wait()); pass CancellationToken where the API has one.\n- Use dependency injection and the existing options/configuration pattern.\n- Validate input (data annotations or FluentValidation) and return proper status codes.\n- Nullable reference types respected; no new warnings.\n- Add or update xUnit/NUnit tests.' },
  { key: 'go', icon: '🐹', name: 'Go conventions', match: /^go$|golang/i,
    description: 'Whenever Go code is written or changed.',
    instructions: '- gofmt/goimports clean; follow the package layout already used.\n- Handle every error (wrap with context using %w); no panics in library code.\n- Pass context.Context as the first argument for I/O.\n- Table-driven tests next to the code.' },
  { key: 'sql', icon: '🗄', name: 'Database migrations', match: /postgres|mysql|maria|sql server|mssql|sqlite|oracle|flyway|liquibase|alembic|migration/i,
    description: 'Whenever the database schema or data changes.',
    instructions: '- Every schema change is a new migration in the project\'s migration tool; never edit an applied migration.\n- Migrations are backward compatible with the running code (add, backfill, then remove in a later release).\n- Add indexes for new foreign keys and frequent filters; avoid long table locks on big tables.\n- Provide a down/rollback step when the tool supports it.\n- Parameterised queries only; never build SQL from strings.' },
  { key: 'orm', icon: '🧬', name: 'ORM & queries', match: /prisma|typeorm|sequelize|drizzle|knex|sqlalchemy|mongoose|entity framework|hibernate/i,
    description: 'Whenever data-access code or ORM models change.',
    instructions: '- Avoid N+1 queries: load relations explicitly (include/join) when iterating.\n- Select only the columns you need for large tables.\n- Keep model changes and migrations in sync.\n- Wrap multi-step writes in a transaction.' },
  { key: 'mongo', icon: '🍃', name: 'MongoDB usage', match: /mongo/i,
    description: 'Whenever MongoDB collections, queries or indexes change.',
    instructions: '- Validate documents (schema/validator) before writing.\n- Every frequent query has a supporting index; check with explain() for new queries.\n- Never pass raw user input as a query object (operator injection); whitelist fields.\n- Use projections to return only needed fields.' },
  { key: 'cache', icon: '⚡', name: 'Caching rules', match: /redis|memcached|caching/i,
    description: 'When adding or changing cached data.',
    instructions: '- Every cache key has a clear namespace and a TTL.\n- Invalidate or update the cache on every write path of the cached data.\n- Never cache per-user or secret data under a shared key.\n- The code still works (slower) when the cache is down.' },
  { key: 'messaging', icon: '📨', name: 'Messaging & events', match: /kafka|rabbitmq|amqp|sqs|sns|service bus|pub\/?sub|nats|mqtt|event hub/i,
    description: 'When producing or consuming messages or events.',
    instructions: '- Consumers are idempotent (a message can arrive twice).\n- Version message schemas; add fields, never change their meaning.\n- Failed messages go to a retry/dead-letter path with logging, not lost.\n- Do not put secrets or personal data in message payloads or logs.' },
  { key: 'graphql', icon: '🔺', name: 'GraphQL API', match: /graphql|apollo/i,
    description: 'When changing the GraphQL schema or resolvers.',
    instructions: '- Schema changes are additive; deprecate fields instead of removing them.\n- Batch data loading (DataLoader) to avoid N+1 in resolvers.\n- Authorise in resolvers/services, not only in the client.\n- Limit query depth/complexity for public endpoints.' },
  { key: 'rest', icon: '🔌', name: 'REST API design', match: /\brest\b|openapi|swagger/i,
    description: 'When adding or changing HTTP endpoints.',
    instructions: '- Plural nouns for resources, HTTP verbs for actions.\n- Validate every input; 400 for bad input, 404 for missing, 409 for conflicts.\n- Never return secrets or internal ids that the caller cannot already see.\n- Update the API documentation (OpenAPI) for each new or changed endpoint.' },
  { key: 'unit', icon: '🧪', name: 'Unit tests', match: /jest|vitest|mocha|jasmine|karma|pytest|junit|xunit|nunit|mstest|testing library|rspec|phpunit/i,
    description: 'Whenever code is added or changed.',
    instructions: '- Add or update unit tests for every behaviour you add or change, with the test framework the project already uses.\n- Cover the happy path, edge cases (empty, null, limits) and one failure case.\n- Tests are independent and deterministic (no real network, time or order dependence).\n- Run the relevant tests and report the exact command and result.' },
  { key: 'e2e', icon: '🎭', name: 'End-to-end tests', match: /playwright|cypress|selenium|webdriver|puppeteer|protractor/i,
    description: 'When a user-facing flow is added or changed.',
    instructions: '- Add or update an end-to-end test for the changed user flow.\n- Select elements by role, label or test id, not by CSS structure.\n- No fixed sleeps: wait for visible state.\n- Tests use synthetic data and clean up after themselves.' },
  { key: 'docker', icon: '🐳', name: 'Docker images', match: /docker|container|podman/i,
    description: 'When a Dockerfile or compose file changes.',
    instructions: '- Pin base image versions; use slim images and multi-stage builds.\n- Run as a non-root user.\n- Never bake secrets into images; pass them at runtime.\n- Keep .dockerignore up to date so build context stays small.' },
  { key: 'k8s', icon: '☸️', name: 'Kubernetes manifests', match: /kubernetes|\bk8s\b|helm|kustomize|openshift/i,
    description: 'When Kubernetes manifests or Helm charts change.',
    instructions: '- Every container has resource requests/limits and liveness/readiness probes.\n- Secrets come from Secret objects or a vault, never plain values in manifests.\n- Keep image tags explicit (no `latest`).\n- Changes are made per environment through the existing values/overlays.' },
  { key: 'iac', icon: '🏗', name: 'Infrastructure as code', match: /terraform|bicep|cloudformation|pulumi|arm template|ansible/i,
    description: 'When infrastructure code changes.',
    instructions: '- Run the plan/what-if and include its summary; never apply from the agent.\n- No hard-coded secrets or account ids; use variables and the secret store.\n- Least privilege for every new role/policy.\n- Tag resources the way the existing code does.' },
  { key: 'ci', icon: '🔁', name: 'CI pipelines', match: /github actions|gitlab ci|azure pipelines|azure devops|jenkins|circleci|bitbucket pipelines|travis/i,
    description: 'When a CI/CD pipeline file changes.',
    instructions: '- Pin action/plugin versions; use the least permissions the job needs.\n- Secrets only through the CI secret store; never echo them.\n- Keep the pipeline fast: cache dependencies, run only what the change needs.\n- A failing step must fail the pipeline (no ignored errors).' },
  { key: 'secure', icon: '🛡', name: 'Secure coding', match: /oauth|jwt|auth0|keycloak|passport|okta|saml|openid|identity|spring security/i, category: /auth/i,
    description: 'For any change that touches input, auth, data or secrets.',
    instructions: '- Treat all input as untrusted: validate, and escape output (HTML, SQL, shell).\n- Parameterised queries; never build SQL or shell commands from strings.\n- Never log or return secrets, tokens or personal data; mask them.\n- Authorisation checks on the server for every action; deny by default.' },
  { key: 'ui', icon: '🎨', name: 'UI styling', match: /tailwind|sass|scss|less|bootstrap|material ui|mui|chakra|styled-components|css modules/i,
    description: 'When styles or UI components change.',
    instructions: '- Use the design tokens / theme variables the project already has; no hard-coded colours.\n- Reuse existing components before writing new ones.\n- Check the change at mobile and desktop widths, and in dark mode if the app has one.' },
  { key: 'a11y', icon: '♿', name: 'Accessibility', category: /frontend/i, match: /\b(a11y|aria|wcag)\b/i,
    description: 'When building or changing UI.',
    instructions: '- Every control is reachable and usable with the keyboard; focus is visible.\n- Images and icon buttons have text alternatives (alt / aria-label).\n- Text contrast at least 4.5:1; never use colour as the only signal.\n- Form fields have labels; errors are announced and explain how to fix them.' },
];

/**
 * Suggestions for a tech stack. library = the skill library (to mark the ones already there for this project).
 * Returns [{ key, icon, name, description, instructions, because: [tech labels], have }], not-yet-added first.
 */
function suggest(tech, library = [], projectId = null) {
  if (!Array.isArray(tech) || !tech.length) return [];
  const out = [];
  for (const c of CATALOG) {
    const hits = tech.filter((t) => c.match?.test(String(t.name || '')) || (c.category && c.category.test(String(t.category || ''))));
    if (!hits.length) continue;
    const because = [...new Set(hits.map((t) => `${t.name}${t.version ? ` ${t.version}` : ''}`))].slice(0, 4);
    const have = library.some((k) => k.name.toLowerCase() === c.name.toLowerCase() && (!k.projectId || k.projectId === projectId));
    out.push({ key: c.key, icon: c.icon, name: c.name, description: c.description, instructions: c.instructions, because, have });
  }
  return out.sort((a, b) => Number(a.have) - Number(b.have));
}

module.exports = { CATALOG, suggest };
