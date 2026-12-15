// Lectura de un Blob ya presente en el navegador. `Blob.arrayBuffer()` en navegadores modernos; FileReader como respaldo (jsdom y WebViews
// antiguas, que no tienen `arrayBuffer`).

function readWith<T>(start: (reader: FileReader) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("Could not read Blob data."));
    reader.onload = () => resolve(reader.result as T);
    start(reader);
  });
}

export function readBlobAsArrayBuffer(blob: Blob): Promise<ArrayBuffer> {
  return typeof blob.arrayBuffer === "function" ? blob.arrayBuffer() : readWith((reader) => reader.readAsArrayBuffer(blob));
}

/** data URL (`data:<tipo>;base64,…`) con los bytes del Blob. */
export function blobToDataUrl(blob: Blob): Promise<string> {
  return readWith((reader) => reader.readAsDataURL(blob));
}
