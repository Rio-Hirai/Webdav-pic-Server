const fs = require("node:fs/promises");
const { constants } = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { Writable } = require("node:stream");
const { Errors, Path, PhysicalFileSystem } = require("webdav-server").v2;

const STAGING_PREFIX = ".webdav-write-";
const STAGING_NAME = /^\.webdav-write-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function isDavWriteStagingName(name) {
  return STAGING_NAME.test(name);
}

function containsPath(parent, child) {
  const relative = path.relative(parent, child);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

async function statEntry(file) {
  try {
    return await fs.lstat(file, { bigint: true });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return null;
  }
}

async function canonicalEntry(file) {
  try {
    const parent = await fs.realpath(path.dirname(file));
    return path.join(parent, path.basename(file));
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    return path.resolve(file);
  }
}

async function canonicalResource(file) {
  try {
    return await fs.realpath(file);
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    return canonicalEntry(file);
  }
}

function sameFile(source, destination) {
  return source && destination && source.ino !== 0n &&
    source.ino === destination.ino && source.dev === destination.dev;
}

async function createStagingDirectory(destination) {
  const directory = path.join(path.dirname(destination), STAGING_PREFIX + randomUUID());
  await fs.mkdir(directory, { mode: 0o700 });
  return directory;
}

function warnCleanup(file, error) {
  if (error.code !== "ENOENT") {
    process.emitWarning(`WebDAV write staging retained at ${file}: ${error.message}`);
  }
}

async function moveReplacingDirectory(source, destination) {
  const directory = await createStagingDirectory(destination);
  const backup = path.join(directory, "previous");
  let retainBackup = false;
  try {
    await fs.rename(destination, backup);
    try {
      await fs.rename(source, destination);
    } catch (moveError) {
      try {
        if (await statEntry(destination)) throw Errors.ResourceAlreadyExists;
        await fs.rename(backup, destination);
      } catch (restoreError) {
        retainBackup = true;
        warnCleanup(backup, restoreError);
        throw new AggregateError([moveError, restoreError], "WebDAV MOVE could not restore the destination");
      }
      throw moveError;
    }
    try {
      await fs.rm(backup, { recursive: true });
    } catch (error) {
      retainBackup = true;
      warnCleanup(backup, error);
    }
  } finally {
    if (!retainBackup) await fs.rmdir(directory).catch((error) => warnCleanup(directory, error));
  }
}

class SafePhysicalFileSystem extends PhysicalFileSystem {
  #mutations = new Set();
  #pendingCreations = new WeakSet();

  async #acquireMutation(files, context) {
    const canonical = await Promise.all(files.map(canonicalEntry));
    const paths = [...files, ...canonical];
    for (const mutation of this.#mutations) {
      if (context && mutation.context === context) continue;
      if (paths.some((file) => mutation.paths.some((held) => containsPath(held, file) || containsPath(file, held)))) {
        throw Errors.Locked;
      }
    }
    const mutation = { context, paths };
    this.#mutations.add(mutation);
    return () => this.#mutations.delete(mutation);
  }

  _readDir(davPath, ctx, callback) {
    super._readDir(davPath, ctx, (error, names) => {
      if (error) return callback(error);
      callback(null, names.filter((name) => !isDavWriteStagingName(name)));
    });
  }

  _create(davPath, ctx, callback) {
    const request = ctx.context.request;
    if (request?.method === "PUT" && ctx.type.isFile) {
      // The DAV command creates new files before it starts reading their bodies.
      // Defer the physical creation until the staged upload is complete.
      this.#pendingCreations.add(request);
      return callback(null);
    }
    const { realPath } = this.getRealPath(davPath);
    this.#acquireMutation([realPath], ctx.context).then((release) => {
      super._create(davPath, ctx, (error) => {
        release();
        callback(error);
      });
    }, callback);
  }

  _delete(davPath, ctx, callback) {
    const { realPath } = this.getRealPath(davPath);
    this.#acquireMutation([realPath], ctx.context).then((release) => {
      super._delete(davPath, ctx, (error) => {
        release();
        callback(error);
      });
    }, callback);
  }

  copy(context, from, to, ...options) {
    const callbackIndex = options.findLastIndex((option) => typeof option === "function");
    const callback = options[callbackIndex];
    this.#copy(context, from, to, options, callbackIndex).then((overwritten) => callback(null, overwritten), callback);
  }

  async #copy(context, from, to, options, callbackIndex) {
    const source = this.getRealPath(new Path(from)).realPath;
    const destination = this.getRealPath(new Path(to)).realPath;
    const release = await this.#acquireMutation([destination], context);
    try {
      const [actualSource, actualDestination] = await Promise.all([
        canonicalResource(source),
        canonicalResource(destination),
      ]);
      if (containsPath(actualSource, actualDestination) || containsPath(actualDestination, actualSource)) {
        throw Errors.Forbidden;
      }
      const [sourceEntry, destinationEntry] = await Promise.all([
        statEntry(actualSource), statEntry(actualDestination),
      ]);
      if (sameFile(sourceEntry, destinationEntry)) throw Errors.Forbidden;
      return await new Promise((resolve, reject) => {
        options[callbackIndex] = (error, overwritten) => {
          if (error) reject(error);
          else resolve(overwritten);
        };
        super.copy(context, from, to, ...options);
      });
    } finally {
      release();
    }
  }

  _move(from, to, ctx, callback) {
    this.#move(from, to, ctx).then((overwritten) => callback(null, overwritten), callback);
  }

  async #move(from, to, ctx) {
    const source = this.getRealPath(from).realPath;
    const destination = this.getRealPath(to).realPath;
    if (from.isRoot() || to.isRoot() || source === destination) throw Errors.Forbidden;

    const release = await this.#acquireMutation([source, destination], ctx.context);
    try {
      const [sourceEntry, destinationEntry, actualSource, actualDestination] = await Promise.all([
        statEntry(source),
        statEntry(destination),
        canonicalEntry(source),
        canonicalEntry(destination),
      ]);
      if (!sourceEntry) throw Errors.ResourceNotFound;
      if (destinationEntry && !ctx.overwrite) throw Errors.ResourceAlreadyExists;

      const samePath = path.relative(actualSource, actualDestination) === "";
      if (!samePath && (containsPath(actualSource, actualDestination) || containsPath(actualDestination, actualSource))) {
        throw Errors.Forbidden;
      }

      // Native file replacement preserves the destination when rename fails.
      // Case-only renames must also start without moving the destination aside.
      if (!destinationEntry || sameFile(sourceEntry, destinationEntry) ||
          samePath || (!sourceEntry.isDirectory() && !destinationEntry.isDirectory())) {
        await fs.rename(source, destination);
      } else {
        if (destinationEntry.isDirectory()) await this.#checkMoveDestinationLocks(to, ctx.context);
        await moveReplacingDirectory(source, destination);
      }
      this.#moveResources(from.toString(), to.toString());
      return Boolean(destinationEntry);
    } finally {
      release();
    }
  }

  async #checkMoveDestinationLocks(destination, context) {
    if (context.user?.isAdministrator) return;
    const prefix = destination.toString() + "/";
    for (const key of Object.keys(this.resources)) {
      if (!key.startsWith(prefix)) continue;
      await new Promise((resolve, reject) => {
        this.isLocked(context, key, (error, locked) => {
          if (error || locked) reject(error || Errors.Locked);
          else resolve();
        });
      });
    }
  }

  #moveResources(from, to) {
    const within = (key, base) => key === base || key.startsWith(base + "/");
    const entries = Object.entries(this.resources);
    for (const [key] of entries) {
      if (within(key, from) || within(key, to)) delete this.resources[key];
    }
    for (const [key, resource] of entries) {
      if (within(key, from)) this.resources[to + key.slice(from.length)] = resource;
    }
  }

  _openWriteStream(davPath, ctx, callback) {
    const request = ctx.context.request;
    if (request?.method !== "PUT") return super._openWriteStream(davPath, ctx, callback);
    this.#openPut(davPath, ctx, request).then((stream) => callback(null, stream), callback);
  }

  async #openPut(davPath, ctx, request) {
    const { realPath } = this.getRealPath(davPath);
    const release = await this.#acquireMutation([realPath], ctx.context);
    let releaseTarget;
    let directory;
    let stagedFile;
    let file;
    let cleanupTask;
    const cleanup = () => {
      cleanupTask ??= (async () => {
        try {
          if (file) await file.close().catch((error) => warnCleanup(stagedFile, error));
          if (stagedFile) await fs.unlink(stagedFile).catch((error) => warnCleanup(stagedFile, error));
          if (directory) await fs.rmdir(directory).catch((error) => warnCleanup(directory, error));
        } finally {
          releaseTarget?.();
          release();
        }
      })();
      return cleanupTask;
    };

    try {
      const entry = await statEntry(realPath);
      const creating = this.#pendingCreations.has(request);
      if (creating && entry) throw Errors.ResourceAlreadyExists;
      if (!creating && !entry) throw Errors.ResourceNotFound;

      let destination = realPath;
      if (entry?.isSymbolicLink()) {
        destination = await fs.realpath(realPath);
        releaseTarget = await this.#acquireMutation([destination], ctx.context);
      }
      const previous = entry?.isSymbolicLink() ? await statEntry(destination) : entry;
      if (previous && !previous.isFile()) throw Errors.Forbidden;
      if (previous) await fs.access(destination, constants.W_OK);

      directory = await createStagingDirectory(destination);
      stagedFile = path.join(directory, "upload");
      const mode = previous ? Number(previous.mode & 0o777n) : 0o666;
      file = await fs.open(stagedFile, "wx", mode);
      if (previous) await file.chmod(mode);

      let completion;
      const stream = new Writable({
        write(chunk, _encoding, done) {
          file.writeFile(chunk).then(() => done(), done);
        },
        final: (done) => {
          completion = (async () => {
            await file.sync();
            await file.close();
            if (stream.destroyed || !request.complete) throw new Error("Incomplete WebDAV PUT");
            if (creating && await statEntry(destination)) throw Errors.ResourceAlreadyExists;
            if (stream.destroyed) throw new Error("Interrupted WebDAV PUT");
            await fs.rename(stagedFile, destination);
            this.getPropertyFromResource(davPath, ctx, "props", () => {});
            await cleanup();
          })();
          completion.then(() => done(), done);
        },
        destroy(error, done) {
          request.off("close", abortIncomplete);
          request.off("error", abort);
          Promise.resolve(completion).catch(() => {}).then(cleanup).then(() => done(error), done);
        },
      });
      const abort = (error) => stream.destroy(error);
      const abortIncomplete = () => {
        if (!request.complete) abort(new Error("Incomplete WebDAV PUT"));
      };
      request.once("close", abortIncomplete);
      request.once("error", abort);
      if (request.destroyed) setImmediate(abortIncomplete);
      return stream;
    } catch (error) {
      await cleanup();
      throw error;
    }
  }
}

module.exports = { SafePhysicalFileSystem, isDavWriteStagingName };
