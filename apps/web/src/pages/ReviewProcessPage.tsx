import {
  type MeResponse,
  type ReviewProcessResponse,
  type RuleId,
  type SkillConflictResponse,
  type SkillId,
  type SkillText,
  skillBody,
} from "@strata/core/model";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { AppShell, Breadcrumb, HomeNav } from "../components/AppShell";
import { Icon } from "../components/Icon";
import { Info } from "../components/Info";
import { api, HttpError } from "../lib/api";
import { Markdown } from "../lib/markdown";

type Tab = SkillId | "rules";

const SOURCE_LABEL: Record<SkillText["source"], string> = {
  repo: "From the repo",
  saved: "Last copy read",
  "built-in": "Strata's own text",
};

/** Which steps each rule goes into, when its title does not say. */
const RULE_STEPS: Partial<Record<RuleId, string>> = {
  material: "Every step",
  scope: "Both passes, Review again",
  skills: "Every step",
  fields: "Merge and check, Review again",
  where: "Every step",
  names: "Every step",
};

/** How Run review works, and the skills and rules behind each step. */
export function ReviewProcessPage({ me }: { me: MeResponse }) {
  const process = useQuery({ queryKey: ["review-process"], queryFn: api.reviewProcess });
  const [tab, setTab] = useState<Tab>("review");
  const data = process.data;
  return (
    <AppShell
      me={me}
      navLabel="Strata"
      nav={<HomeNav current={null} page="process" />}
      top={<Breadcrumb items={[{ label: "Review process" }]} />}
    >
      <main className="page">
        <div className="page-in rp">
          <div className="grid gap-1.5">
            <h1 className="h1">
              Review process
              <Info text="What Run review does at each step, and the text it sends. The method comes from your skills; Strata's rules wrap it so each finding comes back with its evidence." />
            </h1>
            {data && (
              <p className="text-[13px] text-muted">
                Skills from{" "}
                <a
                  className="lnk font-mono"
                  href={`https://github.com/${data.source.repo}/tree/${data.source.branch}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  {data.source.repo}
                </a>{" "}
                on <span className="font-mono">{data.source.branch}</span>
              </p>
            )}
          </div>
          {process.isPending && <p className="text-[13px] text-muted">Reading the skills…</p>}
          {process.error && <p className="alert">{process.error.message}</p>}
          {data?.note && <p className="alert">{data.note}</p>}
          {data && (
            <>
              <Steps data={data} onOpen={setTab} />
              <section className="grid gap-3" aria-label="Skills and rules">
                <div className="rp-tabs" role="tablist" aria-label="Skills and rules">
                  {data.skills.map((skill) => (
                    <button
                      key={skill.id}
                      type="button"
                      role="tab"
                      aria-selected={tab === skill.id}
                      className="rp-tab"
                      onClick={() => setTab(skill.id)}
                    >
                      {nameOf(skill)}
                    </button>
                  ))}
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === "rules"}
                    className="rp-tab"
                    onClick={() => setTab("rules")}
                  >
                    Strata's rules
                  </button>
                </div>
                {tab === "rules" ? (
                  <Rules data={data} />
                ) : (
                  <SkillPanel
                    key={`${tab}:${data.skills.find((s) => s.id === tab)?.oid ?? ""}`}
                    source={data.source}
                    skill={data.skills.find((s) => s.id === tab) as SkillText}
                  />
                )}
              </section>
            </>
          )}
        </div>
      </main>
    </AppShell>
  );
}

/** The steps of a run, left to right, each opening the text behind it. */
function Steps({ data, onOpen }: { data: ReviewProcessResponse; onOpen: (tab: Tab) => void }) {
  const skill = (id: SkillId) => nameOf(data.skills.find((s) => s.id === id));
  const model = (id: string) => modelName(id);
  return (
    <section className="grid gap-3" aria-labelledby="rp-steps">
      <h2 id="rp-steps" className="h2">
        Steps
        <Info text="A review starts only when you press Run review. Nothing goes to GitHub until you press Approve or Comment." />
      </h2>
      <div className="rp-flow">
        <Step
          name="Gather"
          what="Diffs, PR descriptions, comments, AGENTS.md"
          onOpen={() => onOpen("rules")}
        />
        <Arrow />
        <div className="rp-par">
          <Step
            name="Bugs pass"
            what={skill("bugs")}
            model={model(data.models.bugs)}
            skill
            onOpen={() => onOpen("bugs")}
          />
          <Step
            name="Quality pass"
            what={skill("quality")}
            model={model(data.models.quality)}
            skill
            onOpen={() => onOpen("quality")}
          />
        </div>
        <Arrow />
        <Step
          name="Merge and check"
          what={skill("review")}
          model={model(data.models.merge)}
          skill
          onOpen={() => onOpen("review")}
        />
        <Arrow />
        <Step name="Findings by PR" what="Each on the PR that changed the line" />
        <Arrow />
        <Step name="You approve" what="Tick findings, then Approve or Comment" />
      </div>
      <div className="rp-later">
        <span className="text-[13px] text-muted">New commits or replies:</span>
        <Step
          name="Review again"
          what={`${skill("review")} · new code only`}
          model={model(data.models.again)}
          skill
          onOpen={() => onOpen("review")}
        />
      </div>
    </section>
  );
}

function Step({
  name,
  what,
  model,
  skill = false,
  onOpen,
}: {
  name: string;
  what: string;
  model?: string;
  /** The step's method comes from a skill. */
  skill?: boolean;
  onOpen?: () => void;
}) {
  const body = (
    <>
      <span className="rp-name">{name}</span>
      <span className="rp-what">{what}</span>
      {model && <span className="rp-model">{model}</span>}
    </>
  );
  return onOpen ? (
    <button type="button" className={`rp-step${skill ? " skill" : ""}`} onClick={onOpen}>
      {body}
    </button>
  ) : (
    <div className="rp-step">{body}</div>
  );
}

function Arrow() {
  return (
    <span className="rp-arrow" aria-hidden="true">
      <Icon name="arrow" />
    </span>
  );
}

/** One skill: read it, or edit it and commit it to the skills repo. */
function SkillPanel({
  source,
  skill,
}: {
  source: ReviewProcessResponse["source"];
  skill: SkillText;
}) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [conflict, setConflict] = useState<SkillText | null>(null);
  const inRepo = skill.source !== "built-in";
  const save = useMutation({
    mutationFn: (text: string) =>
      api.saveSkill(skill.id, {
        text,
        baseOid: conflict ? conflict.oid : inRepo ? skill.oid : null,
        message: message.trim() || `${nameOf(skill)}: edit from Strata`,
      }),
    onSuccess: () => {
      setDraft(null);
      setConflict(null);
      setMessage("");
      void queryClient.invalidateQueries({ queryKey: ["review-process"] });
    },
    onError: (error) => {
      if (error instanceof HttpError && error.status === 409) {
        setConflict((error.body as SkillConflictResponse).current);
      }
    },
  });
  const front = frontMatter(skill.text);
  const fileUrl = `https://github.com/${source.repo}/blob/${source.branch}/${skill.path}`;
  return (
    <div className="grid gap-3" role="tabpanel">
      <div className="flex flex-wrap items-center gap-2 text-[13px] text-muted">
        <span className="font-mono text-text">{skill.path}</span>
        <span className="pill">{SOURCE_LABEL[skill.source]}</span>
        {skill.commit && (
          <a
            className="lnk font-mono"
            href={`https://github.com/${source.repo}/commit/${skill.commit}`}
            target="_blank"
            rel="noreferrer"
          >
            {skill.commit.slice(0, 7)}
          </a>
        )}
        {inRepo && (
          <a className="lnk" href={fileUrl} target="_blank" rel="noreferrer">
            Open on GitHub
          </a>
        )}
        <span className="flex-1" />
        {draft === null && (
          <button type="button" className="btn" onClick={() => setDraft(skill.text)}>
            {inRepo ? "Edit" : `Add to ${source.repo}`}
          </button>
        )}
      </div>
      {draft === null ? (
        <article className="rp-doc">
          {front && <pre className="rp-front">{front}</pre>}
          <Markdown text={skillBody(skill.text)} />
        </article>
      ) : (
        <div className="grid gap-3">
          <div className="rp-edit">
            <textarea
              className="rp-area"
              aria-label={`${nameOf(skill)} text`}
              value={draft}
              spellCheck={false}
              onChange={(event) => setDraft(event.target.value)}
            />
            <article className="rp-doc" aria-label="Preview">
              <Markdown text={skillBody(draft)} />
            </article>
          </div>
          {conflict && (
            <div className="alert grid gap-2">
              <span>
                {nameOf(skill)} changed on GitHub since you opened it. Your text is still here. Save
                again to replace the newer text, or start again from it.
              </span>
              <span>
                <button type="button" className="btn sm" onClick={() => setDraft(conflict.text)}>
                  Start again from the newer text
                </button>
              </span>
            </div>
          )}
          {save.error && !(save.error instanceof HttpError && save.error.status === 409) && (
            <p className="alert">{save.error.message}</p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <input
              className="field min-w-0 flex-1"
              aria-label="Commit message"
              placeholder={`${nameOf(skill)}: edit from Strata`}
              value={message}
              maxLength={200}
              onChange={(event) => setMessage(event.target.value)}
            />
            <button
              type="button"
              className="btn primary"
              disabled={save.isPending || draft.trim() === ""}
              onClick={() => save.mutate(draft)}
            >
              {save.isPending ? "Saving…" : "Commit to main"}
            </button>
            <button
              type="button"
              className="btn ghost"
              disabled={save.isPending}
              onClick={() => {
                setDraft(null);
                setConflict(null);
                save.reset();
              }}
            >
              Cancel
            </button>
            <Info
              align="end"
              text={`One commit on ${source.branch} of ${source.repo}, as you. It also bumps the plugin version, so Cursor, Claude Code and cloud sessions pick up the new text. The next review uses it.`}
            />
          </div>
        </div>
      )}
    </div>
  );
}

/** Strata's rules round the skills, each one editable, and the fixed language rule. */
function Rules({ data }: { data: ReviewProcessResponse }) {
  return (
    <div className="grid gap-3" role="tabpanel">
      {data.rules.map((rule) => (
        <Rule key={`${rule.id}:${rule.text}`} rule={rule} />
      ))}
      <section className="rp-rule" aria-label="Language">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="h2">Language</h3>
          <span className="text-[13px] text-faint">Every step</span>
          <Info text="Ends every step. AGENTS.md asks for it in all generated text, so it is not edited here." />
        </div>
        <pre className="rp-text">{data.languageRule}</pre>
      </section>
    </div>
  );
}

function Rule({ rule }: { rule: ReviewProcessResponse["rules"][number] }) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<string | null>(null);
  const done = () => {
    setDraft(null);
    void queryClient.invalidateQueries({ queryKey: ["review-process"] });
  };
  const save = useMutation({
    mutationFn: (text: string) => api.saveRule(rule.id, text),
    onSuccess: done,
  });
  const reset = useMutation({ mutationFn: () => api.resetRule(rule.id), onSuccess: done });
  const error = save.error ?? reset.error;
  return (
    <section className="rp-rule" aria-label={rule.title}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="h2">{rule.title}</h3>
        {RULE_STEPS[rule.id] && (
          <span className="text-[13px] text-faint">{RULE_STEPS[rule.id]}</span>
        )}
        {rule.edited && <span className="pill">Edited</span>}
        <span className="flex-1" />
        {draft === null && (
          <>
            {rule.edited && (
              <button
                type="button"
                className="btn ghost sm"
                disabled={reset.isPending}
                onClick={() => reset.mutate()}
              >
                Back to default
              </button>
            )}
            <button type="button" className="btn sm" onClick={() => setDraft(rule.text)}>
              Edit
            </button>
          </>
        )}
      </div>
      {draft === null ? (
        <pre className="rp-text">{rule.text}</pre>
      ) : (
        <div className="grid gap-2">
          <textarea
            className="rp-area short"
            aria-label={`${rule.title} text`}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
          <div className="flex items-center gap-2">
            <button
              type="button"
              className="btn primary sm"
              disabled={save.isPending}
              onClick={() => save.mutate(draft)}
            >
              Save
            </button>
            <button type="button" className="btn ghost sm" onClick={() => setDraft(null)}>
              Cancel
            </button>
            {draft.trim() !== rule.defaultText.trim() && (
              <button
                type="button"
                className="btn ghost sm"
                onClick={() => setDraft(rule.defaultText)}
              >
                Use the default text
              </button>
            )}
          </div>
        </div>
      )}
      {error && <p className="alert">{error.message}</p>}
    </section>
  );
}

function nameOf(skill: Pick<SkillText, "text" | "path"> | undefined): string {
  if (!skill) return "";
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skill.text)?.[1] ?? "";
  const name = /^name:\s*(.+)$/m.exec(front)?.[1]?.trim();
  return name || skill.path.split("/").slice(-2, -1)[0] || skill.path;
}

function frontMatter(text: string): string | null {
  return /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1]?.trim() || null;
}

const MODELS: Record<string, string> = {
  "claude-sonnet-5-6": "Sonnet 5.6",
  "claude-opus-5-6": "Opus 5.6",
  "claude-sonnet-5-5": "Sonnet 5.5",
  "claude-opus-5-5": "Opus 5.5",
  "claude-haiku-5-5": "Haiku 5.5",
};

function modelName(id: string): string {
  return MODELS[id] ?? id;
}
