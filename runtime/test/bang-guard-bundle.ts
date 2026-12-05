import { bundleForRender } from "../../scripts/bundle.js";
import { bangGuard } from "../src/bang-guard.js";

try {
  await bundleForRender({ webpackOverride: bangGuard(process.argv[2]), enableCaching: false });
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
}
