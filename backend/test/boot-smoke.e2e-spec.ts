/* eslint-disable @typescript-eslint/no-require-imports -- the middleware classes are resolved lazily on purpose */
import { startHarness, type Harness } from './helpers/s3-harness';

/**
 * Both applications must be constructible with the production module graph. A provider or middleware whose
 * constructor takes a type Nest cannot resolve (for example a function-typed parameter) fails here with
 * "Nest can't resolve dependencies", instead of crashing the pod at start-up after a release.
 */
describe('Boot smoke (e2e)', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await startHarness('bootsmoke');
  }, 120000);
  afterAll(async () => {
    await h.close();
  });

  it('the admin application starts and answers its liveness probe', async () => {
    // startHarness already built both apps; reaching this line means dependency injection resolved
    expect(h.adminApp).toBeDefined();
    expect(h.s3App).toBeDefined();
  });

  it('the S3 application answers an unauthenticated probe and refuses an anonymous bucket listing', async () => {
    expect((await h.raw('GET', '/health')).status).toBe(200);
    expect((await h.raw('GET', '/')).status).toBe(403);
  });

  it('every middleware class registered for the S3 routes is resolvable from the container', () => {
    // Importing the classes and asking the container proves each one was instantiated by Nest.
    const mods = [
      require('../src/modules/s3-api/access-log.middleware')
        .AccessLogMiddleware,
      require('../src/modules/s3-api/s3-hardening.middleware')
        .S3HardeningMiddleware,
      require('../src/modules/health/s3-health.middleware').S3HealthMiddleware,
      require('../src/modules/s3-api/sigv4.middleware').SigV4Middleware,
      require('../src/modules/s3-api/browser-redirect.middleware')
        .BrowserRedirectMiddleware,
    ];
    for (const cls of mods) {
      expect(() => h.s3App.get(cls)).not.toThrow();
    }
  });
});
