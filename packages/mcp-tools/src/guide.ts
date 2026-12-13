import guideSource from "./agent-guide.md" with { type: "text" };

/** The agent guide served by the remote MCP endpoint: `get_guide`, the `manyforge://guide/agent` resource and the server instructions. */

export const GUIDE_URI = "manyforge://guide/agent";

export const SERVER_INSTRUCTIONS =
  "ManyForge hosts compiled static sites (for example an Astro `dist/`). Read the guide (get_guide, or the manyforge://guide/agent resource) once: it explains the deploy flow, the upload tools and which tools are destructive. Never call publish before the customer approved the exact preview digest.";

/**
 * The agent guide. Its one source is `agent-guide.md`; `get_guide`, the `manyforge://guide/agent`
 * resource and the web page `/docs/agent-guide(.md)` all serve exactly this text.
 */
export const AGENT_GUIDE: string = guideSource;
