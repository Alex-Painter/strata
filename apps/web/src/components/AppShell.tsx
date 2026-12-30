import type { MeResponse } from "@strata/core/model";
import { useQuery } from "@tanstack/react-query";
import { createContext, type ReactNode, useContext, useState } from "react";
import { Link } from "wouter";
import { api } from "../lib/api";
import { useStored } from "../lib/stored";
import { toggleTheme } from "../lib/theme";
import { Icon, Logo } from "./Icon";

/**
 * The frame every page shares: a quiet sidebar on the chrome, and one inset
 * card holding a 44 px top bar and the page. The sidebar collapses to a thin
 * rail of icons, and the browser keeps that between visits. Below 960 px it
 * becomes a drawer behind the menu button instead.
 */
export function AppShell({
  me,
  navLabel,
  nav,
  top,
  tools,
  children,
}: {
  me?: MeResponse | undefined;
  /** The sidebar's landmark name. */
  navLabel: string;
  /** The sidebar between the workspace row and the footer. */
  nav: ReactNode;
  /** The top bar's left side: a breadcrumb and anything beside it. */
  top: ReactNode;
  /** Icon buttons at the right of the top bar, and in the workspace row. */
  tools?: { top?: ReactNode; side?: ReactNode };
  children: ReactNode;
}) {
  const [drawer, setDrawer] = useState(false);
  const [sideOpen, setSideOpen] = useStored("strata-sidebar-open", true);
  const toggle = sideOpen ? "Collapse the sidebar" : "Expand the sidebar";
  return (
    <div className="app" data-side={sideOpen ? "open" : "closed"}>
      <nav aria-label={navLabel} className="side" data-open={drawer}>
        <div className="ws">
          {me ? (
            <Link href="/" className="min-w-0 flex-1" title={sideOpen ? undefined : "To review"}>
              <Logo />
              <span className="truncate">Strata</span>
            </Link>
          ) : (
            <span className="flex min-w-0 flex-1 items-center gap-2 font-semibold">
              <Logo />
              <span className="truncate">Strata</span>
            </span>
          )}
          {tools?.side}
          <button
            type="button"
            className="ib side-hide"
            aria-label={toggle}
            title={toggle}
            onClick={() => setSideOpen(!sideOpen)}
          >
            <Icon name="panel-left" />
          </button>
        </div>
        <Rail.Provider value={!sideOpen}>{nav}</Rail.Provider>
        <SideFooter me={me} />
      </nav>
      <div className="main">
        <header className="top">
          <button
            type="button"
            className="ib menu"
            aria-label="Menu"
            aria-expanded={drawer}
            onClick={() => setDrawer((open) => !open)}
          >
            <Icon name="menu" />
          </button>
          {top}
          <span className="flex-1" />
          {tools?.top}
        </header>
        {children}
      </div>
    </div>
  );
}

/** True while the sidebar is the thin rail, where a row shows only its icon. */
const Rail = createContext(false);

/** Whether the sidebar is the rail, so that a row can show its label as a tooltip. */
export function useRail() {
  return useContext(Rail);
}

function SideFooter({ me }: { me: MeResponse | undefined }) {
  return (
    <div className="side-foot">
      {me ? (
        <>
          {me.avatarUrl && <img src={me.avatarUrl} alt="" className="size-4 rounded-full" />}
          <span className="who min-w-0 flex-1 truncate text-muted">{me.login}</span>
        </>
      ) : (
        <span className="who min-w-0 flex-1 truncate">The CLI wrote this report</span>
      )}
      <button
        type="button"
        className="ib"
        aria-label="Switch theme"
        title="Switch theme"
        onClick={toggleTheme}
      >
        <Icon name="theme" />
      </button>
      {me && (
        <button
          type="button"
          className="ib"
          aria-label="Sign out"
          title="Sign out"
          onClick={async () => {
            await api.signOut();
            window.location.assign("/");
          }}
        >
          <Icon name="out" />
        </button>
      )}
    </div>
  );
}

/** "Changes › name", the last part in full weight. */
export function Breadcrumb({ items }: { items: Array<{ label: string; href?: string }> }) {
  return (
    <div className="bc">
      {items.map((item, i) => (
        <span key={item.label} className="flex min-w-0 items-center gap-1.5">
          {i > 0 && <Icon name="chev" />}
          {i === items.length - 1 ? (
            <b>{item.label}</b>
          ) : item.href ? (
            <Link href={item.href}>{item.label}</Link>
          ) : (
            <span>{item.label}</span>
          )}
        </span>
      ))}
    </div>
  );
}

/** The sidebar of the pages outside a Change: Changes, then the repos reviewed. */
export function HomeNav({
  current,
  page = "review",
}: {
  current: string | null;
  /** Null while the page does not know yet, such as a Change still loading: nothing is marked. */
  page?: "review" | "yours" | "reviewed" | "process" | "usage" | "settings" | null;
}) {
  const changes = useQuery({ queryKey: ["changes"], queryFn: api.changes });
  const rail = useRail();
  const tip = (label: string) => (rail ? label : undefined);
  const repos = [
    ...new Set([...(current ? [current] : []), ...(changes.data ?? []).map((c) => c.repo)]),
  ];
  return (
    <>
      <Link
        href="/"
        className="nrow"
        title={tip("To review")}
        aria-current={current === null && page === "review" ? "page" : undefined}
      >
        <Icon name="review" />
        <span className="nl">To review</span>
      </Link>
      <Link
        href="/yours"
        className="nrow"
        title={tip("Your PRs")}
        aria-current={page === "yours" ? "page" : undefined}
      >
        <Icon name="pr" />
        <span className="nl">Your PRs</span>
      </Link>
      <Link
        href="/reviewed"
        className="nrow"
        title={tip("Reviewed")}
        aria-current={page === "reviewed" ? "page" : undefined}
      >
        <Icon name="check" />
        <span className="nl">Reviewed</span>
      </Link>
      <Link
        href="/review-process"
        className="nrow"
        title={tip("Review process")}
        aria-current={page === "process" ? "page" : undefined}
      >
        <Icon name="doc" />
        <span className="nl">Review process</span>
      </Link>
      <Link
        href="/usage"
        className="nrow"
        title={tip("Usage")}
        aria-current={page === "usage" ? "page" : undefined}
      >
        <Icon name="chart" />
        <span className="nl">Usage</span>
      </Link>
      <Link
        href="/settings"
        className="nrow"
        title={tip("Settings")}
        aria-current={page === "settings" ? "page" : undefined}
      >
        <Icon name="sliders" />
        <span className="nl">Settings</span>
      </Link>
      {repos.length > 0 && (
        <div className="sec">
          <div className="sec-h">Stacks by repo</div>
          {repos.map((repo) => (
            <Link
              key={repo}
              href={`/repos/${repo}`}
              className="nrow pr"
              aria-current={current === repo ? "page" : undefined}
            >
              <Icon name="pr" />
              <span className="nl font-mono text-[13px]">{repo}</span>
            </Link>
          ))}
        </div>
      )}
    </>
  );
}
