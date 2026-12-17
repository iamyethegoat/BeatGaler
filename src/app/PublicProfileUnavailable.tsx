import "./public-pages.css";

export function PublicProfileUnavailable() {
  return <main className="bg-root bg-public-note bg-status-center" data-public-page-ready="true">
    <h1>This page isn't available</h1><a className="bg-btn" href="/">Back to BeatGaler</a>
  </main>;
}
