const fs = require("fs");
const http = require("http");
const https = require("https");
const os = require("os");
const path = require("path");
const { PassThrough } = require("stream");
const vm = require("vm");
const zlib = require("zlib");
const { createRequire } = require("module");
const { setTimeout: delay } = require("node:timers/promises");
const sharp = require("sharp");

const { parseConfigObject, selectFileConfig, isEditableConfigPatch, sanitizeConfigForSave,
  getRestartConfig, getSettingsState, parseSettingsLanSubnet } =
  require("../.core/config");
const ADMIN_PASSWORD = "webdav-fixture-password";
const AUTHORIZATION = "Basic " + Buffer.from(`admin:${ADMIN_PASSWORD}`).toString("base64");

function loadWebDavWithLoopbackServer(rootPath, {
  configFile = path.join(rootPath, "config.json"),
  adminPassword,
  settings = {},
  sharpFactory,
  socketAddresses,
} = {}) {
  const webdavPath = path.resolve(__dirname, "..", ".core", "webdav.js");
  const realRequire = createRequire(webdavPath);
  let capturedServer;

  function loopbackTransport(transport) {
    return {
      createServer(...args) {
        const server = transport.createServer(...args);
        capturedServer = server;
        if (socketAddresses) {
          server.prependListener("request", ({ socket }) => {
            for (const [key, value] of Object.entries(socketAddresses)) {
              Object.defineProperty(socket, key, { configurable: true, value });
            }
          });
        }
        const originalListen = server.listen.bind(server);
        server.listen = (_options, callback) =>
          originalListen({ host: "127.0.0.1", port: 0 }, callback);
        return server;
      },
    };
  }

  const dynamicValues = {
    PHOTO_SIZE: 640,
    MAX_LIST: 1280,
    DEFAULT_QUALITY: 70,
    ...(fs.existsSync(configFile) ? JSON.parse(fs.readFileSync(configFile, "utf8")) : {}),
    ...settings,
  };
  const configMock = {
    logger: { info() {}, warn() {}, error() {} },
    getDynamicConfig(key, defaultValue) {
      return Object.prototype.hasOwnProperty.call(dynamicValues, key)
        ? dynamicValues[key]
        : defaultValue;
    },
    getCompressionEnabled: () => dynamicValues.COMPRESSION_ENABLED ?? true,
    getCompressionThreshold: () => dynamicValues.COMPRESSION_THRESHOLD ?? 0.9,
    getImageConversionEnabled: () => dynamicValues.IMAGE_CONVERSION_ENABLED ?? false,
    getCacheMinSize: () => dynamicValues.CACHE_MIN_SIZE ?? Number.MAX_SAFE_INTEGER,
    getRateLimitEnabled: () => dynamicValues.RATE_LIMIT_ENABLED ?? false,
    getRateLimitRequests: () => dynamicValues.RATE_LIMIT_REQUESTS ?? 50,
    getRateLimitWindow: () => dynamicValues.RATE_LIMIT_WINDOW_MS ?? 60_000,
    getCacheTTL: () => 60_000,
    getServerPort: () => 0,
    getServerRootPath: () => rootPath,
    getSSLCertPath: () => dynamicValues.SSL_CERT_PATH,
    getSSLKeyPath: () => dynamicValues.SSL_KEY_PATH,
    getImageMode: () => dynamicValues.IMAGE_MODE ?? 1,
    getMaxConcurrency: () => 2,
    getWebpEffort: () => dynamicValues.WEBP_EFFORT ?? 1,
    getWebpEffortFast: () => dynamicValues.WEBP_EFFORT_FAST ?? 0,
    getWebpPreset: () => "default",
    getWebpReductionEffort: () => 0,
    getSharpPixelLimit: () => 50_000_000,
    CONFIG_FILE: configFile,
    loadConfig() {},
    getRestartConfig: () => getRestartConfig({ ...dynamicValues, PORT: 0, ROOT_PATH: rootPath }),
    getSettingsState,
    parseConfigObject,
    parseSettingsLanSubnet,
    selectFileConfig,
    isEditableConfigPatch,
    sanitizeConfigForSave,
  };
  const statsMock = {
    recordImageTransfer: jest.fn(),
    recordTextCompression() {},
    getStatsSnapshot: () => ({
      totals: { requests: 0, savedBytes: 0 },
      categories: { image: {}, text: {} },
    }),
  };
  const dependencies = {
    http: loopbackTransport(http),
    https: loopbackTransport(https),
    "./config": configMock,
    "./stats": statsMock,
    sharp: sharpFactory || sharp,
  };
  function load(filename) {
    const module = { exports: {} };
    vm.runInNewContext(fs.readFileSync(filename, "utf8"), {
      AbortController, Buffer, URL, URLSearchParams, console,
      clearImmediate, clearInterval, clearTimeout, setImmediate, setInterval, setTimeout,
      exports: module.exports,
      __dirname: path.dirname(filename),
      module,
      process: Object.assign(Object.create(process), { env: { WEBDAV_ADMIN_PASSWORD: adminPassword } }),
      require: (id) => Object.hasOwn(dependencies, id) ? dependencies[id] : realRequire(id),
    }, { filename });
    return module.exports;
  }
  for (const name of ["memory-cache", "image", "image-preload"]) {
    dependencies["./" + name] = load(path.join(path.dirname(webdavPath), name + ".js"));
  }
  dependencies["./image"].stopInFlightMonitoring();
  return {
    webdav: load(webdavPath), getServer: () => capturedServer,
    config: dynamicValues,
    memoryCache: dependencies["./memory-cache"].memoryCache,
    preload: dependencies["./image-preload"].scheduleImagePreload,
    stats: statsMock,
  };
}

function waitForListening(server) {
  if (server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
}

function closeServer(server) {
  if (!server) return Promise.resolve();
  server.closeAllConnections?.();
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error && error.code !== "ERR_SERVER_NOT_RUNNING") reject(error);
      else resolve();
    });
  });
}

function request(port, method, requestPath, acceptEncoding, headers = {}, body, {
  tls = false, onFirstChunk, sendBody,
} = {}) {
  return new Promise((resolve, reject) => {
    const request = (tls ? https : http).request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: requestPath,
        agent: false,
        rejectUnauthorized: false, // Local self-signed TLS fixture.
        headers: {
          "Accept-Encoding": acceptEncoding,
          Connection: "close",
          ...headers,
          ...(body === undefined ? {} : { "Content-Length": Buffer.byteLength(body) }),
        },
      },
      (response) => {
        const chunks = [];
        let bytes = 0;
        response.on("data", (chunk) => {
          if (bytes === 0) onFirstChunk?.(response);
          bytes += chunk.length;
          if (!onFirstChunk) chunks.push(chunk);
        });
        response.on("error", reject);
        response.on("end", () =>
          resolve({
            statusCode: response.statusCode,
            headers: response.headers,
            body: Buffer.concat(chunks),
            bytes,
          })
        );
      }
    );
    request.on("error", reject);
    request.setTimeout(3500, () => request.destroy(
      new Error(`${method} ${requestPath} (${acceptEncoding}) timed out`)
    ));
    if (sendBody) sendBody(request);
    else request.end(body);
  });
}

function decodedBody(response) {
  if (response.headers["content-encoding"] === "gzip") {
    return zlib.gunzipSync(response.body);
  }
  return response.body;
}

describe("WebDAV HTTP regression", () => {
  let fixtureRoot;
  let server;
  let port;
  let fixtureConfig;

  beforeAll(async () => {
    fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "webdav-http-"));
    fs.writeFileSync(
      path.join(fixtureRoot, "range.txt"),
      "0123456789abcdefghijklmnopqrstuvwxyz"
    );
    fs.writeFileSync(path.join(fixtureRoot, "original.jpg"), "0123456789");
    for (let index = 1; index <= 48; index += 1) {
      fs.writeFileSync(
        path.join(fixtureRoot, `listing-entry-${String(index).padStart(3, "0")}.txt`),
        "fixture"
      );
    }

    const loaded = loadWebDavWithLoopbackServer(fixtureRoot);
    fixtureConfig = loaded.config;
    loaded.webdav.startWebDAV(null);
    server = loaded.getServer();
    await waitForListening(server);
    port = server.address().port;
  });

  afterAll(async () => {
    await closeServer(server);
    const resolvedFixture = path.resolve(fixtureRoot);
    const resolvedTemp = path.resolve(os.tmpdir());
    if (
      path.dirname(resolvedFixture) !== resolvedTemp ||
      !path.basename(resolvedFixture).startsWith("webdav-http-")
    ) {
      throw new Error(`Refusing to remove unexpected fixture: ${resolvedFixture}`);
    }
    fs.rmSync(resolvedFixture, { recursive: true, force: true });
  });

  test.each(["identity", "gzip"])(
    "keeps WebDAV status and body semantics with Accept-Encoding %s",
    async (acceptEncoding) => {
      const missing = await request(
        port,
        "GET",
        "/missing.txt",
        acceptEncoding
      );
      expect(missing.statusCode).toBe(404);

      const listing = await request(port, "PROPFIND", "/", acceptEncoding, {
        Depth: "1",
      });
      expect(listing.statusCode).toBe(207);
      const listingXml = decodedBody(listing).toString("utf8");
      expect(listingXml.length).toBeGreaterThan(1024);
      expect(listingXml).toMatch(/<[^>]*multistatus\b/i);
      expect(listingXml).toContain("listing-entry-001.txt");
      if (acceptEncoding === "gzip") {
        expect(listing.headers["content-encoding"]).toBe("gzip");
      } else {
        expect(listing.headers["content-encoding"]).toBeUndefined();
      }

      const infinity = await request(
        port,
        "PROPFIND",
        "/",
        acceptEncoding,
        { Depth: "infinity" }
      );
      expect(infinity.statusCode).toBe(403);

      const range = await request(
        port,
        "GET",
        "/range.txt",
        acceptEncoding,
        { Range: "bytes=0-4" }
      );
      expect(range.statusCode).toBe(206);
      expect(range.body.toString("utf8")).toBe("01234");
      expect(range.headers["content-range"]).toMatch(/^bytes 0-4\//);

      const normal = await request(
        port,
        "GET",
        "/range.txt",
        acceptEncoding
      );
      expect(normal.statusCode).toBe(200);
      expect(normal.body.toString("utf8")).toBe(
        "0123456789abcdefghijklmnopqrstuvwxyz"
      );
    }
  );

  test("returns 400 for a malformed percent-encoded URL", async () => {
    const response = await request(port, "GET", "/%ZZ", "identity");
    expect(response.statusCode).toBe(400);
  });

  test("PROPFIND applies MAX_LIST and reloads a raised limit even with a cached directory", async () => {
    try {
      for (const max of [10, 17]) {
        fixtureConfig.MAX_LIST = max;
        const listing = await request(port, "PROPFIND", "/", "identity", { Depth: "1" });
        expect(listing.statusCode).toBe(207);
        const responses = listing.body.toString().match(/<(?:[\w-]+:)?response>/gi);
        expect(responses).toHaveLength(1 + max);
      }
    } finally {
      fixtureConfig.MAX_LIST = 1280;
    }
  });

  test("PROPFIND negotiates gzip and varies both representations", async () => {
    for (const [encoding, contentEncoding] of [
      ["gzip;q=0, *;q=1", undefined], ["gzip;q=NaN", undefined], ["GZIP;q=0.5", "gzip"],
    ]) {
      const listing = await request(port, "PROPFIND", "/", encoding, { Depth: "1" });
      expect(listing.statusCode).toBe(207);
      expect(listing.headers["content-encoding"]).toBe(contentEncoding);
      expect(listing.headers.vary).toContain("Accept-Encoding");
      expect(decodedBody(listing).toString()).toMatch(/<[^>]*multistatus\b/i);
    }
    fixtureConfig.COMPRESSION_ENABLED = false;
    try {
      const listing = await request(port, "PROPFIND", "/", "gzip", { Depth: "1" });
      expect(listing.headers["content-encoding"]).toBeUndefined();
      expect(listing.headers.vary).toContain("Accept-Encoding");
    } finally {
      fixtureConfig.COMPRESSION_ENABLED = true;
    }
  });

  test("WebDAV advertises read-only access and refuses changes to the archive", async () => {
    const file = path.join(fixtureRoot, "range.txt");
    const original = fs.readFileSync(file);
    const available = await request(port, "OPTIONS", "/", "identity");
    expect(available.headers.allow.split(", ")).toEqual(["GET", "HEAD", "OPTIONS", "PROPFIND"]);

    for (const method of ["PUT", "DELETE", "MKCOL", "MOVE", "COPY", "LOCK", "PROPPATCH"]) {
      const denied = await request(port, method, "/range.txt", "identity");
      expect(denied.statusCode).toBe(405);
    }
    expect(fs.readFileSync(file)).toEqual(original);
  });

  test("cached browser credentials do not block localhost settings after the password is removed", async () => {
    const response = await request(port, "GET", "/setting/data", "identity", {
      Authorization: AUTHORIZATION,
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["www-authenticate"]).toBeUndefined();
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  test("binary and large text downloads start before either file finishes reading", async () => {
    const names = ["stream.bin", "stream.txt"];
    const length = 8 * 1024 * 1024;
    for (const name of names) fs.writeFileSync(path.join(fixtureRoot, name), Buffer.alloc(length));

    let releaseTail;
    const readTail = new Promise((resolve) => { releaseTail = resolve; });
    const originalReadStream = fs.createReadStream;
    const streams = jest.spyOn(fs, "createReadStream").mockImplementation((...args) => {
      const source = originalReadStream(...args);
      const output = new PassThrough();
      source.on("error", (error) => output.destroy(error));
      output.on("close", () => source.destroy());
      source.once("data", (chunk) => {
        source.pause();
        output.write(chunk);
        readTail.then(() => source.pipe(output));
      });
      return output;
    });

    let started = 0;
    const downloads = names.map((name) =>
      request(port, "GET", `/${name}`, "gzip", {}, undefined, {
        onFirstChunk() {
          started += 1;
          if (started === names.length) releaseTail();
        },
      })
    );
    try {
      const results = await Promise.all(downloads);
      expect(started).toBe(2);
      for (const result of results) {
        expect(result.statusCode).toBe(200);
        expect(result.headers["content-encoding"]).toBeUndefined();
        expect(result.bytes).toBe(length);
      }
    } finally {
      releaseTail();
      await Promise.allSettled(downloads);
      streams.mockRestore();
    }
  });

  test("gzip negotiation preserves small text compression and identity preference", async () => {
    const content = "repeatable line\n".repeat(512);
    fs.writeFileSync(path.join(fixtureRoot, "small.txt"), content);
    const gzip = await request(port, "GET", "/small.txt", "gzip");
    expect(gzip.headers["content-encoding"]).toBe("gzip");
    expect(decodedBody(gzip).toString()).toBe(content);
    const identity = await request(port, "GET", "/small.txt", "gzip;q=0, *;q=1");
    expect(identity.headers["content-encoding"]).toBeUndefined();
    expect(identity.headers.vary).toContain("Accept-Encoding");
    expect(identity.body.toString()).toBe(content);
  });

  test("image requests respect ETag precedence and If-Range when resuming", async () => {
    const original = await request(port, "GET", "/original.jpg", "identity");
    const url = "/original.jpg?template=hq";
    const templated = await request(port, "GET", url, "identity");
    expect(templated.body).toEqual(original.body);
    expect(templated.headers.etag).toBe(original.headers.etag);
    const head = await request(port, "HEAD", url, "identity");
    for (const name of ["content-type", "content-length", "etag"]) {
      expect(head.headers[name]).toBe(original.headers[name]);
    }
    expect(head.body).toHaveLength(0);
    const changed = await request(port, "GET", "/original.jpg", "identity", {
      "If-None-Match": '"old"',
      "If-Modified-Since": original.headers["last-modified"],
    });
    expect(changed.statusCode).toBe(200);
    expect(changed.body).toEqual(original.body);
    const partial = await request(port, "GET", "/original.jpg", "identity", {
      Range: "bytes=2-4", "If-Range": original.headers.etag,
    });
    expect(partial.statusCode).toBe(206);
    expect(partial.body.toString()).toBe("234");
    const stale = await request(port, "GET", "/original.jpg", "identity", {
      Range: "bytes=2-4", "If-Range": '"old"',
    });
    expect(stale.statusCode).toBe(200);
    expect(stale.headers["content-range"]).toBeUndefined();
    expect(stale.body).toEqual(original.body);
    const lastModified = original.headers["last-modified"];
    expect((await request(port, "GET", "/original.jpg", "identity", {
      "If-Modified-Since": lastModified,
    })).statusCode).toBe(304);
    const resumedByDate = await request(port, "GET", "/original.jpg", "identity", {
      Range: "bytes=2-4", "If-Range": lastModified,
    });
    expect(resumedByDate.statusCode).toBe(206);
    expect(resumedByDate.body.toString()).toBe("234");
  });

  test("the browser and server use the same image templates as the settings page", async () => {
    const settingsHtml = fs.readFileSync(path.join(__dirname, "..", "public", "settings.html"), "utf8");
    const buttons = settingsHtml.matchAll(
      /<button\b[^>]*data-template="([^"]+)" data-size="(\d+)" data-quality="(\d+)" data-mode="(\d+)"[^>]*>\s*<svg\b[^>]*>.*?<\/svg>\s*<span>([^<]+)<\/span>/g
    );
    const expected = Array.from(buttons, ([, id, size, quality, mode, label]) =>
      ({ id, label, size: Number(size), quality: Number(quality), mode: Number(mode) }));
    expect(expected).toHaveLength(5);

    const response = await request(port, "GET", "/review/js/image-templates.js", "identity");
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toMatch(/javascript/);
    const browser = { window: {} };
    vm.runInNewContext(response.body.toString("utf8"), browser);
    expect(browser.window.ImageTemplates).toEqual(expected);
    expect(require("../public/js/image-templates")).toEqual(expected);
  });

  test("review browse HTTP は検索語・ソート・サムネイル指定を一覧へ渡す", async () => {
    const category = path.join(fixtureRoot, "browse-fixture");
    fs.mkdirSync(category);
    for (const name of ["作品2", "作品10", "other"]) {
      const dir = path.join(category, name);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, "01.jpg"), "fixture");
      const time = new Date(name === "作品2" ? "2025-01-01" : "2024-01-01");
      fs.utimesSync(dir, time, time);
    }
    const params = new URLSearchParams({ path: "browse-fixture", q: "作品", sort: "name-desc", thumbs: "1" });
    const response = await request(port, "GET", `/review/api/browse?${params}`, "identity");
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("application/json");
    expect(response.headers["cache-control"]).toBe("no-store");
    const data = JSON.parse(response.body.toString("utf8"));
    expect(data.dirs.map((entry) => entry.name)).toEqual(["作品10", "作品2"]);
    expect(data.dirCount).toBe(3);
    expect(data.matchedDirCount).toBe(2);
    expect(data.dirs.every((entry) => entry.coverUrl && entry.readable)).toBe(true);

    params.set("sort", "mtime-desc");
    const modified = await request(port, "GET", `/review/api/browse/?${params}`, "identity");
    expect(modified.statusCode).toBe(200);
    const sorted = JSON.parse(modified.body.toString("utf8"));
    expect(sorted.dirs.map((entry) => entry.name)).toEqual(["作品2", "作品10"]);
    expect(sorted.dirs[0].mtimeMs).toBeGreaterThan(sorted.dirs[1].mtimeMs);
  });
});

describe("isolated settings and WebDAV write access", () => {
  let fixtureRoot;
  let archive;
  let configFile;
  let server;
  const adminHeaders = { Authorization: AUTHORIZATION };
  const jsonHeaders = { ...adminHeaders, "Content-Type": "application/json" };

  beforeEach(() => {
    fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "webdav-admin-"));
    archive = fs.mkdirSync(path.join(fixtureRoot, "archive"), { recursive: true });
    configFile = path.join(fixtureRoot, "config.json");
  });

  afterEach(async () => {
    await closeServer(server);
    server = undefined;
    const resolved = path.resolve(fixtureRoot);
    if (path.dirname(resolved) !== path.resolve(os.tmpdir()) ||
        !path.basename(resolved).startsWith("webdav-admin-")) {
      throw new Error(`Refusing to remove unexpected fixture: ${resolved}`);
    }
    fs.rmSync(resolved, { recursive: true, force: true });
  });

  function configure(config) {
    fs.writeFileSync(configFile, JSON.stringify(config));
  }

  async function start(options = {}, cacheDir = null) {
    const loaded = loadWebDavWithLoopbackServer(archive, {
      configFile, adminPassword: ADMIN_PASSWORD, ...options,
    });
    loaded.webdav.startWebDAV(cacheDir);
    server = loaded.getServer();
    await waitForListening(server);
    return Object.assign(loaded, { port: server.address().port });
  }

  test("preview pages and covers use the image route for folders named review, setting, and icons", async () => {
    const folders = ["review", "setting", "icons"];
    const photo = await sharp({
      create: { width: 800, height: 600, channels: 3, background: "red" },
    }).jpeg().toBuffer();
    for (const folder of folders) {
      fs.mkdirSync(path.join(archive, folder));
      fs.writeFileSync(path.join(archive, folder, "1 #%.jpg"), photo);
    }
    const { port } = await start({ settings: { IMAGE_CONVERSION_ENABLED: true, PRELOAD_ENABLED: false } });
    const get = (url, headers) => request(port, "GET", url, "identity", headers);
    const browse = async (params) => {
      const result = await get(`/review/api/browse?${new URLSearchParams(params)}`);
      expect(result.statusCode).toBe(200);
      return JSON.parse(result.body);
    };

    const root = await browse({ thumbs: "1" });
    for (const folder of folders) {
      const cover = root.dirs.find(({ name }) => name === folder).coverUrl;
      const { images: [page] } = await browse({ path: folder });
      const coverImage = await get(cover);
      const fullImage = await get(page.url);
      for (const [response, width] of [[coverImage, 240], [fullImage, 640]]) {
        expect(response.statusCode).toBe(200);
        expect(response.headers["content-type"]).toBe("image/webp");
        expect((await sharp(response.body).metadata()).width).toBe(width);
      }
    }

    expect((await get("/review")).headers["content-type"]).toContain("text/html");
    expect((await get("/setting")).statusCode).toBe(401);
    expect((await get("/setting", adminHeaders)).headers["content-type"]).toContain("text/html");
    expect((await get("/icons/favicon.svg")).headers["content-type"]).toContain("image/svg+xml");
  });

  test("PROPFIND shares metadata reads across properties and limits simultaneous stats", async () => {
    const subfolders = Array.from({ length: 24 }, (_, n) => path.join(archive, `folder-${n}`));
    for (const directory of subfolders) fs.mkdirSync(directory);
    const filename = path.join(archive, "fixture.txt");
    fs.writeFileSync(filename, "seven!");
    const readStat = fs.promises.stat.bind(fs.promises);
    const reads = new Map();
    let active = 0;
    let peak = 0;
    const spy = jest.spyOn(fs.promises, "stat").mockImplementation(async (file, ...args) => {
      if (file !== archive && !file.startsWith(archive + path.sep)) return readStat(file, ...args);
      reads.set(file, (reads.get(file) ?? 0) + 1);
      peak = Math.max(peak, ++active);
      try {
        await delay(1);
        return await readStat(file, ...args);
      } finally {
        active--;
      }
    });
    try {
      const { port } = await start();
      const listing = await request(port, "PROPFIND", "/", "identity", { Depth: "1" });
      expect(listing.statusCode).toBe(207);
      const xml = listing.body.toString();
      expect(xml.match(/<D:response>/g)).toHaveLength(26);
      expect(xml).toContain("<D:getcontentlength>6</D:getcontentlength>");
      expect(xml).toContain("<D:getlastmodified>");
      expect(xml).toContain("<D:creationdate>");
      expect(reads).toEqual(new Map([archive, filename, ...subfolders].map((file) => [file, 1])));
      expect(peak).toBeGreaterThan(1);
      expect(peak).toBeLessThanOrEqual(4);

      const modified = new Date("2025-01-02T03:04:05Z");
      fs.utimesSync(filename, modified, modified);
      const item = await request(port, "PROPFIND", "/fixture.txt", "identity", { Depth: "0" });
      expect(item.statusCode).toBe(207);
      expect(item.body.toString()).toContain(modified.toUTCString());
      expect(reads.get(filename)).toBe(2);
    } finally {
      spy.mockRestore();
    }
  });

  test("large PROPFIND responses use gzip when accepted and include all collection entries", async () => {
    const directories = Array.from({ length: 600 }, (_, n) => `volume-${n}-${"folder-".repeat(10)}`);
    for (const name of directories) fs.mkdirSync(path.join(archive, name));
    const { port } = await start({ settings: { COMPRESSION_THRESHOLD: 0.2 } });
    const list = (encoding) => request(port, "PROPFIND", "/", encoding, { Depth: "1" });
    const identity = await list("identity");
    const compressed = await list("gzip");
    expect(identity.statusCode).toBe(207);
    expect(compressed.statusCode).toBe(207);
    expect(identity.body.length).toBeGreaterThan(256 * 1024);
    expect(identity.headers["content-encoding"]).toBeUndefined();
    expect(compressed.headers["content-encoding"]).toBe("gzip");
    expect(compressed.body.length).toBeLessThan(identity.body.length * 0.2);
    const hrefs = (response) => Array.from(decodedBody(response).toString().matchAll(/<D:href>([^<]*)<\/D:href>/g),
      ([, href]) => href).sort();
    expect(hrefs(compressed)).toEqual(hrefs(identity));
    expect(hrefs(compressed)).toHaveLength(directories.length + 1);
  });

  test("settings without an admin password allow direct localhost access and same-origin saves", async () => {
    configure({ DEFAULT_QUALITY: 75, WEBDAV_WRITE_ENABLED: true });
    const { port } = await start({ adminPassword: undefined });
    const settingsPage = await request(port, "GET", "/setting", "identity");
    expect(settingsPage.statusCode).toBe(200);
    expect(settingsPage.headers["www-authenticate"]).toBeUndefined();
    expect(settingsPage.headers["cache-control"]).toBe("no-store");
    expect((await request(port, "GET", "/setting/state", "identity", {
      Host: `localhost:${port}`,
    })).statusCode).toBe(200);
    expect((await request(port, "GET", "/setting", "identity", {
      Host: `webdav.test:${port}`,
    })).statusCode).toBe(403);
    expect((await request(port, "GET", "/setting", "identity", {
      "X-Forwarded-Proto": "https",
    })).statusCode).toBe(403);

    const save = (headers) => request(port, "POST", "/setting/save", "identity", {
      "Content-Type": "application/json", ...headers,
    }, JSON.stringify({ DEFAULT_QUALITY: 80 }));
    expect((await save({ Origin: "http://localhost:1" })).statusCode).toBe(403);
    expect((await save({ "Sec-Fetch-Site": "cross-site" })).statusCode).toBe(403);
    expect(JSON.parse(fs.readFileSync(configFile, "utf8")).DEFAULT_QUALITY).toBe(75);
    expect((await save({ Origin: `http://127.0.0.1:${port}` })).statusCode).toBe(200);
    expect(JSON.parse(fs.readFileSync(configFile, "utf8")).DEFAULT_QUALITY).toBe(80);

    expect((await request(port, "PUT", "/book.txt", "identity", {}, "new book")).statusCode).toBe(403);
    expect(fs.existsSync(path.join(archive, "book.txt"))).toBe(false);
  });

  test("the configured LAN can use the settings page and save without admin credentials", async () => {
    configure({ SETTINGS_LAN_SUBNET: "192.168.3.0/24", DEFAULT_QUALITY: 75, WEBDAV_WRITE_ENABLED: true });
    const { port } = await start({ socketAddresses: {
      localAddress: "::ffff:192.168.3.3", remoteAddress: "::ffff:192.168.3.11",
    } });
    const host = `192.168.3.3:${port}`;
    const headers = { Host: host };
    const page = await request(port, "GET", "/setting", "identity", headers);
    expect(page.statusCode).toBe(200);
    expect(page.headers["www-authenticate"]).toBeUndefined();
    expect((await request(port, "GET", "/setting/state", "identity", headers)).statusCode).toBe(200);
    expect((await request(port, "GET", "/setting", "identity", { Host: `webdav.test:${port}` })).statusCode).toBe(403);
    expect((await request(port, "GET", "/setting", "identity", {
      ...headers, "X-Forwarded-For": "192.168.3.11",
    })).statusCode).toBe(403);

    const save = (data, origin) => request(port, "POST", "/setting/save", "identity", {
      ...headers, "Content-Type": "application/json", Origin: origin,
    }, JSON.stringify(data));
    expect((await save({ DEFAULT_QUALITY: 80 }, "http://outside.test")).statusCode).toBe(403);
    expect((await save({ SETTINGS_LAN_SUBNET: "10.0.0.0/8" }, `http://${host}`)).statusCode).toBe(400);
    expect(JSON.parse(fs.readFileSync(configFile, "utf8")).DEFAULT_QUALITY).toBe(75);
    expect((await save({ DEFAULT_QUALITY: 80 }, `http://${host}`)).statusCode).toBe(200);
    expect(JSON.parse(fs.readFileSync(configFile, "utf8"))).toMatchObject({
      DEFAULT_QUALITY: 80, SETTINGS_LAN_SUBNET: "192.168.3.0/24",
    });
    expect((await request(port, "PUT", "/book.txt", "identity", headers, "new book")).statusCode).toBe(403);
    expect(fs.existsSync(path.join(archive, "book.txt"))).toBe(false);
  });

  test.each([
    ["", "192.168.3.11"],
    ["192.168.3.0/24", "192.168.4.11"],
    ["192.168.3.0/24", "203.0.113.11"],
  ])("LAN settings reject HTTP when subnet %s does not permit peer %s", async (subnet, remoteAddress) => {
    configure({ SETTINGS_LAN_SUBNET: subnet });
    const { port } = await start({ socketAddresses: { localAddress: "192.168.3.3", remoteAddress } });
    const response = await request(port, "GET", "/setting", "identity", { Host: `192.168.3.3:${port}` });
    expect(response.statusCode).toBe(403);
  });

  test("settings require admin credentials and an allowed origin for save", async () => {
    configure({ DEFAULT_QUALITY: 75 });
    const { port } = await start();
    const denied = await request(port, "GET", "/setting/data", "identity");
    expect(denied.statusCode).toBe(401);
    expect(denied.headers["www-authenticate"]).toMatch(/^Basic /);
    expect((await request(port, "GET", "/setting", "identity", adminHeaders)).statusCode).toBe(200);
    expect((await request(port, "GET", "/setting/data", "identity", {
      Authorization: "Basic " + Buffer.from("admin:wrong").toString("base64"),
    })).statusCode).toBe(401);
    const value = JSON.stringify({ DEFAULT_QUALITY: 80 });
    expect((await request(port, "POST", "/setting/save", "identity", {
      "Content-Type": "application/json",
    }, value)).statusCode).toBe(401);
    expect((await request(port, "POST", "/setting/save", "identity", {
      ...jsonHeaders, Origin: "http://localhost:1",
    }, value)).statusCode).toBe(403);
    expect((await request(port, "POST", "/setting/save", "identity", {
      ...adminHeaders, "Content-Type": "text/plain",
    }, value)).statusCode).toBe(415);
    expect(JSON.parse(fs.readFileSync(configFile, "utf8"))).toEqual({ DEFAULT_QUALITY: 75 });
  });

  test("HTTPS stays enabled through a settings save and server restart", async () => {
    const tlsPaths = {
      SSL_CERT_PATH: path.join(__dirname, "fixtures", "localhost-test-cert.fixture"),
      SSL_KEY_PATH: path.join(__dirname, "fixtures", "localhost-test-key.fixture"),
    };
    configure({ ...tlsPaths, DEFAULT_QUALITY: 75, CUSTOM_MARKER: "user metadata" });
    fs.writeFileSync(path.join(archive, "book.txt"), "TLS fixture");
    const { port } = await start();
    const tls = { tls: true };
    const save = (data) => request(port, "POST", "/setting/save", "identity",
      { ...jsonHeaders, Origin: `https://127.0.0.1:${port}` }, JSON.stringify(data), tls);
    const [quality, size] = await Promise.all([
      save({ DEFAULT_QUALITY: 80 }),
      save({ PHOTO_SIZE: 900 }),
    ]);
    expect([quality.body.toString(), size.body.toString()]).toEqual(["OK", "OK"]);
    expect((await save({ SSL_CERT_PATH: "" })).statusCode).toBe(400);
    expect((await save({ CUSTOM_MARKER: "ignored" })).statusCode).toBe(400);
    expect(JSON.parse(fs.readFileSync(configFile, "utf8"))).toEqual({
      ...tlsPaths, DEFAULT_QUALITY: 80, PHOTO_SIZE: 900, CUSTOM_MARKER: "user metadata",
    });

    await closeServer(server);
    const { port: restarted } = await start();
    const data = await request(restarted, "GET", "/setting/data", "identity", adminHeaders, undefined, tls);
    expect(data.statusCode).toBe(200);
    expect(JSON.parse(data.body)).toEqual({ ...tlsPaths, DEFAULT_QUALITY: 80, PHOTO_SIZE: 900 });
    const listing = await request(restarted, "PROPFIND", "/", "identity", { Depth: "1" }, undefined, tls);
    expect(listing.statusCode).toBe(207);
    expect(listing.body.toString()).toMatch(/<[^>]*href>\/book\.txt<\/[^>]*href>/);
  });

  test.each([
    [{ SSL_CERT_PATH: "missing.fixture" }, /両方が必要/],
    [{ SSL_CERT_PATH: "missing.fixture", SSL_KEY_PATH: "missing.fixture" }, /読み込めません/],
  ])("invalid TLS configuration fails before any HTTP listener is created", (config, error) => {
    configure(config);
    const loaded = loadWebDavWithLoopbackServer(archive, { configFile });
    expect(() => loaded.webdav.startWebDAV(null)).toThrow(error);
    expect(loaded.getServer()).toBeUndefined();
  });

  test("write mode requires administrator credentials and allows authorized writes", async () => {
    configure({ WEBDAV_WRITE_ENABLED: true });
    const { port } = await start();
    const filename = path.join(archive, "book.txt");
    expect((await request(port, "PUT", "/book.txt", "identity", {}, "new book")).statusCode).toBe(401);
    expect(fs.existsSync(filename)).toBe(false);
    const saved = await request(port, "PUT", "/book.txt", "identity", adminHeaders, "new book");
    expect(saved.statusCode).toBe(201);
    expect(fs.readFileSync(filename, "utf8")).toBe("new book");
    const viewed = await request(port, "GET", "/book.txt", "identity");
    expect(viewed.body.toString()).toBe("new book");
    const copied = await request(port, "COPY", "/book.txt", "identity", {
      ...adminHeaders,
      Destination: `http://127.0.0.1:${port}/copy%20of%20book.txt`,
    });
    expect(copied.statusCode).toBe(201);
    expect(fs.readFileSync(path.join(archive, "copy of book.txt"), "utf8")).toBe("new book");
  });

  test("MAX_LIST caps listings while recursive COPY, MOVE overwrite and DELETE visit every child", async () => {
    configure({ WEBDAV_WRITE_ENABLED: true, MAX_LIST: 10 });
    const names = Array.from({ length: 12 }, (_, index) => `page-${index}.txt`).sort();
    const source = path.join(archive, "source", "nested");
    const target = path.join(archive, "target", "old");
    fs.mkdirSync(source, { recursive: true });
    fs.mkdirSync(target, { recursive: true });
    for (const name of names) {
      fs.writeFileSync(path.join(source, name), name);
      fs.writeFileSync(path.join(target, name), name);
    }
    const { port } = await start();
    const dav = (method, url, headers = {}) =>
      request(port, method, url, "identity", { ...adminHeaders, ...headers });
    const destination = (name) => ({ Destination: `http://127.0.0.1:${port}/${name}`, Overwrite: "T" });
    const listing = await dav("PROPFIND", "/source/nested", { Depth: "1" });
    expect(listing.statusCode).toBe(207);
    expect(listing.body.toString().match(/<(?:[\w-]+:)?response>/gi)).toHaveLength(11);

    expect((await dav("COPY", "/source", destination("copy"))).statusCode).toBe(201);
    expect(fs.readdirSync(path.join(archive, "copy", "nested")).sort()).toEqual(names);
    expect((await dav("MOVE", "/copy", destination("target"))).statusCode).toBe(204);
    expect(fs.existsSync(path.join(archive, "copy"))).toBe(false);
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.readdirSync(path.join(archive, "target", "nested")).sort()).toEqual(names);
    expect((await dav("DELETE", "/target")).statusCode).toBe(200);
    expect(fs.existsSync(path.join(archive, "target"))).toBe(false);
  });

  test.each(["COPY", "MOVE"])("%s overwrite invalidates cached destination metadata and listings recursively", async (method) => {
    configure({ WEBDAV_WRITE_ENABLED: true });
    const source = path.join(archive, "source", "nested");
    const target = path.join(archive, "target", "nested");
    fs.mkdirSync(source, { recursive: true });
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(source, "page.jpg"), "new image bytes");
    fs.writeFileSync(path.join(source, "new.txt"), "");
    fs.writeFileSync(path.join(target, "page.jpg"), "old");
    fs.writeFileSync(path.join(target, "removed.jpg"), "removed");
    const { port } = await start();
    const dav = (verb, url, headers = {}) =>
      request(port, verb, url, "identity", { ...adminHeaders, ...headers });
    const list = () => dav("PROPFIND", "/target/nested", { Depth: "1" });
    const image = "/target/nested/page.jpg";
    const removed = "/target/nested/removed.jpg";
    const origin = "/source/nested/page.jpg";
    const old = await dav("GET", image);
    expect(old.body.toString()).toBe("old");
    expect((await dav("HEAD", removed)).statusCode).toBe(200);
    expect((await dav("HEAD", origin)).statusCode).toBe(200);
    expect((await list()).body.toString()).toContain("removed.jpg");

    const result = await dav(method, "/source", {
      Destination: `http://127.0.0.1:${port}/target`, Overwrite: "T",
    });
    expect(result.statusCode).toBe(204);
    const replaced = await dav("GET", image, { "If-None-Match": old.headers.etag });
    expect(replaced.statusCode).toBe(200);
    expect(replaced.body.toString()).toBe("new image bytes");
    expect((await dav("HEAD", removed)).statusCode).toBe(404);
    expect((await dav("HEAD", origin)).statusCode).toBe(method === "MOVE" ? 404 : 200);
    const listing = (await list()).body.toString();
    expect(listing).toContain("new.txt");
    expect(listing).not.toContain("removed.jpg");
  });

  test.each([2, 3])("EXIF rotation keeps the same short edge for HTTP and preload in mode %i", async (mode) => {
    const input = sharp({ create: { width: 800, height: 400, channels: 3, background: "red" } });
    await input.withMetadata({ orientation: 6 }).jpeg().toFile(path.join(archive, "sideways.jpg"));
    const loaded = await start({ settings: { IMAGE_CONVERSION_ENABLED: true, PRELOAD_ENABLED: false, PHOTO_SIZE: 200 } });
    loaded.config.IMAGE_MODE = mode;
    const get = () => request(loaded.port, "GET", "/sideways.jpg", "identity");
    const first = await get();
    expect(await sharp(first.body).metadata()).toMatchObject({ width: 200, height: 400 });
    loaded.memoryCache.clearFolder(archive);
    loaded.config.PRELOAD_ENABLED = true;
    await loaded.preload(archive, null, 200, 70);
    loaded.config.PRELOAD_ENABLED = false;
    const cached = await get();
    expect(cached.headers.etag).toBeDefined();
    expect(cached.body).toEqual(first.body);
  });

  test("external replacements refresh original headers and encoded image bytes immediately", async () => {
    const file = path.join(archive, "external.png");
    const make = (width, background) => sharp({ create: { width, height: 60, channels: 3, background } })
      .png({ compressionLevel: 0 }).toBuffer();
    const first = await make(60, "red");
    const second = await make(120, "blue");
    fs.writeFileSync(file, first);
    const { port, config } = await start({ settings: { PRELOAD_ENABLED: false } });
    const get = (headers) => request(port, "GET", "/external.png", "identity", headers);
    const original = await get();
    config.IMAGE_CONVERSION_ENABLED = true;
    const encoded = await get();
    fs.writeFileSync(file, second);
    const replaced = await get();
    expect(replaced.body).not.toEqual(encoded.body);
    expect((await sharp(replaced.body).metadata()).width).toBe(120);
    config.IMAGE_CONVERSION_ENABLED = false;
    const fresh = await get({ "If-None-Match": original.headers.etag });
    expect(fresh.statusCode).toBe(200);
    expect(fresh.headers["content-length"]).toBe(String(second.length));
    expect(fresh.body).toEqual(second);
    fs.unlinkSync(file);
    expect((await get()).statusCode).toBe(404);
  });

  test("PUT and DELETE invalidate preview listings without waiting for expiry", async () => {
    configure({ WEBDAV_WRITE_ENABLED: true });
    const { port } = await start();
    const list = async () => JSON.parse((await request(port, "GET", "/review/api/browse", "identity")).body).images;
    expect(await list()).toHaveLength(0);
    expect((await request(port, "PUT", "/page.png", "identity", adminHeaders, "image")).statusCode).toBe(201);
    expect(await list()).toMatchObject([{ name: "page.png" }]);
    expect((await request(port, "DELETE", "/page.png", "identity", adminHeaders)).statusCode).toBe(200);
    expect(await list()).toHaveLength(0);
  });

  test.each([true, false])("aborted PUT leaves no partial content (existing=%s)", async (existing) => {
    configure({ WEBDAV_WRITE_ENABLED: true });
    const { port } = await start();
    const file = path.join(archive, "upload.jpg");
    if (existing) fs.writeFileSync(file, "original");
    const upload = http.request({
      host: "127.0.0.1", port, path: "/upload.jpg", method: "PUT", agent: false,
      headers: { ...adminHeaders, "Content-Length": 20 },
    });
    upload.on("error", () => {});
    const staged = () => fs.readdirSync(archive).some((name) => name.startsWith(".webdav-write-"));
    try {
      upload.write("part");
      for (let i = 0; i < 150 && !staged(); i++) await delay(10);
      expect(staged()).toBe(true);
    } finally {
      upload.destroy();
    }
    for (let i = 0; i < 150 && staged(); i++) await delay(10);
    expect(fs.readdirSync(archive)).toEqual(existing ? ["upload.jpg"] : []);
    if (existing) expect(fs.readFileSync(file, "utf8")).toBe("original");
  });

  test("a chunked PUT publishes the complete file and removes temporary entries", async () => {
    configure({ WEBDAV_WRITE_ENABLED: true });
    const { port } = await start();
    const saved = await request(port, "PUT", "/parts.txt", "identity", {
      ...adminHeaders, "Transfer-Encoding": "chunked",
    }, undefined, {
      sendBody(outgoing) {
        outgoing.write("first");
        outgoing.end(" second");
      },
    });
    expect(saved.statusCode).toBe(201);
    expect(fs.readdirSync(archive)).toEqual(["parts.txt"]);
    expect(fs.readFileSync(path.join(archive, "parts.txt"), "utf8")).toBe("first second");
  });

  test("case-only MOVE preserves the source content", async () => {
    configure({ WEBDAV_WRITE_ENABLED: true });
    fs.writeFileSync(path.join(archive, "Mixed.txt"), "original");
    const { port } = await start();
    const result = await request(port, "MOVE", "/Mixed.txt", "identity", {
      ...adminHeaders, Destination: `http://127.0.0.1:${port}/mixed.txt`, Overwrite: "T",
    });
    expect([201, 204]).toContain(result.statusCode);
    expect(fs.readdirSync(archive)).toEqual(["mixed.txt"]);
    expect(fs.readFileSync(path.join(archive, "mixed.txt"), "utf8")).toBe("original");
  });

  test("PUT keeps the previous image readable until upload completion", async () => {
    configure({ WEBDAV_WRITE_ENABLED: true });
    const file = path.join(archive, "page.jpg");
    fs.writeFileSync(file, "original image");
    const { port } = await start();
    const first = "abc";
    const rest = " remaining bytes";
    let upload;
    const saved = request(port, "PUT", "/page.jpg", "identity", {
      ...adminHeaders, "Content-Length": Buffer.byteLength(first + rest),
    }, undefined, {
      sendBody(outgoing) {
        upload = outgoing;
        upload.write(first);
      },
    });
    try {
      for (let attempt = 0; attempt < 100 && fs.readdirSync(archive).length === 1; attempt++) {
        await delay(10);
      }
      expect(fs.readdirSync(archive).length).toBeGreaterThan(1);
      const during = await request(port, "GET", "/page.jpg", "identity");
      expect(during.body.toString()).toBe("original image");
      const listing = await request(port, "PROPFIND", "/", "identity", { Depth: "1" });
      expect(listing.body.toString()).not.toContain(".webdav-write-");
    } finally {
      upload.end(rest);
      expect((await saved).statusCode).toBe(200);
    }
    const after = await request(port, "HEAD", "/page.jpg", "identity");
    expect(after.headers["content-length"]).toBe(String(first.length + rest.length));
    expect((await request(port, "GET", "/page.jpg", "identity")).body.toString()).toBe(first + rest);
  });

  test("MOVE replaces WebP and original validators even when size and mtime match", async () => {
    configure({ WEBDAV_WRITE_ENABLED: true });
    const cache = fs.mkdirSync(path.join(fixtureRoot, "cache"), { recursive: true });
    const incoming = fs.mkdirSync(path.join(archive, "incoming"), { recursive: true });
    const destination = path.join(archive, "cover.png");
    const source = path.join(incoming, "cover.png");
    const timestamp = new Date("2025-01-01T00:00:00Z");
    for (const [filename, background] of [[destination, "red"], [source, "blue"]]) {
      await sharp({ create: { width: 48, height: 48, channels: 3, background } })
        .png({ compressionLevel: 0 })
        .toFile(filename);
      fs.utimesSync(filename, timestamp, timestamp);
    }
    const oldStat = fs.statSync(destination);
    const replacement = fs.readFileSync(source);
    expect(fs.statSync(source).mtimeMs).toBe(oldStat.mtimeMs);
    expect(replacement.length).toBe(oldStat.size);

    const loaded = await start({
      settings: { IMAGE_CONVERSION_ENABLED: true, PRELOAD_ENABLED: true, CACHE_MIN_SIZE: 1024 },
    }, cache);
    const get = (method, headers) => request(loaded.port, method, "/cover.png", "identity", headers);
    await loaded.preload(archive, cache, 640, 70);
    loaded.config.PRELOAD_ENABLED = false;
    loaded.memoryCache.clearFolder(archive);
    const oldWebp = await get("GET");
    expect(oldWebp.headers["content-type"]).toBe("image/webp");
    expect(oldWebp.headers.etag).toBeDefined();
    loaded.config.IMAGE_CONVERSION_ENABLED = false;
    const oldOriginal = await get("HEAD");
    loaded.config.IMAGE_CONVERSION_ENABLED = true;

    const moved = await request(loaded.port, "MOVE", "/incoming/cover.png", "identity", {
      ...adminHeaders, Destination: `http://127.0.0.1:${loaded.port}/cover.png`, Overwrite: "T",
    });
    expect(moved.statusCode).toBe(204);
    expect(fs.statSync(destination).mtimeMs).toBe(oldStat.mtimeMs);
    const newWebp = await get("GET", { "If-None-Match": oldWebp.headers.etag });
    expect(newWebp.statusCode).toBe(200);
    expect(newWebp.body.subarray(8, 12).toString()).toBe("WEBP");
    expect(newWebp.body).not.toEqual(oldWebp.body);

    loaded.config.IMAGE_CONVERSION_ENABLED = false;
    const newOriginal = await get("GET", { "If-None-Match": oldOriginal.headers.etag });
    expect(newOriginal.statusCode).toBe(200);
    expect(newOriginal.headers["last-modified"]).toBe(oldOriginal.headers["last-modified"]);
    expect(newOriginal.headers.etag).not.toBe(oldOriginal.headers.etag);
    expect(newOriginal.body).toEqual(replacement);
  });

  test("enabled request limits apply to the socket peer and reset at the window boundary", async () => {
    fs.writeFileSync(path.join(archive, "book.txt"), "hello");
    const { port, config } = await start({
      settings: { RATE_LIMIT_ENABLED: true, RATE_LIMIT_REQUESTS: 2, RATE_LIMIT_WINDOW_MS: 600 },
    });
    const get = (headers) => request(port, "GET", "/book.txt", "identity", headers);
    expect((await get()).statusCode).toBe(200);
    expect((await get()).statusCode).toBe(200);
    const blocked = await get({ "X-Forwarded-For": "198.51.100.1" });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers["retry-after"]).toBe("1");
    await delay(650);
    expect((await get()).statusCode).toBe(200);
    expect((await get()).statusCode).toBe(200);
    expect((await get()).statusCode).toBe(429);
    config.EMERGENCY_DISABLE_RATE_LIMIT = true;
    expect((await get()).statusCode).toBe(200);
  });

  test("reader quality changes convert once per quality and leave the server default intact", async () => {
    const file = path.join(archive, "quality.png");
    const pixels = Buffer.alloc(128 * 128 * 3);
    for (let i = 0; i < pixels.length; i++) pixels[i] = (i * 13 + (i >> 5)) % 256;
    await sharp(pixels, { raw: { width: 128, height: 128, channels: 3 } }).png().toFile(file);
    const transformer = jest.fn((...args) => sharp(...args));
    const { port } = await start({
      settings: { IMAGE_CONVERSION_ENABLED: true, PRELOAD_ENABLED: false, DEFAULT_QUALITY: 10 },
      sharpFactory: transformer,
    });
    const get = (query = "") => request(port, "GET", "/quality.png" + query, "identity");
    const original = await get();
    const low = await get("?q=30");
    const high = await get("?q=90");
    for (const response of [original, low, high]) {
      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toBe("image/webp");
    }
    expect(low.body.equals(original.body)).toBe(false);
    expect(high.body.equals(low.body)).toBe(false);
    const cachedLow = await get("?q=30");
    const cachedHigh = await get("?q=90");
    expect(cachedLow.body).toEqual(low.body);
    expect(cachedHigh.body).toEqual(high.body);
    expect(cachedLow.headers.etag).toBeDefined();
    expect(cachedHigh.headers.etag).toBeDefined();
    expect(cachedHigh.headers.etag).not.toBe(cachedLow.headers.etag);
    expect((await get()).body).toEqual(original.body);
    expect(transformer).toHaveBeenCalledTimes(3);
  });

  test("reader templates apply size, quality, and mode together and cache each variant", async () => {
    await sharp({ create: { width: 1600, height: 1200, channels: 3, background: "navy" } })
      .png().toFile(path.join(archive, "templates.png"));
    const encode = jest.fn();
    const sharpFactory = jest.fn((...args) => {
      const image = sharp(...args);
      const webp = image.webp.bind(image);
      image.webp = (options) => {
        encode(options);
        return webp(options);
      };
      return image;
    });
    const { port } = await start({
      settings: {
        IMAGE_CONVERSION_ENABLED: true, PRELOAD_ENABLED: false, PHOTO_SIZE: 640,
        DEFAULT_QUALITY: 10, IMAGE_MODE: 1, WEBP_EFFORT: 3, WEBP_EFFORT_FAST: 4,
      },
      sharpFactory,
    });
    const get = (query = "", method = "GET", headers) =>
      request(port, method, "/templates.png" + query, "identity", headers);
    const expectWebpSize = async (response, width, height) => {
      expect(response.statusCode).toBe(200);
      expect(await sharp(response.body).metadata()).toEqual(expect.objectContaining({
        format: "webp", width, height,
      }));
    };

    const defaults = await get();
    await expectWebpSize(defaults, 640, 480);
    const smallest = await get("?template=smallest&q=90&w=100");
    await expectWebpSize(smallest, 853, 640);
    const small = await get("?template=small");
    await expectWebpSize(small, 720, 540);
    const query = "?template=medium&q=90&w=100";
    const cold = await get(query, "HEAD");
    expect(cold.statusCode).toBe(200);
    expect(cold.headers["content-type"]).toBe("image/webp");
    expect(cold.headers["content-length"]).toBeUndefined();
    expect(encode).toHaveBeenCalledTimes(3);

    const [medium, repeated] = await Promise.all([get(query), get("?template=medium")]);
    await expectWebpSize(medium, 1387, 1040);
    expect(repeated.body).toEqual(medium.body);
    expect(encode.mock.calls.map(([{ quality, effort, smartSubsample, smartDeblock }]) =>
      [quality, effort, smartSubsample, smartDeblock])).toEqual([
      [10, 4, false, false],
      [10, 6, true, true],
      [30, 4, false, false],
      [50, 3, true, false],
    ]);
    const cached = await get(query);
    expect(cached.body).toEqual(medium.body);
    const warm = await get(query, "HEAD");
    expect(warm.headers["content-length"]).toBe(String(medium.body.length));
    expect(warm.headers.etag).toBeDefined();
    expect(warm.headers.etag).toBe(cached.headers.etag);
    expect((await get(query, "HEAD", { "If-None-Match": warm.headers.etag })).statusCode).toBe(304);

    const defaultHead = await get("", "HEAD");
    const smallestHead = await get("?template=smallest", "HEAD");
    expect(new Set([defaultHead.headers.etag, smallestHead.headers.etag, warm.headers.etag]).size).toBe(3);
    for (const unknown of ["", "?template=Medium", "?template=__proto__", "?template=medium&template=hq"]) {
      const response = await get(unknown);
      expect(response.body).toEqual(defaults.body);
      expect(response.headers.etag).toBe(defaultHead.headers.etag);
    }
    expect(encode).toHaveBeenCalledTimes(4);

    const legacy = await get("?w=200&q=60");
    const unknownTemplate = await get("?template=unknown&w=200&q=60");
    await expectWebpSize(legacy, 200, 150);
    expect(unknownTemplate.body).toEqual(legacy.body);
    expect(encode).toHaveBeenCalledTimes(5);
  });

  test("cold HEAD does not convert, simultaneous small-image GETs convert once, and warm HEAD matches GET", async () => {
    const file = path.join(archive, "cover.jpg");
    await sharp({ create: { width: 120, height: 160, channels: 3, background: "#4388aa" } })
      .jpeg().toFile(file);
    let signalStart;
    const rendering = new Promise((resolve) => { signalStart = resolve; });
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const transformerFactory = jest.fn((...args) => {
      const image = sharp(...args);
      const pipe = image.pipe.bind(image);
      image.pipe = (target) => {
        signalStart();
        gate.then(() => pipe(target));
        return target;
      };
      return image;
    });

    const loaded = await start({
      settings: { IMAGE_CONVERSION_ENABLED: true, PRELOAD_ENABLED: false },
      sharpFactory: transformerFactory,
    });
    const imageUrl = "/cover.jpg?q=65&w=110";
    const get = (method, headers) => request(loaded.port, method, imageUrl, "identity", headers);
    const cold = await get("HEAD");
    expect(cold.statusCode).toBe(200);
    expect(cold.headers["content-type"]).toBe("image/webp");
    expect(cold.headers["content-length"]).toBeUndefined();
    expect(transformerFactory).not.toHaveBeenCalled();

    const first = get("GET");
    await rendering;
    const originalGet = loaded.memoryCache.get.bind(loaded.memoryCache);
    let observed;
    const secondArrived = new Promise((resolve) => { observed = resolve; });
    const cacheSpy = jest.spyOn(loaded.memoryCache, "get").mockImplementation((...args) => {
      observed();
      return originalGet(...args);
    });
    const second = get("GET");
    try {
      await secondArrived;
    } finally {
      release();
      cacheSpy.mockRestore();
    }
    const [firstImage, secondImage] = await Promise.all([first, second]);
    expect(firstImage.body.subarray(8, 12).toString()).toBe("WEBP");
    expect(secondImage.body).toEqual(firstImage.body);
    expect(transformerFactory).toHaveBeenCalledTimes(1);
    const warm = await get("HEAD");
    expect(warm.body).toHaveLength(0);
    expect(warm.statusCode).toBe(200);
    for (const name of ["content-type", "content-length", "last-modified", "etag"]) {
      expect(warm.headers[name]).toBe(secondImage.headers[name]);
    }
    expect((await get("HEAD", { "If-None-Match": warm.headers.etag })).statusCode).toBe(304);
    const partial = await get("GET", { Range: "bytes=0-15" });
    expect(partial.statusCode).toBe(206);
    expect(partial.body).toEqual(firstImage.body.subarray(0, 16));
    expect(loaded.stats.recordImageTransfer).toHaveBeenCalledWith(expect.objectContaining({
      partial: true, optimizedBytes: 16, cacheHit: true,
    }));
  });

  test("preloading uses the same disk minimum as GET and cached HEAD works from disk", async () => {
    const cache = fs.mkdirSync(path.join(fixtureRoot, "cache"), { recursive: true });
    const small = path.join(archive, "small.jpg");
    const large = path.join(archive, "large.jpg");
    await sharp({ create: { width: 30, height: 40, channels: 3, background: "navy" } })
      .jpeg().toFile(small);
    const { randomBytes } = require("node:crypto");
    await sharp(randomBytes(100 * 100 * 3), { raw: { width: 100, height: 100, channels: 3 } })
      .jpeg({ quality: 90 }).toFile(large);
    expect(fs.statSync(small).size).toBeLessThan(1024);
    expect(fs.statSync(large).size).toBeGreaterThan(1024);
    const loaded = await start({
      settings: { IMAGE_CONVERSION_ENABLED: true, PRELOAD_ENABLED: true, CACHE_MIN_SIZE: 1024 },
    }, cache);
    await loaded.preload(archive, cache, 640, 70);
    expect(loaded.memoryCache.getStats().totalEntries).toBe(2);
    expect(fs.readdirSync(cache)).toHaveLength(1);
    loaded.memoryCache.clearFolder(archive);
    const cold = await request(loaded.port, "HEAD", "/small.jpg", "identity");
    expect(cold.headers["content-length"]).toBeUndefined();
    const head = await request(loaded.port, "HEAD", "/large.jpg", "identity");
    const get = await request(loaded.port, "GET", "/large.jpg", "identity");
    expect(head.statusCode).toBe(200);
    expect(get.body.subarray(8, 12).toString()).toBe("WEBP");
    expect(head.headers["content-length"]).toBe(String(get.body.length));
    expect(head.headers.etag).toBe(get.headers.etag);
  });

  test("a full page GET warms only its next pages in natural order", async () => {
    const jpeg = await sharp({ create: { width: 300, height: 400, channels: 3, background: "navy" } })
      .jpeg().toBuffer();
    for (const name of ["img10.jpg", "img1.jpg", "img3.jpg", "img2.jpg", "img11.jpg"]) {
      fs.writeFileSync(path.join(archive, name), jpeg);
    }
    const sharpFactory = jest.fn(sharp);
    const loaded = await start({
      settings: { IMAGE_CONVERSION_ENABLED: true, PRELOAD_ENABLED: true, PRELOAD_MAX_FILES: 2, DEFAULT_QUALITY: 10 },
      sharpFactory,
    });
    const get = (method, url) => request(loaded.port, method, url, "identity");
    const thumbnail = await get("GET", "/img1.jpg?w=240");
    expect(thumbnail.statusCode).toBe(200);
    expect(loaded.memoryCache.getStats().preloadingFolders).toEqual([]);
    const template = await get("GET", "/img1.jpg?template=smallest");
    expect(template.statusCode).toBe(200);
    expect(loaded.memoryCache.getStats().preloadingFolders).toEqual([]);
    const page = await get("GET", "/img2.jpg");
    expect(page.statusCode).toBe(200);
    for (let attempt = 0; attempt < 100 && loaded.memoryCache.getStats().preloadingFolders.length; attempt++) {
      await delay(10);
    }
    expect(loaded.memoryCache.getStats().preloadingFolders).toEqual([]);
    expect(sharpFactory.mock.calls.map(([file]) => path.basename(file)).sort())
      .toEqual(["img1.jpg", "img1.jpg", "img10.jpg", "img2.jpg", "img3.jpg"]);
    for (const name of ["img3.jpg", "img10.jpg"]) {
      expect((await get("HEAD", `/${name}`)).headers["content-length"]).toBeDefined();
    }
    for (const name of ["img1.jpg", "img11.jpg"]) {
      expect((await get("HEAD", `/${name}`)).headers["content-length"]).toBeUndefined();
    }
  });

  test("WebP revalidation uses the variant ETag even when the source timestamp is unchanged", async () => {
    const filename = path.join(archive, "cover.jpg");
    await sharp({ create: { width: 200, height: 160, channels: 3, background: "navy" } })
      .jpeg().toFile(filename);
    const originalModified = fs.statSync(filename).mtime.toUTCString();
    const { port, config } = await start({
      settings: { IMAGE_CONVERSION_ENABLED: true, PRELOAD_ENABLED: false },
    });
    const get = (method, headers) => request(port, method, "/cover.jpg", "identity", headers);
    const dateCondition = { "If-Modified-Since": originalModified };
    const coldHead = await get("HEAD", dateCondition);
    expect(coldHead.statusCode).toBe(200);
    expect(coldHead.headers["last-modified"]).toBeUndefined();
    expect((await get("GET", dateCondition)).headers["last-modified"]).toBeUndefined();
    const previous = await get("HEAD");
    expect(previous.headers.etag).toBeDefined();
    expect((await get("GET", { "If-None-Match": previous.headers.etag })).statusCode).toBe(304);

    config.PHOTO_SIZE = 120;
    expect((await get("GET", dateCondition)).statusCode).toBe(200);
    const current = await get("GET", dateCondition);
    expect(current.statusCode).toBe(200);
    expect(current.headers["last-modified"]).toBeUndefined();
    expect(current.headers.etag).toBeDefined();
    expect(current.headers.etag).not.toBe(previous.headers.etag);
    expect((await get("HEAD", { "If-None-Match": previous.headers.etag })).statusCode).toBe(200);
    expect((await get("HEAD", { "If-None-Match": current.headers.etag })).statusCode).toBe(304);

    const range = { Range: "bytes=0-15" };
    for (const oldValidator of [originalModified, previous.headers.etag]) {
      const full = await get("GET", { ...range, "If-Range": oldValidator });
      expect(full.statusCode).toBe(200);
      expect(full.body).toEqual(current.body);
    }
    const partial = await get("GET", { ...range, "If-Range": current.headers.etag });
    expect(partial.statusCode).toBe(206);
    expect(partial.body).toEqual(current.body.subarray(0, 16));
  });
});
