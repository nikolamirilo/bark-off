/**
 * Lets `node --experimental-strip-types --test` resolve the extensionless
 * relative imports that Metro and TypeScript accept (`import "../barkDetector"`).
 * Used by `npm test`; keeps the detector tests dependency-free.
 */
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      const relative = specifier.startsWith("./") || specifier.startsWith("../");
      if (error?.code === "ERR_MODULE_NOT_FOUND" && relative) {
        return nextResolve(`${specifier}.ts`, context);
      }
      throw error;
    }
  },
});
