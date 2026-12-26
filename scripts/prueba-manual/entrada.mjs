// Pasos de la entrada (el objeto de cristal sobre la Landing) para las sondas de la prueba manual:
// «Continue with email» → correo → continuar → el resto del formulario. Un solo sitio que conoce ese recorrido.
export const ENTRY = '.bg-auth-shell:not([aria-busy="true"]) .bg-auth-form';
const SUBMIT = `${ENTRY} button[type="submit"]`;

async function appear(browser, selector, what, timeout = 60_000) {
  const el = browser.$(selector);
  await el.waitForExist({ timeout, timeoutMsg: `no apareció: ${what}` });
  return el;
}

/** Abre el paso del correo si la entrada todavía está en su primer paso (X o correo). */
async function emailStep(browser, field) {
  await appear(browser, ENTRY, 'la entrada', 90_000);
  if (await browser.$(field).isExisting()) return;
  await browser.execute(() => { [...document.querySelectorAll('.bg-auth-form button')].find((button) => (button.textContent || '').trim() === 'Continue with email')?.click(); });
  await appear(browser, field, 'el campo del correo');
}

/** Deja a la vista el campo del correo del inicio de sesión (para capturas). */
export const showLoginEmail = (browser) => emailStep(browser, '#auth-login-identifier');

/** Inicia sesión con correo y contraseña desde /gallery o /login. */
export async function logIn(browser, email, password) {
  await emailStep(browser, '#auth-login-identifier');
  await browser.$('#auth-login-identifier').setValue(email);
  await browser.$(SUBMIT).click();
  await (await appear(browser, '#auth-login-password', 'el campo de la contraseña')).setValue(password);
  await browser.$(SUBMIT).click();
}

/** Rellena el alta desde /signup y la envía; queda en el paso del código del correo. */
export async function register(browser, { email, password }) {
  await emailStep(browser, '#auth-register-email');
  await browser.$('#auth-register-email').setValue(email);
  await browser.$(SUBMIT).click();
  await browser.$('#auth-register-name').setValue('prueba');
  await (await appear(browser, '#auth-register-password', 'la contraseña del alta')).setValue(password);
  await browser.$(SUBMIT).click();
  await appear(browser, '#auth-signup-code', 'el paso del código', 30_000);
}

/** Escribe el código de seis cifras y termina el alta. */
export async function confirmSignupCode(browser, code) {
  await browser.$('#auth-signup-code').setValue(code);
  await browser.$(SUBMIT).click();
}
