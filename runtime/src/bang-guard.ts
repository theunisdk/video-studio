import { isAbsolute, relative, sep } from "node:path";
import type { WebpackConfiguration, WebpackOverrideFn } from "@remotion/bundler";

type Plugin = NonNullable<WebpackConfiguration["plugins"]>[number];

// "!" is an inline loader or a match resource: either lets a project run its own file in Node or read any path.
export const bangGuard = (projectDir: string): WebpackOverrideFn => (config) => {
  const where = (issuer: string) => relative(projectDir, issuer);
  const inProject = (issuer: string) => {
    const rel = where(issuer);
    return issuer !== "" && rel !== "" && rel.split(sep)[0] !== ".." && !isAbsolute(rel);
  };
  const refuse = (issuer: string, request: string) => new Error(`${where(issuer)}: import "${request}" uses "!", which projects may not`);
  const plugin: Plugin = (compiler) => {
    compiler.hooks.compilation.tap("bang-guard", (compilation, { normalModuleFactory, contextModuleFactory }) => {
      normalModuleFactory.hooks.beforeResolve.tap("bang-guard", ({ request, contextInfo }) => {
        if (request.includes("!") && inProject(contextInfo.issuer)) throw refuse(contextInfo.issuer, request);
      });
      contextModuleFactory.hooks.beforeResolve.tap("bang-guard", (data) => {
        if (!data.request.includes("!")) return data;
        throw refuse(compilation.moduleGraph.getParentModule(data.dependencies[0])?.nameForCondition() ?? data.context, data.request);
      });
    });
  };
  return { ...config, plugins: [...(config.plugins ?? []), plugin] };
};
