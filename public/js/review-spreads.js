// 既に読み込んだ2枚だけを調べる。本文を再取得したり、結合画像を保存したりしない。
(() => {
  "use strict";
  const rows = 256;
  const columns = 8;
  const samples = new WeakMap();
  let context;

  function readEdges(image) {
    if (samples.has(image)) return samples.get(image);
    if (!context) {
      const canvas = document.createElement("canvas");
      canvas.width = columns * 2;
      canvas.height = rows;
      context = canvas.getContext("2d", { willReadFrequently: true });
    }
    if (!context) return null;
    // 全画素を展開せず、縮小した左右の帯を合わせて16×256画素だけ読む。
    const { naturalWidth: w, naturalHeight: h } = image;
    const width = Math.max(columns, Math.round(h * columns / rows));
    context.fillStyle = "white";
    context.fillRect(0, 0, columns * 2, rows);
    context.drawImage(image, 0, 0, width, h, 0, 0, columns, rows);
    context.drawImage(image, w - width, 0, width, h, columns, 0, columns, rows);
    const pixels = context.getImageData(0, 0, columns * 2, rows).data;
    samples.set(image, pixels);
    return pixels;
  }

  function difference(a, i, b, j) {
    return (Math.abs(a[i] - b[j]) + Math.abs(a[i + 1] - b[j + 1]) +
      Math.abs(a[i + 2] - b[j + 2])) / 3;
  }

  // 左画像の右端と右画像の左端。白紙、単色、共通のヘッダーや枠線だけでは結合しない。
  function continuous(left, right) {
    const stride = columns * 2 * 4;
    let seam = 0;
    let interior = 0;
    let shifted = 0;
    let changes = 0;
    let aligned = 0;
    let bands = 0;
    let lastBand = -1;
    // 上下のノンブル・余白を除き、中央部の複数箇所で濃淡の変化が同時に起きるかを見る。
    for (let y = 16; y < rows - 16; y++) {
      const i = y * stride + stride - 4;
      const j = y * stride;
      const delta = difference(left, i, right, j);
      seam += delta;
      interior += (difference(left, i, left, i - 4) + difference(right, j, right, j + 4)) / 2;
      shifted += difference(left, i, right, j + 13 * stride);
      const a = difference(left, i, left, i - 5 * stride);
      const b = difference(right, j, right, j - 5 * stride);
      if (Math.max(a, b) < 22) continue;
      changes++;
      if (Math.min(a, b) < 14 || delta > Math.max(32, (a + b) * 0.32)) continue;
      aligned++;
      const band = Math.floor(y / 28);
      if (lastBand !== band) bands++;
      lastBand = band;
    }
    // 本当の継ぎ目なら縦にずらした比較よりよく一致し、境界の差も画像内部と同程度。
    const count = rows - 32;
    return aligned >= 10 && bands >= 3 && aligned >= changes * 0.56 &&
      seam < count * 18 && seam < interior * 1.8 + count * 5 && seam < shifted * 0.48;
  }

  function namedSide(name) {
    const match = /^(.+?)[._ -](left|right|l|r|左|右)\.[^.]+$/i.exec(name);
    return match && { stem: match[1], left: /^(left|l|左)$/i.test(match[2]) };
  }

  function detect(a, b, nameA, nameB) {
    const ratioA = a.naturalWidth / a.naturalHeight;
    const ratioB = b.naturalWidth / b.naturalHeight;
    if (!(ratioA > 0.38 && ratioA < 0.95 && ratioB > 0.38 && ratioB < 0.95) ||
        Math.abs(ratioA - ratioB) > 0.13 || Math.min(a.naturalHeight, b.naturalHeight) < 128) return "";
    const first = namedSide(nameA);
    const second = namedSide(nameB);
    if (first && second && first.stem === second.stem && first.left !== second.left) {
      return first.left ? "ltr" : "rtl";
    }
    try {
      const x = readEdges(a);
      const y = readEdges(b);
      if (!x || !y) return "";
      const forward = continuous(x, y);
      const backward = continuous(y, x);
      // 開き方の設定が変わっても、絵の左右は反転させない。両方一致したら判定を見送る。
      return forward === backward ? "" : forward ? "ltr" : "rtl";
    } catch (_) {
      // Canvasを読み取れない環境でも本文はそのまま表示する。
      context = null;
      return "";
    }
  }

  window.ReviewSpreads = { detect };
})();
