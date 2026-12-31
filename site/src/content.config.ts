import { defineCollection } from "astro:content";
import { docsSchema } from "@astrojs/starlight/schema";
import { repositoryDocs } from "./lib/docs.ts";

export const collections = {
  docs: defineCollection({ loader: repositoryDocs(), schema: docsSchema() }),
};
