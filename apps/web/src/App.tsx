import { useQuery } from "@tanstack/react-query";
import { Route, Switch } from "wouter";
import { api, HttpError } from "./lib/api";
import { useLiveUpdates } from "./lib/live";
import { usePrefetchPages } from "./lib/prefetch";
import { readStaticReport } from "./lib/static-report";
import { ChangesPage, YoursPage } from "./pages/ChangesPage";
import { ReviewedPage } from "./pages/ReviewedPage";
import { ReviewProcessPage } from "./pages/ReviewProcessPage";
import { SettingsPage } from "./pages/SettingsPage";
import { SignInPage } from "./pages/SignInPage";
import { StacksPage } from "./pages/StacksPage";
import { UsagePage } from "./pages/UsagePage";
import { WorkspacePage } from "./pages/WorkspacePage";

const staticReport = readStaticReport();

export function App() {
  // A page written by the CLI renders its embedded report and never calls the API.
  if (staticReport) return <WorkspacePage mode="static" report={staticReport} />;
  return <ServerApp />;
}

function ServerApp() {
  const me = useQuery({ queryKey: ["me"], queryFn: api.me });
  // GitHub status changes reach every page without a reload.
  useLiveUpdates(Boolean(me.data));
  // The other list pages' data, read once ahead, so moving between them does not wait.
  usePrefetchPages(Boolean(me.data));

  if (me.isPending) return null;
  if (me.error instanceof HttpError && me.error.status === 401) return <SignInPage />;
  if (me.error) {
    return (
      <p className="p-6 text-muted">Strata cannot connect to its server: {me.error.message}</p>
    );
  }

  return (
    <Switch>
      <Route path="/" component={() => <ChangesPage me={me.data} />} />
      <Route path="/yours">{() => <YoursPage me={me.data} />}</Route>
      <Route path="/reviewed">{() => <ReviewedPage me={me.data} />}</Route>
      <Route path="/settings">{() => <SettingsPage me={me.data} />}</Route>
      <Route path="/review-process">{() => <ReviewProcessPage me={me.data} />}</Route>
      <Route path="/usage">{() => <UsagePage me={me.data} />}</Route>
      <Route path="/repos/:owner/:name">{() => <StacksPage me={me.data} />}</Route>
      {/* A new id is a new page, so a path picked on the old one stops asking. */}
      <Route path="/changes/:id">
        {(params) => <WorkspacePage key={params.id} mode="server" me={me.data} />}
      </Route>
      <Route>
        <p className="p-6 text-muted">Page not found.</p>
      </Route>
    </Switch>
  );
}
