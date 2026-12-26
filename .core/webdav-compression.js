const zlib = require("zlib");

const GZIP_OPTIONS = { level: 5, memLevel: 8, windowBits: 15 };
const MIN_BYTES = 1024;
const MAX_BUFFER_BYTES = 256 * 1024;
const MAX_PROPFIND_BUFFER_BYTES = 2 * 1024 * 1024;

function acceptsGzip(header = "") {
  const encodings = new Map();
  for (const element of header.toLowerCase().split(",")) {
    const [coding, ...params] = element.split(";").map((value) => value.trim());
    const quality = params.find((value) => /^q\s*=/.test(value));
    const weight = quality?.match(/^q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/)?.[1];
    encodings.set(coding, quality === undefined ? 1 : Number(weight ?? 0));
  }
  const quality = encodings.get("gzip") ?? encodings.get("*") ?? 0;
  return quality > 0 && quality <= 1;
}

function canCompressResponse(res) {
  const type = String(res.getHeader("Content-Type") || "").split(";")[0].trim();
  return !res.headersSent && res.statusCode >= 200 && res.statusCode < 300 &&
    ![204, 205, 206].includes(res.statusCode) &&
    !res.hasHeader("Content-Range") && !res.hasHeader("Content-Encoding") &&
    /^(?:text\/|application\/(?:[^/]+\+)?(?:xml|json)$)/i.test(type);
}

function enableWebDavCompression(req, res, getThreshold, recordTransfer, enabled) {
  if (!["GET", "PROPFIND"].includes(req.method) || req.headers.range !== undefined) return;

  const vary = res.getHeader("Vary");
  if (!String(vary || "").split(",").some((field) => /^(?:accept-encoding|\*)$/i.test(field.trim()))) {
    res.setHeader("Vary", vary ? `${vary}, Accept-Encoding` : "Accept-Encoding");
  }
  if (!enabled || !acceptsGzip(req.headers["accept-encoding"])) return;

  const { write, end } = res;
  let buffer;
  let bufferedBytes = 0;
  let compressing = false;

  function maxBufferBytes() {
    // webdav-server serializes the collection listing before writing its known length.
    return req.method === "PROPFIND" && res.statusCode === 207 ? MAX_PROPFIND_BUFFER_BYTES : MAX_BUFFER_BYTES;
  }

  function restore() {
    res.write = write;
    res.end = end;
    const pending = buffer?.subarray(0, bufferedBytes);
    buffer = undefined;
    return pending;
  }

  res.write = function (chunk, encoding, callback) {
    // Preserve native callbacks and backpressure for streamed responses.
    const expectedBytes = Number(res.getHeader("Content-Length"));
    if (!buffer && canCompressResponse(res) &&
        expectedBytes >= MIN_BYTES && expectedBytes <= maxBufferBytes() &&
        Number.isSafeInteger(expectedBytes)) {
      buffer = Buffer.alloc(expectedBytes);
    }
    if (buffer && !res.headersSent && typeof encoding !== "function" && callback === undefined) {
      const size = Buffer.byteLength(chunk, encoding);
      if (size <= buffer.length - bufferedBytes) {
        if (typeof chunk === "string") {
          bufferedBytes += buffer.write(chunk, bufferedBytes, size, encoding);
        } else {
          buffer.set(chunk, bufferedBytes);
          bufferedBytes += size;
        }
        return true;
      }
    }
    const pending = restore();
    const canContinue = !pending?.length || write.call(res, pending);
    return write.call(res, chunk, encoding, callback) && canContinue;
  };

  res.end = function (chunk, encoding, callback) {
    if (typeof chunk === "function") {
      callback = chunk;
      chunk = undefined;
    } else if (typeof encoding === "function") {
      callback = encoding;
      encoding = undefined;
    }
    // webdav-server ends streamed GETs both in its completion callback and via pipe().
    if (compressing) {
      if (callback) res.once("finish", callback);
      return res;
    }
    const finalBytes = chunk == null ? 0 : Buffer.byteLength(chunk, encoding);
    const size = bufferedBytes + finalBytes;
    if (size < MIN_BYTES || size > maxBufferBytes() || !canCompressResponse(res)) {
      const pending = restore();
      if (pending?.length) write.call(res, pending);
      return end.call(res, chunk, encoding, callback);
    }

    compressing = true;
    const pending = buffer?.subarray(0, bufferedBytes);
    const final = chunk == null ? null :
      typeof chunk === "string" ? Buffer.from(chunk, encoding) : chunk;
    const body = pending?.length && final?.length
      ? Buffer.concat([pending, final], size)
      : pending?.length ? pending : final;

    zlib.gzip(body, GZIP_OPTIONS, (error, compressed) => {
      restore();
      if (res.destroyed || res.writableEnded) return;
      if (error || compressed.length / size >= getThreshold() || res.headersSent) {
        return end.call(res, body, callback);
      }
      res.setHeader("Content-Encoding", "gzip");
      res.setHeader("Content-Length", compressed.length);
      end.call(res, compressed, callback);
      recordTransfer({ originalBytes: size, optimizedBytes: compressed.length });
    });
    return res;
  };
}

module.exports = { GZIP_OPTIONS, enableWebDavCompression };
