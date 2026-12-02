"""A/B 调优的影子 runtime 不得复用线上的工具缓存/覆盖率命令/审批策略。"""

from __future__ import annotations

from agent_pipeline.approval import ApprovalGate
from agent_pipeline.config import Settings
from agent_pipeline.nodes import Runtime
from agent_pipeline.scheduler import _shadow_runtime


def test_shadow_runtime_is_isolated():
    settings = Settings(db_path=":memory:")
    live_tools = object()
    live_cov = lambda: {"coverage": None}  # noqa: E731 - 只比对象身份，不会被调用
    live = Runtime(
        settings=settings,
        llm=None,
        tools=live_tools,  # type: ignore[arg-type]
        memory=None,
        metrics=None,
        approval=ApprovalGate(),
        coverage_runner=live_cov,
    )

    shadow = _shadow_runtime(live)

    assert shadow.tools is not live_tools
    assert shadow.coverage_runner is None
    assert shadow.approval is live.approval
    assert shadow.memory is not live.memory
    assert shadow.metrics is not live.metrics
    assert shadow.config_store is not live.config_store
