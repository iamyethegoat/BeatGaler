import React from "react";
import ReactDOM from "react-dom/client";
import WebExperience from "./app/WebExperience";
import { installStartupTrace } from "./features/perf/startupTrace";
import { installPerfMonitor } from "./features/perf/perfMonitor";
import { installWebFetchBoundary } from "./features/auth/webFetchBoundary";
import { reportError } from "./features/analytics/analytics";
import { playTrace } from "./features/playback/playTrace";
import { PlatformProvider } from "./platform/react";
import { Button } from "./design-system/components";
import "./styles/design-foundations.css";
import "./styles/auth-ui.css";
// The theme remembered on this device is applied before the first render (index.html already did it for the loader).
import "./components/appTheme";
// Whether this screen is a phone, marked on the root before the first render too.
import "./lib/phone";

playTrace("APP_ENTRY_EXECUTE");
installStartupTrace();
installPerfMonitor();
installWebFetchBoundary();
// Errores que nadie capturó (fuera del árbol de React o en promesas): se registran; la pantalla de error solo cubre los de render.
window.addEventListener("error", (event) => reportError(event.error ?? event.message));
window.addEventListener("unhandledrejection", (event) => reportError(event.reason));
// A piece of the app that could not be fetched (a tab older than the release): whoever asked for it may swallow the failure, so it is recorded here.
window.addEventListener("vite:preloadError", (event) => reportError(event.payload));

class ErrorBoundary extends React.Component<{children: React.ReactNode}, {error: string | null}> {
  constructor(props: any) { super(props); this.state = { error: null }; }
  componentDidCatch(e: any) { reportError(e); }
  static getDerivedStateFromError(e: any) { return { error: String(e) }; }
  render() {
    if (this.state.error) return (
      <main className="bg-root bg-public-note" role="alert" data-public-page-ready="true">
        <h1>BeatGaler ran into a problem</h1>
        <pre>{this.state.error}</pre>
        <Button onClick={() => window.location.reload()}>Reload</Button>
      </main>
    );
    return this.props.children;
  }
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <ErrorBoundary>
    <PlatformProvider>
      <WebExperience />
    </PlatformProvider>
  </ErrorBoundary>
);
