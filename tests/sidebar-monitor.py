"""Isolated tests for sidebar-driven monitoring, strict caps, pure may_poll, gates, and watchdog."""
import importlib.util, json, os, shutil, sqlite3, stat, subprocess, sys, tempfile, time
from importlib.machinery import SourceFileLoader
from pathlib import Path

sys.dont_write_bytecode = True

CLI = Path(sys.argv[1]).resolve()
TMP = Path(tempfile.mkdtemp(prefix="gemini-ego-sidebar-"))
os.environ["HOME"] = str(TMP / "home")
FAKE_BIN = TMP / "bin"
FAKE_BIN.mkdir(parents=True)
HOME = TMP / "home"
ROOT = HOME / ".local/state/gemini-ego"
ROOT.mkdir(parents=True, mode=0o700)
os.environ["PATH"] = str(FAKE_BIN) + os.pathsep + os.environ["PATH"]

STUB = FAKE_BIN / "ego-browser"
STUB.write_text("""#!/usr/bin/env python3
import json, sys, time
from pathlib import Path
H = Path.home()
code = sys.stdin.read()
if not code.startswith("const args="):
    sys.exit(0)
a = json.loads(code.splitlines()[0][len("const args="):-1])
log = H / "scan_calls"
if a["action"] == "scan_sidebar":
    with log.open("a") as f:
        f.write(f"{time.time()}\\n")
    mode = (H / "scan_mode").read_text().strip() if (H / "scan_mode").exists() else "ok"
    if mode == "hang":
        time.sleep(10)
    elif mode == "fail":
        print("RESULT " + json.dumps({"status": "failed", "error": "No healthy Gemini tab for sidebar scan", "sidebarReady": False}))
    elif mode == "captcha":
        print("RESULT " + json.dumps({"status": "failed", "gate": "verification", "error": "Google verification required", "sidebarReady": False}))
    elif mode == "consent_handoff_err":
        print("RESULT " + json.dumps({"status": "failed", "gate": "consent", "error": "handOff failed", "sidebarReady": False}))
    else:
        items = json.loads((H / "scan_items").read_text()) if (H / "scan_items").exists() else {}
        tracked = set(a.get("trackedCids") or [])
        if tracked:
            items = {k: v for k, v in items.items() if k in tracked}
        print("RESULT " + json.dumps({
            "status": "ok", "accountVerified": True, "sidebarReady": True,
            "sidebarLoading": mode == "loading", "totalItems": len(items),
            "visibleItems": len(items), "hasAnyBadge": bool(items),
            "activeCid": "", "sorryTabCount": 1, "items": items,
            "titleSnippet": "MUST_NOT_BE_STORED"
        }))
else:
    print("RESULT " + json.dumps({"status": "failed", "error": "No idle Gemini tab"}))
""")
os.chmod(STUB, 0o755)


def load():
    loader = SourceFileLoader("gemini_cli_test", str(CLI))
    spec = importlib.util.spec_from_loader("gemini_cli_test", loader)
    mod = importlib.util.module_from_spec(spec)
    loader.exec_module(mod)
    return mod


def insert(g, job, cid, status="generating", created=None, sent_at=None, polled_at=None, **kw):
    now = time.time()
    f = dict(
        job=job, project="p", priority=0, cid=cid, turn="t-" + job, status=status,
        message="m", space="s", sent="{}", created=created if created is not None else now - 100,
        updated=now, sent_at=sent_at if sent_at is not None else now - 100,
        polled_at=polled_at, **kw
    )
    cols = ",".join(f.keys())
    qs = ",".join("?" for _ in f)
    g.db.execute(f"INSERT INTO jobs({cols}) VALUES({qs})", list(f.values()))


def test_strict_cap_no_ttl_and_uncertain_never_expires():
    g = load()
    g.init()
    g.put("limit", 14)
    now = time.time()
    for i in range(13):
        insert(g, f"old{i}", f"c{i}", status="generating", sent_at=now - 600, created=now - 600)
    # P0-1: uncertain older than UNCLEAR_SLOT (3601s) MUST still occupy a slot!
    insert(g, "unc_old", "", status="uncertain", sent_at=None, created=now - 4000)
    g.db.execute("UPDATE jobs SET updated=?,sent=NULL,turn=NULL WHERE job='unc_old'", (now - 3601,))
    g.db.execute("INSERT INTO jobs(job,project,priority,cid,status,message,created,updated,space) VALUES('q1','p',0,'','queued','m',?,?,'s')", (now, now))
    assert g.send_blocked(now) is True
    assert g.claim("q1") == "queued"
    assert not hasattr(g, "SLOT_HOLD_TTL")
    print("PASS strict hard cap: 13 aged generating + 1 old uncertain (>1h) still hold 14/14 slots")


def test_pure_may_poll_failure_and_age_cap():
    g = load()
    g.init()
    g.db.execute("DELETE FROM jobs")
    g.db.execute("DELETE FROM settings WHERE k != 'limit'")
    g.clear_monitor_gate()
    g.put("limit", 14)
    now = time.time()
    insert(g, "zombie13h", "cz", sent_at=now - 48000, created=now - 48000, polled_at=now - 190)
    insert(g, "fresh", "cf", sent_at=now - 300, created=now - 300, polled_at=now - 50)
    insert(g, "qsend", "", status="queued", sent_at=None, created=now)
    g.db.execute("UPDATE jobs SET sent=NULL,turn=NULL WHERE job='qsend'")
    assert g.may_poll("zombie13h") is True
    assert g.may_poll("zombie13h") is True
    assert g.db.execute("SELECT polled_at FROM jobs WHERE job='zombie13h'").fetchone()[0] == now - 190
    g.mark_monitor_failure("zombie13h", "cz", "t-zombie13h", now, "No idle Gemini tab")
    row = g.db.execute("SELECT polled_at,transient_streak,retry_after FROM jobs WHERE job='zombie13h'").fetchone()
    assert row["polled_at"] == now - 190 and row["transient_streak"] == 1 and now < row["retry_after"] <= now + 6
    assert g.setting("last_monitor_attempt_at") is None
    g.mark_polled("zombie13h", "cz", "t-zombie13h", now)
    g.db.execute("UPDATE jobs SET status='completed' WHERE job='zombie13h'")
    assert g.may_poll("fresh") is False
    g.put("last_monitor_attempt_at", now - 46)
    assert g.may_poll("fresh") is True
    g.mark_monitor_failure("fresh", "cf", "t-fresh", now, "Chat not found in sidebar")
    row2 = g.db.execute("SELECT status,missing_probes,polled_at FROM jobs WHERE job='fresh'").fetchone()
    assert row2["status"] == "generating" and row2["missing_probes"] == 1 and row2["polled_at"] == now - 50
    print("PASS pure may_poll, failure keeps polled_at intact, global POLL_GAP survives completion, 13h cap=180s, missing stays generating")


def test_shared_scan_throttle_privacy_and_fail_backoff():
    g = load()
    g.init()
    g.db.execute("DELETE FROM jobs")
    g.db.execute("DELETE FROM settings WHERE k != 'limit'")
    g.clear_monitor_gate()
    (ROOT / "sidebar-state.json").unlink(missing_ok=True)
    (HOME / "scan_calls").unlink(missing_ok=True)
    (HOME / "scan_mode").write_text("ok")
    insert(g, "track1", "cid1")
    (HOME / "scan_items").write_text(json.dumps({
        "cid1": {"state": "running"},
        "unrelated_private": {"state": "idle"},
        "bad cid!": {"state": "idle"},
        "cid2": {"state": "bogus"}
    }))
    # Use real subprocesses (works cleanly on both Python 3.9 and 3.15 on macOS).
    code = (
        f"import importlib.util; from importlib.machinery import SourceFileLoader; "
        f"l=SourceFileLoader('w',{str(CLI)!r}); m=importlib.util.module_from_spec(importlib.util.spec_from_loader('w',l)); "
        f"l.exec_module(m); m.init(); m.maybe_refresh_sidebar()"
    )
    procs = [subprocess.Popen([sys.executable, "-B", "-c", code]) for _ in range(8)]
    for p in procs:
        assert p.wait(timeout=20) == 0
    calls = (HOME / "scan_calls").read_text().splitlines()
    assert len(calls) == 1, f"expected 1 scan across 8 procs, got {len(calls)}"
    snap_path = ROOT / "sidebar-state.json"
    mode = stat.S_IMODE(snap_path.stat().st_mode)
    assert mode == 0o600, oct(mode)
    raw = snap_path.read_text()
    assert "MUST_NOT_BE_STORED" not in raw and "titleSnippet" not in raw and "unrelated_private" not in raw
    snap = json.loads(raw)
    assert snap["items"] == {"cid1": {"state": "running"}} and snap["generation"] == 1 and snap["sorryTabCount"] == 1
    orig_cap = snap["captured_at"]
    (HOME / "scan_mode").write_text("fail")
    snap2 = g.maybe_refresh_sidebar(force=True)
    assert snap2["captured_at"] == orig_cap and snap2["lastError"] and snap2["next_attempt_at"] > orig_cap
    # P1-7: failed scan invalidates freshness even if captured_at is recent.
    assert g.is_snapshot_fresh(snap2, time.time()) is False
    # P1-18: malformed items/generation/future timestamps rejected cleanly.
    for bad in (
        dict(snap, captured_at=time.time() + 3600),
        dict(snap, items=["not-a-dict"]),
        dict(snap, generation="bad"),
        dict(snap, items={"ok": "not-dict"}),
    ):
        snap_path.write_text(json.dumps(bad))
        loaded = g.load_sidebar_state()
        if bad.get("items") == {"ok": "not-dict"}:
            assert loaded is not None and loaded["items"] == {}
        else:
            assert loaded is None, bad
    snap_path.write_text("{corrupt")
    assert g.load_sidebar_state() is None
    print("PASS shared 60s scan throttle (8 procs -> 1 scan), 0600 privacy/trackedCids filter, fail invalidates freshness, schema validated")


def test_sidebar_state_machine_loading_deadline_and_fairness():
    g = load()
    g.init()
    g.db.execute("DELETE FROM jobs")
    g.db.execute("DELETE FROM settings WHERE k != 'limit'")
    g.clear_monitor_gate()
    g.put("limit", 14)
    now = time.time()
    for i in range(10):
        insert(g, f"u{i}", f"cu{i}", sent_at=now - 300)
    insert(g, "inp", "cinp", sent_at=now - 10)
    insert(g, "run", "crun", sent_at=now - 300)
    insert(g, "grc", "cgrc", sent_at=now - 20)
    insert(g, "idl", "cidl", sent_at=now - 300)
    g.db.execute("INSERT INTO jobs(job,project,priority,cid,status,message,created,updated,space) VALUES('qs','p',0,'','queued','m',?,?,'s')", (now, now))
    items = {f"cu{i}": {"state": "unread"} for i in range(10)}
    items.update({"cinp": {"state": "needs_input"}, "crun": {"state": "running"}, "cgrc": {"state": "unread"}, "cidl": {"state": "idle"}})
    snap = dict(
        schema=1, generation=10, captured_at=now - 1, last_attempt_at=now - 1,
        next_attempt_at=now + 60, account_verified=True, sidebarReady=True,
        sidebarLoading=False, totalItems=len(items), hasAnyBadge=True,
        sorryTabCount=0, lastError=None, blockedGate=None, items=items,
    )
    g.save_sidebar_state(snap)
    c_inp = g.try_claim_monitor("inp", snap, now)
    assert c_inp is not None and c_inp[0] == "sidebar_needs_input", c_inp
    with g.worker_lock(g.get("inp")["seq"]):
        assert g.try_claim_monitor("u0", snap, now) is None  # Live higher-tier worker goes first.
    # Dead higher-tier worker must NOT starve live lower-tier worker (P1-2 fix).
    assert g.try_claim_monitor("u0", snap, now) is not None
    assert g.try_claim_monitor("run", snap, now) is None
    assert g.try_claim_monitor("grc", snap, now) is None
    assert g.try_claim_monitor("idl", snap, now) is None
    assert g.db.execute("SELECT idle_first_seen_gen FROM jobs WHERE job='idl'").fetchone()[0] == 10
    g.mark_polled("inp", "cinp", "t-inp", now, harvest_gen=10)
    g.db.execute("UPDATE jobs SET status='needs_input' WHERE job='inp'")
    assert g.has_pending_send() is True
    assert g.try_claim_monitor("u0", snap, now) is None
    g.put("last_monitor_attempt_at", now - 46)
    c_u0 = g.try_claim_monitor("u0", snap, now)
    assert c_u0 is not None and c_u0[0] == "sidebar_unread", c_u0
    g.mark_polled("u0", "cu0", "t-u0", now, harvest_gen=10, retry_after=now + g.HARVEST_BACKOFF)
    assert g.monitor_decision(g.get("u0"), snap, now + 10)[0] is False
    # P0-10: persistent sidebarLoading=True MUST NOT starve idle job past 180s deadline!
    snap_loading = dict(snap, generation=11, captured_at=now, sidebarLoading=True)
    g.db.execute("UPDATE jobs SET polled_at=? WHERE job='idl'", (now - 10,))
    assert g.monitor_decision(g.get("idl"), snap_loading, now + 1)[0] is False
    g.db.execute("UPDATE jobs SET polled_at=? WHERE job='idl'", (now - 190,))
    assert g.monitor_decision(g.get("idl"), snap_loading, now + 1)[0:3] == (True, 3, "idle_deadline_probe")
    # Clean 2-gen idle confirmation when not loading.
    g.db.execute("UPDATE jobs SET polled_at=NULL WHERE job='idl'")
    snap_gen11 = dict(snap, generation=11, captured_at=now, sidebarLoading=False)
    assert g.monitor_decision(g.get("idl"), snap_gen11, now + 1)[0:3] == (True, 2, "sidebar_idle")
    # P1-4 + P0-08: deadline preemption (tier=-1) rescues overdue loading-idle even against recurring tier-0 needs_input!
    insert(g, "tier0_inp", "ct0", sent_at=now - 20, polled_at=now - 5)
    snap_gen11["items"]["ct0"] = {"state": "needs_input"}
    g.db.execute("UPDATE jobs SET polled_at=? WHERE job LIKE 'u%' AND job!='u0'", (now - 10,))
    insert(g, "miss_old", "cmo", sent_at=now - 500, polled_at=now - 400)
    pick = g._select_monitor_candidate(snap_gen11, now + 1)
    assert pick is not None and pick[3] == "miss_old" and pick[0] == -1, pick
    # Stale snapshot must NOT clear idle_first_seen_gen, and newly-sent unpolled jobs must NOT starve older overdue jobs.
    g.db.execute("DELETE FROM jobs")
    stale_snap = dict(snap_gen11, captured_at=now - g.SIDEBAR_MAX_AGE - 10)
    insert(g, "idle_keep", "cidle_keep", created=now - 1800, sent_at=now - 1800, polled_at=now - 260, idle_first_seen_gen=10)
    insert(g, "brand_new", "cbrand_new", created=now - 20, sent_at=now - 20, polled_at=None)
    dec_stale = g.monitor_decision(g.get("idle_keep"), stale_snap, now)
    assert dec_stale[4] is False, f"stale snapshot must not clear idle_first_seen_gen: {dec_stale}"
    pick_stale = g._select_monitor_candidate(stale_snap, now, only_live_other=None, persist_idle=False)
    assert pick_stale is not None and pick_stale[3] == "idle_keep", f"expected overdue idle_keep ahead of brand_new, got {pick_stale}"
    print("PASS sidebar state machine: grace, running skip, tiers, 2-gen idle, loading deadline, tier=-1 preemption, stale-preserve & last_obs fairness")


def test_gates_recovery_and_watchdog():
    g = load()
    g.init()
    g.db.execute("DELETE FROM jobs")
    g.db.execute("DELETE FROM settings WHERE k != 'limit'")
    g.clear_monitor_gate()
    # P0-01: resolving the last send-sourced verification job clears DB + disk gate WITHOUT nested tx crash!
    g.set_monitor_gate("verification", "send")
    insert(g, "vg_send", "cvgs", status="verification", result='{"error":"Google verification required"}')
    r_vgs = subprocess.run([sys.executable, "-B", str(CLI), "resolve", "vg_send", "--confirmed-inactive"], capture_output=True, text=True)
    assert r_vgs.returncode == 0, r_vgs.stderr
    assert g.read_monitor_gate() is None and not (ROOT / "monitor-gate.json").exists()
    # P0-03: stale observation started before gate_cleared_at cannot republish gate; corrupt disk gate fails closed!
    stale_ts = time.time() - 10
    assert g.set_monitor_gate("verification", "scan_sidebar", started_at=stale_ts) is None
    assert g.read_monitor_gate() is None
    (ROOT / "monitor-gate.json").write_text("{corrupt")
    assert g.read_monitor_gate()["kind"] == "verification"
    (ROOT / "monitor-gate.json").unlink(missing_ok=True)
    # P0-6: gate preserved even if handOff error text replaced original error string.
    (HOME / "scan_mode").write_text("consent_handoff_err")
    snap = g.maybe_refresh_sidebar(force=True)
    assert snap["blockedGate"] == "consent" and g.read_monitor_gate()["kind"] == "consent"
    assert (ROOT / "monitor-gate.json").exists()
    # P0-7 + P0-02: browser() refuses even direct wait while monitor_gate is active and marks preExistingGate=True!
    wb = g.browser("wait", "c1", turn="t1")
    assert wb["status"] == "failed" and wb["gate"] == "consent" and wb["preExistingGate"] is True
    # P0-8: resolving an unrelated paused job must NOT clear scan_sidebar monitor_gate!
    insert(g, "unrelated", "cu", status="paused", result='{"error":"x"}')
    r_unrel = subprocess.run([sys.executable, "-B", str(CLI), "resolve", "unrelated", "--confirmed-inactive"], capture_output=True, text=True)
    assert r_unrel.returncode == 0
    assert g.read_monitor_gate() is not None and g.read_monitor_gate()["kind"] == "consent"
    # Explicit gate clear requires --confirmed-resolved.
    r_bad = subprocess.run([sys.executable, "-B", str(CLI), "gate", "--clear"], capture_output=True, text=True)
    assert r_bad.returncode == 2
    r_ok = subprocess.run([sys.executable, "-B", str(CLI), "gate", "--clear", "--confirmed-resolved"], capture_output=True, text=True)
    assert r_ok.returncode == 0 and g.read_monitor_gate() is None and not (ROOT / "monitor-gate.json").exists()
    # Watchdog kills hung scan_sidebar subprocess group cleanly within timeout.
    (HOME / "scan_mode").write_text("hang")
    t0 = time.monotonic()
    res = g.browser("scan_sidebar", timeout=1)
    dt = time.monotonic() - t0
    assert res["status"] == "failed" and "timed out" in res["error"] and dt < 5, (res, dt)
    # CLI scan ok + cached=False.
    (HOME / "scan_mode").write_text("ok")
    insert(g, "ja1", "a1")
    insert(g, "ja2", "a2")
    (HOME / "scan_items").write_text(json.dumps({"a1": {"state": "unread"}, "a2": {"state": "running"}}))
    r_scan = subprocess.run([sys.executable, "-B", str(CLI), "scan"], capture_output=True, text=True)
    assert r_scan.returncode == 0, r_scan.stdout + r_scan.stderr
    sc = json.loads(r_scan.stdout)
    assert sc["status"] == "ok" and sc["cached"] is False and sc["sidebarState"]["unreadCount"] == 1 and sc["sidebarState"]["runningCount"] == 1
    print("PASS gate survives handoff error, blocks browser() at lock, unrelated resolve never clears gate, explicit gate clear works, watchdog kills hung scan, CLI scan ok")


def test_auto_approve_safe_config_and_turn_advance():
    g = load()
    g.init()
    g.db.execute("DELETE FROM jobs")
    g.db.execute("DELETE FROM settings WHERE k != 'limit'")
    os.environ.pop("GEMINI_EGO_AUTO_APPROVE_SAFE", None)
    # Default-on auto-approve for Remy cloud sandbox cards; explicit opt-out via env/CLI/config works.
    assert g.auto_approve_safe() is True
    os.environ["GEMINI_EGO_AUTO_APPROVE_SAFE"] = "false"
    assert g.auto_approve_safe() is False
    os.environ.pop("GEMINI_EGO_AUTO_APPROVE_SAFE", None)
    r_off = subprocess.run([sys.executable, "-B", str(CLI), "config", "--auto-approve-safe", "false"], capture_output=True, text=True)
    assert r_off.returncode == 0 and json.loads(r_off.stdout)["autoApproveSafe"] is False
    assert g.auto_approve_safe() is False
    os.environ["GEMINI_EGO_AUTO_APPROVE_SAFE"] = "1"
    assert g.auto_approve_safe() is True
    os.environ.pop("GEMINI_EGO_AUTO_APPROVE_SAFE", None)
    r_on = subprocess.run([sys.executable, "-B", str(CLI), "config", "--auto-approve-safe", "true"], capture_output=True, text=True)
    assert r_on.returncode == 0 and json.loads(r_on.stdout)["autoApproveSafe"] is True
    # Turn-pointer advance commits new turn + deduplicates cardHash + enforces AUTO_APPROVE_MAX in SQL.
    now = time.time()
    insert(g, "aa1", "caa1")
    ok = g.record_approval_advance("aa1", "caa1", "t-aa1", {"approved": True, "adoptedTurn": True, "turn": "t2", "cardHash": "h1"}, now)
    assert ok is True
    row = g.get("aa1")
    assert row["turn"] == "t2" and row["auto_approvals"] == 1 and row["awaiting_approve_turn"] == 0
    # Streaming APPROVED callback followed by final adoptedTurn with same cardHash counts ONCE (never double-counts!).
    ok2 = g.record_approval_advance("aa1", "caa1", "t2", {"approved": True, "awaitingApproveTurn": True, "turn": "t2", "cardHash": "h2"}, now + 5)
    assert ok2 is True and g.get("aa1")["auto_approvals"] == 2 and g.get("aa1")["awaiting_approve_turn"] == 1
    # Empty turn in adoptedTurn must NEVER clear awaiting_approve_turn (regression for paused Latest turn changed)!
    ok_empty = g.record_approval_advance("aa1", "caa1", "t2", {"approved": True, "adoptedTurn": True, "turn": "", "cardHash": "h2"}, now + 7)
    assert ok_empty is True and g.get("aa1")["turn"] == "t2" and g.get("aa1")["auto_approvals"] == 2 and g.get("aa1")["awaiting_approve_turn"] == 1
    ok3 = g.record_approval_advance("aa1", "caa1", "t2", {"approved": True, "adoptedTurn": True, "turn": "t3", "cardHash": "h2"}, now + 10)
    assert ok3 is True and g.get("aa1")["turn"] == "t3" and g.get("aa1")["auto_approvals"] == 2 and g.get("aa1")["awaiting_approve_turn"] == 0
    # Approvals succeed up to AUTO_APPROVE_MAX, and next approval is REJECTED by SQL cap!
    cur_t = "t3"
    for idx in range(3, g.AUTO_APPROVE_MAX + 1):
        nxt_t = f"t{idx + 1}"
        assert g.record_approval_advance("aa1", "caa1", cur_t, {"approved": True, "adoptedTurn": True, "turn": nxt_t, "cardHash": f"h{idx}"}, now + 10 + idx) is True
        cur_t = nxt_t
    assert g.get("aa1")["auto_approvals"] == g.AUTO_APPROVE_MAX
    assert g.record_approval_advance("aa1", "caa1", cur_t, {"approved": True, "adoptedTurn": True, "turn": "t_over", "cardHash": "h_over"}, now + 30) is False
    assert g.get("aa1")["turn"] == cur_t and g.get("aa1")["auto_approvals"] == g.AUTO_APPROVE_MAX
    # Wrong old_turn or cid fails closed without mutating row.
    assert g.record_approval_advance("aa1", "caa1", "wrong_t", {"adoptedTurn": True, "turn": "t_bad"}, now + 31) is False
    assert g.get("aa1")["turn"] == cur_t
    # Resume on needs_input returns to generating with awaiting_approve_turn=1.
    insert(g, "ni1", "cni1", status="needs_input", result='{"status":"needs_input"}')
    r_res = subprocess.run([sys.executable, "-B", str(CLI), "resume", "ni1"], capture_output=True, text=True)
    assert r_res.returncode == 0, r_res.stderr
    row_ni = g.get("ni1")
    assert row_ni["status"] == "generating" and row_ni["awaiting_approve_turn"] == 1
    print("PASS auto-approve config (default-on + opt-out), turn-pointer advance, SQL cap & dedup, and needs_input resume")


test_strict_cap_no_ttl_and_uncertain_never_expires()
test_pure_may_poll_failure_and_age_cap()
test_shared_scan_throttle_privacy_and_fail_backoff()
test_sidebar_state_machine_loading_deadline_and_fairness()
test_gates_recovery_and_watchdog()
test_auto_approve_safe_config_and_turn_advance()
shutil.rmtree(TMP, ignore_errors=True)
