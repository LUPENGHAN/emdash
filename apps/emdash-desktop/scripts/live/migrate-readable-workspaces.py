#!/usr/bin/env python3
"""Move local Emdash management worktrees without renaming branches or changing IDs."""

import argparse
import hashlib
import json
import os
import re
import sqlite3
import subprocess
import unicodedata
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote, unquote, urlsplit, urlunsplit

DATABASES = {
    "main": "emdash4.db",
    "registry": "workspace-registry.db",
    "conversations": "conversations.db",
    "buffers": "emdash4-editor-buffers.db",
    "mementos": "mementos.db",
    "file_search": "emdash4-file-search.db",
}


def git(repo, *args):
    return subprocess.check_output(["git", "-C", str(repo), *args], stderr=subprocess.PIPE)


def label(name):
    text = unicodedata.normalize("NFC", name)
    text = "".join(c if c in "_-" or unicodedata.category(c)[0] in "LN" else "-" for c in text)
    return re.sub("-+", "-", text).strip("-_")[:36] or "工作区"


def database(path, mode):
    return sqlite3.connect(path.as_uri() + f"?mode={mode}", uri=True)


def plan(profile, worktree_root):
    moves, contexts, skipped = [], [], []
    coordination_root = worktree_root.parent / "main-task-workspaces"
    with closing(database(profile / DATABASES["main"], "ro")) as db:
        records = [json.loads(row[0]) for row in db.execute(
            "select value from kv where key like 'coordinators:%'"
        )]
        coordinator_tasks = {
            binding["taskId"]: record
            for record in records
            if (binding := record.get("legacyRuntime")) and binding.get("taskId")
        }
        project_names = dict(db.execute("select id,name from projects"))
        rows = db.execute("""
            select w.id,t.id,t.name,p.name,w.path,r.path
            from tasks t join workspaces w on w.id=t.workspace_id
            join workspaces r on r.id=w.parent_id join projects p on p.id=t.project_id
            where t.type='coordination' and t.deleted_at is null and w.untracked_at is null
              and w.kind='worktree' and w.location='local' and w.origin='registered'
            order by t.created_at,t.id
        """).fetchall()
    used_names = {
        unicodedata.normalize("NFC", entry.name).casefold() for entry in coordination_root.iterdir()
    } if coordination_root.is_dir() else set()
    for workspace_id, task_id, task_name, project_name, old, repo in rows:
        old_path = Path(old)
        if old_path.parent == coordination_root and not old_path.name.endswith(f"-{task_id}"):
            continue
        if old_path.parent != coordination_root and not old_path.is_relative_to(worktree_root):
            skipped.append([old, "outside the managed worktree root"])
            continue
        if not old_path.is_dir():
            skipped.append([old, "historical path is absent"])
            continue
        if old_path.is_symlink() or not (old_path / ".git").is_file():
            raise RuntimeError(f"Not a Git linked worktree: {old}")
        record = coordinator_tasks.get(task_id, {})
        name = record.get("name") or task_name
        if name in {"Main agent", "Main Agent", "主 Agent", "主任务工作区"}:
            name = f"{project_name}-主任务"
        base = label(name)
        new_name = base
        suffix = 2
        while new_name.casefold() in used_names:
            new_name = f"{base}-{suffix}"
            suffix += 1
        used_names.add(new_name.casefold())
        new = coordination_root / new_name
        entries = git(repo, "worktree", "list", "--porcelain", "-z").decode().split("\0\0")
        entry = next((item.split("\0") for item in entries if item.split("\0")[0] == f"worktree {old}"), [])
        if not entry or any(item.startswith(("locked", "prunable")) for item in entry):
            raise RuntimeError(f"Cannot safely move this Git worktree: {old}")
        if os.path.lexists(new):
            raise RuntimeError(f"Destination already exists: {new}")
        moves.append({"id": workspace_id, "old": old, "new": str(new), "repo": repo})

    for record in records:
        metadata = record.get("workspaceAgentFile")
        if not metadata:
            continue
        old = metadata["relativePath"]
        stable = hashlib.sha256(record["id"].encode()).hexdigest()[:24]
        if old != f"workspaces/workspace-{stable}/AGENTS.md":
            continue
        name = record["name"]
        if record["kind"] == "project":
            name = f"{project_names.get(record['projectId'], name)}-主任务"
        new = f"workspaces/{label(name)}-{stable}/AGENTS.md"
        root = profile / "main-task-workspace-contexts"
        source, target = root / old, root / new
        if not source.is_file() or source.is_symlink() or os.path.lexists(target.parent):
            raise RuntimeError(f"Cannot safely move this protected file: {source}")
        if hashlib.sha256(source.read_bytes()).hexdigest() != metadata["contentDigest"]:
            raise RuntimeError(f"Protected file does not match its saved digest: {source}")
        contexts.append({"id": record["id"], "old": str(source.parent), "new": str(target.parent),
                         "oldRelative": old, "newRelative": new})
    destinations = [m["new"].casefold() for m in moves + contexts]
    if len(set(destinations)) != len(destinations):
        raise RuntimeError("Duplicate destination in migration plan")
    return {"worktrees": moves, "contexts": contexts, "skipped": skipped}


def replace_paths(value, paths):
    if isinstance(value, dict):
        return {key: replace_paths(item, paths) for key, item in value.items()}
    if isinstance(value, list):
        return [replace_paths(item, paths) for item in value]
    if not isinstance(value, str):
        return value
    for old, new in paths.items():
        if value == old or value.startswith(old + "/"):
            return new + value[len(old):]
    if "://" in value and not any(c.isspace() for c in value):
        uri = urlsplit(value)
        original = unquote(uri.path)
        for old, new in paths.items():
            if original == old or original.startswith(old + "/"):
                return urlunsplit(uri._replace(path=quote(new + original[len(old):], safe="/:")))
    return value


def update_paths(db, migration):
    paths = {entry["old"]: entry["new"] for entry in migration["worktrees"] + migration["contexts"]}
    fields = {
        "main.workspaces": ("path", "last_create_outcome", "runtime_overlay", "last_removal_attempt", "config"),
        "main.conversations": ("cwd", "workspace_path", "config"),
        "registry.workspace_records": ("path", "creation", "background", "last_removal_attempt"),
        "conversations.conversation_records": ("cwd", "workspace_path", "config"),
        "buffers.editor_buffers": ("uri",),
        "mementos.mementos": ("data",),
        "file_search.registered_roots": ("root_key", "root_path"),
    }
    structured = {"config", "creation", "background", "last_create_outcome", "last_removal_attempt", "runtime_overlay", "data"}
    updated = {}
    for table, columns in fields.items():
        count = 0
        for row_id, *values in db.execute(f"select rowid,{','.join(columns)} from {table}").fetchall():
            changes = {}
            for column, value in zip(columns, values):
                if value is None:
                    continue
                original = json.loads(value) if column in structured else value
                new = replace_paths(original, paths)
                if new != original:
                    changes[column] = json.dumps(new, ensure_ascii=False, separators=(",", ":")) if column in structured else new
            if changes:
                assignments = ",".join(f"{column}=?" for column in changes)
                db.execute(f"update {table} set {assignments} where rowid=?", (*changes.values(), row_id))
                count += 1
        updated[table] = count

    context_by_id = {entry["id"]: entry for entry in migration["contexts"]}
    for key, value in db.execute("select key,value from main.kv where key like 'coordinators:%' or key like 'agent-delegations:%'").fetchall():
        original = json.loads(value)
        new = replace_paths(original, paths)
        if key.startswith("coordinators:") and (context := context_by_id.get(new["id"])):
            new["workspaceAgentFile"]["relativePath"] = context["newRelative"]
        if new != original:
            db.execute("update main.kv set value=? where key=?", (json.dumps(new, ensure_ascii=False, separators=(",", ":")), key))
    for entry in migration["worktrees"]:
        for table in ("main.workspaces", "registry.workspace_records"):
            if db.execute(f"select path from {table} where id=?", (entry["id"],)).fetchone() != (entry["new"],):
                raise RuntimeError(f"{table} is missing the expected record: {entry['id']}")
    return updated


def verify_git(entry):
    return (
        git(entry["new"], "rev-parse", "HEAD"),
        git(entry["new"], "symbolic-ref", "-q", "HEAD"),
        git(entry["new"], "status", "--porcelain=v1", "-z", "--untracked-files=all"),
    )


def assert_profile_closed(profile):
    files = [str(path) for name in DATABASES.values()
             for suffix in ("", "-wal", "-shm") if (path := profile / (name + suffix)).exists()]
    holders = subprocess.run(["lsof", "-t", *files], capture_output=True, text=True)
    if holders.stdout.strip() or holders.returncode not in (0, 1):
        raise RuntimeError(f"Live profile databases are still open (PID: {holders.stdout.strip()}); Emdash must be fully stopped.")


def apply(profile, worktree_root, backup_root):
    assert_profile_closed(profile)
    migration = plan(profile, worktree_root)
    backup = backup_root / ("workspace-paths-" + datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ"))
    backup.mkdir(mode=0o700, parents=True)
    journal = backup / "plan.json"
    journal.write_text(json.dumps(migration, ensure_ascii=False, indent=2))
    print(f"Backup: {backup}", flush=True)
    for name in DATABASES.values():
        with closing(database(profile / name, "ro")) as source, closing(sqlite3.connect(backup / name)) as target:
            source.backup(target)
    assert_profile_closed(profile)
    db = database(profile / DATABASES["main"], "rw")
    moved = []
    try:
        for schema, name in DATABASES.items():
            if schema != "main":
                db.execute(f"attach database ? as {schema}", (str(profile / name),))
            mode = db.execute(f"pragma {schema}.journal_mode=delete").fetchone()[0]
            if mode != "delete":
                raise RuntimeError(f"Cannot switch {schema} to an atomic multi-database journal")
        db.execute("begin exclusive")
        updates = update_paths(db, migration)
        for entry in migration["worktrees"] + migration["contexts"]:
            old, new = Path(entry["old"]), Path(entry["new"])
            new.parent.mkdir(parents=True, exist_ok=True)
            if "repo" in entry:
                before = verify_git({**entry, "new": str(old)})
                git(entry["repo"], "worktree", "move", str(old), str(new))
            else:
                old.rename(new)
            moved.append(entry)
            old.symlink_to(new, target_is_directory=True)
            if "repo" in entry and verify_git(entry) != before:
                raise RuntimeError(f"Git HEAD, branch or worktree content changed unexpectedly: {new}")
        for schema in DATABASES:
            if db.execute(f"pragma {schema}.quick_check").fetchall() != [("ok",)]:
                raise RuntimeError(f"SQLite quick_check failed for {schema}")
        db.commit()
    except BaseException:
        db.rollback()
        for entry in reversed(moved):
            old, new = Path(entry["old"]), Path(entry["new"])
            if old.is_symlink() and old.readlink() == new:
                old.unlink()
            if "repo" in entry:
                git(entry["repo"], "worktree", "move", str(new), str(old))
            else:
                new.rename(old)
        raise
    finally:
        db.close()
    print(json.dumps({"backup": str(backup), "updated": updates,
                      **{key: len(value) for key, value in migration.items()}}, ensure_ascii=False))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--profile", required=True, type=Path)
    parser.add_argument("--worktree-root", required=True, type=Path)
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--backup-root", type=Path)
    args = parser.parse_args()
    if args.apply:
        if not args.backup_root:
            parser.error("--apply requires --backup-root")
        apply(args.profile.resolve(), args.worktree_root.resolve(), args.backup_root.resolve())
    else:
        print(json.dumps(plan(args.profile.resolve(), args.worktree_root.resolve()), ensure_ascii=False, indent=2))
