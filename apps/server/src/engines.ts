/**
 * One engine per GitHub token, so each user's runs read GitHub as that user.
 * The dev bypass uses DEV_GITHUB_TOKEN; signed-in users use the token they
 * granted at sign-in, stored encrypted.
 */
import {
  createEngine,
  createGitHubPort,
  type Engine,
  type EngineConfig,
  REVIEW_TASKS,
} from "@strata/engine";
import { eq } from "drizzle-orm";
import { createTokenCipher, hashToken } from "./auth/crypto.js";
import type { ClaudeChoice } from "./claude-backend.js";
import type { ServerConfig } from "./config.js";
import type { Db } from "./db/client.js";
import { users } from "./db/schema.js";

export function engineFactory(
  config: ServerConfig,
  db: Db,
  /** Settings tests replace, such as a fake GitHub. */
  overrides: Partial<EngineConfig> = {},
  /** What Settings chose, read on every call so a change takes effect at once. */
  claude: Pick<ClaudeChoice, "get" | "chosenReviewModel"> = {
    get: () => config.claudeBackend,
    chosenReviewModel: () => null,
  },
): (userId: string) => Engine {
  const cipher = createTokenCipher(config.sessionSecret);
  const engines = new Map<string, Engine>();

  const tokenFor = (userId: string): string | undefined => {
    if (config.devBypass) return config.devBypass.githubToken ?? undefined;
    const user = db.select().from(users).where(eq(users.id, userId)).get();
    return user?.githubTokenEnc ? cipher.decrypt(user.githubTokenEnc) : undefined;
  };

  return (userId) => {
    const token = tokenFor(userId);
    const backend = claude.get();
    const reviewModel = claude.chosenReviewModel();
    const key = `${token ? hashToken(token) : "none"}:${backend}:${reviewModel ?? "default"}`;
    let engine = engines.get(key);
    if (!engine) {
      engine = createEngine({
        dataDir: config.dataDir,
        ...(token ? { githubToken: token } : {}),
        ...(config.anthropicApiKey ? { anthropicApiKey: config.anthropicApiKey } : {}),
        ...(config.devAnthropicBaseUrl ? { anthropicBaseUrl: config.devAnthropicBaseUrl } : {}),
        claudeBackend: backend,
        ...(config.claudeCodePath ? { claudeCodePath: config.claudeCodePath } : {}),
        ...(config.model ? { model: config.model } : {}),
        models: {
          ...config.models,
          ...(reviewModel
            ? Object.fromEntries(REVIEW_TASKS.map((task) => [task, reviewModel]))
            : {}),
        },
        checkouts: config.checkouts,
        log: (message) => console.log(`[strata] ${message}`),
        logProgress: true,
        ...devGitHub(config, token),
        ...overrides,
      });
      engines.set(key, engine);
    }
    return engine;
  };
}

function devGitHub(config: ServerConfig, token: string | undefined): Partial<EngineConfig> {
  const dev = config.devGitHub;
  if (!dev) return {};
  const gitRemote = dev.gitRemote;
  return {
    ...(dev.graphqlUrl && token
      ? { githubPort: createGitHubPort({ token, endpoint: dev.graphqlUrl }) }
      : {}),
    ...(gitRemote ? { gitRemote: (repo: string) => gitRemote.replaceAll("{repo}", repo) } : {}),
  };
}
