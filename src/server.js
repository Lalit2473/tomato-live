import { buildApp } from './app.js';
import { config } from './config.js';

const app = await buildApp();
await app.listen({ port: config.port, host: '0.0.0.0' });
console.log(`Tomato Live on :${config.port}  (docs at /docs, eval hooks ${config.evalHooks ? 'on' : 'off'})`);

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => app.close().then(() => process.exit(0)));
}
