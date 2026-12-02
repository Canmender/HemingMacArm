"""CLI 命令的退出码契约：定时推送失败必须让调用方看得见（不能静默报成功）。"""

from __future__ import annotations

from types import SimpleNamespace

from infohub import cli


def _stub_notice(monkeypatch, *, push_ok: bool):
    calls: dict[str, object] = {}
    cfg = SimpleNamespace(raw={})
    store = SimpleNamespace(close=lambda: None)
    notice = SimpleNamespace(
        date="2026-11-21",
        items=2,
        mode="rules",
        ai_error="",
        path="notice/2026-11-21.md",
        text="自习免检单已提交",
    )
    sent = SimpleNamespace(ok=push_ok, channel="wecom", detail="errcode 93000" if not push_ok else "已发送")

    monkeypatch.setattr(cli, "load_config", lambda: cfg)
    monkeypatch.setattr(cli, "open_store", lambda _cfg: store)
    monkeypatch.setattr(cli.daily_mod, "build", lambda _store, _cfg: notice)
    monkeypatch.setattr(cli.daily_mod, "push_notice", lambda _cfg, _notice: sent)
    monkeypatch.setattr(
        cli.daily_mod,
        "save_state",
        lambda _cfg, date, status, detail, items: calls.update(
            date=date, status=status, detail=detail, items=items
        ),
    )
    calls["sent"] = sent
    return calls


def test_notice_push_failure_returns_nonzero(monkeypatch, capsys) -> None:
    calls = _stub_notice(monkeypatch, push_ok=False)
    code = cli.cmd_notice(SimpleNamespace(push=True, no_ai=False, json=False))
    assert code == 2, "定时通知推送失败必须返回非 0，调度器才能告警/重试"
    assert calls["status"] == "failed"
    assert "失败" in capsys.readouterr().out


def test_notice_push_success_returns_zero(monkeypatch) -> None:
    calls = _stub_notice(monkeypatch, push_ok=True)
    code = cli.cmd_notice(SimpleNamespace(push=True, no_ai=False, json=False))
    assert code == 0
    assert calls["status"] == "sent"


def test_notice_without_push_returns_zero(monkeypatch) -> None:
    calls = _stub_notice(monkeypatch, push_ok=False)
    triggered: list[object] = []
    monkeypatch.setattr(cli.daily_mod, "push_notice", lambda *_args: triggered.append(1))
    code = cli.cmd_notice(SimpleNamespace(push=False, no_ai=False, json=False))
    assert code == 0
    assert triggered == []
    assert "status" not in calls
