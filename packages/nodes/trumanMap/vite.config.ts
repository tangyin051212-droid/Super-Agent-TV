import { createNodeConfig } from "@super-agent-tv/nodes-scaffold";
import { compressNode } from "./nodeCompression.ts";
import { compactAnimationData } from "./animationDataCompaction.ts";

const config = createNodeConfig({
  name: "trumanMap",
  displayName: "白模预演TrumanMap",
  author: "Super-Agent-TV",
  github: "https://github.com/tangyin051212-droid/Super-Agent-TV",
}, import.meta.url);

export default { ...config, plugins: [compactAnimationData(), compressNode(), ...config.plugins ?? []] };
