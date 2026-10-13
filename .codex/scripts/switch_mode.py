#!/usr/bin/env python3
"""Project-local mode switcher. Python 3.11+, standard library only."""
from __future__ import annotations

import argparse
from contextlib import contextmanager
from copy import deepcopy
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile
import tomllib
import uuid

FILES = (".codex/config.toml", ".codex/rules/active-mode.md")
MODES = {
    "astra": ("gpt-6-astra", "high", "gpt-6-luna", "max"),
    "luna": ("gpt-6-luna", "max", "gpt-6-sol", "xhigh"),
}
ROLES = {
    "codex_luna_reader": ("gpt-6-luna", "low"),
    "codex_luna_worker": ("gpt-6-luna", "max"),
    "codex_sol_worker": ("gpt-6-sol", "xhigh"),
    "codex_astra_worker": ("gpt-6-astra", "low"),
    "codex_astra_lead": ("gpt-6-astra", "high"),
}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def local(root, relative):
    path = root / relative
    require(path.resolve().is_relative_to(root), f"対象外へのリンクです: {path}")
    for part in (path, *path.parents):
        if part == root:
            break
        attributes = getattr(part.lstat(), "st_file_attributes", 0) if part.exists() else 0
        require(not part.is_symlink() and not attributes & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0),
                f"リンク先は変更できません: {part}")
    return path


def read_profiles(root):
    profiles = {}
    for mode, expected in MODES.items():
        p = json.loads(local(root, f".codex/modes/{mode}.json").read_text(encoding="utf-8-sig"))
        require(p["schema_version"] == 1 and p["id"] == mode, "不正なモード定義")
        actual = (p["primary"]["model"], p["primary"]["effort"],
                  p["subagent"]["model"], p["subagent"]["effort"])
        require(actual == expected, f"モードのモデル設定が不一致です: {mode}")
        require(f"<!-- codexrules-mode: {mode} -->" in p["rules"], "モード識別子がありません")
        profiles[mode] = p
    return profiles


def validate_install(root):
    for relative in (*FILES, "AGENTS.override.md", ".codex/AGENTS.md",
                     ".codex/rules/model-routing.md"):
        require(local(root, relative).is_file(), f"導入ファイルがありません: {relative}")
    # Verify the explicit entrypoint path without loading all other project rules.
    for relative, reference in (
        ("AGENTS.override.md", ".codex/AGENTS.md"),
        (".codex/AGENTS.md", "rules/model-routing.md"),
        (".codex/rules/model-routing.md", "active-mode.md"),
    ):
        text = local(root, relative).read_text(encoding="utf-8-sig")
        require(reference in text, f"モードへの読込経路がありません: {relative}")
    # Resolve by TOML name, allowing installer-side filename changes.
    roles = {}
    for path in local(root, ".codex/agents").glob("*.toml"):
        role = tomllib.loads(local(root, str(path.relative_to(root))).read_text(encoding="utf-8-sig"))
        name = role.get("name")
        if name in ROLES:
            require(name not in roles, f"ロールが重複しています: {name}")
            roles[name] = role
    for name, expected in ROLES.items():
        role = roles.get(name, {})
        require((role.get("model"), role.get("model_reasoning_effort")) == expected,
                f"ロールのモデル/強度が不一致です: {name}")
        require(role.get("agents", {}).get("enabled") is False, f"再委譲は禁止です: {name}")


def parse_config(raw):
    config = tomllib.loads(raw.decode("utf-8-sig"))
    agents = config.get("agents", {})
    require(agents.get("enabled") is True, "agents.enabled=true が必要です")
    require(not ("max_threads" in agents and "max_concurrent_threads_per_session" in agents),
            "同時数の新旧キーが重複しています")
    cap = agents.get("max_concurrent_threads_per_session", agents.get("max_threads"))
    require(type(cap) is int and cap > 0, "補助同時数は正の整数で明示してください")
    return config


def config_values(config):
    a = config["agents"]
    return (config.get("model"), config.get("model_reasoning_effort"),
            a.get("default_subagent_model"), a.get("default_subagent_reasoning_effort"))


def identify(raw, profiles):
    text = raw.decode("utf-8-sig").replace("\r\n", "\n")
    for mode, p in profiles.items():
        if text == p["rules"]:
            return mode
    raise ValueError("active-mode.mdに手動変更または不整合があります。固有指示は共通ルールへ移してください")


def status(root):
    validate_install(root)
    profiles = read_profiles(root)
    mode = identify(local(root, FILES[1]).read_bytes(), profiles)
    config = parse_config(local(root, FILES[0]).read_bytes())
    require(config_values(config) == MODES[mode], "モデル設定と選択中モードが不一致です")
    return {"mode": mode, "label": profiles[mode]["label"], "project": str(root),
            "primary": profiles[mode]["primary"], "subagent": profiles[mode]["subagent"],
            "max_subagents": config["agents"].get("max_concurrent_threads_per_session",
                                                  config["agents"].get("max_threads"))}


def patch_config(raw, mode):
    """Edit only four scalar assignments, preserving other bytes and semantics.

    Multiline strings/comments are masked before locating table headers and keys.
    Unusual layouts (dotted/quoted managed keys, multiline managed values) fail
    before writing instead of rewriting the full TOML document.
    """
    before = parse_config(raw)
    text = raw.decode("utf-8-sig")
    newline = "\r\n" if "\r\n" in text else "\n"
    # Mask strings and comments, but keep offsets and line breaks unchanged.
    lex = re.compile(r'"""(?:\\[\s\S]|(?!""")[^\\])*"""'
                     r"|'''[\s\S]*?'''"
                     r'|"(?:\\.|[^"\\\n])*"'
                     r"|'[^'\n]*'|#[^\r\n]*")
    masked = lex.sub(lambda m: re.sub(r"[^\r\n]", " ", m.group()), text)
    primary_model, primary_effort, helper_model, helper_effort = MODES[mode]
    wanted = {"": {"model": primary_model, "model_reasoning_effort": primary_effort},
              "agents": {"default_subagent_model": helper_model,
                         "default_subagent_reasoning_effort": helper_effort}}
    found = set()
    edits = []
    section = ""
    position = 0
    insertion = {"": 0}
    original_lines = text.splitlines(keepends=True)
    for line, mask in zip(original_lines, masked.splitlines(keepends=True)):
        header = re.fullmatch(r"\s*\[([A-Za-z0-9_.-]+)\]\s*", mask)
        if mask.lstrip().startswith("["):
            section = header[1] if header else "unsupported"
            if section == "agents":
                insertion["agents"] = position + len(line)
        key = re.match(r"\s*([A-Za-z0-9_-]+)\s*=", mask)
        if section in wanted and key and key[1] in wanted[section]:
            name = key[1]
            match = re.fullmatch(
                r"""(\s*[A-Za-z0-9_-]+\s*=\s*)("(?:\\.|[^"\\])*"|'[^']*')([ \t]*(?:#[^\r\n]*)?)(\r?\n)?""",
                line)
            require(match is not None, f"自動更新できない設定形式: {section}.{name}")
            require((section, name) not in found, "設定キーが重複しています")
            found.add((section, name))
            edits.append((position + match.start(2), position + match.end(2),
                          json.dumps(wanted[section][name])))
        position += len(line)
    for table, keys in wanted.items():
        missing = [k for k in keys if (table, k) not in found]
        old_table = before if table == "" else before["agents"]
        require(not any(k in old_table for k in missing),
                "管理キーの引用名・ドット記法は自動更新できません。通常のキー記法へ統合してください")
        if missing:
            require(table in insertion, "[agents]テーブルが必要です")
            pos = insertion[table]
            prefix = newline if pos and not text[:pos].endswith("\n") else ""
            addition = prefix + "".join(f"{k} = {json.dumps(keys[k])}{newline}" for k in missing)
            edits.append((pos, pos, addition))
    for start, end, replacement in sorted(edits, reverse=True):
        text = text[:start] + replacement + text[end:]
    expected = deepcopy(before)
    expected.update(wanted[""])
    expected["agents"].update(wanted["agents"])
    require(tomllib.loads(text) == expected, "固有設定の保持を確認できません。変更を中止しました")
    bom = b"\xef\xbb\xbf" if raw.startswith(b"\xef\xbb\xbf") else b""
    return bom + text.encode("utf-8")


def atomic_write(path, data):
    fd, name = tempfile.mkstemp(prefix=".mode-", dir=path.parent)
    temp = Path(name)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)


@contextmanager
def locked(root):
    lock = local(root, ".codex/mode-switch.lock")
    try:
        fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    except FileExistsError:
        raise ValueError(f"別の切り替え処理または中断した処理があります: {lock}") from None
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            stream.write(str(os.getpid()))
        yield
    finally:
        lock.unlink()


def switch(root, mode):
    require(mode in MODES, "不明なモードです")
    validate_install(root)
    with locked(root):
        profiles = read_profiles(root)
        before = {relative: local(root, relative).read_bytes() for relative in FILES}
        identify(before[FILES[1]], profiles)  # Never overwrite user-edited active rules.
        rules_text = profiles[mode]["rules"]
        if b"\r\n" in before[FILES[1]]:
            rules_text = rules_text.replace("\n", "\r\n")
        rules_bom = b"\xef\xbb\xbf" if before[FILES[1]].startswith(b"\xef\xbb\xbf") else b""
        config_bytes = before[FILES[0]]
        if config_values(parse_config(config_bytes)) != MODES[mode]:
            config_bytes = patch_config(config_bytes, mode)
        after = {FILES[0]: config_bytes,
                 FILES[1]: rules_bom + rules_text.encode("utf-8")}
        if before == after:
            return {**status(root), "changed": False}
        backup_base = local(root, ".codex/mode-backups")
        backup_base.mkdir(exist_ok=True)
        backup = backup_base / (datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S") + "-" + uuid.uuid4().hex)
        backup.mkdir()
        for index, relative in enumerate(FILES):
            (backup / f"{index}.before").write_bytes(before[relative])
            (backup / f"{index}.after").write_bytes(after[relative])
        (backup / "info.json").write_text(json.dumps(
            {"files": FILES, "mode": mode, "project": str(root)}, ensure_ascii=False), encoding="utf-8")
        # Recheck all targets before the first write; also recheck each target on write.
        require(all(local(root, r).read_bytes() == before[r] for r in FILES),
                "切り替え準備中に設定が変更されました")
        written = []
        try:
            for relative in FILES:
                require(local(root, relative).read_bytes() == before[relative],
                        "切り替え中に設定が変更されました")
                atomic_write(local(root, relative), after[relative])
                written.append(relative)
            result = status(root)
        except BaseException as failure:
            errors = []
            for relative in reversed(written):
                try:
                    require(local(root, relative).read_bytes() == after[relative],
                            "外部編集があるため自動復元できません")
                    atomic_write(local(root, relative), before[relative])
                except Exception as exc:
                    errors.append(str(exc))
            if errors:
                raise RuntimeError(f"復元未完了。バックアップ: {backup}; {errors}") from failure
            raise
        return {**result, "changed": True, "backup": str(backup)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=(*MODES, "status"))
    parser.add_argument("--project", type=Path, default=Path(__file__).resolve().parents[2])
    args = parser.parse_args()
    root = args.project.resolve()
    try:
        require(root.is_dir(), "プロジェクトが存在しません")
        if args.mode == "status":
            require(not local(root, ".codex/mode-switch.lock").exists(),
                    "切り替え処理中または中断状態です")
            result = status(root)
        else:
            result = switch(root, args.mode)
        print(json.dumps(result, ensure_ascii=False, indent=2))
        print("表示は保存されたプロジェクト設定です。新規セッションでモデル・強度を確認してください。")
        print("UI・CLI・profileの明示指定が優先する場合があります。実行中タスクは変更しません。")
        return 0
    except (OSError, ValueError, KeyError, TypeError, RuntimeError) as exc:
        print(f"FAIL: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
