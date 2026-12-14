// Downscales/compresses a picked image file client-side (raw phone-camera
// photos can be several MB) so the resulting base64 payload stays small
// enough to store and send comfortably, regardless of the source image's
// original resolution.
export function compressImageFile(file, maxDim = 900, quality = 0.7) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read the selected file"));
    reader.onload = () => {
      img.onerror = () => reject(new Error("Could not read the selected image"));
      img.onload = () => {
        const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL("image/jpeg", quality));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

// Reads any file (PDF, doc, etc.) as a base64 data URL as-is — no compression
// possible for non-image types, so a client-side size cap stands in for it.
export function readFileAsDataUrl(file, maxBytes = 5_000_000) {
  return new Promise((resolve, reject) => {
    if (file.size > maxBytes) {
      reject(new Error(`File is too large (max ${Math.round(maxBytes / 1_000_000)}MB)`));
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read the selected file"));
    reader.onload = () => resolve(reader.result);
    reader.readAsDataURL(file);
  });
}

// For documents photographed on a phone — a DTR, a form — where the text has
// to stay readable but the file should be as small as it can be. Starts at
// a long side of 1600px (enough for handwriting and small print on an A4/
// legal sheet) and steps the quality, then the size, down until the page
// fits the target. Turned to greyscale on the way: a time sheet carries no
// colour worth keeping, and dropping it lets the JPEG spend its bytes on
// the writing. Returns { dataUrl, bytes, width, height }.
export function compressDocumentImage(file, { targetBytes = 300_000, maxDim = 1600 } = {}) {
  return new Promise((resolve, reject) => {
    if (!/^image\//.test(file.type || "")) {
      reject(new Error("Choose a photo or picture of the DTR"));
      return;
    }
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Could not read that picture — try taking the photo again"));
    };
    img.onload = () => {
      URL.revokeObjectURL(url);
      const sizeOf = (dataUrl) => Math.round(((dataUrl.length - dataUrl.indexOf(",") - 1) * 3) / 4);
      const render = (dim) => {
        const scale = Math.min(1, dim / Math.max(img.naturalWidth, img.naturalHeight));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = "#fff"; // a transparent PNG would otherwise turn black
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.filter = "grayscale(1)";
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        return canvas;
      };
      let best = null;
      for (const dim of [maxDim, 1400, 1200, 1000]) {
        const canvas = render(dim);
        for (const q of [0.72, 0.62, 0.52, 0.45]) {
          const dataUrl = canvas.toDataURL("image/jpeg", q);
          const bytes = sizeOf(dataUrl);
          best = { dataUrl, bytes, width: canvas.width, height: canvas.height };
          if (bytes <= targetBytes) {
            resolve(best);
            return;
          }
        }
      }
      resolve(best); // the smallest it got; the server still checks the ceiling
    };
    img.src = url;
  });
}
