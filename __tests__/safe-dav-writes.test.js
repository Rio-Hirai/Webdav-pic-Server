const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { finished } = require("node:stream/promises");
const { Errors, ResourceType, WebDAVServer } = require("webdav-server").v2;
const { SafePhysicalFileSystem, isDavWriteStagingName } = require("../.core/safe-dav-writes");

const fixturePrefix = "webdav-safe-writes-test-";

function putContext(server) {
  const context = server.createExternalContext();
  context.request = Object.assign(new EventEmitter(), { method: "PUT", complete: false });
  return context;
}

function copyResource(fileSystem, context, from, to, overwrite) {
  return new Promise((resolve, reject) => {
    fileSystem.resource(context, from).copy(to, overwrite, (error, overwritten) => {
      if (error) reject(error);
      else resolve(overwritten);
    });
  });
}

function write(stream, data) {
  return new Promise((resolve, reject) => {
    stream.write(data, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

describe("safe WebDAV writes", () => {
  let root;
  let server;
  let fileSystem;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), fixturePrefix));
    server = new WebDAVServer();
    fileSystem = new SafePhysicalFileSystem(root);
    server.setFileSystemSync("/", fileSystem);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    const resolved = path.resolve(root);
    if (path.dirname(resolved) !== path.resolve(os.tmpdir()) ||
        !path.basename(resolved).startsWith(fixturePrefix)) {
      throw new Error(`Unexpected test directory: ${resolved}`);
    }
    await fs.rm(resolved, { recursive: true, force: true });
  });

  test("an unsuccessful file MOVE leaves both paths untouched", async () => {
    const source = path.join(root, "source.txt");
    const destination = path.join(root, "destination.txt");
    await fs.writeFile(source, "source");
    await fs.writeFile(destination, "previous");
    const failure = Object.assign(new Error("Sharing violation"), { code: "EPERM" });
    jest.spyOn(fs, "rename").mockRejectedValueOnce(failure);

    await expect(fileSystem.moveAsync(server.createExternalContext(), "/source.txt", "/destination.txt", true))
      .rejects.toBe(failure);
    expect(await fs.readFile(source, "utf8")).toBe("source");
    expect(await fs.readFile(destination, "utf8")).toBe("previous");
    expect((await fs.readdir(root)).sort()).toEqual(["destination.txt", "source.txt"]);
  });

  test("directory MOVE restores its overwritten tree after a rename failure and can be retried", async () => {
    const source = path.join(root, "source");
    const destination = path.join(root, "destination");
    await fs.mkdir(source);
    await fs.mkdir(path.join(destination, "nested"), { recursive: true });
    await fs.writeFile(path.join(source, "new.txt"), "source");
    await fs.writeFile(path.join(destination, "nested", "old.txt"), "previous");
    const rename = fs.rename;
    const failure = Object.assign(new Error("Cross-device link"), { code: "EXDEV" });
    const mock = jest.spyOn(fs, "rename").mockImplementation((from, to) => {
      if (from === source && to === destination) return Promise.reject(failure);
      return rename(from, to);
    });

    await expect(fileSystem.moveAsync(server.createExternalContext(), "/source", "/destination", true))
      .rejects.toBe(failure);
    expect(await fs.readFile(path.join(source, "new.txt"), "utf8")).toBe("source");
    expect(await fs.readFile(path.join(destination, "nested", "old.txt"), "utf8")).toBe("previous");
    expect((await fs.readdir(root)).sort()).toEqual(["destination", "source"]);

    mock.mockRestore();
    await expect(fileSystem.moveAsync(server.createExternalContext(), "/source", "/destination", true)).resolves.toBe(true);
    expect(await fs.readFile(path.join(destination, "new.txt"), "utf8")).toBe("source");
    expect(await fs.readdir(destination)).toEqual(["new.txt"]);
    expect(await fs.readdir(root)).toEqual(["destination"]);
  });

  test("directory MOVE keeps the backup if a new destination appears before rollback", async () => {
    const source = path.join(root, "source");
    const destination = path.join(root, "destination");
    await fs.mkdir(source);
    await fs.mkdir(destination);
    await fs.writeFile(path.join(destination, "old.txt"), "previous");
    const rename = fs.rename;
    jest.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (from === source && to === destination) {
        await fs.mkdir(destination);
        await fs.writeFile(path.join(destination, "other.txt"), "external change");
        throw new Error("Rename failed");
      }
      return rename(from, to);
    });
    const warning = jest.spyOn(process, "emitWarning").mockImplementation(() => {});

    await expect(fileSystem.moveAsync(server.createExternalContext(), "/source", "/destination", true))
      .rejects.toThrow("could not restore the destination");
    const [staging] = (await fs.readdir(root)).filter(isDavWriteStagingName);
    expect(await fs.readFile(path.join(root, staging, "previous", "old.txt"), "utf8")).toBe("previous");
    expect(await fs.readFile(path.join(destination, "other.txt"), "utf8")).toBe("external change");
    expect(warning).toHaveBeenCalledWith(expect.stringContaining(staging));
  });

  test.each([false, true])("aborted PUT removes its staging file (destination exists: %s)", async (exists) => {
    const destination = path.join(root, "book.txt");
    if (exists) await fs.writeFile(destination, "previous");
    const context = putContext(server);
    const { stream, created } = await fileSystem.openWriteStreamAsync(
      context, "/book.txt", exists ? "canCreate" : "mustCreate", false, 20,
    );
    const failure = expect(finished(stream)).rejects.toThrow("Incomplete WebDAV PUT");
    expect(Boolean(created)).toBe(!exists);
    await write(stream, "partial");
    if (exists) expect(await fs.readFile(destination, "utf8")).toBe("previous");
    else await expect(fs.stat(destination)).rejects.toHaveProperty("code", "ENOENT");
    expect(await fileSystem.readDirAsync(server.createExternalContext(), "/"))
      .toEqual(exists ? ["book.txt"] : []);

    context.request.emit("close");
    await failure;
    expect(await fs.readdir(root)).toEqual(exists ? ["book.txt"] : []);
  });

  test("PUT reports a replacement failure, preserves the old bytes, and can be retried", async () => {
    const destination = path.join(root, "book.txt");
    await fs.writeFile(destination, "previous");
    const failure = Object.assign(new Error("Sharing violation"), { code: "EPERM" });
    jest.spyOn(fs, "rename").mockRejectedValueOnce(failure);

    const save = async () => {
      const context = putContext(server);
      const { stream } = await fileSystem.openWriteStreamAsync(context, "/book.txt", "canCreate", false, 11);
      await write(stream, "new ");
      context.request.complete = true;
      stream.end("content");
      await finished(stream);
    };
    await expect(save()).rejects.toBe(failure);
    expect(await fs.readFile(destination, "utf8")).toBe("previous");
    expect(await fs.readdir(root)).toEqual(["book.txt"]);

    await save();
    expect(await fs.readFile(destination, "utf8")).toBe("new content");
    expect(await fs.readdir(root)).toEqual(["book.txt"]);
  });

  test("MOVE, DELETE and overwrite COPY cannot disturb a staged PUT under their destination or source tree", async () => {
    await fs.mkdir(path.join(root, "books"));
    await fs.mkdir(path.join(root, "source"));
    const context = putContext(server);
    const { stream } = await fileSystem.openWriteStreamAsync(context, "/books/new.txt", "mustCreate", false, 3);
    const completion = finished(stream);
    await write(stream, "new");

    await expect(fileSystem.moveAsync(server.createExternalContext(), "/books", "/moved", true)).rejects.toBe(Errors.Locked);
    await expect(fileSystem.deleteAsync(server.createExternalContext(), "/books", -1)).rejects.toBe(Errors.Locked);
    await expect(copyResource(fileSystem, server.createExternalContext(), "/source", "/books", true)).rejects.toBe(Errors.Locked);
    await expect(fileSystem.createAsync(server.createExternalContext(), "/separate", ResourceType.Directory)).resolves.toBeUndefined();

    context.request.complete = true;
    stream.end();
    await completion;
    expect(await fs.readdir(path.join(root, "books"))).toEqual(["new.txt"]);
    expect(await fs.readFile(path.join(root, "books", "new.txt"), "utf8")).toBe("new");
  });

  test("COPY refuses to overwrite the source's parent directory", async () => {
    await fs.mkdir(path.join(root, "parent"));
    await fs.writeFile(path.join(root, "parent", "source.txt"), "source");
    await expect(copyResource(fileSystem, server.createExternalContext(), "/parent/source.txt", "/parent", true))
      .rejects.toBe(Errors.Forbidden);
    expect(await fs.readFile(path.join(root, "parent", "source.txt"), "utf8")).toBe("source");
  });

  test("COPY refuses an alias of the source file", async () => {
    const source = path.join(root, "source.txt");
    const alias = path.join(root, "alias.txt");
    await fs.writeFile(source, "source");
    await fs.link(source, alias);
    await expect(copyResource(fileSystem, server.createExternalContext(), "/source.txt", "/alias.txt", true))
      .rejects.toBe(Errors.Forbidden);
    expect(await fs.readFile(source, "utf8")).toBe("source");
    expect(await fs.readFile(alias, "utf8")).toBe("source");
  });
});
