import "./site.css";

export function SiteFooter() {
  return <footer className="lab-site-footer">
    <div className="lab-site-footer-brand"><a href="/">beat galer</a><small>© 2026 BeatGaler</small></div>
    <nav aria-label="Legal and support">
      <a href="/privacy">Privacy Policy</a>
      <a href="/terms">Terms of Service</a>
      <a href="/copyright">Copyright</a>
      <a href="mailto:support@beatgaler.com">Contact</a>
    </nav>
  </footer>;
}
