/**
 * 作品プレビュー一覧ロジックの単体テスト。
 * 受け入れ観点: 自然順・ROOT 外拒否・画像葉の readable 判定・
 * ジャンクション列挙・短命キャッシュ HIT。
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  naturalSortNames,
  toUrlPath,
  resolveUnderRoot,
  browseDirectory,
  clearBrowseCache,
  applyImageCap,
  IMAGE_HARD_CAP,
} = require("../.core/review");

describe("review helpers", () => {
  test("自然順でページ番号を並べる", () => {
    const sorted = naturalSortNames([
      "00010.jpg",
      "0002.jpg",
      "0001.jpg",
      "cover.png",
    ]);
    expect(sorted).toEqual([
      "0001.jpg",
      "0002.jpg",
      "00010.jpg",
      "cover.png",
    ]);
  });

  test("パスをセグメント単位で URL エンコードする", () => {
    expect(toUrlPath("一般コミック/作品/0001.jpg")).toBe(
      "/" +
        ["一般コミック", "作品", "0001.jpg"].map(encodeURIComponent).join("/")
    );
  });

  test.each([
    ["review/1.jpg", "/%72eview/1.jpg"],
    ["setting/1.jpg", "/%73etting/1.jpg"],
    ["icons/1.jpg", "/%69cons/1.jpg"],
    ["work/review/1.jpg", "/work/review/1.jpg"],
    ["reviewed/1.jpg", "/reviewed/1.jpg"],
    ["Review/1.jpg", "/Review/1.jpg"],
  ])("画像 URL を生成する (%s)", (relativePath, expected) => {
    expect(toUrlPath(relativePath)).toBe(expected);
  });

  test("ROOT 外パスは拒否する", () => {
    const root = path.resolve("/tmp/review-root");
    expect(resolveUnderRoot(root, "../outside")).toBeNull();
  });

  /**
   * フィクスチャ: 4 名 / cap=3。5000 件の実ファイルは作らず切り詰め規則だけ見る。
   */
  test("applyImageCap は cap 超で truncated になること", () => {
    const names = ["a.jpg", "b.jpg", "c.jpg", "d.jpg"];
    expect(applyImageCap(names, 3)).toEqual({
      names: ["a.jpg", "b.jpg", "c.jpg"],
      imageCount: 4,
      imageTruncated: true,
    });
    expect(applyImageCap(names, 10).imageTruncated).toBe(false);
    expect(IMAGE_HARD_CAP).toBe(5000);
  });
});

describe("browseDirectory", () => {
  /** @type {string} */
  let tmpRoot;

  beforeEach(() => {
    clearBrowseCache();
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "review-browse-"));
    fs.mkdirSync(path.join(tmpRoot, "cat", "work"), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, "cat", "work", "0002.jpg"), "x");
    fs.writeFileSync(path.join(tmpRoot, "cat", "work", "0001.jpg"), "x");
    fs.mkdirSync(path.join(tmpRoot, "cat", "empty-dir"));
  });

  afterEach(() => {
    clearBrowseCache();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  test("画像がある葉フォルダは readable で自然順の images を返す", async () => {
    const data = await browseDirectory({
      rootPath: tmpRoot,
      relPath: "cat/work",
    });
    expect(data.readable).toBe(true);
    expect(data.images.map((i) => i.name)).toEqual(["0001.jpg", "0002.jpg"]);
    expect(data.images[0].url).toContain(encodeURIComponent("0001.jpg"));
  });

  /**
   * フィクスチャ: 葉に x.webp と x.gif。列挙は GET 変換対象と一致（gif は対象外）。
   */
  test("webp は列挙し gif は列挙しないこと", async () => {
    fs.writeFileSync(path.join(tmpRoot, "cat", "work", "x.webp"), "x");
    fs.writeFileSync(path.join(tmpRoot, "cat", "work", "x.gif"), "x");
    const data = await browseDirectory({
      rootPath: tmpRoot,
      relPath: "cat/work",
    });
    expect(data.images.map((i) => i.name)).toContain("x.webp");
    expect(data.images.map((i) => i.name)).not.toContain("x.gif");
  });

  test("カテゴリ階層では子の表紙推定とディレクトリ一覧を返す", async () => {
    const data = await browseDirectory({
      rootPath: tmpRoot,
      relPath: "cat",
      includeCovers: true,
    });
    expect(data.readable).toBe(false);
    expect(data.dirs.map((d) => d.name).sort()).toEqual([
      "empty-dir",
      "work",
    ]);
    const work = data.dirs.find((d) => d.name === "work");
    expect(work.readable).toBe(true);
    expect(work.coverUrl).toContain("0001.jpg");
    expect(work.coverUrl).toContain("w=240");
  });

  test("includeCovers=false では表紙探索せず coverUrl を付けない", async () => {
    const data = await browseDirectory({
      rootPath: tmpRoot,
      relPath: "cat",
      includeCovers: false,
    });
    const work = data.dirs.find((d) => d.name === "work");
    expect(work.coverUrl).toBeNull();
    expect(work.readable).toBe(false);
    expect(work.imageCount).toBe(0);
  });

  /**
   * フィクスチャ: cat 直下に cover.jpg と work/。UI の「直下を読む」はこの両方を前提にする。
   */
  test("画像とサブフォルダが混在するフォルダは両方返すこと", async () => {
    fs.writeFileSync(path.join(tmpRoot, "cat", "cover.jpg"), "x");
    const data = await browseDirectory({
      rootPath: tmpRoot,
      relPath: "cat",
    });
    expect(data.dirs.length).toBeGreaterThan(0);
    expect(data.images.map((i) => i.name)).toEqual(["cover.jpg"]);
    expect(data.readable).toBe(true);
  });

  test("ディレクトリアイプのシンボリックリンクを一覧に含める", async () => {
    const target = path.join(tmpRoot, "link-target");
    const linkParent = path.join(tmpRoot, "with-link");
    fs.mkdirSync(target, { recursive: true });
    fs.mkdirSync(linkParent, { recursive: true });
    fs.writeFileSync(path.join(target, "0001.jpg"), "x");
    const linkPath = path.join(linkParent, "via-link");
    try {
      fs.symlinkSync(target, linkPath, "junction");
    } catch (e) {
      // junction 不可環境では dir symlink を試す
      fs.symlinkSync(target, linkPath, "dir");
    }
    const data = await browseDirectory({
      rootPath: tmpRoot,
      relPath: "with-link",
      includeCovers: false,
    });
    expect(data.dirs.map((d) => d.name)).toContain("via-link");
    const inside = await browseDirectory({
      rootPath: tmpRoot,
      relPath: "with-link/via-link",
      includeCovers: false,
    });
    expect(inside.readable).toBe(true);
    expect(inside.images.map((i) => i.name)).toEqual(["0001.jpg"]);
  });

  /**
   * フィクスチャ: 親/via-link → 実体に 0001.jpg。旧実装は isFile のみでカバー無し。
   */
  test("表紙探索はジャンクション配下の画像を拾うこと", async () => {
    const target = path.join(tmpRoot, "cover-target");
    const linkParent = path.join(tmpRoot, "cover-parent");
    fs.mkdirSync(target, { recursive: true });
    fs.mkdirSync(linkParent, { recursive: true });
    fs.writeFileSync(path.join(target, "0001.jpg"), "x");
    const linkPath = path.join(linkParent, "via-link");
    try {
      fs.symlinkSync(target, linkPath, "junction");
    } catch (e) {
      fs.symlinkSync(target, linkPath, "dir");
    }
    const data = await browseDirectory({
      rootPath: tmpRoot,
      relPath: "cover-parent",
      includeCovers: true,
    });
    const via = data.dirs.find((d) => d.name === "via-link");
    expect(via).toBeTruthy();
    expect(via.coverUrl).toContain("0001.jpg");
    expect(via.coverUrl).toContain("w=240");
    expect(via.readable).toBe(true);
  });

  test("短命キャッシュ HIT では同一オブジェクトを返す", async () => {
    const a = await browseDirectory({
      rootPath: tmpRoot,
      relPath: "cat",
      includeCovers: false,
    });
    const b = await browseDirectory({
      rootPath: tmpRoot,
      relPath: "cat",
      includeCovers: false,
    });
    expect(b).toBe(a);
    expect(b.dirs.map((d) => d.name).sort()).toEqual(["empty-dir", "work"]);
  });

  test("clearBrowseCache 後は再読込になる", async () => {
    const a = await browseDirectory({
      rootPath: tmpRoot,
      relPath: "cat",
      includeCovers: false,
    });
    clearBrowseCache();
    const b = await browseDirectory({
      rootPath: tmpRoot,
      relPath: "cat",
      includeCovers: false,
    });
    expect(b).not.toBe(a);
    expect(b.dirs.map((d) => d.name).sort()).toEqual(
      a.dirs.map((d) => d.name).sort()
    );
  });

  test("多数サブフォルダでも maxList まで列挙できる", async () => {
    const many = path.join(tmpRoot, "many");
    fs.mkdirSync(many, { recursive: true });
    for (let i = 0; i < 120; i++) {
      fs.mkdirSync(path.join(many, `folder-${String(i).padStart(3, "0")}`));
    }
    const data = await browseDirectory({
      rootPath: tmpRoot,
      relPath: "many",
      maxList: 100,
      includeCovers: false,
    });
    expect(data.dirs).toHaveLength(100);
    expect(data.dirs[0].name).toBe("folder-000");
  });

  test("検索は直下の名前を NFKC・小文字化・trim してから行い、検索後に上限を適用する", async () => {
    fs.mkdirSync(path.join(tmpRoot, "cat", "Ｆｏｏ２"));
    fs.mkdirSync(path.join(tmpRoot, "cat", "foo10"));
    fs.mkdirSync(path.join(tmpRoot, "cat", "other"));
    const data = await browseDirectory({
      rootPath: tmpRoot,
      relPath: "cat",
      query: " ＦＯＯ ",
      sort: "name-desc",
      maxList: 1,
    });
    expect(data.dirCount).toBe(5);
    expect(data.matchedDirCount).toBe(2);
    expect(data.dirTruncated).toBe(true);
    expect(data.dirs.map((d) => d.name)).toEqual(["foo10"]);
  });

  test("空検索は全直下ディレクトリに一致し、名前昇順を維持する", async () => {
    const data = await browseDirectory({
      rootPath: tmpRoot,
      relPath: "cat",
      query: "   ",
      sort: "name-asc",
    });
    expect(data.matchedDirCount).toBe(data.dirCount);
    expect(data.dirTruncated).toBe(false);
    expect(data.dirs.map((d) => d.name)).toEqual(["empty-dir", "work"]);
  });

  test("mtime の昇降順は同時刻を自然名前順、不明値を末尾にする", async () => {
    const early = path.join(tmpRoot, "cat", "early2");
    const earlyTie = path.join(tmpRoot, "cat", "early10");
    const late = path.join(tmpRoot, "cat", "late");
    const broken = path.join(tmpRoot, "cat", "broken");
    for (const dir of [early, earlyTie, late, broken]) fs.mkdirSync(dir);
    const atEarly = new Date("2020-01-01T00:00:00Z");
    const atLate = new Date("2022-01-01T00:00:00Z");
    const atOld = new Date("2019-01-01T00:00:00Z");
    fs.utimesSync(early, atEarly, atEarly);
    fs.utimesSync(earlyTie, atEarly, atEarly);
    fs.utimesSync(late, atLate, atLate);
    fs.utimesSync(path.join(tmpRoot, "cat", "empty-dir"), atOld, atOld);
    fs.utimesSync(path.join(tmpRoot, "cat", "work"), atOld, atOld);

    const originalStat = fs.promises.stat;
    const statSpy = jest
      .spyOn(fs.promises, "stat")
      .mockImplementation(async (target) => {
        if (path.basename(String(target)) === "broken") {
          throw new Error("stat failed");
        }
        return originalStat.call(fs.promises, target);
      });
    try {
      const desc = await browseDirectory({
        rootPath: tmpRoot,
        relPath: "cat",
        sort: "mtime-desc",
      });
      expect(desc.dirs.map((d) => d.name)).toEqual([
        "late",
        "early2",
        "early10",
        "empty-dir",
        "work",
        "broken",
      ]);
      expect(desc.dirs.find((d) => d.name === "broken").mtimeMs).toBeNull();

      clearBrowseCache();
      const asc = await browseDirectory({
        rootPath: tmpRoot,
        relPath: "cat",
        sort: "mtime-asc",
      });
      expect(asc.dirs.map((d) => d.name)).toEqual([
        "empty-dir",
        "work",
        "early2",
        "early10",
        "late",
        "broken",
      ]);
    } finally {
      statSpy.mockRestore();
    }
  });

  test("検索語とソート値はキャッシュ条件を分離し、不正ソートは名前昇順へ戻す", async () => {
    const all = await browseDirectory({
      rootPath: tmpRoot,
      relPath: "cat",
      sort: "not-a-sort",
    });
    const filtered = await browseDirectory({
      rootPath: tmpRoot,
      relPath: "cat",
      query: "work",
      sort: "name-asc",
    });
    expect(all.dirs.map((d) => d.name)).toEqual(["empty-dir", "work"]);
    expect(filtered.dirs.map((d) => d.name)).toEqual(["work"]);
    expect(filtered).not.toBe(all);

    const descending = await browseDirectory({
      rootPath: tmpRoot,
      relPath: "cat",
      sort: "name-desc",
    });
    expect(descending.dirs.map((d) => d.name)).toEqual(["work", "empty-dir"]);
    expect(descending).not.toBe(all);
  });

  test("ディレクトリ検索やソートが images の自然順と内容を変えない", async () => {
    fs.writeFileSync(path.join(tmpRoot, "cat", "cover10.jpg"), "10");
    fs.writeFileSync(path.join(tmpRoot, "cat", "cover2.jpg"), "2");
    const data = await browseDirectory({
      rootPath: tmpRoot,
      relPath: "cat",
      query: "missing",
      sort: "mtime-desc",
    });
    expect(data.images.map((image) => image.name)).toEqual([
      "cover2.jpg",
      "cover10.jpg",
    ]);
    expect(data.dirs).toEqual([]);
  });
});
test("ドライブ直下と通常フォルダのどちらも書庫ルートにできる", () => {
  expect(resolveUnderRoot("X:/", "books/volume", path.win32)).toBe("X:\\books\\volume");
  expect(resolveUnderRoot("X:/Shelf/", "books/volume", path.win32)).toBe("X:\\Shelf\\books\\volume");
  expect(resolveUnderRoot("X:/Shelf", "../same-prefix", path.win32)).toBeNull();
  expect(resolveUnderRoot("/tmp/library", "books", path.posix)).toBe("/tmp/library/books");
});
