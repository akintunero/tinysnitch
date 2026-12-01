import { describe, expect, it } from "vitest";
import { loadLlmConfig } from "@/lib/config";
import { resolveDatabasePath } from "@/lib/database/db";

describe("blank lines in .env.local", () => {
  it("are treated as not set, so they cannot hide another variable or break a default", () => {
    expect(loadLlmConfig({ LLM_PROVIDER: "", LLM_API_KEY: "", LLM_MODEL: " ", ANTHROPIC_API_KEY: "k", ANTHROPIC_MODEL: "m" })).toMatchObject({ provider: "anthropic", apiKey: "k", model: "m" });
    expect(resolveDatabasePath("")).toMatch(/tiny-snitch\.db$/);
  });
});
