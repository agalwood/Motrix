"""JSON-line libtorrent session for magnet and torrent transfers."""

import base64
import json
import os
import sys
import tempfile
from pathlib import Path

import libtorrent as lt


def make_session():
    ses = lt.session()
    ses.apply_settings(
        {
            "enable_dht": True,
            "enable_lsd": True,
            "enable_upnp": True,
            "enable_natpmp": True,
            "announce_to_all_trackers": True,
            "announce_to_all_tiers": True,
            "dht_bootstrap_nodes": (
                "router.bittorrent.com:6881,"
                "router.utorrent.com:6881,"
                "dht.transmissionbt.com:6881"
            ),
        }
    )
    ses.listen_on(43171, 43181)
    for host, port in (
        ("router.bittorrent.com", 6881),
        ("router.utorrent.com", 6881),
        ("dht.transmissionbt.com", 6881),
    ):
        ses.add_dht_router(host, port)
    return ses


def load_torrent(raw):
    try:
        return lt.torrent_info(raw)
    except Exception:
        path = Path(tempfile.mkstemp(suffix=".torrent")[1])
        try:
            path.write_bytes(raw)
            return lt.torrent_info(str(path))
        finally:
            path.unlink(missing_ok=True)


def save_metadata(handle, directory):
    info = handle.torrent_file()
    payload = lt.create_torrent(info).generate()
    if isinstance(payload, dict):
        payload = lt.bencode(payload)
    elif not isinstance(payload, (bytes, bytearray)):
        payload = bytes(payload)
    target = Path(directory) / f"{info.info_hash()}.torrent"
    target.write_bytes(payload)
    return str(target)


def file_rows(handle, info):
    storage = info.files()
    try:
        progress = list(handle.file_progress())
    except Exception:
        progress = []
    rows = []
    for index in range(storage.num_files()):
        priority = 4
        try:
            priority = int(handle.file_priority(index))
        except Exception:
            priority = 4
        rows.append(
            {
                "index": index,
                "path": str(storage.file_path(index)),
                "size": int(storage.file_size(index)),
                "done": int(progress[index]) if index < len(progress) else 0,
                "selected": priority != 0,
            }
        )
    return rows


def peer_rows(handle):
    rows = []
    try:
        infos = handle.get_peer_info()
    except Exception:
        return rows
    for peer in list(infos)[:64]:
        address = peer.ip
        if isinstance(address, tuple):
            ip = str(address[0])
            port = int(address[1])
        else:
            ip = str(address)
            port = 0
        rows.append(
            {
                "ip": ip,
                "port": port,
                "progress": float(getattr(peer, "progress", 0) or 0),
                "down_speed": int(getattr(peer, "down_speed", 0) or 0),
                "up_speed": int(getattr(peer, "up_speed", 0) or 0),
            }
        )
    return rows


def snapshot(gid, record):
    handle = record["handle"]
    status = handle.status()
    has_meta = bool(status.has_metadata)
    if record["metadata_only"] and has_meta and not record["torrent_path"]:
        try:
            record["torrent_path"] = save_metadata(handle, record["save_path"])
            handle.pause()
        except Exception as error:
            record["error"] = str(error)
    info = handle.torrent_file() if has_meta else None
    files = file_rows(handle, info) if info is not None else []
    state = "paused" if status.paused else "active"
    if record.get("error"):
        state = "error"
    return {
        "gid": gid,
        "state": state,
        "name": info.name() if info is not None else (status.name or ""),
        "info_hash": str(info.info_hash()) if info is not None else "",
        "total": 0
        if record["metadata_only"] or not has_meta
        else int(status.total),
        "verified": 0 if record["metadata_only"] else int(status.total_done),
        "uploaded": int(getattr(status, "total_upload", 0) or 0),
        "down_rate": int(status.download_rate),
        "up_rate": int(status.upload_rate),
        "peers": int(status.num_peers),
        "seeds": int(status.num_seeds),
        "piece_length": int(info.piece_length()) if info is not None else 0,
        "has_metadata": has_meta,
        "metadata_only": bool(record["metadata_only"]),
        "torrent_path": record.get("torrent_path") or "",
        "save_path": record["save_path"],
        "error": record.get("error") or "",
        "seeding": bool(getattr(status, "is_seeding", False)),
        "files": files,
        "peer_rows": peer_rows(handle) if not record["metadata_only"] else [],
    }


def apply_limits(handle, request):
    download_limit = int(request.get("dl_limit") or 0)
    upload_limit = int(request.get("ul_limit") or 0)
    if download_limit > 0:
        handle.set_download_limit(download_limit)
    if upload_limit > 0:
        handle.set_upload_limit(upload_limit)
    if request.get("pause"):
        handle.pause()


def apply_selection(handle, info, selected):
    if not selected:
        return
    chosen = {int(index) for index in selected}
    for index in range(info.num_files()):
        handle.file_priority(index, 4 if index in chosen else 0)


def add_magnet(ses, tasks, request):
    gid = str(request["gid"])
    params = lt.parse_magnet_uri(str(request["uri"]))
    params.save_path = str(request["save_path"])
    handle = ses.add_torrent(params)
    apply_limits(handle, request)
    tasks[gid] = {
        "handle": handle,
        "save_path": str(request["save_path"]),
        "metadata_only": bool(request.get("metadata_only")),
        "torrent_path": "",
        "error": "",
    }
    return {"id": request.get("id"), "ok": True, "gid": gid}


def add_torrent(ses, tasks, request):
    gid = str(request["gid"])
    raw = base64.b64decode(request["metadata_b64"])
    info = load_torrent(raw)
    params = lt.add_torrent_params()
    params.ti = info
    params.save_path = str(request["save_path"])
    renamed = request.get("renamed") or []
    if renamed:
        params.renamed_files = [
            (int(item["index"]), str(item["path"]).replace("\\", "/"))
            for item in renamed
        ]
    if request.get("private"):
        params.flags |= (
            lt.torrent_flags.disable_dht
            | lt.torrent_flags.disable_pex
            | lt.torrent_flags.disable_lsd
        )
    handle = ses.add_torrent(params)
    apply_selection(handle, info, request.get("selected") or [])
    apply_limits(handle, request)
    tasks[gid] = {
        "handle": handle,
        "save_path": str(request["save_path"]),
        "metadata_only": False,
        "torrent_path": "",
        "error": "",
    }
    return {"id": request.get("id"), "ok": True, "gid": gid}


def handle(ses, tasks, request):
    command = request.get("cmd")
    if command == "add_magnet":
        return add_magnet(ses, tasks, request)
    if command == "add_torrent":
        return add_torrent(ses, tasks, request)
    if command == "pause":
        tasks[str(request["gid"])]["handle"].pause()
        return {"id": request.get("id"), "ok": True}
    if command == "resume":
        tasks[str(request["gid"])]["handle"].resume()
        return {"id": request.get("id"), "ok": True}
    if command == "remove":
        record = tasks.pop(str(request["gid"]), None)
        if record is not None:
            ses.remove_torrent(record["handle"])
        return {"id": request.get("id"), "ok": True}
    if command == "list":
        return {
            "id": request.get("id"),
            "ok": True,
            "tasks": [snapshot(gid, record) for gid, record in tasks.items()],
        }
    if command == "shutdown":
        return {"id": request.get("id"), "ok": True, "shutdown": True}
    return {"id": request.get("id"), "ok": False, "error": f"unknown command {command}"}


def main():
    ses = make_session()
    tasks = {}
    for line in sys.stdin:
        text = line.strip()
        if not text:
            continue
        request = {}
        try:
            request = json.loads(text)
            response = handle(ses, tasks, request)
        except Exception as error:
            response = {
                "id": request.get("id") if isinstance(request, dict) else None,
                "ok": False,
                "error": str(error),
            }
        sys.stdout.write(json.dumps(response) + "\n")
        sys.stdout.flush()
        if response.get("shutdown"):
            os._exit(0)


if __name__ == "__main__":
    main()
