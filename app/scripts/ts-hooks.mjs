// Lets `node --import ./scripts/ts-hooks.mjs x.ts` run the app's TypeScript
// modules directly (Node strips types; this adds the extensionless imports).
import { registerHooks } from 'node:module';

registerHooks({
  resolve(spec, ctx, next) {
    try {
      return next(spec, ctx);
    } catch (e) {
      if (spec.startsWith('.') && !spec.endsWith('.ts')) return next(spec + '.ts', ctx);
      throw e;
    }
  },
});
