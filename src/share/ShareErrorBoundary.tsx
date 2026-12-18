import { Component, type ReactNode } from "react";

/** A render error stays inside its part of the share page instead of unmounting the whole page (a black screen on a phone). Without a
 *  fallback, the part simply disappears; the page's own fallback shows the error so it can be reported. */
export class ShareErrorBoundary extends Component<{ children: ReactNode; fallback?: (error: string) => ReactNode }, { error: string | null }> {
  state = { error: null as string | null };
  static getDerivedStateFromError(error: unknown) { return { error: String((error as Error)?.message ?? error) }; }
  render() {
    if (this.state.error === null) return this.props.children;
    return this.props.fallback ? this.props.fallback(this.state.error) : null;
  }
}
