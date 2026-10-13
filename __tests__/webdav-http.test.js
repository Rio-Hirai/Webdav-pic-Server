const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const vm = require("vm");
const zlib = require("zlib");
const { createRequire } = require("module");

function loadWebDavWithLoopbackServer(rootPath) {
  const webdavPath = path.resolve(__dirname, "..", ".core", "webdav.js");
  const realRequire = createRequire(webdavPath);
  let capturedServer;

  const httpProxy = Object.create(http);
  httpProxy.createServer = (...args) => {
    const server = http.createServer(...args);
    capturedServer = server;
    const originalListen = server.listen.bind(server);
    server.listen = (_port, callback) =>
      originalListen({ host: "127.0.0.1", port: 0 }, callback);
    return server;
  };

  const dynamicValues = {
    PHOTO_SIZE: 640,
    MAX_LIST: 1280,
    DEFAULT_QUALITY: 70,
  };
  const configMock = {
    logger: { info() {}, warn() {}, error() {} },
    getDynamicConfig(key, defaultValue) {
      return Object.prototype.hasOwnProperty.call(dynamicValues, key)
        ? dynamicValues[key]
        : defaultValue;
    },
    getCompressionEnabled: () => true,
    getCompressionThreshold: () => 0.9,
    getImageConversionEnabled: () => false,
    getCacheMinSize: () => Number.MAX_SAFE_INTEGER,
    getCacheTTL: () => 60_000,
    getServerPort: () => 0,
    getServerRootPath: () => rootPath,
    getSSLCertPath: () => "",
    getSSLKeyPath: () => "",
    getImageMode: () => 2,
    getWebpEffort: () => 1,
    getWebpEffortFast: () => 0,
    getWebpPreset: () => "default",
    getWebpReductionEffort: () => 0,
    getSharpPixelLimit: () => 50_000_000,
    sanitizeConfigForSave: (value) => value,
  };
  const statsMock = {
    recordImageTransfer() {},
    recordTextCompression() {},
    getStatsSnapshot: () => ({
      totals: { requests: 0, savedBytes: 0 },
      categories: { image: {}, text: {} },
    }),
  };
  const moduleRecord = { exports: {} };
  const customRequire = (request) => {
    if (request === "http") return httpProxy;
    if (request === "./config") return configMock;
    if (request === "./image") return {};
    if (request === "./memory-cache") return {};
    if (request === "./stats") return statsMock;
    return realRequire(request);
  };

  const source = fs.readFileSync(webdavPath, "utf8");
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
      __dirname: path.dirname(webdavPath),
      module: moduleRecord,
      process,
      require: customRequire,
      setImmediate,
      setInterval,
      setTimeout,
    },
    { filename: webdavPath }
  );

  return { webdav: moduleRecord.exports, getServer: () => capturedServer };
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

function request(port, method, requestPath, acceptEncoding, headers = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path: requestPath,
        agent: false,
        headers: {
          "Accept-Encoding": acceptEncoding,
          Connection: "close",
          ...headers,
        },
      },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            statusCode: response.statusCode,
            headers: response.headers,
            body: Buffer.concat(chunks),
          })
        );
      }
    );
    request.on("error", reject);
    request.end();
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

  test("image requests respect ETag precedence and If-Range when resuming", async () => {
    const original = await request(port, "GET", "/original.jpg", "identity");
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
