import { useEffect, useRef, useState, type ReactNode } from "react";
import { openInApp } from "../../../app/inAppNavigation";
import { useAppTheme } from "../../../components/appTheme";
import { BetaTag } from "../../../design-system/BetaTag";
import { SCREENS } from "../../../design-system/screens";
import { campaignProps, track } from "../../analytics/analytics";
import "./landing.css";
import { Orbit } from "./Orbit";
import { PlanLines } from "./PlanLines";
import { SiteFooter } from "./SiteFooter";

// Real screens of the app with a sample library: name-theme.webp, at twice the size they are shown.
const SHOTS = import.meta.glob<string>("./shots/*.webp", { eager: true, import: "default" });

/** A screen of the app in the theme in use. The screens visitors open are always dark, so those have one version. */
function useShot() {
  const [theme] = useAppTheme();
  return (name: string) => SHOTS[`./shots/${name}-${theme}.webp`] ?? SHOTS[`./shots/${name}.webp`];
}

interface Feature { id: string; title: string; text: ReactNode; alt: string; width: number; height: number; /** Takes the whole row on a computer. */ wide?: boolean; /** A phone's screen, drawn as one. */ phone?: boolean; /** Hangs from the top, with its text below. */ hang?: boolean }

/** What the page shows, in order. A new section is a new entry and its screen in `shots/`. */
const FEATURES: Feature[] = [
  { id: "folder", wide: true, width: 1280, height: 1040, title: "Drop the whole folder.",
    text: "Add your beats folder on your computer. BPM and key are found for you, and on paid plans each project stays with its beat.",
    alt: "Adding a folder: 15 beats ready to add, with Find BPM and key on" },
  { id: "tags", phone: true, width: 780, height: 1133, title: "Find the right one.",
    text: "Tap a tag, or search by name.",
    alt: "The gallery on a phone, showing only the beats tagged trap" },
  { id: "player", phone: true, hang: true, width: 780, height: 1400, title: "Listen anywhere.",
    text: "What you add on the computer plays on your phone.",
    alt: "The player on a phone" },
  { id: "link", phone: true, width: 780, height: 1267, title: "Send a link. They press play.",
    text: "One beat or a whole pack. They don’t need an account.",
    alt: "A shared pack of five beats, as the person who gets the link sees it" },
  { id: "profile", width: 1080, height: 1200, title: "Your own page.",
    text: "beatgaler.com/you, with only the beats you make public.",
    alt: "A producer’s public page with their beats" },
  { id: "store", wide: true, width: 1280, height: 1387, title: "Sell your beats.",
    text: "Buyers pay you directly. We take 0%.",
    alt: "The licenses of a beat with their prices, from Basic to Exclusive" },
];

function TryButton({ from, size = 48, hidden = false }: { from: "hero" | "header" | "end"; size?: 36 | 48; hidden?: boolean }) {
  return <a className="bg-btn" data-variant="primary" data-size={size} href="/create" tabIndex={hidden ? -1 : undefined} aria-hidden={hidden || undefined}
    onClick={(event) => { track("create_gallery_clicked", { from }); openInApp(event); }}>Try it free</a>;
}

const PUBLIC = { "data-public-page-ready": "true" };
// React 18 does not know the `inert` prop: the attribute is written as text.
const BEHIND = { inert: "", "aria-hidden": true };
// Nor `fetchPriority`: the app’s screen comes before the covers around it.
const FIRST = { fetchpriority: "high" };

const Brand = () => <a className="lab-brand-link" href="/" aria-label="BeatGaler home">beat galer<BetaTag /></a>;

/** `behind`: only the ring of covers, always dark as the object is, as the still backdrop of the entry object; it is not a visit to the Landing and nothing in it can be reached. */
export default function LandingPage({ behind = false }: { behind?: boolean }) {
  return behind
    ? <div className="bg-root bg-dark bg-design lab-landing-page" {...BEHIND}><header className="lab-landing-header"><Brand /></header><Orbit stopped={false} /></div>
    : <Landing />;
}

function Landing() {
  const shot = useShot();
  const [stopped, setStopped] = useState(false);
  // The header offers the button only once the first one is out of sight.
  const [past, setPast] = useState(false);
  const cta = useRef<HTMLDivElement>(null);
  useEffect(() => { track("landing_viewed", campaignProps(window.location.search, document.referrer)); }, []);
  useEffect(() => {
    if (!cta.current || typeof IntersectionObserver !== "function") return;
    const sight = new IntersectionObserver(([entry]) => setPast(!entry.isIntersecting && entry.boundingClientRect.top < 0));
    sight.observe(cta.current);
    return () => sight.disconnect();
  }, []);

  return <div className="bg-root bg-design lab-landing-page" {...PUBLIC}>
    <header className="lab-landing-header" data-past={past || undefined}>
      <Brand />
      <nav aria-label="Account">
        <a className="bg-btn" data-variant="bare" data-size="36" href="/gallery" onClick={(event) => { track("login_clicked", { from: "header" }); openInApp(event); }}>Log in</a>
        <TryButton from="header" size={36} hidden={!past} />
      </nav>
    </header>
    <main>
      <section className="lab-landing-hero" aria-labelledby="lab-hero-title">
        <div className="lab-landing-center">
          <h1 id="lab-hero-title">All your beats, in one place.</h1>
          <p><span>Store, find, play and share them.</span> <span>Made for producers.</span></p>
          <div ref={cta} className="lab-landing-cta"><TryButton from="hero" /><small>No account needed</small></div>
        </div>
        <div className="lab-landing-stage">
          <Orbit stopped={stopped} />
          <picture>
            <source media={`(max-width: ${SCREENS.landing}px)`} srcSet={shot("gallery-phone")} width={780} height={1688} />
            <img className="lab-landing-device" src={shot("gallery")} width={1840} height={1185} alt="A producer’s gallery in BeatGaler, with a beat playing" {...FIRST} />
          </picture>
          <button className="lab-orbit-pause" type="button" aria-label={stopped ? "Resume motion" : "Pause motion"} onClick={() => setStopped(value => !value)}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d={stopped ? "M8 5v14l11-7z" : "M7 5h3.5v14H7zM13.5 5H17v14h-3.5z"} /></svg>
          </button>
        </div>
      </section>

      <div className="lab-features">
        {FEATURES.map(({ id, title, text, alt, width, height, wide, phone, hang }) => (
          <section key={id} className="lab-feature" data-wide={wide || undefined} data-phone={phone || undefined} data-hang={hang || undefined}>
            <div><h2>{title}</h2><p>{text}</p></div>
            <img src={shot(id)} width={width} height={height} alt={alt} loading="lazy" decoding="async" />
          </section>
        ))}
      </div>

      <section className="lab-landing-end" aria-labelledby="lab-end-title">
        <h2 id="lab-end-title">Start with one beat.</h2>
        <TryButton from="end" />
        <PlanLines />
      </section>

      <section id="about" className="lab-landing-about" aria-label="About BeatGaler">
        <p>BeatGaler is a cloud-based gallery for music producers to store, organize, play and share their beats.</p>
        <section><h3>Publish to YouTube.</h3><p>We are developing optional YouTube publishing so producers can authorize access to their channel and publish beats as videos.</p><p>The YouTube publishing feature is not yet publicly available. It will require your permission. Read our <a href="/privacy">Privacy Policy</a> for how Google and YouTube data is used.</p></section>
      </section>
    </main>
    <SiteFooter/>
  </div>;
}
