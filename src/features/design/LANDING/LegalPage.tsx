import "../shared/tokens.css";
import "../../../design-system/tokens.css";
import "./landing.css";
import {SiteFooter} from "./SiteFooter";

function Privacy() {
  return <>
    <p>This Privacy Policy explains how BeatGaler collects, uses, stores and protects information when you use its web application and associated cloud services.</p>
    <h2>1. Who we are</h2><p>BeatGaler helps music producers store, organize, play and share their beats. The service operates from Mexico. Contact: <a href="mailto:support@beatgaler.com">support@beatgaler.com</a>.</p>
    <h2>2. Information we collect</h2>
    <h3>Account and third-party sign-in</h3><p>Account information may include your username, email and password hash. If you sign in with X, we may receive an authorized account identifier, name and username. We do not receive your X password.</p>
    <h3>Content and cloud services</h3><p>We process uploaded audio, artwork, titles and other beat metadata to store and sync your collection and share content you choose to make public.</p>
    <h3>Technical information</h3><p>Technical information may include IP address, device information and diagnostic logs.</p>
    <h3>Payments</h3><p>Subscriptions are sold through <a href="https://polar.sh">Polar</a>, which acts as the merchant of record: Polar is the seller, collects any applicable taxes and handles your card details with its payment partners. The checkout may open inside BeatGaler, but your card details go directly to Polar. BeatGaler receives the status of your order and subscription, and never sees or stores your card number.</p>
    <h3>Product analytics and error reports</h3><p>We use <a href="https://posthog.com">PostHog</a>, hosted in the European Union, to understand how BeatGaler is used and to find errors. It records events such as a page visit, a sign-up step, a beat being added, the plans screen being opened, a confirmed purchase and an application error. It works without cookies and stores nothing on your device. After you sign in, events are linked to your BeatGaler account identifier. Events never include your audio, beat names, file names, email address or password. As with any web request, each event reaches PostHog with technical data such as your IP address and browser type, from which an approximate location (country and city) may be derived.</p>
    <h2>3. How we use information</h2><p>To operate accounts, authenticate users, store and organize beats, enable sharing and optional integrations, manage subscriptions, maintain security and comply with legal obligations. We do not sell personal information.</p>
    <h2>4. Google and YouTube user data</h2>
    <h3>Data access and use</h3><p>When you connect YouTube, BeatGaler requests a temporary access token and reads the selected channel ID, name and thumbnail URL to identify the publishing destination. When you choose to upload, it sends your generated video, title, description, tags, category, visibility and any selected publication time to YouTube. YouTube returns a video ID used to display a link. These permissions support channel identification and the uploads you initiate, not browsing unrelated YouTube content.</p>
    <h3>Sharing and protection</h3><p>The web publisher sends authorized API requests directly from your browser to Google over HTTPS. The access token and returned video links are kept in browser memory during the publisher session. Your browser remembers the connected channel's name and picture on this device, so you can reconnect it with one click. Google processes the authorization and uploads. The web publisher does not send its YouTube access token or channel information to BeatGaler's servers for storage. Access is limited to the authorized channel and user-initiated uploads; it does not collect viewing history or generate aggregate audience analytics. BeatGaler does not sell Google user data or use it for advertising, credit decisions, or AI model training.</p>
    <h3>Retention and deletion</h3><p>The web publisher clears temporary YouTube session data when you close it, when the session expires, or when you disconnect. Disconnect also forgets the remembered channel and requests revocation from Google. If revocation fails, you can revoke access in Google account settings. You may also revoke the integration through Google directly. To request access to or deletion of associated data, contact <a href="mailto:support@beatgaler.com">support@beatgaler.com</a>. Disconnecting or deleting local data does not delete a video from YouTube; manage uploaded videos in YouTube Studio.</p>
    <p>Google and YouTube access is subject to your authorization. BeatGaler's use and transfer to any other app of information received from Google APIs will adhere to the <a href="https://developers.google.com/terms/api-services-user-data-policy">Google API Services User Data Policy</a>, including the Limited Use requirements.</p>
    <p>See the <a href="https://policies.google.com/privacy">Google Privacy Policy</a>. You can revoke access through <a href="https://security.google.com/settings/security/permissions">Google account permissions</a> and request deletion of associated data by contacting us.</p>
    <h2>5. Sharing and storage</h2><p>Information may be processed by service providers to operate hosting, authentication, storage, payments (Polar) and analytics (PostHog), or disclosed when required by law. User content made public or sent to YouTube at your direction is shared according to that action. We apply reasonable security measures; no system is completely secure.</p>
    <h2>6. Your rights and deletion</h2><p>You may request access, correction, deletion or objection to processing as permitted by applicable law. Contact <a href="mailto:support@beatgaler.com">support@beatgaler.com</a> to exercise these rights.</p><p>You can delete your account in Settings, under Account. It takes effect right away: your sign-in is removed, your beats, folders, links, profile and friendships are gone from the Service, and a paid subscription is canceled. We keep your email address and username so the account cannot be opened again, the payment records we need for accounting, and your stored files and their details, which are no longer reachable through the Service. Copies that other people saved stay with them. To ask us to erase what we keep, write to <a href="mailto:support@beatgaler.com">support@beatgaler.com</a>.</p>
    <h2>7. Children</h2><p>BeatGaler is not directed at children under 13 or the applicable minimum age. We do not knowingly collect personal information from children without required authorization.</p>
    <h2>8. International transfers</h2><p>Service providers may process data outside your country of residence.</p>
    <h2>9. Changes</h2><p>We will post updates to this policy here with a revised date.</p>
    <h2>10. Contact</h2><p><a href="mailto:support@beatgaler.com">support@beatgaler.com</a></p>
  </>;
}
function Terms(){
  return <>
    <p>These Terms govern use of the BeatGaler web application and associated cloud services. By using the Service, you agree to these Terms.</p>
    <h2>1. Description of the Service</h2><p>BeatGaler provides tools for storing, organizing, playing and sharing music beats, account sign-in, free and paid plans and optional third-party integrations.</p>
    <h2>2. Eligibility and accounts</h2><p>You must meet the applicable minimum age (at least 13), provide accurate account information and protect your account credentials. We may suspend accounts for violations of these Terms.</p>
    <h2>3. Free and paid plans</h2><p>Plan pricing and features are presented before purchase. Payments are processed by <a href="https://polar.sh">Polar</a>, which acts as the merchant of record and is the seller shown on your receipt. Subscriptions may renew automatically as disclosed at checkout unless canceled. Price changes are subject to applicable notice requirements. Plans described as unlimited are subject to reasonable-use limits that prevent abuse of the Service.</p>
    <h2>4. User content</h2><p>You retain your rights to the music and other content you upload. You grant us a limited, non-exclusive license to store, process and transmit it solely to provide the Service, including sharing at your direction. You must have the necessary rights to upload and publish your content.</p>
    <h2>5. Prohibited conduct</h2><p>Do not infringe intellectual property rights, use the Service unlawfully, interfere with security, impersonate others, use unauthorized automation or redistribute the Service without permission.</p>
    <h2>6. Third-party integrations</h2><p>X may be used for sign-in. BeatGaler offers optional video publishing using YouTube API Services. By using BeatGaler's YouTube integration, you agree to be bound by the <a href="https://www.youtube.com/t/terms">YouTube Terms of Service</a>. Third-party services have their own terms and privacy policies.</p>
    <h2>7. Intellectual property</h2><p>The BeatGaler software, brand and design are protected by applicable intellectual property laws. These Terms do not transfer ownership of those elements.</p>
    <h2>8. Beta and availability</h2><p>Beta features may change or experience interruptions. Keep backups of important files. The Service is provided as available, subject to applicable law.</p>
    <h2>9. Limitation of liability</h2><p>Liability is limited to the extent permitted by applicable law. Nothing in these Terms limits rights that cannot legally be waived.</p>
    <h2>10. Termination</h2><p>You may stop using the Service and delete your account in Settings at any time. Deleting it cancels a paid subscription right away, without a refund for the time left, except where the law requires one. We may suspend or terminate access for violations, abuse or legal requirements.</p>
    <h2>11. Changes</h2><p>Updated Terms will be posted here with a revised date.</p>
    <h2>12. Governing law</h2><p>The laws of Mexico apply, subject to mandatory applicable protections and jurisdiction rules.</p>
    <h2>13. Contact</h2><p><a href="mailto:support@beatgaler.com">support@beatgaler.com</a></p>
  </>;
}
export default function LegalPage({kind}:{kind:"privacy"|"terms"}){
  return <div className="bg-design lab-legal-page" data-public-page-ready="true">
    <header className="lab-landing-header"><div className="lab-legal-brand"><a href="/">beat galer</a></div></header>
    <main className="lab-legal-content">
      <p className="lab-legal-eyebrow">BeatGaler</p>
      <h1>{kind==="privacy"?"Privacy Policy":"Terms of Service"}</h1>
      <p className="lab-legal-updated">Last updated: December 24, 2026</p>
      {kind==="privacy"?<Privacy/>:<Terms/>}
    </main>
    <SiteFooter/>
  </div>;
}
