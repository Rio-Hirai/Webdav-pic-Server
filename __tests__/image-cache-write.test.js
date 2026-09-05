const fs = require("fs");
const os = require("os");
const path = require("path");
const stream = require("stream");
const vm = require("vm");
const sharp = require("sharp");
const { createRequire } = require("module");

function createResponse() {
  const chunks = [];
  const headers = new Map();
  let responseError = null;
  const response = new stream.Writable({
    write(chunk, encoding, callback) {
      chunks.push(Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(chunk, encoding));
      callback();
    },
  });
  response.statusCode = 200;
  response.headersSent = false;
  response.setHeader = (name, value) => {
    headers.set(String(name).toLowerCase(), value);
    return response;
  };
  response.getHeader = (name) => headers.get(String(name).toLowerCase());
  response.writeHead = (statusCode, responseHeaders = {}) => {
    response.statusCode = statusCode;
    for (const [name, value] of Object.entries(responseHeaders)) {
      response.setHeader(name, value);
    }
    response.headersSent = true;
    return response;
  };
  response.on("error", (error) => {
    responseError = error;
  });
  return {
    response,
    get body() {
      return Buffer.concat(chunks);
    },
    get error() {
      return responseError;
    },
  };
}

function waitForFinish(response, timeoutMs = 5000) {
  if (response.writableFinished) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      response.removeListener("finish", onFinish);
      reject(new Error("Timed out waiting for response finish"));
    }, timeoutMs);
    const onFinish = () => {
      clearTimeout(timer);
      resolve();
    };
    response.once("finish", onFinish);
  });
}

function loadImageWithWriteGate(writeGate) {
  const imagePath = path.resolve(__dirname, "..", ".core", "image.js");
  const realRequire = createRequire(imagePath);
  const realFs = realRequire("fs");
  const createdWriteStreams = [];
  const fsProxy = Object.create(realFs);
  fsProxy.createWriteStream = (...args) => {
    const writeStream = realFs.createWriteStream(...args);
    createdWriteStreams.push(writeStream);
    const originalWrite = writeStream._write.bind(writeStream);
    writeStream._write = (chunk, encoding, callback) => {
      if (writeGate.fail) {
        const error = new Error("No space left on device");
        error.code = "ENOSPC";
        return process.nextTick(() => callback(error));
      }
      if (writeGate.block) {
        writeGate.pending.push(() => originalWrite(chunk, encoding, callback));
        return;
      }
      return originalWrite(chunk, encoding, callback);
    };
    return writeStream;
  };

  const memorySets = [];
  const configMock = {
    logger: { info() {}, warn() {}, error() {} },
    getMagickCommand: () => "magick",
    getSharpPixelLimit: () => 50_000_000,
    getImageMode: () => 1,
    getMaxConcurrency: () => 1,
    getWebpEffort: () => 1,
    getWebpEffortFast: () => 0,
    getWebpPreset: () => "default",
    getWebpReductionEffort: () => 0,
    getImageConversionEnabled: () => true,
  };
  const helperMock = {
    sendOriginalImage() {
      throw new Error("ImageMagick fallback was not expected");
    },
    async spawnImageMagick() {
      throw new Error("ImageMagick fallback was not expected");
    },
    setupImageMagickErrorHandling() {},
    handlePrematureClose: () => false,
    buildResizeOptions: () => ({}),
    buildWebpOptions: () => ({}),
    pipeline: () => Promise.resolve(),
  };
  const statsMock = { recordImageTransfer() {} };
  const memoryCacheMock = {
    memoryCache: {
      set(...args) {
        memorySets.push(args);
      },
    },
  };
  const moduleRecord = { exports: {} };
  const customRequire = (request) => {
    if (request === "fs") return fsProxy;
    if (request === "./config") return configMock;
    if (request === "./stats") return statsMock;
    if (request === "./image-magick-helper") return helperMock;
    if (request === "./memory-cache") return memoryCacheMock;
    return realRequire(request);
  };

  const source = fs.readFileSync(imagePath, "utf8");
  vm.runInNewContext(
    source,
    {
      Buffer,
      URL,
      URLSearchParams,
      clearImmediate,
      clearInterval,
      clearTimeout,
      console,
      exports: moduleRecord.exports,
      __dirname: path.dirname(imagePath),
      module: moduleRecord,
      process,
      require: customRequire,
      setImmediate,
      setInterval,
      setTimeout,
    },
    { filename: imagePath }
  );

  return {
    image: moduleRecord.exports,
    memorySets,
    createdWriteStreams,
  };
}

describe("Sharp cache publication", () => {
  let fixtureRoot;
  let inputPath;
  let cacheDir;
  let image;
  let memorySets;
  let createdWriteStreams;
  let writeGate;

  beforeAll(() => {
    fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "image-cache-write-"));
    inputPath = path.join(fixtureRoot, "input.png");
    cacheDir = path.join(fixtureRoot, "cache");
    fs.mkdirSync(cacheDir);
    fs.writeFileSync(
      inputPath,
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64"
      )
    );

    writeGate = { block: false, fail: false, pending: [] };
    const loaded = loadImageWithWriteGate(writeGate);
    image = loaded.image;
    memorySets = loaded.memorySets;
    createdWriteStreams = loaded.createdWriteStreams;
  });

  afterAll(async () => {
    try {
      writeGate.block = false;
      for (const release of writeGate.pending.splice(0)) release();
      for (const writeStream of createdWriteStreams) writeStream.destroy();
    } finally {
      try {
        image.stopInFlightMonitoring();
      } finally {
        const resolvedFixture = path.resolve(fixtureRoot);
        const resolvedTemp = path.resolve(os.tmpdir());
        if (
          path.dirname(resolvedFixture) !== resolvedTemp ||
          !path.basename(resolvedFixture).startsWith("image-cache-write-")
        ) {
          throw new Error(`Refusing to remove unexpected fixture: ${resolvedFixture}`);
        }
        fs.rmSync(resolvedFixture, { recursive: true, force: true });
      }
    }
  });

  test("waits for the cache write before publication and promise completion", async () => {
    writeGate.block = true;
    memorySets.length = 0;
    const cachePath = path.join(cacheDir, "delayed.webp");
    const responseState = createResponse();
    let settled = false;
    const conversion = image
      .convertAndRespond({
        fullPath: inputPath,
        displayPath: "/input.png",
        cachePath,
        quality: 80,
        Photo_Size: null,
        res: responseState.response,
        originalSize: fs.statSync(inputPath).size,
        conversionCacheKey: "delayed-key",
      })
      .then(() => {
        settled = true;
      });

    await waitForFinish(responseState.response);
    await new Promise((resolve) => setImmediate(resolve));
    expect(responseState.error).toBeNull();
    expect(responseState.body.length).toBeGreaterThan(0);
    expect(fs.existsSync(cachePath)).toBe(false);
    expect(memorySets).toHaveLength(0);
    expect(settled).toBe(false);

    writeGate.block = false;
    for (const release of writeGate.pending.splice(0)) release();
    await conversion;

    expect(fs.existsSync(cachePath)).toBe(true);
    const diskBytes = fs.readFileSync(cachePath);
    expect(diskBytes.equals(responseState.body)).toBe(true);
    expect(memorySets).toHaveLength(1);
    expect(memorySets[0][2].equals(responseState.body)).toBe(true);
    expect((await sharp(responseState.body).metadata()).format).toBe("webp");
  });

  test("keeps the response intact and removes temporary files after a cache write failure", async () => {
    writeGate.fail = true;
    memorySets.length = 0;
    const cachePath = path.join(cacheDir, "failed.webp");
    const responseState = createResponse();
    await image.convertAndRespond({
      fullPath: inputPath,
      displayPath: "/input.png",
      cachePath,
      quality: 80,
      Photo_Size: null,
      res: responseState.response,
      originalSize: fs.statSync(inputPath).size,
      conversionCacheKey: "failed-key",
    });
    await waitForFinish(responseState.response);

    expect(responseState.error).toBeNull();
    expect(responseState.body.length).toBeGreaterThan(0);
    expect(fs.existsSync(cachePath)).toBe(false);
    expect(
      fs.readdirSync(cacheDir).filter((name) => name.includes(".tmp-"))
    ).toHaveLength(0);
    if (memorySets.length > 0) {
      expect(memorySets[0][2].equals(responseState.body)).toBe(true);
    }
    expect((await sharp(responseState.body).metadata()).format).toBe("webp");
  });
});
