/** Guarda un Blob con el navegador (enlace de descarga temporal). Lo usan la Gallery y la página de un enlace compartido. */
export function saveBlobWithBrowser(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  saveUrlWithBrowser(url, filename, () => URL.revokeObjectURL(url));
}

/** Keep the URL alive until the browser has taken over the download. */
export function saveUrlWithBrowser(url: string, filename: string, release: () => void): void {
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.style.display = "none";
  document.body.appendChild(a);
  try {
    a.click();
  } finally {
    a.remove();
    window.setTimeout(release, 10_000);
  }
}
