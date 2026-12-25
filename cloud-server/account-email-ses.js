'use strict';

const { requiredEnv } = require('./runtime-env');
const { sha256Bytes: sha256 } = require('./auth-helpers');
const crypto = require('node:crypto');
const https = require('node:https');

const SES_SERVICE = 'ses';
const SES_API_PATH = '/v2/email/outbound-emails';
const EMAIL_TEMPLATES = Object.freeze({
  email_verification: Object.freeze({
    name: 'VERIFY_EMAIL',
    heading: 'Confirm your email address',
    subject: 'Your BeatGaler verification code',
    intro: 'Use this verification code to continue:',
    requiresToken: true,
  }),
  password_reset: Object.freeze({
    name: 'RESET_PASSWORD',
    heading: 'Reset your password',
    subject: 'Reset your BeatGaler password',
    intro: 'Enter this 6-digit code in BeatGaler, together with this email address, to reset your password. It works once and expires in 15 minutes:',
    requiresToken: true,
  }),
  email_change_confirmation: Object.freeze({
    name: 'CONFIRM_EMAIL_CHANGE',
    heading: 'Confirm your new email',
    subject: 'Confirm your new BeatGaler email',
    intro: 'Enter this 6-digit code in BeatGaler Settings to confirm your new sign-in email. It works once and expires in 15 minutes:',
    requiresToken: true,
  }),
  email_changed_notice: Object.freeze({
    name: 'EMAIL_CHANGED_NOTICE',
    heading: 'Your email was changed',
    subject: 'Your BeatGaler email was changed',
    intro: 'The sign-in email on your BeatGaler account was changed. If you did not make this change, secure your account and contact support.',
    requiresToken: false,
  }),
  // Lo pide la propia persona desde el teléfono (/auth/email/app-link): el único correo de cuenta con enlace, el de la portada.
  app_link: Object.freeze({
    name: 'APP_LINK',
    heading: 'Open BeatGaler on your computer',
    subject: 'Open BeatGaler on your computer',
    intro: 'Log in there and add your whole beats folder at once. You’ll hear them all on your phone.',
    requiresToken: false,
    link: 'https://beatgaler.com/gallery',
    note: 'You asked for this email from your phone.',
  }),
  // Ola 7 · el enlace personal de una compra (store/delivery.js): el «token» es la URL del pedido.
  store_purchase: Object.freeze({
    name: 'STORE_PURCHASE',
    heading: 'Your purchase is ready',
    subject: 'Your BeatGaler purchase',
    intro: 'Thanks for your purchase. Open your personal link to download your files and your license. Keep it private: anyone with the link can download them.',
    requiresToken: true,
    linkLabel: 'Open your purchase', // el «token» es una URL: se pinta como enlace, no como código
  }),
  // Ola 4 · avisos de denuncias (moderation-mail.js). Sin datos de la otra parte: el contacto es solo a través de BeatGaler.
  ...moderationTemplates({
    moderation_report_received: ['REPORT_RECEIVED', 'We received your report', "Thanks. We'll review it and let you know what we decide."],
    moderation_report_decided: ['REPORT_DECIDED', 'Your report was reviewed', 'We reviewed your report and made a decision. Thank you for helping keep BeatGaler safe.'],
    moderation_owner_decision: ['OWNER_DECISION', 'Some of your content was hidden', 'After a report, some of your content is hidden from others. Only you can see and play it. You can see why and appeal within 30 days in BeatGaler.'],
    moderation_appeal_received: ['APPEAL_RECEIVED', 'We received your appeal', "We'll review it and let you know what we decide."],
    moderation_appeal_decided: ['APPEAL_DECIDED', 'Your appeal was reviewed', 'We reviewed your appeal. Open BeatGaler to see the result.'],
    moderation_alert: ['MODERATION_ALERT', 'New item to review', 'There is a new report or appeal waiting for review in the moderation tool.'],
  }),
  // Vigilancia de lo atascado (stuck-watch.js): solo para el propietario. El «token» son las líneas ya escritas, sin datos de nadie.
  operations_alert: Object.freeze({
    name: 'OPERATIONS_ALERT',
    heading: 'BeatGaler status changed',
    subject: 'BeatGaler: status changed',
    intro: 'Something got stuck or was solved. The operator command “stuck” shows the details.',
    requiresToken: false,
    detail: true,
  }),
});

function moderationTemplates(entries) {
  return Object.fromEntries(Object.entries(entries).map(([kind, [name, heading, intro]]) => [kind, Object.freeze({
    name, heading, subject: `BeatGaler: ${heading.toLowerCase()}`, intro, requiresToken: false, note: 'You do not need to reply to this email.',
  })]));
}

function hmac(key, value, encoding) {
  return crypto.createHmac('sha256', key).update(value).digest(encoding);
}

function amzDate(value) {
  return value.toISOString().replace(/[:-]|\.\d{3}/g, '');
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Diseño único de los correos de cuenta: centrado y sin botones. Con enlace, solo el que la persona pidió y el de su compra (`link`: { href, label }).
function layoutHtml({ heading, intro, token = '', link = null, notes }) {
  const noteHtml = notes.map((note, index) => `<p style="margin:0 0 ${index === notes.length - 1 ? 38 : 22}px;font-size:${index === 0 ? 15 : 14}px;line-height:23px;color:#6b7280;">${escapeHtml(note)}</p>`).join('');
  const tokenHtml = token ? `<div style="margin:0 0 30px;font-size:42px;line-height:50px;font-weight:700;letter-spacing:6px;color:#111111;white-space:nowrap;">${token}</div>` : '';
  const linkHtml = link ? `<p style="margin:0 0 30px;font-size:18px;line-height:26px;font-weight:700;"><a href="${escapeHtml(link.href)}" style="color:#111111;">${escapeHtml(link.label)}</a></p>` : '';
  return `<!doctype html>
<html>
<body style="margin:0;padding:0;background-color:#ffffff;color:#111111;font-family:Arial,Helvetica,sans-serif;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="width:100%;background-color:#ffffff;">
    <tr>
      <td align="center" style="padding:48px 20px;text-align:center;">
        <table role="presentation" width="460" cellspacing="0" cellpadding="0" border="0" align="center" style="width:100%;max-width:460px;margin:0 auto;">
          <tr>
            <td align="center" style="padding:0;text-align:center;">
              <div style="margin:0 0 42px;font-size:20px;line-height:28px;font-weight:700;color:#111111;">BeatGaler</div>
              <h1 style="margin:0 0 24px;font-size:30px;line-height:38px;font-weight:700;color:#111111;">${escapeHtml(heading)}</h1>
              <p style="margin:0 0 22px;font-size:16px;line-height:24px;color:#5f6368;">${escapeHtml(intro)}</p>
              ${tokenHtml}${linkHtml}
              ${noteHtml}
              <p style="margin:0;font-size:15px;line-height:23px;color:#6b7280;">Thanks,<br>BeatGaler</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function renderVerificationEmail(template, rawToken) {
  const safeToken = escapeHtml(rawToken);
  return {
    template_name: template.name,
    subject: template.subject,
    text: [
      'BeatGaler',
      '',
      'Confirm your email address',
      '',
      template.intro,
      '',
      rawToken,
      '',
      'This code expires in 10 minutes.',
      '',
      'If you didn’t request this, you can ignore this email.',
      '',
      'Thanks,',
      'BeatGaler',
    ].join('\n'),
    html: layoutHtml({ heading: 'Confirm your email address', intro: template.intro, token: safeToken,
      notes: ['This code expires in 10 minutes.', 'If you didn’t request this, you can ignore this email.'] }),
  };
}

function renderAccountEmail(kind, token, expiresAt) {
  const template = EMAIL_TEMPLATES[String(kind || '')];
  if (!template) {
    const error = new Error('Unsupported account email template.');
    error.code = 'SES_TEMPLATE_UNSUPPORTED';
    throw error;
  }
  const rawToken = String(token || '');
  const expiry = String(expiresAt || '');
  if (template.requiresToken && !rawToken) {
    const error = new Error('Account email token is required.');
    error.code = 'SES_TEMPLATE_INPUT_INVALID';
    throw error;
  }
  if (!template.requiresToken) {
    const notes = template.detail ? rawToken.split('\n') : [template.note || 'If you made this change, no action is required.'];
    return {
      template_name: template.name,
      subject: template.subject,
      text: [template.intro, template.link, ...notes].filter(Boolean).join('\n\n'),
      html: layoutHtml({ heading: template.heading, intro: template.intro, link: template.link && { href: template.link, label: template.link.replace(/^https:\/\//, '') }, notes }),
    };
  }
  if (kind === 'email_verification') return renderVerificationEmail(template, rawToken);
  if (template.linkLabel) {
    return { template_name: template.name, subject: template.subject, text: `${template.intro}\n\n${rawToken}`,
      html: layoutHtml({ heading: template.heading, intro: template.intro, link: { href: rawToken, label: template.linkLabel }, notes: [] }) };
  }
  const safeToken = escapeHtml(rawToken);
  return {
    template_name: template.name,
    subject: template.subject,
    text: `${template.intro}\n\n${rawToken}\n\n${expiry ? `Expires: ${expiry}\n\n` : ''}If you did not request this, you can ignore this email.`,
    html: layoutHtml({ heading: template.heading, intro: template.intro, token: safeToken,
      notes: [...(expiry ? [`Expires: ${expiry}`] : []), 'If you did not request this, you can ignore this email.'] }),
  };
}

function resolveSesConfig(env = requiredEnv()) {
  const region = String(env.BEATGALER_SES_REGION || env.AWS_REGION || env.AWS_DEFAULT_REGION || '').trim();
  const fromEmail = String(env.BEATGALER_SES_FROM_EMAIL || '').trim();
  return { region, fromEmail };
}

function defaultAwsCredentialsProvider(region) {
  let client = null;
  return async () => {
    if (!client) {
      const { SecretsManagerClient } = require('@aws-sdk/client-secrets-manager');
      client = new SecretsManagerClient({ region });
    }
    const source = client.config.credentials;
    return typeof source === 'function' ? source() : source;
  };
}

function signedSesRequest({ region, fromEmail, to, content, credentials, now = new Date() }) {
  const accessKeyId = String(credentials?.accessKeyId || '');
  const secretAccessKey = String(credentials?.secretAccessKey || '');
  const sessionToken = String(credentials?.sessionToken || '');
  if (!accessKeyId || !secretAccessKey) {
    const error = new Error('AWS credentials are unavailable for SES.');
    error.code = 'SES_AWS_CREDENTIALS_REQUIRED';
    throw error;
  }

  const body = JSON.stringify({
    FromEmailAddress: fromEmail,
    Destination: { ToAddresses: [to] },
    Content: {
      Simple: {
        Subject: { Data: content.subject, Charset: 'UTF-8' },
        Body: {
          Text: { Data: content.text, Charset: 'UTF-8' },
          Html: { Data: content.html, Charset: 'UTF-8' },
        },
      },
    },
    EmailTags: [{ Name: 'beatgaler_template', Value: content.template_name }],
  });
  const hostname = `email.${region}.amazonaws.com`;
  const dateTime = amzDate(now);
  const dateStamp = dateTime.slice(0, 8);
  const payloadHash = sha256(body);
  const headers = {
    'content-type': 'application/json',
    host: hostname,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': dateTime,
  };
  if (sessionToken) headers['x-amz-security-token'] = sessionToken;

  const signedHeaderNames = Object.keys(headers).sort();
  const canonicalHeaders = signedHeaderNames.map(name => `${name}:${String(headers[name]).trim()}\n`).join('');
  const signedHeaders = signedHeaderNames.join(';');
  const canonicalRequest = [
    'POST',
    SES_API_PATH,
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');
  const scope = `${dateStamp}/${region}/${SES_SERVICE}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    dateTime,
    scope,
    sha256(canonicalRequest),
  ].join('\n');
  const dateKey = hmac(Buffer.from(`AWS4${secretAccessKey}`, 'utf8'), dateStamp);
  const regionKey = hmac(dateKey, region);
  const serviceKey = hmac(regionKey, SES_SERVICE);
  const signingKey = hmac(serviceKey, 'aws4_request');
  const signature = hmac(signingKey, stringToSign, 'hex');
  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const requestHeaders = {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    Host: hostname,
    'X-Amz-Content-Sha256': payloadHash,
    'X-Amz-Date': dateTime,
    Authorization: authorization,
  };
  if (sessionToken) requestHeaders['X-Amz-Security-Token'] = sessionToken;
  return {
    hostname,
    path: SES_API_PATH,
    method: 'POST',
    headers: requestHeaders,
    body,
    template_name: content.template_name,
  };
}

function sendHttps(requestImpl, input) {
  return new Promise((resolve, reject) => {
    const request = requestImpl({
      hostname: input.hostname,
      path: input.path,
      method: input.method,
      headers: input.headers,
      timeout: 10000,
    }, response => {
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size <= 256 * 1024) chunks.push(chunk);
      });
      response.on('end', () => {
        const status = Number(response.statusCode || 0);
        if (status >= 200 && status < 300) return resolve({ ok: true, status });
        const error = new Error(`Amazon SES rejected the account email request (${status || 'unknown'}).`);
        error.code = 'SES_SEND_FAILED';
        error.statusCode = status || 503;
        reject(error);
      });
    });
    request.on('timeout', () => request.destroy(Object.assign(new Error('Amazon SES request timed out.'), { code: 'SES_TIMEOUT' })));
    request.on('error', reject);
    request.write(input.body);
    request.end();
  });
}

function createSesEmailNotifier({
  env = requiredEnv(),
  credentialsProvider = null,
  requestImpl = https.request,
  now = () => new Date(),
} = {}) {
  const { region, fromEmail } = resolveSesConfig(env);
  if (!region || !fromEmail) {
    if (String(env.NODE_ENV || '') === 'production') {
      const error = new Error('Production account email requires BEATGALER_SES_REGION and BEATGALER_SES_FROM_EMAIL.');
      error.code = 'SES_CONFIG_REQUIRED';
      throw error;
    }
    return null;
  }
  const loadCredentials = credentialsProvider || defaultAwsCredentialsProvider(region);
  return async ({ kind, to, token, expires_at: expiresAt }) => {
    const target = String(to || '').trim();
    if (!target) {
      const error = new Error('SES account email destination is required.');
      error.code = 'SES_DESTINATION_REQUIRED';
      throw error;
    }
    const content = renderAccountEmail(kind, token, expiresAt);
    const credentials = await loadCredentials();
    const signed = signedSesRequest({
      region,
      fromEmail,
      to: target,
      content,
      credentials,
      now: now(),
    });
    await sendHttps(requestImpl, signed);
    return { delivered: true, provider: 'amazon_ses', template: content.template_name };
  };
}

module.exports = {
  EMAIL_TEMPLATES,
  renderAccountEmail,
  resolveSesConfig,
  signedSesRequest,
  createSesEmailNotifier,
};
