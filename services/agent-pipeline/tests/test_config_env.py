"""环境变量解析与预算收口：容器里只靠 env 配置，解析错了就是「配了但没生效」。

这几条以前只在部署文档里写「支持 AGENT_*」，没有测试钉住非法值的行为——
非法值应该回落到默认，而不是抛异常把服务起不来。
"""

from __future__ import annotations

import pytest

from agent_pipeline.config import Budget, Settings


@pytest.mark.parametrize(
    ("raw", "expected"),
    [("42", 42), (" 7 ", 7), ("", 5000), ("abc", 5000), ("3.5", 5000)],
)
def test_env_int_falls_back_on_garbage(monkeypatch, raw: str, expected: int) -> None:
    monkeypatch.setenv("AGENT_MAX_EPISODES", raw)
    assert Settings.from_env().max_episodes == expected


@pytest.mark.parametrize(("raw", "expected"), [("1", True), ("true", True), ("YES", True), ("on", True), ("0", False), ("no", False), ("", False)])
def test_env_bool_accepts_common_spellings(monkeypatch, raw: str, expected: bool) -> None:
    monkeypatch.setenv("AGENT_TUNE_ENABLED", raw)
    assert Settings.from_env().tune_enabled is expected


@pytest.mark.parametrize(("raw", "expected"), [("120.5", 120.5), ("", 300.0), ("abc", 300.0)])
def test_env_float_falls_back_on_garbage(monkeypatch, raw: str, expected: float) -> None:
    monkeypatch.setenv("AGENT_APPROVAL_TIMEOUT_S", raw)
    assert Settings.from_env().approval_timeout_s == expected


def test_from_env_reads_the_documented_names(monkeypatch) -> None:
    """名字必须与 Dockerfile/README 一致——上一轮就是这里对不上（AGENT_LOG_PATH）。"""
    monkeypatch.setenv("AGENT_LOG_PATH", "C:/data/runs.jsonl")
    monkeypatch.setenv("AGENT_PIPELINE_DB", "C:/data/pipeline.db")
    monkeypatch.setenv("AGENT_CANARY_RATIO", "0.25")
    monkeypatch.setenv("AGENT_MAX_CONCURRENCY", "2")
    monkeypatch.setenv("AGENT_APPROVAL_MODE", "write")
    settings = Settings.from_env()
    assert settings.log_path == "C:/data/runs.jsonl"
    assert settings.db_path == "C:/data/pipeline.db"
    assert settings.canary_ratio == 0.25
    assert settings.max_concurrent_runs == 2
    assert settings.approval_mode == "write"


def test_with_budget_overrides_only_given_fields() -> None:
    settings = Settings()
    tighter = settings.with_budget(max_llm_calls=3, max_wall_clock_s=30)
    assert tighter.budget.max_llm_calls == 3
    assert tighter.budget.max_wall_clock_s == 30
    assert tighter.budget.max_steps == settings.budget.max_steps
    assert settings.budget.max_llm_calls == Budget().max_llm_calls, "原设置不能被改动"



def test_misconfigured_env_is_normalized_or_rejected(monkeypatch):
    """手滑写的环境变量不能把服务悄悄带进死状态。"""
    # 并发 0 会让每个请求都 429（信号量永远是 0），收成 1
    monkeypatch.setenv("AGENT_MAX_CONCURRENCY", "0")
    assert Settings.from_env().max_concurrent_runs == 1
    monkeypatch.setenv("AGENT_MAX_CONCURRENCY", "8")
    assert Settings.from_env().max_concurrent_runs == 8

    # 灰度比例越界要夹回 0-1（2 = 永久全量灰度，-1 = 灰度永不生效）
    monkeypatch.setenv("AGENT_CANARY_RATIO", "2")
    assert Settings.from_env().canary_ratio == 1.0
    monkeypatch.setenv("AGENT_CANARY_RATIO", "-1")
    assert Settings.from_env().canary_ratio == 0.0

    # 关停宽限期为负没有意义，收成 0（不等待）
    monkeypatch.setenv("AGENT_SHUTDOWN_GRACE_S", "-3")
    assert Settings.from_env().shutdown_grace_s == 0.0

    # 审批模式拼错必须报错：静默 off 等于把闸关了没人知道
    monkeypatch.setenv("AGENT_APPROVAL_MODE", "wrtie")
    try:
        Settings.from_env()
    except ValueError as exc:
        assert "AGENT_APPROVAL_MODE" in str(exc)
    else:  # pragma: no cover - 只在回归时走到
        raise AssertionError("拼错的审批模式应当直接报错")

def test_approval_mode_defaults_to_off() -> None:
    assert Settings().approval_mode == "off"

def test_nonsense_numbers_are_clamped_instead_of_poisoning_every_run() -> None:
    """手滑的环境变量不该让每条 run 都莫名其妙地失败。

    - `AGENT_TOOL_TIMEOUT_S=0` → 每次工具调用瞬间超时（看着像工具全坏了）
    - `AGENT_MAX_OBSERVATION_CHARS=50` → 观测被截成近乎空串，模型像「看不到结果」
    - `AGENT_CRITIC_THRESHOLD=90` / `AGENT_COVERAGE_TARGET=90`（本意 90%）→ 永远判不过
    """
    settings = Settings(
        tool_timeout_s=0.0,
        max_observation_chars=10,
        critic_threshold=90.0,
        coverage_target=90.0,
        tune_interval_s=0.2,
        idempotency_ttl_s=-5.0,
        budget=Budget(max_steps=0, max_llm_calls=0, max_tokens=0, max_wall_clock_s=-1, step_tool_budget=0),
    )
    assert settings.tool_timeout_s == 1.0
    assert settings.max_observation_chars == 200
    assert settings.critic_threshold == 1.0
    assert settings.coverage_target == 1.0
    assert settings.tune_interval_s == 1.0
    assert settings.idempotency_ttl_s == 0.0
    assert settings.budget.max_steps == 1
    assert settings.budget.max_llm_calls == 1
    assert settings.budget.max_tokens == 1
    assert settings.budget.max_wall_clock_s == 0.0
    assert settings.budget.step_tool_budget == 1


@pytest.mark.parametrize(("raw", "expected"), [("50", 200), ("3000", 3000), ("abc", 2000)])
def test_from_env_honors_max_observation_chars(monkeypatch, raw: str, expected: int) -> None:
    """README 与 __post_init__ 都承诺这个 env 生效（过小钳到 200）。"""
    monkeypatch.setenv("AGENT_MAX_OBSERVATION_CHARS", raw)
    assert Settings.from_env().max_observation_chars == expected


def test_sane_values_are_left_untouched() -> None:
    settings = Settings(tool_timeout_s=20.0, critic_threshold=0.6, coverage_target=0.9, budget=Budget())
    assert settings.tool_timeout_s == 20.0
    assert settings.critic_threshold == 0.6
    assert settings.coverage_target == 0.9
    assert settings.budget == Budget()
