import { useEffect, useMemo, useRef, useState } from "react";
import { openInApp } from "../../../app/inAppNavigation";
import { campaignProps, track } from "../../analytics/analytics";
import "../shared/tokens.css";
import "./landing.css";
import { BetaTag } from "../../../design-system/BetaTag";
import { SiteFooter } from "./SiteFooter";
import cover1 from "./covers/cover-01.jpg";
import cover2 from "./covers/cover-02.jpg";
import cover3 from "./covers/cover-03.jpg";
import cover4 from "./covers/cover-04.jpg";
import cover5 from "./covers/cover-05.jpg";
import cover6 from "./covers/cover-06.jpg";
import cover7 from "./covers/cover-07.jpg";
import cover8 from "./covers/cover-08.jpg";
import cover9 from "./covers/cover-09.jpg";
import cover10 from "./covers/cover-10.jpg";
import cover11 from "./covers/cover-11.jpg";
import cover12 from "./covers/cover-12.jpg";
import cover13 from "./covers/cover-13.jpg";
import cover14 from "./covers/cover-14.jpg";
import cover15 from "./covers/cover-15.jpg";
import cover16 from "./covers/cover-16.jpg";
import cover17 from "./covers/cover-17.jpg";
import cover18 from "./covers/cover-18.jpg";
import cover19 from "./covers/cover-19.jpg";
import cover20 from "./covers/cover-20.jpg";
import cover21 from "./covers/cover-21.avif";
import cover22 from "./covers/cover-22.avif";
import cover23 from "./covers/cover-23.avif";
import cover24 from "./covers/cover-24.avif";
const COVER_ART = [cover1, cover2, cover3, cover4, cover5, cover6, cover7, cover8, cover9, cover10, cover11, cover12, cover13, cover14, cover15, cover16, cover17, cover18, cover19, cover20, cover21, cover22, cover23, cover24];
const ORBIT_IDS = Array.from({ length: 24 }, (_, i) => "landing-orbit-" + String(i + 1).padStart(2, "0"));

// The ring's turn outlives the component: the Landing behind the entry object (log in / create account) continues where the Landing left it.
let orbitAngle = 0;

function Orbit({ stopped }: { stopped: boolean }) {
  const stage = useRef<HTMLDivElement>(null);
  const cards = useRef<Array<HTMLDivElement | null>>([]);
  const pausedByUser = useRef(stopped);
  const refresh = useRef<() => void>(() => {});
  useEffect(() => { pausedByUser.current = stopped; refresh.current(); }, [stopped]);

  useEffect(() => {
    const element = stage.current;
    if (!element) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    let paused = reduced.matches || pausedByUser.current || document.hidden;
    let frame = 0;
    let angle = orbitAngle;
    let last: number | null = null;
    let pointer: { x: number; y: number } | null = null;
    let initialized = false;
    const positions = ORBIT_IDS.map(() => ({ x: 0, y: 0 }));
    const onPointerMove = (event: PointerEvent) => {
      if (paused || event.pointerType === "touch") return;
      const bounds = element.getBoundingClientRect();
      pointer = { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
      if (paused) paint(performance.now());
    };
    const onPointerLeave = () => { pointer = null; if (paused) paint(performance.now()); };
    element.addEventListener("pointermove", onPointerMove, { passive: true });
    element.addEventListener("pointerleave", onPointerLeave, { passive: true });

    // The geometry follows the user's original circular landing, with a tighter
    // ellipse and a much shallower size difference between back and front covers.
    const paint = (time: number) => {
      if (last === null) last = time;
      const elapsed = Math.min(time - last, 45);
      last = time;
      if (!paused) orbitAngle = angle += elapsed * 0.000075;
      const w = element.clientWidth;
      const h = element.clientHeight;
      const mobile = w <= 720;
      const count = mobile ? 15 : ORBIT_IDS.length;
      const size = mobile ? Math.min(105, Math.max(72, w * 0.23)) : Math.min(144, Math.max(104, w * 0.097));
      const rx = Math.min(w * (mobile ? 0.39 : 0.325), mobile ? 242 : 480);
      const ry = Math.min(h * (mobile ? 0.34 : 0.32), mobile ? 248 : 276);
      const cy = h * (mobile ? 0.46 : 0.43);

      cards.current.forEach((card, index) => {
        if (!card) return;
        if (index >= count) { card.style.display = "none"; return; }
        card.style.display = "block";
        const theta = index * Math.PI * 2 / count + angle - Math.PI / 2;
        const co = Math.cos(theta);
        const si = Math.sin(theta);
        const depth = (si + 1) / 2;
        // 0.79–1.06 instead of 0.54–1.09: the rear covers never become tiny.
        const scale = 0.79 + depth * 0.27;
        const tilt = mobile ? -0.065 : -0.15;
        const dx = co * rx;
        const dy = si * ry;
        let x = w / 2 + dx * Math.cos(tilt) - dy * Math.sin(tilt);
        let y = cy + dx * Math.sin(tilt) + dy * Math.cos(tilt);
        // Original landing: covers gently repel away from the pointer.
        if (pointer && !reduced.matches) {
          const deltaX = x - pointer.x;
          const deltaY = y - pointer.y;
          const distance = Math.hypot(deltaX, deltaY);
          const reach = mobile ? 120 : 205;
          if (distance > 0.01 && distance < reach) {
            const force = (1 - distance / reach) ** 2 * (mobile ? 45 : 105);
            x += deltaX / distance * force;
            y += deltaY / distance * force;
          }
        }
        const position = positions[index];
        if (!initialized) { position.x = x; position.y = y; }
        else { position.x += (x - position.x) * 0.19; position.y += (y - position.y) * 0.19; }
        const rotation = -co * (mobile ? 12 : 18);
        card.style.width = size + "px";
        card.style.height = size + "px";
        card.style.transform = `translate3d(${position.x - size / 2}px,${position.y - size / 2}px,0) rotateY(${rotation}deg) rotateZ(${-co * 4}deg) scale(${scale})`;
        card.style.zIndex = String(Math.floor(depth * 15) + 1);
        card.style.opacity = String(0.57 + depth * 0.4);
        card.style.filter = `brightness(${0.73 + depth * 0.28})`;
      });
      initialized = true;
      if (!paused) frame = requestAnimationFrame(paint);
    };
    const stopForMotion = (event: { matches: boolean }) => {
      cancelAnimationFrame(frame);
      paused = event.matches || pausedByUser.current || document.hidden;
      if (!paused) { last = null; frame = requestAnimationFrame(paint); }
      else { cancelAnimationFrame(frame); paint(performance.now()); }
    };
    const visibility = () => stopForMotion({ matches: reduced.matches });
    refresh.current = visibility;
    document.addEventListener("visibilitychange", visibility);
    reduced.addEventListener("change", stopForMotion);
    frame = requestAnimationFrame(paint);
    const resize = new ResizeObserver(() => { if (paused) paint(performance.now()); });
    resize.observe(element);
    return () => {
      cancelAnimationFrame(frame);
      reduced.removeEventListener("change", stopForMotion);
      document.removeEventListener("visibilitychange", visibility);
      resize.disconnect();
      element.removeEventListener("pointermove", onPointerMove);
      element.removeEventListener("pointerleave", onPointerLeave);
      refresh.current = () => {};
    };
  }, []);

  const pictures = useMemo(() => ORBIT_IDS.map((id, index) => ({ id, src: COVER_ART[index] })), []);

  return (
    <div ref={stage} className="lab-landing-orbit" aria-hidden="true">
      {pictures.map((picture, i) => (
        <div key={picture.id} ref={node => { cards.current[i] = node; }} className="lab-landing-cover">
          {picture.src && <img src={picture.src} alt="" draggable={false} />}
        </div>
      ))}
    </div>
  );
}


const PUBLIC = { "data-public-page-ready": "true" };
// React 18 does not know the `inert` prop: the attribute is written as text.
const BEHIND = { inert: "", "aria-hidden": true };

/** `behind`: the Landing as the still backdrop of the entry object; it is not a visit to the Landing and nothing in it can be reached. */
export default function LandingPage({ behind = false }: { behind?: boolean }) {
  const [stopped, setStopped] = useState(false);
  useEffect(() => { if (!behind) track("landing_viewed", campaignProps(window.location.search, document.referrer)); }, [behind]);
  return <div className="bg-design lab-landing-page" {...(behind ? BEHIND : PUBLIC)}>
    <header className="lab-landing-header">
      <a className="lab-brand-link" href="/" aria-label="BeatGaler home">beat galer<BetaTag /></a>
    </header>
    <main>
    <div className="lab-landing-hero">
      <Orbit stopped={stopped} />
      <div className="lab-center-scrim" aria-hidden="true" />
      <section className="lab-landing-center" aria-labelledby="lab-hero-title">
        <h1 id="lab-hero-title">BeatGaler</h1>
        <p>A gallery for your music.</p>
        <a className="lab-button lab-button--primary lab-button--hero lab-button--pill lab-create" href="/create" onClick={(event) => { track("create_gallery_clicked"); openInApp(event); }}>
          <span className="lab-button__content"><span className="lab-button__label">Create Galer</span><span className="lab-button__icon" aria-hidden="true"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round"><path d="M4 12h15m-6-6 6 6-6 6"/></svg></span></span>
        </a>
        <a className="lab-login" href="/gallery" onClick={(event) => { track("login_clicked"); openInApp(event); }}>Log in</a>
      </section>
      <button className="lab-orbit-pause" type="button" aria-pressed={stopped} onClick={() => setStopped(value => !value)}>{stopped ? "Resume motion" : "Pause motion"}</button>
        <a className="lab-landing-scroll" href="#about" aria-label="Learn about BeatGaler"><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></a>
      </div>
      <section id="about" className="lab-landing-about" aria-labelledby="lab-about-title">
        <h2 id="lab-about-title">Your music, organized.</h2>
        <p className="lab-about-intro">BeatGaler is a cloud-based gallery for music producers to store, organize, play and share their beats.</p>
        <div className="lab-about-features">
          <section><h3>Keep your beats together.</h3><p>Upload your music, organize it with tags and metadata, and find the right beat in your gallery.</p></section>
          <section><h3>Share your own gallery.</h3><p>Keep a personal gallery of your music, with cover art and playback. Public profiles and sharing are in development.</p></section>
          <section><h3>Publish to YouTube.</h3><p>We are developing optional YouTube publishing so producers can authorize access to their channel and publish beats as videos.</p><p>The YouTube publishing feature is not yet publicly available. It will require your permission. Read our <a href="/privacy">Privacy Policy</a> for how Google and YouTube data is used.</p></section>
        </div>
      </section>

    </main>
    <SiteFooter/>
  </div>;
}
