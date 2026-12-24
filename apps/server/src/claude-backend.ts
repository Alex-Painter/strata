/**
 * The Claude backend this server uses: the API key, or the person's own Claude
 * plan through the local Claude Code. Settings changes it while the server
 * runs; the choice is kept in `<dataDir>/settings/claude.json`. Production
 * always uses the API key. The model for review runs is chosen there too, on
 * any server.
 */
import type { ClaudeCodeStatus } from "@strata/core/model";
import {
  type ClaudeBackend,
  type ClaudeSettings,
  DEFAULT_MODELS,
  loadClaudeSettings,
  type ReviewModel,
  readClaudeCodeStatus,
  saveClaudeSettings,
} from "@strata/engine";
import type { ServerConfig } from "./config.js";

export interface ClaudeChoice {
  get(): ClaudeBackend;
  set(backend: ClaudeBackend): Promise<void>;
  /** The model chosen for review runs; null when nobody chose one. */
  chosenReviewModel(): ReviewModel | null;
  /** The model that review runs use now. */
  reviewModel(): string;
  setReviewModel(model: ReviewModel): Promise<void>;
  /** Whether this server may use a Claude plan at all: never in production. */
  readonly planAllowed: boolean;
  status(): Promise<ClaudeCodeStatus>;
}

export function claudeChoice(
  config: ServerConfig,
  /** Tests pass a fake. */
  readStatus: () => Promise<ClaudeCodeStatus> = () =>
    readClaudeCodeStatus(config.claudeCodePath ? { path: config.claudeCodePath } : {}),
): ClaudeChoice {
  const planAllowed = config.claudePlanAllowed;
  let saved = loadClaudeSettings(config.dataDir);
  const save = async (next: ClaudeSettings) => {
    await saveClaudeSettings(config.dataDir, next);
    saved = next;
  };
  return {
    get: () => (planAllowed ? (saved.backend ?? config.claudeBackend) : "api"),
    chosenReviewModel: () => saved.reviewModel,
    reviewModel: () =>
      saved.reviewModel ??
      config.models["review-bugs"] ??
      config.model ??
      DEFAULT_MODELS["review-bugs"],
    setReviewModel: (reviewModel) => save({ ...saved, reviewModel }),
    async set(next) {
      if (next === "subscription" && !planAllowed) {
        throw new Error("A Claude plan is for a local Strata only.");
      }
      await save({ ...saved, backend: next });
    },
    planAllowed,
    status: () =>
      planAllowed
        ? readStatus()
        : Promise.resolve({
            installed: false,
            signedIn: false,
            plan: false,
            planType: null,
            email: null,
            configDir: null,
          }),
  };
}
